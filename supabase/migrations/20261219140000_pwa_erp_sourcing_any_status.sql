-- =============================================================================
-- Agente 1: la búsqueda de proveedores se puede pedir SIEMPRE, sea cual sea el
-- estado de la requisición (borrador, ordenada, cerrada o cancelada incluidas).
-- Buscar no cambia el estado ni habilita aprobar: eso sigue con sus reglas.
-- =============================================================================

-- 1. Pedido de búsqueda sin filtro de estado.
create or replace function public.pwa_erp_request_sourcing(p_requisition_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_req public.pwa_erp_requisitions;
  v_run uuid;
  v_created boolean;
begin
  perform pwa_erp_private.require_owner();
  -- El bloqueo de la requisición serializa los dobles clics.
  select * into v_req from public.pwa_erp_requisitions where id = p_requisition_id for update;
  if not found then
    raise exception 'Requisición inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_req.scenario_id, true);
  if not exists (select 1 from public.pwa_erp_requisition_lines
                  where requisition_id = v_req.id and status = 'active') then
    raise exception 'La requisición % no tiene renglones activos', v_req.number using errcode = 'P0001';
  end if;

  select id into v_run from public.pwa_erp_agent_runs
   where agent = 'sourcing' and entity_type = 'requisition' and entity_id = v_req.id
     and status in ('queued', 'running')
   order by queued_at desc limit 1;
  if found then
    return jsonb_build_object('run_id', v_run, 'created', false, 'number', v_req.number);
  end if;

  select e.run_id, e.created into v_run, v_created
    from pwa_erp_private.enqueue_run(v_req.scenario_id, 'sourcing', 'manual', 'requisition', v_req.id,
           v_req.requirements_version, pwa_erp_private.requisition_snapshot(v_req.id),
           'sourcing:' || v_req.id || ':v' || v_req.requirements_version || ':m'
             || replace(gen_random_uuid()::text, '-', '')) e;
  perform pwa_erp_private.audit(v_req.scenario_id, 'sourcing.requested', 'requisition', v_req.id,
    v_req.status, v_req.status, v_req.version, v_req.version, jsonb_build_object('run_id', v_run));
  return jsonb_build_object('run_id', v_run, 'created', v_created, 'number', v_req.number);
end $$;

-- 2. Publicación: una requisición que YA estaba cancelada al pedir la búsqueda sí publica.
create or replace function public.pwa_erp_publish_sourcing_results(p_run_id uuid, p_worker text, p_results jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
  v_req public.pwa_erp_requisitions;
  c jsonb;
  l jsonb;
  e jsonb;
  ct jsonb;
  v_supplier_id uuid;
  v_candidate_id uuid;
  v_cline_id uuid;
  v_line public.pwa_erp_requisition_lines;
  v_ids uuid[] := '{}';
  v_code text;
begin
  r := pwa_erp_private.lock_owned_run(p_run_id, p_worker);
  if r.agent <> 'sourcing' then
    raise exception 'La ejecución no es de búsqueda' using errcode = '22023';
  end if;
  select * into v_req from public.pwa_erp_requisitions where id = r.entity_id for update;
  if pwa_erp_private.run_is_stale(r) then -- el snapshot incluye 'cancelled': cancelarla durante la búsqueda la descarta
    perform pwa_erp_private.supersede_run(r, 'Los requisitos cambiaron: resultados no publicados como vigentes');
    return jsonb_build_object('status', 'superseded');
  end if;

  perform pwa_erp_private.begin_trusted_write();
  for c in select * from jsonb_array_elements(coalesce(p_results -> 'candidates', '[]'::jsonb)) loop
    v_supplier_id := (c ->> 'supplier_id')::uuid;
    if v_supplier_id is null then
      if (c -> 'supplier' ->> 'origin') not in ('verified_real', 'fictional_demo') then
        raise exception 'Origen de proveedor inválido para un candidato' using errcode = '22023';
      end if;
      v_code := 'SUP-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
      insert into public.pwa_erp_suppliers
        (scenario_id, code, name, website, address, locality, partido, jurisdiction, origin, status, tax_id, evidence)
      values
        (r.scenario_id, v_code, c -> 'supplier' ->> 'name', c -> 'supplier' ->> 'website',
         c -> 'supplier' ->> 'address', c -> 'supplier' ->> 'locality', c -> 'supplier' ->> 'partido',
         coalesce(c -> 'supplier' ->> 'jurisdiction', 'unknown'), c -> 'supplier' ->> 'origin',
         'pending_verification', c -> 'supplier' ->> 'tax_id', '[]'::jsonb)
      on conflict (scenario_id, website_domain) where origin = 'verified_real' and website_domain is not null do nothing
      returning id into v_supplier_id;
      if v_supplier_id is null then -- otra búsqueda simultánea ya dio de alta esta empresa: se reutiliza
        select s.id into v_supplier_id from public.pwa_erp_suppliers s
         where s.scenario_id = r.scenario_id and s.origin = 'verified_real'
           and s.website_domain = nullif(lower(regexp_replace(c -> 'supplier' ->> 'website', '^https?://(www\.)?([^/:?#]+).*$', '\2', 'i')), '');
      end if;
    elsif not exists (select 1 from public.pwa_erp_suppliers s where s.id = v_supplier_id and s.scenario_id = r.scenario_id) then
      raise exception 'Proveedor de otro escenario o inexistente' using errcode = '23503';
    end if;

    for ct in select * from jsonb_array_elements(coalesce(c -> 'contacts', '[]'::jsonb)) loop
      insert into public.pwa_erp_supplier_contacts (scenario_id, supplier_id, full_name, role, email, phone, source, source_url)
      values (r.scenario_id, v_supplier_id, ct ->> 'full_name', ct ->> 'role', ct ->> 'email', ct ->> 'phone',
              'agent_evidence', ct ->> 'source_url')
      on conflict (supplier_id, email) do nothing;
    end loop;

    -- Candidatos pendientes previos del mismo proveedor dejan de ser vigentes.
    update public.pwa_erp_sourcing_candidates set is_current = false
     where requisition_id = v_req.id and supplier_id = v_supplier_id and is_current
       and status in ('pending_review', 'needs_information', 'rejected');
    if exists (select 1 from public.pwa_erp_sourcing_candidates
                where requisition_id = v_req.id and supplier_id = v_supplier_id and is_current) then
      continue; -- ya aprobado y vigente: no se pisa una decisión del docente
    end if;

    insert into public.pwa_erp_sourcing_candidates
      (scenario_id, requisition_id, requirements_version, agent_run_id, supplier_id, summary, criteria, origin)
    values
      (r.scenario_id, v_req.id, v_req.requirements_version, r.id, v_supplier_id, c ->> 'summary',
       coalesce(c -> 'criteria', '[]'::jsonb), 'agent')
    returning id into v_candidate_id;
    v_ids := v_ids || v_candidate_id;

    for l in select * from jsonb_array_elements(coalesce(c -> 'lines', '[]'::jsonb)) loop
      select * into v_line from public.pwa_erp_requisition_lines
       where id = (l ->> 'requisition_line_id')::uuid and requisition_id = v_req.id;
      if not found then
        raise exception 'Renglón ajeno a la requisición en resultados de búsqueda' using errcode = '23503';
      end if;
      insert into public.pwa_erp_sourcing_candidate_lines
        (scenario_id, candidate_id, requisition_line_id, line_requirements_version, technical_fit, zone_status, notes)
      values (r.scenario_id, v_candidate_id, v_line.id, v_line.requirements_version,
              l ->> 'technical_fit', l ->> 'zone_status', l ->> 'notes');
    end loop;

    for e in select * from jsonb_array_elements(coalesce(c -> 'evidence', '[]'::jsonb)) loop
      v_cline_id := null;
      if e ? 'requisition_line_id' then
        select id into v_cline_id from public.pwa_erp_sourcing_candidate_lines
         where candidate_id = v_candidate_id and requisition_line_id = (e ->> 'requisition_line_id')::uuid;
      end if;
      insert into public.pwa_erp_evidence
        (scenario_id, supplier_id, candidate_id, candidate_line_id, agent_run_id, criterion, url, title, excerpt,
         retrieved_at, verified)
      values (r.scenario_id, v_supplier_id, v_candidate_id, v_cline_id, r.id, e ->> 'criterion', e ->> 'url',
              left(e ->> 'title', 300), left(e ->> 'excerpt', 600),
              coalesce((e ->> 'retrieved_at')::timestamptz, now()), coalesce((e ->> 'verified')::boolean, false));
    end loop;
  end loop;

  update public.pwa_erp_agent_runs set status = 'waiting_review',
         result_refs = result_refs || jsonb_build_object('candidate_ids', to_jsonb(v_ids))
   where id = r.id;
  perform pwa_erp_private.run_event(r.id, 'waiting_review', 'Candidatos publicados para revisión del docente',
    jsonb_build_object('candidates', cardinality(v_ids)));
  return jsonb_build_object('status', 'waiting_review', 'candidate_ids', to_jsonb(v_ids));
end $$;

-- 3. Un borrador ya buscado se sigue pudiendo editar: guardar reemplaza sus renglones,
--    y los candidatos encontrados para los renglones viejos se van con ellos.
create or replace function pwa_erp_private.tg_draft_line_drop_candidates()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.pwa_erp_requisitions where id = old.requisition_id and status = 'draft') then
    delete from public.pwa_erp_sourcing_candidates c
     using public.pwa_erp_sourcing_candidate_lines cl
     where cl.candidate_id = c.id and cl.requisition_line_id = old.id;
  end if;
  return old;
end $$;
revoke all on function pwa_erp_private.tg_draft_line_drop_candidates() from public, anon, authenticated, service_role;
create trigger trg_pwa_erp_requisition_lines_drop_candidates before delete on public.pwa_erp_requisition_lines
  for each row execute function pwa_erp_private.tg_draft_line_drop_candidates();

-- 4. Compatibilidad parcial: el agente ya no descarta; muestra "cumple parcialmente" y decide el docente.
do $$
declare v_con text;
begin
  for v_con in select conname from pg_constraint
   where conrelid = 'public.pwa_erp_sourcing_candidate_lines'::regclass and contype = 'c'
     and pg_get_constraintdef(oid) like '%technical_fit%' and pg_get_constraintdef(oid) not like '%approval_status%'
  loop
    execute format('alter table public.pwa_erp_sourcing_candidate_lines drop constraint %I', v_con);
  end loop;
end $$;
alter table public.pwa_erp_sourcing_candidate_lines add constraint pwa_erp_sourcing_candidate_lines_technical_fit_check
  check (technical_fit in ('compliant', 'partial', 'noncompliant', 'unknown'));
