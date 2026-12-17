-- =============================================================================
-- Búsqueda de proveedores más simple (Agente 1)
-- - La zona sin verificar ya no bloquea la aprobación: el docente decide con la
--   información visible. Solo se bloquea lo que está fuera de zona o no cumple.
-- - Más candidatos por búsqueda (hasta 20) y presupuestos por defecto más amplios.
-- =============================================================================

-- 1. Aprobación: zona 'verified' o 'unverified'; nunca 'out_of_scope'.
do $$
declare v_con text;
begin
  select conname into v_con from pg_constraint
   where conrelid = 'public.pwa_erp_sourcing_candidate_lines'::regclass and contype = 'c'
     and pg_get_constraintdef(oid) like '%approval_status%approved_by%';
  if v_con is not null then
    execute format('alter table public.pwa_erp_sourcing_candidate_lines drop constraint %I', v_con);
  end if;
end $$;
alter table public.pwa_erp_sourcing_candidate_lines add constraint pwa_erp_sourcing_candidate_lines_approval_chk
  check (approval_status <> 'approved'
         or (approved_by is not null and approved_at is not null and approved_requirements_version is not null
             and technical_fit <> 'noncompliant' and zone_status <> 'out_of_scope'));

create or replace function public.pwa_erp_approve_sourcing(
  p_candidate_id uuid, p_expected_version integer, p_requisition_line_ids uuid[], p_note text default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_c public.pwa_erp_sourcing_candidates;
  v_req public.pwa_erp_requisitions;
  v_cl public.pwa_erp_sourcing_candidate_lines;
  v_line public.pwa_erp_requisition_lines;
  v_supplier public.pwa_erp_suppliers;
  v_id uuid;
  v_pending integer;
begin
  perform pwa_erp_private.require_owner();
  if p_requisition_line_ids is null or cardinality(p_requisition_line_ids) = 0 then
    raise exception 'Indicar los renglones aprobados' using errcode = '22023';
  end if;
  select * into v_c from public.pwa_erp_sourcing_candidates where id = p_candidate_id;
  if not found then
    raise exception 'Candidato inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_c.scenario_id, true);
  select * into v_req from public.pwa_erp_requisitions where id = v_c.requisition_id for update;
  select * into v_c from public.pwa_erp_sourcing_candidates where id = p_candidate_id for update;
  if v_c.version <> p_expected_version then
    raise exception 'Conflicto de versión del candidato' using errcode = '40001';
  end if;
  if not v_c.is_current or v_c.status = 'rejected' then
    raise exception 'El candidato no está vigente o fue rechazado' using errcode = 'P0001';
  end if;
  if v_req.status not in ('submitted', 'in_sourcing', 'ready_for_rfq', 'partially_ordered') then
    raise exception 'La requisición está en estado %', v_req.status using errcode = 'P0001';
  end if;
  select * into v_supplier from public.pwa_erp_suppliers where id = v_c.supplier_id;
  if v_supplier.origin = 'historical_code_only' or v_supplier.status = 'inactive' then
    raise exception 'El proveedor no es elegible (origen %, estado %)', v_supplier.origin, v_supplier.status using errcode = 'P0001';
  end if;

  foreach v_id in array p_requisition_line_ids loop
    select * into v_cl from public.pwa_erp_sourcing_candidate_lines
     where candidate_id = v_c.id and requisition_line_id = v_id for update;
    if not found then
      raise exception 'El candidato no propuso cubrir el renglón %', v_id using errcode = 'P0001';
    end if;
    select * into v_line from public.pwa_erp_requisition_lines where id = v_id;
    if v_line.status <> 'active' then
      raise exception 'El renglón % está cancelado', v_line.line_no using errcode = 'P0001';
    end if;
    if v_cl.line_requirements_version <> v_line.requirements_version or v_cl.approval_status = 'invalidated' then
      raise exception 'Los requisitos del renglón % cambiaron desde la búsqueda: requiere nueva búsqueda', v_line.line_no
        using errcode = '40001';
    end if;
    if v_cl.technical_fit = 'noncompliant' then
      raise exception 'Renglón %: el candidato no cumple técnicamente', v_line.line_no using errcode = 'P0001';
    end if;
    -- La zona sin verificar no bloquea: decide el docente. Solo se rechaza lo que está fuera de zona.
    if v_cl.zone_status = 'out_of_scope' or v_supplier.jurisdiction = 'other' then
      raise exception 'Renglón %: el proveedor está fuera de la zona de búsqueda', v_line.line_no using errcode = 'P0001';
    end if;
    update public.pwa_erp_sourcing_candidate_lines
       set approval_status = 'approved', approved_by = auth.uid(), approved_at = now(),
           approved_requirements_version = v_line.requirements_version
     where id = v_cl.id;
  end loop;

  update public.pwa_erp_sourcing_candidates
     set status = 'approved', reviewed_by = auth.uid(), reviewed_at = now(), review_note = p_note
   where id = v_c.id returning * into v_c;
  if v_supplier.origin = 'verified_real' and v_supplier.status = 'pending_verification' then
    update public.pwa_erp_suppliers set status = 'active',
           evidence = coalesce(
                        (select jsonb_agg(jsonb_build_object('url', ev.url, 'criterion', ev.criterion,
                                 'retrieved_at', ev.retrieved_at, 'verified', ev.verified))
                           from public.pwa_erp_evidence ev where ev.supplier_id = v_supplier.id),
                        jsonb_build_array(jsonb_build_object('url', v_supplier.website, 'criterion', 'existence',
                                 'retrieved_at', now(), 'verified', false, 'approved_by_owner', true)))
     where id = v_supplier.id;
  end if;

  -- ¿Todos los renglones activos tienen al menos un proveedor aprobado vigente?
  select count(*) into v_pending
    from public.pwa_erp_requisition_lines l
   where l.requisition_id = v_req.id and l.status = 'active'
     and not exists (select 1 from public.pwa_erp_sourcing_candidate_lines cl
                       join public.pwa_erp_sourcing_candidates c on c.id = cl.candidate_id and c.is_current
                      where cl.requisition_line_id = l.id and cl.approval_status = 'approved'
                        and cl.approved_requirements_version = l.requirements_version);
  if v_pending = 0 and v_req.status in ('submitted', 'in_sourcing') then
    perform pwa_erp_private.begin_trusted_write();
    update public.pwa_erp_requisitions set status = 'ready_for_rfq' where id = v_req.id returning * into v_req;
  end if;
  update public.pwa_erp_agent_runs set status = 'succeeded'
   where entity_type = 'requisition' and entity_id = v_req.id and agent = 'sourcing' and status = 'waiting_review'
     and input_hash = pwa_erp_private.sha256_hex(pwa_erp_private.requisition_snapshot(v_req.id));

  perform pwa_erp_private.audit(v_c.scenario_id, 'sourcing.approved', 'sourcing_candidate', v_c.id,
    'pending_review', 'approved', v_c.version - 1, v_c.version,
    jsonb_build_object('requisition_line_ids', to_jsonb(p_requisition_line_ids),
                       'requirements_version', v_req.requirements_version, 'note', p_note));
  return jsonb_build_object('candidate_id', v_c.id, 'requisition_status', v_req.status, 'lines_without_supplier', v_pending);
end $$;

-- 2. Límites de búsqueda.
alter table public.pwa_erp_settings drop constraint if exists pwa_erp_settings_sourcing_max_candidates_check;
alter table public.pwa_erp_settings
  add constraint pwa_erp_settings_sourcing_max_candidates_check check (sourcing_max_candidates between 1 and 20),
  alter column sourcing_max_candidates set default 10,
  alter column sourcing_max_searches set default 15,
  alter column sourcing_max_fetches set default 25;

-- Solo se suben los valores que seguían en los defaults viejos (5 / 8 / 10).
update public.pwa_erp_settings set sourcing_max_candidates = 10 where sourcing_max_candidates = 5;
update public.pwa_erp_settings set sourcing_max_searches = 15 where sourcing_max_searches = 8;
update public.pwa_erp_settings set sourcing_max_fetches = 25 where sourcing_max_fetches = 10;
