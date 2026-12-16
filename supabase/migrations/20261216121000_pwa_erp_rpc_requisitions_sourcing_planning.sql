-- =============================================================================
-- PWA ERP · 10 RPC: requisiciones, búsqueda de proveedores y planificación
-- =============================================================================

create or replace function pwa_erp_private.require_owner()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not pwa_erp_private.is_owner() then
    raise exception 'Esta decisión la toma solo el docente autenticado' using errcode = '42501';
  end if;
end $$;

-- Cantidad comprometida vigente (asignaciones activas no vencidas) de un renglón.
create or replace function pwa_erp_private.line_committed(p_line_id uuid, p_kind text default null)
returns numeric language sql stable security definer set search_path = '' as $$
  select coalesce(sum(a.quantity), 0)
    from public.pwa_erp_requisition_allocations a
   where a.requisition_line_id = p_line_id
     and (p_kind is null or a.kind = p_kind)
     and pwa_erp_private.allocation_counts(a)
$$;

-- Estado de requisición derivado de lo adjudicado (no retrocede desde closed/cancelled).
create or replace function pwa_erp_private.refresh_requisition_status(p_requisition_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_status text;
  v_total integer;
  v_full integer;
  v_any integer;
  v_new text;
begin
  select status into v_status from public.pwa_erp_requisitions where id = p_requisition_id for update;
  if v_status in ('draft', 'closed', 'cancelled') then
    return;
  end if;
  select count(*),
         count(*) filter (where pwa_erp_private.line_committed(l.id, 'po_line') >= l.quantity),
         count(*) filter (where pwa_erp_private.line_committed(l.id, 'po_line') > 0)
    into v_total, v_full, v_any
    from public.pwa_erp_requisition_lines l
   where l.requisition_id = p_requisition_id and l.status = 'active';
  v_new := case
    when v_total > 0 and v_full = v_total then 'ordered'
    when v_any > 0 then 'partially_ordered'
    when v_status in ('ordered', 'partially_ordered') then 'ready_for_rfq'
    else v_status end;
  if v_new <> v_status then
    perform pwa_erp_private.begin_trusted_write();
    update public.pwa_erp_requisitions set status = v_new where id = p_requisition_id;
  end if;
end $$;

-- Snapshot de requisitos (solo campos materiales; no incluye updated_at ni estado operativo).
create or replace function pwa_erp_private.requisition_snapshot(p_requisition_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'requisition_id', r.id,
    'requirements_version', r.requirements_version,
    'cancelled', r.status = 'cancelled',
    'destination', r.destination,
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', l.id, 'line_no', l.line_no, 'requirements_version', l.requirements_version,
               'catalog_item_id', l.catalog_item_id, 'description', l.description,
               'quantity', l.quantity, 'unit', l.unit, 'required_date', l.required_date,
               'delivery_place', l.delivery_place, 'specs', l.specs, 'status', l.status)
             order by l.line_no)
        from public.pwa_erp_requisition_lines l where l.requisition_id = r.id), '[]'::jsonb))
  from public.pwa_erp_requisitions r where r.id = p_requisition_id
$$;

-- -----------------------------------------------------------------------------
-- submit_requisition: cierra la edición y crea EXACTAMENTE una ejecución de
-- búsqueda con su evento de despacho. Doble clic con la misma clave devuelve lo mismo.
-- -----------------------------------------------------------------------------
create or replace function public.pwa_erp_submit_requisition(
  p_requisition_id uuid, p_expected_version integer, p_idempotency_key text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_req public.pwa_erp_requisitions;
  v_bad integer;
  v_valid integer;
  v_run_id uuid;
  v_created boolean;
  v_key text;
begin
  if p_idempotency_key is null or length(p_idempotency_key) < 8 then
    raise exception 'Se requiere una idempotency key (>= 8 caracteres)' using errcode = '22023';
  end if;
  select * into v_req from public.pwa_erp_requisitions where id = p_requisition_id for update;
  if not found then
    raise exception 'Requisición inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_req.scenario_id, true);

  if v_req.status <> 'draft' then
    if v_req.submit_idempotency_key = p_idempotency_key then
      select id into v_run_id from public.pwa_erp_agent_runs
       where scenario_id = v_req.scenario_id
         and idempotency_key = 'sourcing:' || v_req.id || ':v' || v_req.requirements_version;
      return jsonb_build_object('requisition_id', v_req.id, 'number', v_req.number, 'status', v_req.status,
                                'run_id', v_run_id, 'replayed', true);
    end if;
    raise exception 'La requisición % ya fue enviada', v_req.number using errcode = 'P0001';
  end if;
  if v_req.version <> p_expected_version then
    raise exception 'Conflicto de versión: esperada %, actual %', p_expected_version, v_req.version using errcode = '40001';
  end if;

  select count(*) filter (where l.status = 'active'
                            and length(btrim(l.description)) >= 15
                            and l.required_date is not null),
         count(*) filter (where l.status = 'active'
                            and (length(btrim(l.description)) < 15 or l.required_date is null))
    into v_valid, v_bad
    from public.pwa_erp_requisition_lines l where l.requisition_id = v_req.id;
  if v_valid = 0 then
    raise exception 'La requisición necesita al menos un renglón con descripción técnica suficiente (>= 15 caracteres), cantidad, unidad y fecha requerida'
      using errcode = '23514';
  end if;
  if v_bad > 0 then
    raise exception 'Hay % renglón(es) sin descripción técnica suficiente o sin fecha requerida', v_bad using errcode = '23514';
  end if;

  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_requisitions
     set status = 'submitted', submitted_at = now(),
         submitted_business_at = pwa_erp_private.business_now_of(scenario_id),
         submit_idempotency_key = p_idempotency_key
   where id = v_req.id
  returning * into v_req;

  v_key := 'sourcing:' || v_req.id || ':v' || v_req.requirements_version;
  select e.run_id, e.created into v_run_id, v_created
    from pwa_erp_private.enqueue_run(v_req.scenario_id, 'sourcing', 'automatic', 'requisition', v_req.id,
           v_req.requirements_version, pwa_erp_private.requisition_snapshot(v_req.id), v_key) e;

  perform pwa_erp_private.audit(v_req.scenario_id, 'requisition.submitted', 'requisition', v_req.id,
    'draft', 'submitted', v_req.version - 1, v_req.version, jsonb_build_object('run_id', v_run_id));
  return jsonb_build_object('requisition_id', v_req.id, 'number', v_req.number, 'status', v_req.status,
                            'run_id', v_run_id, 'replayed', false);
end $$;

-- -----------------------------------------------------------------------------
-- Revisión material de un renglón ya enviado: nueva versión de requisitos,
-- invalida aprobaciones de ese renglón y reencola la búsqueda.
-- -----------------------------------------------------------------------------
create or replace function public.pwa_erp_revise_requisition_line(
  p_line_id uuid, p_expected_version integer, p_changes jsonb, p_reason text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_line public.pwa_erp_requisition_lines;
  v_new public.pwa_erp_requisition_lines;
  v_req public.pwa_erp_requisitions;
  v_key text;
  v_allowed text[] := array['description', 'quantity', 'unit', 'required_date', 'delivery_place', 'specs',
                            'catalog_item_id', 'status'];
  v_run record;
  v_new_run uuid;
  v_invalidated integer := 0;
begin
  if p_reason is null or length(btrim(p_reason)) < 5 then
    raise exception 'Indicar el motivo del cambio' using errcode = '22023';
  end if;
  select * into v_line from public.pwa_erp_requisition_lines where id = p_line_id;
  if not found then
    raise exception 'Renglón inexistente' using errcode = 'P0002';
  end if;
  select * into v_req from public.pwa_erp_requisitions where id = v_line.requisition_id for update;
  perform pwa_erp_private.assert_scenario(v_req.scenario_id, true);
  select * into v_line from public.pwa_erp_requisition_lines where id = p_line_id for update;
  if v_line.version <> p_expected_version then
    raise exception 'Conflicto de versión del renglón' using errcode = '40001';
  end if;
  if v_req.status not in ('submitted', 'in_sourcing', 'ready_for_rfq') then
    raise exception 'La requisición está en estado %: no admite revisión de requisitos', v_req.status using errcode = 'P0001';
  end if;
  for v_key in select jsonb_object_keys(p_changes) loop
    if not v_key = any (v_allowed) then
      raise exception 'Campo no revisable: %', v_key using errcode = '22023';
    end if;
  end loop;
  if exists (select 1 from public.pwa_erp_requisition_allocations a
              where a.requisition_line_id = p_line_id and a.kind in ('rfq_line', 'po_line')
                and pwa_erp_private.allocation_counts(a)) then
    raise exception 'El renglón ya está en un RFQ u OC activo: cancelarlo antes de cambiar requisitos' using errcode = 'P0001';
  end if;

  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_requisition_lines l set
    description     = coalesce(p_changes ->> 'description', l.description),
    quantity        = coalesce((p_changes ->> 'quantity')::numeric, l.quantity),
    unit            = coalesce(p_changes ->> 'unit', l.unit),
    required_date   = case when p_changes ? 'required_date' then (p_changes ->> 'required_date')::date else l.required_date end,
    delivery_place  = case when p_changes ? 'delivery_place' then p_changes ->> 'delivery_place' else l.delivery_place end,
    specs           = coalesce(p_changes -> 'specs', l.specs),
    catalog_item_id = case when p_changes ? 'catalog_item_id' then (p_changes ->> 'catalog_item_id')::uuid else l.catalog_item_id end,
    status          = coalesce(p_changes ->> 'status', l.status)
  where l.id = p_line_id
  returning * into v_new;

  if v_new.requirements_version = v_line.requirements_version then
    return jsonb_build_object('line_id', p_line_id, 'material_change', false);
  end if;

  -- Liberar reservas de plan sobre este renglón (el plan se basó en requisitos viejos).
  update public.pwa_erp_requisition_allocations
     set status = 'released', release_reason = 'Cambio material de requisitos'
   where requisition_line_id = p_line_id and kind = 'plan_group' and status = 'active';

  update public.pwa_erp_sourcing_candidate_lines
     set approval_status = 'invalidated', invalidated_at = now(),
         invalidation_reason = 'Cambio material de requisitos: ' || p_reason
   where requisition_line_id = p_line_id and approval_status in ('approved', 'pending');
  get diagnostics v_invalidated = row_count;

  update public.pwa_erp_requisitions
     set requirements_version = requirements_version + 1,
         status = case when status = 'ready_for_rfq' then 'in_sourcing' else status end
   where id = v_req.id
  returning * into v_req;

  for v_run in select * from public.pwa_erp_agent_runs
                where entity_type = 'requisition' and entity_id = v_req.id and agent = 'sourcing'
                  and status in ('queued', 'running', 'waiting_review')
                for update loop
    update public.pwa_erp_agent_runs set status = 'superseded' where id = v_run.id;
    perform pwa_erp_private.run_event(v_run.id, 'superseded', 'Cambio material de requisitos');
  end loop;
  update public.pwa_erp_sourcing_candidates set is_current = false
   where requisition_id = v_req.id and status in ('pending_review', 'needs_information');

  select e.run_id into v_new_run
    from pwa_erp_private.enqueue_run(v_req.scenario_id, 'sourcing', 'automatic', 'requisition', v_req.id,
           v_req.requirements_version, pwa_erp_private.requisition_snapshot(v_req.id),
           'sourcing:' || v_req.id || ':v' || v_req.requirements_version) e;

  perform pwa_erp_private.audit(v_req.scenario_id, 'requisition_line.revised', 'requisition_line', p_line_id,
    null, null, v_line.version, v_new.version,
    jsonb_build_object('reason', p_reason, 'changes', p_changes,
                       'requirements_version', v_new.requirements_version,
                       'approvals_invalidated', v_invalidated, 'new_run_id', v_new_run));
  return jsonb_build_object('line_id', p_line_id, 'material_change', true,
                            'requirements_version', v_new.requirements_version,
                            'approvals_invalidated', v_invalidated, 'run_id', v_new_run);
end $$;

create or replace function public.pwa_erp_cancel_requisition(p_requisition_id uuid, p_expected_version integer, p_reason text)
returns public.pwa_erp_requisitions
language plpgsql security definer set search_path = '' as $$
declare
  v_req public.pwa_erp_requisitions;
begin
  select * into v_req from public.pwa_erp_requisitions where id = p_requisition_id for update;
  if not found then
    raise exception 'Requisición inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_req.scenario_id, true);
  perform pwa_erp_private.require_owner();
  if v_req.version <> p_expected_version then
    raise exception 'Conflicto de versión' using errcode = '40001';
  end if;
  if exists (select 1 from public.pwa_erp_requisition_allocations a
               join public.pwa_erp_requisition_lines l on l.id = a.requisition_line_id
              where l.requisition_id = p_requisition_id and a.kind in ('rfq_line', 'po_line')
                and pwa_erp_private.allocation_counts(a)) then
    raise exception 'Tiene cantidades en RFQ u OC activos' using errcode = 'P0001';
  end if;
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_requisition_allocations a
     set status = 'released', release_reason = 'Requisición cancelada'
    from public.pwa_erp_requisition_lines l
   where l.id = a.requisition_line_id and l.requisition_id = p_requisition_id and a.status = 'active';
  update public.pwa_erp_requisitions set status = 'cancelled' where id = p_requisition_id returning * into v_req;
  update public.pwa_erp_agent_runs set status = 'cancelled'
   where entity_type = 'requisition' and entity_id = p_requisition_id and status in ('queued', 'waiting_review');
  perform pwa_erp_private.audit(v_req.scenario_id, 'requisition.cancelled', 'requisition', v_req.id,
    null, 'cancelled', v_req.version - 1, v_req.version, jsonb_build_object('reason', p_reason));
  return v_req;
end $$;

-- -----------------------------------------------------------------------------
-- Publicación atómica de resultados de búsqueda (trabajador). Si el snapshot de
-- la requisición cambió, la ejecución queda superseded y nada se publica.
-- p_results: { "candidates": [ {
--     "supplier_id": uuid | null,
--     "supplier": {name, website, address, locality, partido, jurisdiction, origin, tax_id},
--     "contacts": [{full_name, role, email, phone, source_url}],
--     "summary": text, "criteria": [{criterion, assessment, note}],
--     "lines": [{requisition_line_id, technical_fit, zone_status, notes}],
--     "evidence": [{criterion, url, title, excerpt, retrieved_at, verified, requisition_line_id?}] } ] }
-- -----------------------------------------------------------------------------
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
  if pwa_erp_private.run_is_stale(r) or v_req.status = 'cancelled' then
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
      returning id into v_supplier_id;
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

-- Zona verificable: proveedor ficticio de demo, o jurisdicción admitida con
-- evidencia verificada de criterio 'zone'.
create or replace function pwa_erp_private.supplier_zone_verified(p_supplier_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.pwa_erp_settings st where st.id and s.jurisdiction = any (st.allowed_jurisdictions))
     and (s.origin = 'fictional_demo'
          or exists (select 1 from public.pwa_erp_evidence ev
                      where ev.supplier_id = s.id and ev.criterion = 'zone' and ev.verified))
    from public.pwa_erp_suppliers s where s.id = p_supplier_id
$$;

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
    if v_cl.zone_status <> 'verified' or not pwa_erp_private.supplier_zone_verified(v_supplier.id) then
      raise exception 'Renglón %: zona CABA/GBA no verificada con evidencia', v_line.line_no using errcode = 'P0001';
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
           evidence = (select coalesce(jsonb_agg(jsonb_build_object('url', ev.url, 'criterion', ev.criterion,
                         'retrieved_at', ev.retrieved_at, 'verified', ev.verified)), '[]'::jsonb)
                         from public.pwa_erp_evidence ev where ev.supplier_id = v_supplier.id and ev.verified)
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

create or replace function public.pwa_erp_review_sourcing_candidate(
  p_candidate_id uuid, p_expected_version integer, p_decision text, p_note text)
returns public.pwa_erp_sourcing_candidates
language plpgsql security definer set search_path = '' as $$
declare
  v_c public.pwa_erp_sourcing_candidates;
  v_old text;
begin
  perform pwa_erp_private.require_owner();
  if p_decision not in ('rejected', 'needs_information') then
    raise exception 'Decisión inválida' using errcode = '22023';
  end if;
  select * into v_c from public.pwa_erp_sourcing_candidates where id = p_candidate_id for update;
  if not found then
    raise exception 'Candidato inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_c.scenario_id, true);
  if v_c.version <> p_expected_version then
    raise exception 'Conflicto de versión del candidato' using errcode = '40001';
  end if;
  if v_c.status = 'approved' then
    raise exception 'Un candidato aprobado no se rechaza aquí; revisar los requisitos' using errcode = 'P0001';
  end if;
  v_old := v_c.status;
  update public.pwa_erp_sourcing_candidates
     set status = p_decision, reviewed_by = auth.uid(), reviewed_at = now(), review_note = p_note
   where id = p_candidate_id returning * into v_c;
  update public.pwa_erp_sourcing_candidate_lines set approval_status = 'rejected'
   where candidate_id = p_candidate_id and approval_status = 'pending' and p_decision = 'rejected';
  perform pwa_erp_private.audit(v_c.scenario_id, 'sourcing.' || p_decision, 'sourcing_candidate', v_c.id,
    v_old, p_decision, v_c.version - 1, v_c.version, jsonb_build_object('note', p_note));
  return v_c;
end $$;

-- -----------------------------------------------------------------------------
-- Planificación
-- -----------------------------------------------------------------------------
create or replace function pwa_erp_private.planning_snapshot(p_scenario_id uuid, p_filters jsonb)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'filters', coalesce(p_filters, '{}'::jsonb),
    'lines', coalesce(jsonb_agg(x.j order by x.required_date nulls last, x.number, x.line_no), '[]'::jsonb))
  from (
    select r.number, l.line_no, l.required_date,
           jsonb_build_object('requisition_line_id', l.id, 'requisition_id', r.id, 'number', r.number,
             'line_no', l.line_no, 'requirements_version', l.requirements_version,
             'catalog_item_id', l.catalog_item_id, 'description', l.description, 'unit', l.unit,
             'specs', l.specs, 'required_date', l.required_date, 'requester_id', r.requester_id,
             'area_id', r.area_id, 'available', l.quantity - pwa_erp_private.line_committed(l.id)) as j
      from public.pwa_erp_requisition_lines l
      join public.pwa_erp_requisitions r on r.id = l.requisition_id
     where r.scenario_id = p_scenario_id
       and r.status in ('submitted', 'in_sourcing', 'ready_for_rfq', 'partially_ordered')
       and l.status = 'active'
       and l.quantity - pwa_erp_private.line_committed(l.id) > 0
       and (not (p_filters ? 'requester_ids')
            or r.requester_id::text in (select jsonb_array_elements_text(p_filters -> 'requester_ids')))
       and (not (p_filters ? 'area_ids')
            or r.area_id::text in (select jsonb_array_elements_text(p_filters -> 'area_ids')))
       and (not (p_filters ? 'required_from') or l.required_date >= (p_filters ->> 'required_from')::date)
       and (not (p_filters ? 'required_to') or l.required_date <= (p_filters ->> 'required_to')::date)
  ) x
$$;

create or replace function public.pwa_erp_request_purchase_plan(
  p_scenario_id uuid, p_filters jsonb, p_idempotency_key text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  k text;
  v_snapshot jsonb;
  v_run uuid;
  v_created boolean;
begin
  perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  perform pwa_erp_private.require_owner();
  for k in select jsonb_object_keys(coalesce(p_filters, '{}'::jsonb)) loop
    if k not in ('requester_ids', 'area_ids', 'required_from', 'required_to') then
      raise exception 'Filtro no admitido: %', k using errcode = '22023';
    end if;
  end loop;
  v_snapshot := pwa_erp_private.planning_snapshot(p_scenario_id, coalesce(p_filters, '{}'::jsonb));
  if jsonb_array_length(v_snapshot -> 'lines') = 0 then
    raise exception 'No hay necesidades con cantidad disponible para esos filtros' using errcode = 'P0001';
  end if;
  select e.run_id, e.created into v_run, v_created
    from pwa_erp_private.enqueue_run(p_scenario_id, 'purchase_planning', 'manual', 'planning_request', null, null,
           v_snapshot, 'plan:' || p_idempotency_key) e;
  return jsonb_build_object('run_id', v_run, 'created', v_created, 'lines', jsonb_array_length(v_snapshot -> 'lines'));
end $$;

-- p_plan: {rationale, groups: [{title, grouping_reason, category_id?, unit, lines: [{requisition_line_id, quantity}]}]}
create or replace function public.pwa_erp_publish_purchase_plan(p_run_id uuid, p_worker text, p_plan jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
  v_plan_id uuid;
  v_group_id uuid;
  g jsonb;
  l jsonb;
  n integer := 0;
  v_avail numeric;
  v_unit text;
begin
  r := pwa_erp_private.lock_owned_run(p_run_id, p_worker);
  if r.agent <> 'purchase_planning' then
    raise exception 'La ejecución no es de planificación' using errcode = '22023';
  end if;
  if pwa_erp_private.run_is_stale(r) then
    perform pwa_erp_private.supersede_run(r, 'Las necesidades cambiaron durante la planificación');
    return jsonb_build_object('status', 'superseded');
  end if;
  insert into public.pwa_erp_purchase_plans (scenario_id, number, filters, data_cutoff_at, business_now, rationale, agent_run_id)
  values (r.scenario_id, pwa_erp_private.next_doc_number(r.scenario_id, 'PLAN'), r.input_snapshot -> 'filters',
          r.queued_at, r.business_now, p_plan ->> 'rationale', r.id)
  returning id into v_plan_id;

  for g in select * from jsonb_array_elements(coalesce(p_plan -> 'groups', '[]'::jsonb)) loop
    n := n + 1;
    insert into public.pwa_erp_plan_groups (scenario_id, plan_id, group_no, title, grouping_reason, category_id, unit)
    values (r.scenario_id, v_plan_id, n, g ->> 'title', g ->> 'grouping_reason', (g ->> 'category_id')::uuid, g ->> 'unit')
    returning id into v_group_id;
    for l in select * from jsonb_array_elements(coalesce(g -> 'lines', '[]'::jsonb)) loop
      select (x ->> 'available')::numeric, x ->> 'unit' into v_avail, v_unit
        from jsonb_array_elements(r.input_snapshot -> 'lines') x
       where x ->> 'requisition_line_id' = l ->> 'requisition_line_id';
      if v_avail is null then
        raise exception 'Renglón fuera del corte de datos del plan' using errcode = '23514';
      end if;
      if v_unit <> g ->> 'unit' then
        raise exception 'Unidad incompatible dentro de un grupo' using errcode = '23514';
      end if;
      if (l ->> 'quantity')::numeric > v_avail then
        raise exception 'El grupo propone más cantidad que la disponible' using errcode = '23514';
      end if;
      insert into public.pwa_erp_plan_group_lines (scenario_id, group_id, requisition_line_id, quantity)
      values (r.scenario_id, v_group_id, (l ->> 'requisition_line_id')::uuid, (l ->> 'quantity')::numeric);
    end loop;
  end loop;
  -- Un mismo renglón repartido entre grupos no puede exceder su disponible.
  if exists (select 1 from public.pwa_erp_plan_group_lines gl
               join public.pwa_erp_plan_groups pg on pg.id = gl.group_id and pg.plan_id = v_plan_id
              group by gl.requisition_line_id
             having sum(gl.quantity) > (select (x ->> 'available')::numeric
                                          from jsonb_array_elements(r.input_snapshot -> 'lines') x
                                         where (x ->> 'requisition_line_id')::uuid = gl.requisition_line_id)) then
    raise exception 'La suma entre grupos excede el disponible de un renglón' using errcode = '23514';
  end if;

  update public.pwa_erp_agent_runs set status = 'waiting_review',
         result_refs = result_refs || jsonb_build_object('purchase_plan_id', v_plan_id)
   where id = r.id;
  perform pwa_erp_private.run_event(r.id, 'waiting_review', 'Plan propuesto', jsonb_build_object('groups', n));
  return jsonb_build_object('status', 'waiting_review', 'purchase_plan_id', v_plan_id);
end $$;

-- Aprobación: reserva cantidades (asignaciones plan_group con vencimiento) de
-- forma transaccional; el trigger de asignaciones bloquea cada renglón y
-- rechaza si se excede el disponible.
create or replace function public.pwa_erp_approve_purchase_plan(p_plan_id uuid, p_expected_version integer, p_note text default null)
returns public.pwa_erp_purchase_plans
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.pwa_erp_purchase_plans;
  v_exp timestamptz;
begin
  perform pwa_erp_private.require_owner();
  select * into v_plan from public.pwa_erp_purchase_plans where id = p_plan_id for update;
  if not found then
    raise exception 'Plan inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_plan.scenario_id, true);
  if v_plan.version <> p_expected_version then
    raise exception 'Conflicto de versión del plan' using errcode = '40001';
  end if;
  if v_plan.status <> 'proposed' then
    raise exception 'El plan está %', v_plan.status using errcode = 'P0001';
  end if;
  v_exp := now() + make_interval(days => (select plan_reservation_days from public.pwa_erp_settings where id));
  perform pwa_erp_private.begin_trusted_write();
  insert into public.pwa_erp_requisition_allocations
    (scenario_id, requisition_line_id, kind, plan_group_line_id, quantity, expires_at)
  select gl.scenario_id, gl.requisition_line_id, 'plan_group', gl.id, gl.quantity, v_exp
    from public.pwa_erp_plan_group_lines gl
    join public.pwa_erp_plan_groups g on g.id = gl.group_id
   where g.plan_id = p_plan_id
   order by gl.requisition_line_id;  -- orden estable de bloqueo
  update public.pwa_erp_purchase_plans
     set status = 'approved', decided_by = auth.uid(), decided_at = now(), decision_note = p_note,
         reservation_expires_at = v_exp
   where id = p_plan_id returning * into v_plan;
  update public.pwa_erp_agent_runs set status = 'succeeded' where id = v_plan.agent_run_id and status = 'waiting_review';
  perform pwa_erp_private.audit(v_plan.scenario_id, 'purchase_plan.approved', 'purchase_plan', v_plan.id,
    'proposed', 'approved', v_plan.version - 1, v_plan.version,
    jsonb_build_object('reservation_expires_at', v_exp, 'note', p_note));
  return v_plan;
end $$;

create or replace function public.pwa_erp_reject_purchase_plan(p_plan_id uuid, p_expected_version integer, p_note text)
returns public.pwa_erp_purchase_plans
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.pwa_erp_purchase_plans;
  v_old text;
begin
  perform pwa_erp_private.require_owner();
  select * into v_plan from public.pwa_erp_purchase_plans where id = p_plan_id for update;
  if not found then
    raise exception 'Plan inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_plan.scenario_id, true);
  if v_plan.version <> p_expected_version then
    raise exception 'Conflicto de versión del plan' using errcode = '40001';
  end if;
  if v_plan.status not in ('proposed', 'approved') then
    raise exception 'El plan está %', v_plan.status using errcode = 'P0001';
  end if;
  v_old := v_plan.status;
  perform pwa_erp_private.begin_trusted_write();
  -- Si ya estaba aprobado, se liberan las reservas no convertidas en RFQ.
  update public.pwa_erp_requisition_allocations a set status = 'released', release_reason = 'Plan rechazado'
    from public.pwa_erp_plan_group_lines gl join public.pwa_erp_plan_groups g on g.id = gl.group_id
   where a.plan_group_line_id = gl.id and g.plan_id = p_plan_id and a.status = 'active';
  update public.pwa_erp_purchase_plans
     set status = case when v_old = 'proposed' then 'rejected' else 'superseded' end,
         decided_by = auth.uid(), decided_at = now(), decision_note = p_note
   where id = p_plan_id returning * into v_plan;
  update public.pwa_erp_agent_runs set status = 'succeeded' where id = v_plan.agent_run_id and status = 'waiting_review';
  perform pwa_erp_private.audit(v_plan.scenario_id, 'purchase_plan.' || v_plan.status, 'purchase_plan', v_plan.id,
    v_old, v_plan.status, v_plan.version - 1, v_plan.version, jsonb_build_object('note', p_note));
  return v_plan;
end $$;

create or replace function public.pwa_erp_release_expired_reservations(p_scenario_id uuid)
returns integer
language plpgsql security definer set search_path = '' as $$
declare
  n integer;
begin
  perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_requisition_allocations
     set status = 'released', release_reason = 'Reserva de plan vencida'
   where scenario_id = p_scenario_id and kind = 'plan_group' and status = 'active' and expires_at <= now();
  get diagnostics n = row_count;
  return n;
end $$;
