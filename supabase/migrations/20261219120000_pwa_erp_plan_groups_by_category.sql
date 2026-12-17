-- =============================================================================
-- PWA ERP · Agente 3: agrupación por RUBRO (no solo artículos idénticos)
-- Antes: un grupo de plan juntaba solo el mismo artículo (misma unidad) y el RFQ del
-- grupo exigía un proveedor aprobado para CADA necesidad. Un grupo que mezclaba una
-- requisición ya aprobada en el Agente 1 con otra todavía en revisión no se podía cotizar.
-- Ahora:
--   - Un grupo puede reunir artículos distintos del mismo rubro de compra (unidad opcional).
--   - El RFQ del grupo no exige aprobación por necesidad. Se invita, con origen
--     'plan_group', a los proveedores aprobados para al menos una necesidad del grupo,
--     por el grupo completo. Sin ninguno, el RFQ queda en borrador sin invitados y se
--     suman después con "Sumar proveedores aprobados" (sync_rfq_invitations).
-- =============================================================================

alter table public.pwa_erp_plan_groups alter column unit drop not null;

alter table public.pwa_erp_rfq_invitations drop constraint pwa_erp_rfq_invitations_selection_origin_check;
alter table public.pwa_erp_rfq_invitations add constraint pwa_erp_rfq_invitations_selection_origin_check
  check (selection_origin in ('sourcing_approval', 'plan_group', 'manual', 'import', 'seed'));

-- p_plan: {rationale, groups: [{title, grouping_reason, category_id?, unit?, lines: [{requisition_line_id, quantity}]}]}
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
    values (r.scenario_id, v_plan_id, n, g ->> 'title', g ->> 'grouping_reason', (g ->> 'category_id')::uuid, nullif(g ->> 'unit', ''))
    returning id into v_group_id;
    for l in select * from jsonb_array_elements(coalesce(g -> 'lines', '[]'::jsonb)) loop
      select (x ->> 'available')::numeric into v_avail
        from jsonb_array_elements(r.input_snapshot -> 'lines') x
       where x ->> 'requisition_line_id' = l ->> 'requisition_line_id';
      if v_avail is null then
        raise exception 'Renglón fuera del corte de datos del plan' using errcode = '23514';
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

create or replace function pwa_erp_private.create_rfq_core(
  p_scenario_id uuid, p_payload jsonb, p_idempotency_key text, p_origin text, p_check_sourcing boolean)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_rfq_id uuid;
  v_line_id uuid;
  v_inv_id uuid;
  ln jsonb;
  src jsonb;
  inv jsonb;
  v_no integer := 0;
  v_qty numeric;
  v_first public.pwa_erp_requisition_lines;
  v_src_line public.pwa_erp_requisition_lines;
  v_parent public.pwa_erp_requisition_allocations;
  v_plan_group public.pwa_erp_plan_groups;
  v_plan_status text;
  v_supplier public.pwa_erp_suppliers;
  v_contact public.pwa_erp_supplier_contacts;
  v_line_no integer;
  v_rl public.pwa_erp_rfq_lines;
  v_cl_id uuid;
  v_sel text;
begin
  if p_idempotency_key is not null then
    select id into v_rfq_id from public.pwa_erp_rfqs
     where scenario_id = p_scenario_id and create_idempotency_key = p_idempotency_key;
    if found then
      return v_rfq_id;
    end if;
  end if;
  if jsonb_array_length(coalesce(p_payload -> 'lines', '[]'::jsonb)) = 0 then
    raise exception 'El RFQ necesita al menos un renglón' using errcode = '22023';
  end if;
  if p_payload ? 'plan_group_id' then
    select * into v_plan_group from public.pwa_erp_plan_groups
     where id = (p_payload ->> 'plan_group_id')::uuid and scenario_id = p_scenario_id;
    if not found then
      raise exception 'Grupo de plan inexistente en el escenario' using errcode = '23503';
    end if;
    select status into v_plan_status from public.pwa_erp_purchase_plans where id = v_plan_group.plan_id for update;
    if v_plan_status <> 'approved' then
      raise exception 'El plan no está aprobado' using errcode = 'P0001';
    end if;
  end if;

  perform pwa_erp_private.begin_trusted_write();
  insert into public.pwa_erp_rfqs (scenario_id, number, subject, conditions, deadline_at, origin,
                                   purchase_plan_id, plan_group_id, create_idempotency_key)
  values (p_scenario_id, pwa_erp_private.next_doc_number(p_scenario_id, 'RFQ'), p_payload ->> 'subject',
          p_payload ->> 'conditions', (p_payload ->> 'deadline_at')::timestamptz,
          case when v_plan_group.id is not null then 'plan' else p_origin end,
          v_plan_group.plan_id, v_plan_group.id, p_idempotency_key)
  returning id into v_rfq_id;

  for ln in select * from jsonb_array_elements(p_payload -> 'lines') loop
    v_no := v_no + 1;
    if jsonb_array_length(coalesce(ln -> 'sources', '[]'::jsonb)) = 0 then
      raise exception 'Renglón % del RFQ sin necesidades de origen', v_no using errcode = '22023';
    end if;
    select coalesce(sum((s ->> 'quantity')::numeric), 0) into v_qty from jsonb_array_elements(ln -> 'sources') s;
    select * into v_first from public.pwa_erp_requisition_lines
     where id = (ln -> 'sources' -> 0 ->> 'requisition_line_id')::uuid and scenario_id = p_scenario_id;
    if not found then
      raise exception 'Necesidad de origen inexistente en el escenario' using errcode = '23503';
    end if;
    insert into public.pwa_erp_rfq_lines (scenario_id, rfq_id, line_no, catalog_item_id, category_id, description,
                                          specs, quantity, unit, delivery_place, required_date)
    values (p_scenario_id, v_rfq_id, v_no,
            coalesce((ln ->> 'catalog_item_id')::uuid, v_first.catalog_item_id),
            coalesce((ln ->> 'category_id')::uuid,
                     (select ci.category_id from public.pwa_erp_catalog_items ci where ci.id = v_first.catalog_item_id)),
            coalesce(ln ->> 'description', v_first.description),
            coalesce(ln -> 'specs', v_first.specs), v_qty, coalesce(ln ->> 'unit', v_first.unit),
            coalesce(ln ->> 'delivery_place', v_first.delivery_place),
            coalesce((ln ->> 'required_date')::date, v_first.required_date))
    returning id into v_line_id;

    for src in select * from jsonb_array_elements(ln -> 'sources') loop
      select * into v_src_line from public.pwa_erp_requisition_lines
       where id = (src ->> 'requisition_line_id')::uuid and scenario_id = p_scenario_id;
      if not found then
        raise exception 'Necesidad de origen inexistente en el escenario' using errcode = '23503';
      end if;
      -- Un grupo de plan (agrupación por rubro) no exige proveedor aprobado por necesidad:
      -- los invitados se resuelven a nivel grupo (selection_origin = 'plan_group').
      if p_check_sourcing and v_plan_group.id is null and not pwa_erp_private.line_enabled_for_rfq(v_src_line.id) then
        raise exception 'El renglón % de la requisición no tiene proveedor aprobado con requisitos vigentes', v_src_line.line_no
          using errcode = 'P0001';
      end if;
      v_parent := null;
      if v_plan_group.id is not null then
        select a.* into v_parent from public.pwa_erp_requisition_allocations a
          join public.pwa_erp_plan_group_lines gl on gl.id = a.plan_group_line_id
         where gl.group_id = v_plan_group.id and a.requisition_line_id = v_src_line.id
           and a.kind = 'plan_group' and a.status = 'active'
         for update of a;
        if v_parent.id is null then
          raise exception 'La necesidad no está reservada en el grupo del plan (o la reserva venció)' using errcode = 'P0001';
        end if;
        if (src ->> 'quantity')::numeric > v_parent.quantity then
          raise exception 'Cantidad mayor a la reservada en el plan' using errcode = '23514';
        end if;
        update public.pwa_erp_requisition_allocations set status = 'consumed' where id = v_parent.id;
      end if;
      insert into public.pwa_erp_requisition_allocations
        (scenario_id, requisition_line_id, kind, rfq_line_id, parent_allocation_id, quantity)
      values (p_scenario_id, v_src_line.id, 'rfq_line', v_line_id, v_parent.id, (src ->> 'quantity')::numeric);
    end loop;
  end loop;

  for inv in select * from jsonb_array_elements(coalesce(p_payload -> 'invitations', '[]'::jsonb)) loop
    select * into v_supplier from public.pwa_erp_suppliers
     where id = (inv ->> 'supplier_id')::uuid and scenario_id = p_scenario_id;
    if not found then
      raise exception 'Proveedor invitado inexistente en el escenario' using errcode = '23503';
    end if;
    v_sel := coalesce(inv ->> 'selection_origin', 'manual');
    if v_sel not in ('sourcing_approval', 'plan_group', 'manual', 'import', 'seed') then
      raise exception 'Origen de selección inválido' using errcode = '22023';
    end if;
    -- plan_group: proveedor aprobado en el Agente 1 para AL MENOS UNA necesidad del grupo;
    -- se lo invita a cotizar el grupo completo (comprar todo el rubro junto).
    if v_sel = 'plan_group' then
      if v_plan_group.id is null then
        raise exception 'El origen plan_group solo aplica a un RFQ creado desde un grupo de plan' using errcode = '22023';
      end if;
      if not exists (
        select 1 from public.pwa_erp_requisition_allocations a
          join public.pwa_erp_rfq_lines rl on rl.id = a.rfq_line_id and rl.rfq_id = v_rfq_id
          join public.pwa_erp_sourcing_candidate_lines cl on cl.requisition_line_id = a.requisition_line_id
          join public.pwa_erp_sourcing_candidates c on c.id = cl.candidate_id and c.is_current
          join public.pwa_erp_requisition_lines l on l.id = cl.requisition_line_id
         where a.status = 'active' and c.supplier_id = v_supplier.id
           and cl.approval_status = 'approved' and cl.approved_requirements_version = l.requirements_version) then
        raise exception 'El proveedor % no está aprobado para ninguna necesidad del grupo', v_supplier.code
          using errcode = 'P0001';
      end if;
    end if;
    if v_supplier.origin = 'historical_code_only' and p_origin not in ('import', 'seed') then
      raise exception 'Un proveedor histórico sin datos verificados no se invita a un RFQ nuevo' using errcode = 'P0001';
    end if;
    if inv ? 'contact_id' then
      select * into v_contact from public.pwa_erp_supplier_contacts
       where id = (inv ->> 'contact_id')::uuid and supplier_id = v_supplier.id;
      if not found then
        raise exception 'Contacto ajeno al proveedor' using errcode = '23503';
      end if;
    else
      v_contact := pwa_erp_private.primary_contact(v_supplier.id);
    end if;
    insert into public.pwa_erp_rfq_invitations (scenario_id, rfq_id, rfq_revision, supplier_id, contact_id,
                                                contact_email, selection_origin)
    values (p_scenario_id, v_rfq_id, 1, v_supplier.id, v_contact.id, v_contact.email, v_sel)
    returning id into v_inv_id;

    for v_line_no in select (x)::integer from jsonb_array_elements_text(coalesce(inv -> 'line_nos', '[]'::jsonb)) x loop
      select * into v_rl from public.pwa_erp_rfq_lines where rfq_id = v_rfq_id and line_no = v_line_no;
      if not found then
        raise exception 'Invitación a renglón inexistente %', v_line_no using errcode = '23503';
      end if;
      v_cl_id := null;
      if v_sel = 'plan_group' then
        -- Vínculo con la aprobación del Agente 1 cuando existe para este renglón (puede no haberla).
        select cl.id into v_cl_id
          from public.pwa_erp_requisition_allocations a
          join public.pwa_erp_sourcing_candidate_lines cl on cl.requisition_line_id = a.requisition_line_id
          join public.pwa_erp_sourcing_candidates c on c.id = cl.candidate_id and c.is_current and c.supplier_id = v_supplier.id
          join public.pwa_erp_requisition_lines l on l.id = cl.requisition_line_id
         where a.rfq_line_id = v_rl.id and a.status = 'active' and cl.approval_status = 'approved'
           and cl.approved_requirements_version = l.requirements_version
         order by a.created_at limit 1;
      end if;
      if v_sel = 'sourcing_approval' then
        -- Cada necesidad de origen del renglón debe tener aprobado a ESTE proveedor.
        if exists (
          select 1 from public.pwa_erp_requisition_allocations a
           where a.rfq_line_id = v_rl.id and a.status = 'active'
             and not exists (
               select 1 from public.pwa_erp_sourcing_candidate_lines cl
                 join public.pwa_erp_sourcing_candidates c on c.id = cl.candidate_id and c.is_current
                 join public.pwa_erp_requisition_lines l on l.id = cl.requisition_line_id
                where c.supplier_id = v_supplier.id and cl.requisition_line_id = a.requisition_line_id
                  and cl.approval_status = 'approved' and cl.approved_requirements_version = l.requirements_version)) then
          raise exception 'El proveedor % no está aprobado para todas las necesidades del renglón %', v_supplier.code, v_line_no
            using errcode = 'P0001';
        end if;
        select cl.id into v_cl_id
          from public.pwa_erp_requisition_allocations a
          join public.pwa_erp_sourcing_candidate_lines cl on cl.requisition_line_id = a.requisition_line_id
          join public.pwa_erp_sourcing_candidates c on c.id = cl.candidate_id and c.is_current and c.supplier_id = v_supplier.id
         where a.rfq_line_id = v_rl.id and a.status = 'active' and cl.approval_status = 'approved'
         order by a.created_at limit 1;
      end if;
      insert into public.pwa_erp_rfq_invitation_lines (scenario_id, invitation_id, rfq_line_id, sourcing_candidate_line_id)
      values (p_scenario_id, v_inv_id, v_rl.id, v_cl_id);
    end loop;
    if not exists (select 1 from public.pwa_erp_rfq_invitation_lines where invitation_id = v_inv_id) then
      raise exception 'La invitación a % no incluye renglones', v_supplier.code using errcode = '22023';
    end if;
  end loop;
  return v_rfq_id;
end $$;

create or replace function pwa_erp_private.sync_rfq_invitations(p_rfq_id uuid, p_add_suppliers boolean)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_rfqs;
  v_inv public.pwa_erp_rfq_invitations;
  v_contact public.pwa_erp_supplier_contacts;
  v_sup record;
  v_inv_id uuid;
  v_updated integer := 0;
  v_added integer := 0;
begin
  select * into v from public.pwa_erp_rfqs where id = p_rfq_id;
  if not found or v.status <> 'draft' then
    return jsonb_build_object('emails_updated', 0, 'suppliers_added', 0);
  end if;
  perform pwa_erp_private.begin_trusted_write();

  -- 1. Invitaciones sin email: tomar el contacto activo actual del proveedor.
  for v_inv in select * from public.pwa_erp_rfq_invitations
                where rfq_id = v.id and status = 'active' and contact_email is null loop
    v_contact := pwa_erp_private.primary_contact(v_inv.supplier_id);
    if v_contact.id is not null and v_contact.email is not null then
      update public.pwa_erp_rfq_invitations set contact_id = v_contact.id, contact_email = v_contact.email
       where id = v_inv.id;
      v_updated := v_updated + 1;
    end if;
  end loop;

  -- 2a. RFQ de un grupo de plan (rubro): proveedores aprobados para AL MENOS UNA necesidad
  --     del grupo, aún no invitados, se suman al grupo completo (todos los renglones).
  if p_add_suppliers and v.plan_group_id is not null then
    for v_sup in
      select distinct c.supplier_id
        from public.pwa_erp_rfq_lines rl
        join public.pwa_erp_requisition_allocations a on a.rfq_line_id = rl.id and a.status = 'active'
        join public.pwa_erp_sourcing_candidate_lines cl on cl.requisition_line_id = a.requisition_line_id
        join public.pwa_erp_sourcing_candidates c on c.id = cl.candidate_id and c.is_current
        join public.pwa_erp_requisition_lines l on l.id = cl.requisition_line_id
        join public.pwa_erp_suppliers s on s.id = c.supplier_id
       where rl.rfq_id = v.id and cl.approval_status = 'approved'
         and cl.approved_requirements_version = l.requirements_version
         and s.origin <> 'historical_code_only' and s.status <> 'inactive'
         and not exists (select 1 from public.pwa_erp_rfq_invitations i where i.rfq_id = v.id and i.supplier_id = s.id)
    loop
      v_contact := pwa_erp_private.primary_contact(v_sup.supplier_id);
      insert into public.pwa_erp_rfq_invitations (scenario_id, rfq_id, rfq_revision, supplier_id, contact_id,
                                                  contact_email, selection_origin)
      values (v.scenario_id, v.id, v.revision, v_sup.supplier_id, v_contact.id, v_contact.email, 'plan_group')
      returning id into v_inv_id;
      insert into public.pwa_erp_rfq_invitation_lines (scenario_id, invitation_id, rfq_line_id, sourcing_candidate_line_id)
      select v.scenario_id, v_inv_id, rl.id,
             (select cl.id from public.pwa_erp_requisition_allocations a
                join public.pwa_erp_sourcing_candidate_lines cl on cl.requisition_line_id = a.requisition_line_id
                join public.pwa_erp_sourcing_candidates c on c.id = cl.candidate_id and c.is_current
                                                          and c.supplier_id = v_sup.supplier_id
                join public.pwa_erp_requisition_lines l on l.id = cl.requisition_line_id
               where a.rfq_line_id = rl.id and a.status = 'active' and cl.approval_status = 'approved'
                 and cl.approved_requirements_version = l.requirements_version
               order by a.created_at limit 1)
        from public.pwa_erp_rfq_lines rl where rl.rfq_id = v.id;
      v_added := v_added + 1;
    end loop;
  end if;

  -- 2. Solo si el docente lo pide: proveedores aprobados (vigentes) para TODAS las necesidades
  --    de al menos un renglón, aún no invitados.
  for v_sup in
    select s.id as supplier_id, array_agg(rl.id order by rl.line_no) as rfq_line_ids
      from public.pwa_erp_rfq_lines rl
      cross join lateral (
        select distinct c.supplier_id
          from public.pwa_erp_requisition_allocations a
          join public.pwa_erp_sourcing_candidate_lines cl on cl.requisition_line_id = a.requisition_line_id
          join public.pwa_erp_sourcing_candidates c on c.id = cl.candidate_id and c.is_current
         where a.rfq_line_id = rl.id and a.status = 'active' and cl.approval_status = 'approved') cand
      join public.pwa_erp_suppliers s on s.id = cand.supplier_id
     where p_add_suppliers and v.plan_group_id is null and rl.rfq_id = v.id
       and s.origin <> 'historical_code_only' and s.status <> 'inactive'
       and not exists (select 1 from public.pwa_erp_rfq_invitations i where i.rfq_id = v.id and i.supplier_id = s.id)
       -- el proveedor debe estar aprobado, con requisitos vigentes, para cada necesidad del renglón
       and not exists (
         select 1 from public.pwa_erp_requisition_allocations a
          where a.rfq_line_id = rl.id and a.status = 'active'
            and not exists (
              select 1 from public.pwa_erp_sourcing_candidate_lines cl
                join public.pwa_erp_sourcing_candidates c on c.id = cl.candidate_id and c.is_current
                join public.pwa_erp_requisition_lines l on l.id = cl.requisition_line_id
               where c.supplier_id = s.id and cl.requisition_line_id = a.requisition_line_id
                 and cl.approval_status = 'approved' and cl.approved_requirements_version = l.requirements_version))
     group by s.id
  loop
    v_contact := pwa_erp_private.primary_contact(v_sup.supplier_id);
    insert into public.pwa_erp_rfq_invitations (scenario_id, rfq_id, rfq_revision, supplier_id, contact_id,
                                                contact_email, selection_origin)
    values (v.scenario_id, v.id, v.revision, v_sup.supplier_id, v_contact.id, v_contact.email, 'sourcing_approval')
    returning id into v_inv_id;
    insert into public.pwa_erp_rfq_invitation_lines (scenario_id, invitation_id, rfq_line_id, sourcing_candidate_line_id)
    select v.scenario_id, v_inv_id, rl_id,
           (select cl.id from public.pwa_erp_requisition_allocations a
              join public.pwa_erp_sourcing_candidate_lines cl on cl.requisition_line_id = a.requisition_line_id
              join public.pwa_erp_sourcing_candidates c on c.id = cl.candidate_id and c.is_current
                                                        and c.supplier_id = v_sup.supplier_id
             where a.rfq_line_id = rl_id and a.status = 'active' and cl.approval_status = 'approved'
             order by a.created_at limit 1)
      from unnest(v_sup.rfq_line_ids) rl_id;
    v_added := v_added + 1;
  end loop;

  if v_updated + v_added > 0 then
    perform pwa_erp_private.audit(v.scenario_id, 'rfq.invitations_synced', 'rfq', v.id, v.status, v.status,
      v.version, v.version, jsonb_build_object('emails_updated', v_updated, 'suppliers_added', v_added));
  end if;
  return jsonb_build_object('emails_updated', v_updated, 'suppliers_added', v_added);
end $$;
