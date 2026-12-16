-- =============================================================================
-- PWA ERP · 11 RPC: RFQ, ofertas y comparativas
-- =============================================================================

create or replace function pwa_erp_private.require_owner_or_admin()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not (pwa_erp_private.is_owner()
          or (pwa_erp_private.is_privileged() and coalesce(auth.role(), '') <> 'service_role')) then
    raise exception 'Acción reservada al docente' using errcode = '42501';
  end if;
end $$;

-- ¿El renglón de requisición tiene al menos un proveedor aprobado con los requisitos vigentes?
create or replace function pwa_erp_private.line_enabled_for_rfq(p_line_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.pwa_erp_sourcing_candidate_lines cl
      join public.pwa_erp_sourcing_candidates c on c.id = cl.candidate_id and c.is_current
      join public.pwa_erp_requisition_lines l on l.id = cl.requisition_line_id
     where cl.requisition_line_id = p_line_id and cl.approval_status = 'approved'
       and cl.approved_requirements_version = l.requirements_version)
$$;

create or replace function pwa_erp_private.primary_contact(p_supplier_id uuid)
returns public.pwa_erp_supplier_contacts
language sql stable security definer set search_path = '' as $$
  select * from public.pwa_erp_supplier_contacts
   where supplier_id = p_supplier_id and active
   order by is_primary desc, created_at limit 1
$$;

-- -----------------------------------------------------------------------------
-- create_rfq
-- p_payload: {
--   subject, conditions, deadline_at, plan_group_id?,
--   lines: [{description, specs?, unit, catalog_item_id?, category_id?, delivery_place?, required_date?,
--            sources: [{requisition_line_id, quantity}]}],
--   invitations: [{supplier_id, contact_id?, selection_origin: 'sourcing_approval'|'manual', line_nos: [1,2]}] }
-- -----------------------------------------------------------------------------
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
      if p_check_sourcing and not pwa_erp_private.line_enabled_for_rfq(v_src_line.id) then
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
    if v_sel not in ('sourcing_approval', 'manual', 'import', 'seed') then
      raise exception 'Origen de selección inválido' using errcode = '22023';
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

create or replace function public.pwa_erp_create_rfq(p_scenario_id uuid, p_payload jsonb, p_idempotency_key text)
returns public.pwa_erp_rfqs
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_rfq public.pwa_erp_rfqs;
begin
  perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  perform pwa_erp_private.require_owner_or_admin();
  if p_idempotency_key is null or length(p_idempotency_key) < 8 then
    raise exception 'Se requiere una idempotency key' using errcode = '22023';
  end if;
  if (p_payload ->> 'deadline_at')::timestamptz <= pwa_erp_private.business_now_of(p_scenario_id) then
    raise exception 'El vencimiento debe ser posterior a la hora de negocio actual' using errcode = '22023';
  end if;
  v_id := pwa_erp_private.create_rfq_core(p_scenario_id, p_payload, p_idempotency_key, 'manual', true);
  select * into v_rfq from public.pwa_erp_rfqs where id = v_id;
  perform pwa_erp_private.audit(p_scenario_id, 'rfq.created', 'rfq', v_id, null, v_rfq.status, null, v_rfq.version,
    jsonb_build_object('number', v_rfq.number));
  return v_rfq;
end $$;

-- Snapshot del contenido de un RFQ (para redacción de correos).
create or replace function pwa_erp_private.rfq_snapshot(p_rfq_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'rfq_id', r.id, 'number', r.number, 'revision', r.revision, 'subject', r.subject,
    'conditions', r.conditions, 'deadline_at', r.deadline_at, 'cancelled', r.status = 'cancelled',
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('line_no', l.line_no, 'description', l.description,
                'specs', l.specs, 'quantity', l.quantity, 'unit', l.unit, 'delivery_place', l.delivery_place,
                'required_date', l.required_date) order by l.line_no), '[]'::jsonb)
                from public.pwa_erp_rfq_lines l where l.rfq_id = r.id),
    'invitations', (select coalesce(jsonb_agg(jsonb_build_object('invitation_id', i.id, 'supplier_id', i.supplier_id,
                'supplier_name', s.name, 'contact_email', i.contact_email,
                'line_nos', (select jsonb_agg(l.line_no order by l.line_no)
                               from public.pwa_erp_rfq_invitation_lines il
                               join public.pwa_erp_rfq_lines l on l.id = il.rfq_line_id
                              where il.invitation_id = i.id)) order by s.code), '[]'::jsonb)
                from public.pwa_erp_rfq_invitations i join public.pwa_erp_suppliers s on s.id = i.supplier_id
               where i.rfq_id = r.id and i.status = 'active'))
  from public.pwa_erp_rfqs r where r.id = p_rfq_id
$$;

create or replace function pwa_erp_private.lock_rfq(p_rfq_id uuid, p_expected_version integer)
returns public.pwa_erp_rfqs
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_rfqs;
begin
  select * into v from public.pwa_erp_rfqs where id = p_rfq_id for update;
  if not found then
    raise exception 'RFQ inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v.scenario_id, true);
  if p_expected_version is not null and v.version <> p_expected_version then
    raise exception 'Conflicto de versión del RFQ: esperada %, actual %', p_expected_version, v.version using errcode = '40001';
  end if;
  return v;
end $$;

-- Pide al agente redactor los borradores de invitación (no crea nada en Gmail).
create or replace function public.pwa_erp_request_rfq_drafts(p_rfq_id uuid, p_expected_version integer)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_rfqs;
  v_run uuid;
  v_created boolean;
  v_snap jsonb;
begin
  perform pwa_erp_private.require_owner();
  v := pwa_erp_private.lock_rfq(p_rfq_id, p_expected_version);
  if v.status <> 'draft' then
    raise exception 'Solo un RFQ en borrador genera borradores de correo' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.pwa_erp_rfq_invitations where rfq_id = v.id and status = 'active') then
    raise exception 'El RFQ no tiene proveedores invitados' using errcode = 'P0001';
  end if;
  v_snap := pwa_erp_private.rfq_snapshot(v.id);
  select e.run_id, e.created into v_run, v_created
    from pwa_erp_private.enqueue_run(v.scenario_id, 'rfq_drafting', 'manual', 'rfq', v.id, v.revision, v_snap,
           'rfq_drafting:' || v.id || ':r' || v.revision || ':' || pwa_erp_private.sha256_hex(v_snap)) e;
  return jsonb_build_object('run_id', v_run, 'created', v_created);
end $$;

create or replace function pwa_erp_private.assert_rfq_complete(v public.pwa_erp_rfqs)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.pwa_erp_rfq_invitations where rfq_id = v.id and status = 'active') then
    raise exception 'El RFQ no tiene invitaciones' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.pwa_erp_rfq_lines l
              where l.rfq_id = v.id
                and l.quantity <> (select coalesce(sum(a.quantity), 0) from public.pwa_erp_requisition_allocations a
                                    where a.rfq_line_id = l.id and a.status = 'active')) then
    raise exception 'Hay renglones cuya cantidad no coincide con sus necesidades de origen' using errcode = '23514';
  end if;
end $$;

-- Simulación didáctica: el RFQ se considera "enviado" sin Gmail (sent_simulated).
create or replace function public.pwa_erp_mark_rfq_sent_simulated(
  p_rfq_id uuid, p_expected_version integer, p_sent_at timestamptz default null)
returns public.pwa_erp_rfqs
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_rfqs;
begin
  perform pwa_erp_private.require_owner_or_admin();
  v := pwa_erp_private.lock_rfq(p_rfq_id, p_expected_version);
  if v.status <> 'draft' then
    raise exception 'Solo un RFQ en borrador pasa a sent_simulated' using errcode = 'P0001';
  end if;
  perform pwa_erp_private.assert_rfq_complete(v);
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_rfqs
     set status = 'sent_simulated', sent_at = coalesce(p_sent_at, pwa_erp_private.business_now_of(scenario_id))
   where id = p_rfq_id returning * into v;
  perform pwa_erp_private.audit(v.scenario_id, 'rfq.sent_simulated', 'rfq', v.id, 'draft', 'sent_simulated',
    v.version - 1, v.version, jsonb_build_object('sent_at', v.sent_at));
  return v;
end $$;

-- Confirmación MANUAL del docente de que envió los borradores desde Gmail.
create or replace function public.pwa_erp_confirm_rfq_sent(
  p_rfq_id uuid, p_expected_version integer, p_sent_at timestamptz default null)
returns public.pwa_erp_rfqs
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_rfqs;
begin
  perform pwa_erp_private.require_owner();
  v := pwa_erp_private.lock_rfq(p_rfq_id, p_expected_version);
  if v.status <> 'drafts_ready' then
    raise exception 'Solo se confirma el envío de un RFQ con borradores listos' using errcode = 'P0001';
  end if;
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_rfqs
     set status = 'sent_confirmed', sent_confirmed_by = auth.uid(),
         sent_at = coalesce(p_sent_at, pwa_erp_private.business_now_of(scenario_id))
   where id = p_rfq_id returning * into v;
  perform pwa_erp_private.audit(v.scenario_id, 'rfq.sent_confirmed', 'rfq', v.id, 'drafts_ready', 'sent_confirmed',
    v.version - 1, v.version, jsonb_build_object('sent_at', v.sent_at));
  return v;
end $$;

-- Volver a borrador para cambiar contenido: nueva revisión y borradores stale.
create or replace function public.pwa_erp_reopen_rfq(p_rfq_id uuid, p_expected_version integer, p_reason text)
returns public.pwa_erp_rfqs
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_rfqs;
begin
  perform pwa_erp_private.require_owner();
  v := pwa_erp_private.lock_rfq(p_rfq_id, p_expected_version);
  if v.status <> 'drafts_ready' then
    raise exception 'Solo se reabre un RFQ con borradores listos (aún no enviado)' using errcode = 'P0001';
  end if;
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_rfqs set status = 'draft', revision = revision + 1 where id = p_rfq_id returning * into v;
  update public.pwa_erp_rfq_invitations set rfq_revision = v.revision where rfq_id = p_rfq_id;
  update public.pwa_erp_mail_drafts set status = 'stale'
   where rfq_id = p_rfq_id and status in ('prepared', 'failed', 'created');
  perform pwa_erp_private.audit(v.scenario_id, 'rfq.reopened', 'rfq', v.id, 'drafts_ready', 'draft',
    v.version - 1, v.version, jsonb_build_object('reason', p_reason, 'revision', v.revision));
  return v;
end $$;

create or replace function public.pwa_erp_cancel_rfq(p_rfq_id uuid, p_expected_version integer, p_reason text)
returns public.pwa_erp_rfqs
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_rfqs;
  v_old text;
  v_req uuid;
begin
  perform pwa_erp_private.require_owner();
  v := pwa_erp_private.lock_rfq(p_rfq_id, p_expected_version);
  if v.status in ('closed', 'cancelled') then
    raise exception 'El RFQ ya está %', v.status using errcode = 'P0001';
  end if;
  v_old := v.status;
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_requisition_allocations a set status = 'released', release_reason = 'RFQ cancelado'
    from public.pwa_erp_rfq_lines l
   where l.id = a.rfq_line_id and l.rfq_id = p_rfq_id and a.status = 'active';
  update public.pwa_erp_rfqs set status = 'cancelled', closed_at = now(), close_reason = p_reason
   where id = p_rfq_id returning * into v;
  update public.pwa_erp_mail_drafts set status = 'stale' where rfq_id = p_rfq_id and status in ('prepared', 'failed', 'created');
  update public.pwa_erp_agent_runs set status = 'cancelled'
   where entity_type = 'rfq' and entity_id = p_rfq_id and status in ('queued', 'waiting_review');
  for v_req in select distinct rl.requisition_id from public.pwa_erp_requisition_allocations a
                 join public.pwa_erp_rfq_lines l on l.id = a.rfq_line_id
                 join public.pwa_erp_requisition_lines rl on rl.id = a.requisition_line_id
                where l.rfq_id = p_rfq_id loop
    perform pwa_erp_private.refresh_requisition_status(v_req);
  end loop;
  perform pwa_erp_private.audit(v.scenario_id, 'rfq.cancelled', 'rfq', v.id, v_old, 'cancelled',
    v.version - 1, v.version, jsonb_build_object('reason', p_reason));
  return v;
end $$;

-- -----------------------------------------------------------------------------
-- record_quote: nueva revisión de la oferta de un proveedor (las anteriores se
-- conservan). received_at es OBLIGATORIO (fecha de negocio explícita).
-- p_payload: {received_at, valid_until?, payment_terms?, origin: manual|demo, notes?,
--   lines: [{rfq_line_no, line_status?, offered_quantity?, unit?, price?, price_basis?, discount_pct?,
--            vat_treatment?, vat_rate?, delivery_days?, delivery_date?, is_alternative?,
--            alternative_description?, observations?, original_quote_date?}],
--   charges: [{charge_type, description?, amount, vat_treatment?, vat_rate?, allocation_policy?}] }
-- -----------------------------------------------------------------------------
create or replace function pwa_erp_private.record_quote_core(
  p_rfq_id uuid, p_supplier_id uuid, p_payload jsonb, p_origin text, p_import_keys jsonb default null)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_rfq public.pwa_erp_rfqs;
  v_inv public.pwa_erp_rfq_invitations;
  v_prev public.pwa_erp_supplier_quotes;
  v_hash text;
  v_quote_id uuid;
  v_rl public.pwa_erp_rfq_lines;
  ln jsonb;
  ch jsonb;
begin
  select * into v_rfq from public.pwa_erp_rfqs where id = p_rfq_id;
  if p_payload ->> 'received_at' is null then
    raise exception 'received_at (fecha de negocio de recepción) es obligatorio' using errcode = '22023';
  end if;
  select * into v_inv from public.pwa_erp_rfq_invitations
   where rfq_id = p_rfq_id and supplier_id = p_supplier_id and status = 'active';
  if not found then
    raise exception 'El proveedor no fue invitado a este RFQ' using errcode = 'P0001';
  end if;
  v_hash := pwa_erp_private.sha256_hex(p_payload - 'idempotency_key');
  select * into v_prev from public.pwa_erp_supplier_quotes
   where rfq_id = p_rfq_id and supplier_id = p_supplier_id and is_current for update;
  if found and v_prev.content_hash = v_hash then
    return v_prev.id; -- misma oferta recargada: no crea otra revisión
  end if;

  perform pwa_erp_private.begin_trusted_write();
  if v_prev.id is not null then
    update public.pwa_erp_supplier_quotes set is_current = false where id = v_prev.id;
  end if;
  insert into public.pwa_erp_supplier_quotes
    (scenario_id, rfq_id, rfq_revision, invitation_id, supplier_id, revision, is_current, supersedes_quote_id,
     received_at, valid_until, payment_terms, origin, content_hash, notes)
  values
    (v_rfq.scenario_id, p_rfq_id, v_rfq.revision, v_inv.id, p_supplier_id, coalesce(v_prev.revision, 0) + 1, true,
     v_prev.id, (p_payload ->> 'received_at')::timestamptz, (p_payload ->> 'valid_until')::date,
     p_payload ->> 'payment_terms', p_origin, v_hash, p_payload ->> 'notes')
  returning id into v_quote_id;

  for ln in select * from jsonb_array_elements(coalesce(p_payload -> 'lines', '[]'::jsonb)) loop
    select * into v_rl from public.pwa_erp_rfq_lines where rfq_id = p_rfq_id and line_no = (ln ->> 'rfq_line_no')::integer;
    if not found then
      raise exception 'Renglón de RFQ % inexistente', ln ->> 'rfq_line_no' using errcode = '23503';
    end if;
    if not exists (select 1 from public.pwa_erp_rfq_invitation_lines where invitation_id = v_inv.id and rfq_line_id = v_rl.id) then
      raise exception 'El proveedor no fue invitado al renglón %', v_rl.line_no using errcode = 'P0001';
    end if;
    insert into public.pwa_erp_quote_lines
      (scenario_id, quote_id, rfq_line_id, line_status, offered_quantity, unit, price, price_basis, discount_pct,
       vat_treatment, vat_rate, delivery_days, delivery_date, is_alternative, alternative_description, observations,
       original_quote_date, provenance, import_key)
    values
      (v_rfq.scenario_id, v_quote_id, v_rl.id, coalesce(ln ->> 'line_status', 'quoted'),
       (ln ->> 'offered_quantity')::numeric, ln ->> 'unit', (ln ->> 'price')::numeric,
       coalesce(ln ->> 'price_basis', 'unknown'), (ln ->> 'discount_pct')::numeric,
       coalesce(ln ->> 'vat_treatment', 'unknown'), (ln ->> 'vat_rate')::numeric,
       (ln ->> 'delivery_days')::integer, (ln ->> 'delivery_date')::date,
       coalesce((ln ->> 'is_alternative')::boolean, false), ln ->> 'alternative_description', ln ->> 'observations',
       (ln ->> 'original_quote_date')::date, coalesce(ln -> 'provenance', '{}'::jsonb),
       case when p_import_keys is null then null else p_import_keys ->> (ln ->> 'rfq_line_no') end);
  end loop;

  for ch in select * from jsonb_array_elements(coalesce(p_payload -> 'charges', '[]'::jsonb)) loop
    insert into public.pwa_erp_quote_charges
      (scenario_id, quote_id, charge_type, description, amount, vat_treatment, vat_rate, allocation_policy)
    values (v_rfq.scenario_id, v_quote_id, ch ->> 'charge_type', ch ->> 'description', (ch ->> 'amount')::numeric,
            coalesce(ch ->> 'vat_treatment', 'unknown'), (ch ->> 'vat_rate')::numeric,
            coalesce(ch ->> 'allocation_policy', 'none'));
  end loop;
  return v_quote_id;
end $$;

create or replace function public.pwa_erp_record_quote(p_rfq_id uuid, p_supplier_id uuid, p_payload jsonb)
returns public.pwa_erp_supplier_quotes
language plpgsql security definer set search_path = '' as $$
declare
  v_rfq public.pwa_erp_rfqs;
  v_id uuid;
  v_q public.pwa_erp_supplier_quotes;
  v_origin text := coalesce(p_payload ->> 'origin', 'manual');
begin
  perform pwa_erp_private.require_owner_or_admin();
  v_rfq := pwa_erp_private.lock_rfq(p_rfq_id, null);
  if v_origin not in ('manual', 'demo') then
    raise exception 'Origen de oferta inválido (las importaciones usan el asistente)' using errcode = '22023';
  end if;
  v_id := pwa_erp_private.record_quote_core(p_rfq_id, p_supplier_id, p_payload, v_origin);
  select * into v_q from public.pwa_erp_supplier_quotes where id = v_id;
  perform pwa_erp_private.audit(v_rfq.scenario_id, 'quote.recorded', 'supplier_quote', v_q.id, null, null,
    null, v_q.version, jsonb_build_object('rfq_id', p_rfq_id, 'supplier_id', p_supplier_id, 'revision', v_q.revision,
                                          'received_at', v_q.received_at, 'loaded_at', v_q.loaded_at, 'is_late', v_q.is_late));
  return v_q;
end $$;

create or replace function public.pwa_erp_grant_late_exception(p_quote_id uuid, p_expected_version integer, p_reason text)
returns public.pwa_erp_supplier_quotes
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_supplier_quotes;
begin
  perform pwa_erp_private.require_owner();
  if p_reason is null or length(btrim(p_reason)) < 5 then
    raise exception 'Indicar el motivo de la excepción' using errcode = '22023';
  end if;
  select * into v from public.pwa_erp_supplier_quotes where id = p_quote_id for update;
  if not found then
    raise exception 'Oferta inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v.scenario_id, true);
  if v.version <> p_expected_version then
    raise exception 'Conflicto de versión de la oferta' using errcode = '40001';
  end if;
  if not v.is_late then
    raise exception 'La oferta no es tardía' using errcode = 'P0001';
  end if;
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_supplier_quotes
     set late_exception = true, late_exception_by = auth.uid(), late_exception_at = now(), late_exception_reason = p_reason
   where id = p_quote_id returning * into v;
  perform pwa_erp_private.audit(v.scenario_id, 'quote.late_exception', 'supplier_quote', v.id, null, null,
    v.version - 1, v.version, jsonb_build_object('reason', p_reason));
  return v;
end $$;

-- -----------------------------------------------------------------------------
-- Comparativas
-- -----------------------------------------------------------------------------
create or replace function pwa_erp_private.comparison_algorithm()
returns text language sql immutable set search_path = '' as $$ select 'v1-neto-sin-iva' $$;

-- Insumos relevantes del RFQ (sin updated_at ni datos de la propia comparativa).
create or replace function pwa_erp_private.comparison_inputs(p_rfq_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'rfq_id', r.id, 'revision', r.revision, 'deadline_at', r.deadline_at,
    'algorithm', pwa_erp_private.comparison_algorithm(),
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'line_no', l.line_no, 'quantity', l.quantity,
                'unit', l.unit, 'specs', l.specs) order by l.line_no), '[]'::jsonb)
                from public.pwa_erp_rfq_lines l where l.rfq_id = r.id),
    'invitations', (select coalesce(jsonb_agg(jsonb_build_object('supplier_id', i.supplier_id,
                'line_ids', (select jsonb_agg(il.rfq_line_id order by il.rfq_line_id)
                               from public.pwa_erp_rfq_invitation_lines il where il.invitation_id = i.id))
                order by i.supplier_id), '[]'::jsonb)
                from public.pwa_erp_rfq_invitations i where i.rfq_id = r.id and i.status = 'active'),
    'quotes', (select coalesce(jsonb_agg(jsonb_build_object(
                'id', q.id, 'supplier_id', q.supplier_id, 'revision', q.revision, 'content_hash', q.content_hash,
                'received_at', q.received_at, 'is_late', q.is_late, 'late_exception', q.late_exception)
                order by q.supplier_id), '[]'::jsonb)
                from public.pwa_erp_supplier_quotes q where q.rfq_id = r.id and q.is_current))
  from public.pwa_erp_rfqs r where r.id = p_rfq_id
$$;

-- Evalúa un renglón de oferta: neto, IVA y motivos de no comparabilidad.
create or replace function pwa_erp_private.eval_quote_line(p_ql public.pwa_erp_quote_lines, p_rl public.pwa_erp_rfq_lines)
returns jsonb language plpgsql stable set search_path = '' as $$
declare
  reasons text[] := '{}';
  v_line numeric;
  v_net numeric;
  v_vat numeric;
  v_factor numeric := 1 - coalesce(p_ql.discount_pct, 0) / 100;
begin
  if p_ql.unit is null then reasons := array_append(reasons, 'unidad_desconocida'::text);
  elsif p_ql.unit <> p_rl.unit then reasons := array_append(reasons, 'unidad_distinta'::text); end if;
  if p_ql.offered_quantity is null then reasons := array_append(reasons, 'cantidad_desconocida'::text); end if;
  if p_ql.price_basis = 'unknown' then reasons := array_append(reasons, 'base_de_precio_desconocida'::text); end if;
  if p_ql.vat_treatment = 'unknown' then reasons := array_append(reasons, 'iva_desconocido'::text);
  elsif p_ql.vat_treatment = 'gross' and p_ql.vat_rate is null then reasons := array_append(reasons, 'alicuota_desconocida'::text); end if;
  if cardinality(reasons) > 0 then
    return jsonb_build_object('ok', false, 'reasons', to_jsonb(reasons));
  end if;
  v_line := case p_ql.price_basis when 'unit' then p_ql.price * p_ql.offered_quantity else p_ql.price end * v_factor;
  if p_ql.vat_treatment = 'gross' then
    v_net := v_line / (1 + p_ql.vat_rate / 100);
    v_vat := v_line - v_net;
  elsif p_ql.vat_treatment = 'exempt' then
    v_net := v_line; v_vat := 0;
  else
    v_net := v_line;
    v_vat := case when p_ql.vat_rate is null then null else v_line * p_ql.vat_rate / 100 end;
  end if;
  return jsonb_build_object('ok', true, 'reasons', '[]'::jsonb, 'quantity', p_ql.offered_quantity,
    'net', v_net, 'vat', v_vat, 'unit_net', v_net / p_ql.offered_quantity,
    'sources', jsonb_build_object('price', p_ql.price, 'price_basis', p_ql.price_basis,
      'discount_pct', p_ql.discount_pct, 'vat_treatment', p_ql.vat_treatment, 'vat_rate', p_ql.vat_rate,
      'offered_quantity', p_ql.offered_quantity, 'quote_line_id', p_ql.id));
end $$;

-- Cálculo determinista. Devuelve {lines: [...], summary: {...}}.
-- Reglas: se compara NETO sin IVA (IVA crédito fiscal) + costos comunes
-- prorrateados según su política. Ofertas parciales, alternativas, tardías sin
-- excepción e información insuficiente NO se rankean. Nunca se suman ofertas
-- de distintos proveedores como total de compra.
create or replace function pwa_erp_private.compute_comparison(p_rfq_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_rl public.pwa_erp_rfq_lines;
  v_inv record;
  v_q public.pwa_erp_supplier_quotes;
  v_ql public.pwa_erp_quote_lines;
  v_ev jsonb;
  v_rows jsonb := '[]'::jsonb;
  v_row jsonb;
  v_outcome text;
  v_reasons text[];
  v_alloc numeric;
  v_ch public.pwa_erp_quote_charges;
  v_base numeric;
  v_share numeric;
  v_charge_net numeric;
  v_best numeric;
  v_nbest integer;
  v_out jsonb := '[]'::jsonb;
  v_rank integer;
begin
  for v_rl in select * from public.pwa_erp_rfq_lines where rfq_id = p_rfq_id order by line_no loop
    v_rows := '[]'::jsonb;
    for v_inv in select i.* from public.pwa_erp_rfq_invitations i
                   join public.pwa_erp_rfq_invitation_lines il on il.invitation_id = i.id and il.rfq_line_id = v_rl.id
                  where i.rfq_id = p_rfq_id and i.status = 'active' order by i.supplier_id loop
      v_q := null; v_ql := null; v_ev := null; v_alloc := null; v_reasons := '{}';
      select * into v_q from public.pwa_erp_supplier_quotes where rfq_id = p_rfq_id and supplier_id = v_inv.supplier_id and is_current;
      if v_q.id is not null then
        select * into v_ql from public.pwa_erp_quote_lines where quote_id = v_q.id and rfq_line_id = v_rl.id;
      end if;

      if v_q.id is null then
        v_outcome := 'not_quoted'; v_reasons := array['sin_oferta'];
      elsif v_q.is_late and not v_q.late_exception then
        v_outcome := 'late_excluded'; v_reasons := array['oferta_tardia'];
      elsif v_ql.id is null or v_ql.line_status = 'not_quoted' then
        v_outcome := 'not_quoted'; v_reasons := array['renglon_no_cotizado'];
      else
        v_ev := pwa_erp_private.eval_quote_line(v_ql, v_rl);
        if not (v_ev ->> 'ok')::boolean then
          v_outcome := 'insufficient_information';
          select array_agg(x) into v_reasons from jsonb_array_elements_text(v_ev -> 'reasons') x;
        elsif v_ql.is_alternative then
          v_outcome := 'technical_alternative'; v_reasons := array['alternativa_tecnica'];
        elsif (v_ev ->> 'quantity')::numeric < v_rl.quantity then
          v_outcome := 'partial_offer'; v_reasons := array['cantidad_parcial'];
        else
          v_outcome := 'comparable';
          if (v_ev ->> 'quantity')::numeric > v_rl.quantity then
            v_reasons := array_append(v_reasons, 'cantidad_mayor_a_la_pedida'::text);
          end if;
          if v_ev ->> 'vat' is null then
            v_reasons := array_append(v_reasons, 'alicuota_no_informada_iva_no_calculado'::text);
          end if;
        end if;
        if v_q.is_late and v_q.late_exception then
          v_reasons := array_append(v_reasons, 'tardia_con_excepcion_del_docente'::text);
        end if;
      end if;

      -- Costos comunes prorrateados (solo para renglones evaluables).
      if v_ev is not null and (v_ev ->> 'ok')::boolean then
        v_alloc := 0;
        for v_ch in select * from public.pwa_erp_quote_charges where quote_id = v_q.id and allocation_policy <> 'none' loop
          if v_ch.vat_treatment = 'unknown' or (v_ch.vat_treatment = 'gross' and v_ch.vat_rate is null) then
            v_reasons := v_reasons || ('costo_comun_' || v_ch.charge_type || '_iva_desconocido');
            v_alloc := null;
            exit;
          end if;
          v_charge_net := case when v_ch.vat_treatment = 'gross' then v_ch.amount / (1 + v_ch.vat_rate / 100) else v_ch.amount end;
          if v_ch.allocation_policy = 'by_line_value' then
            select sum((pwa_erp_private.eval_quote_line(ql2, rl2) ->> 'net')::numeric) into v_base
              from public.pwa_erp_quote_lines ql2 join public.pwa_erp_rfq_lines rl2 on rl2.id = ql2.rfq_line_id
             where ql2.quote_id = v_q.id and ql2.line_status = 'quoted'
               and (pwa_erp_private.eval_quote_line(ql2, rl2) ->> 'ok')::boolean;
            v_share := case when coalesce(v_base, 0) = 0 then null else (v_ev ->> 'net')::numeric / v_base end;
          elsif v_ch.allocation_policy = 'by_quantity' then
            if (select count(distinct ql2.unit) from public.pwa_erp_quote_lines ql2
                 where ql2.quote_id = v_q.id and ql2.line_status = 'quoted') > 1 then
              v_share := null;
            else
              select sum(ql2.offered_quantity) into v_base from public.pwa_erp_quote_lines ql2
               where ql2.quote_id = v_q.id and ql2.line_status = 'quoted' and ql2.offered_quantity is not null;
              v_share := case when coalesce(v_base, 0) = 0 then null else (v_ev ->> 'quantity')::numeric / v_base end;
            end if;
          else
            v_share := 1.0 / nullif((select count(*) from public.pwa_erp_quote_lines ql2
                                      where ql2.quote_id = v_q.id and ql2.line_status = 'quoted'), 0);
          end if;
          if v_share is null then
            v_reasons := v_reasons || ('costo_comun_' || v_ch.charge_type || '_no_prorrateable');
            v_alloc := null;
            exit;
          end if;
          v_alloc := v_alloc + v_charge_net * v_share;
        end loop;
        if v_alloc is null and v_outcome = 'comparable' then
          v_outcome := 'insufficient_information';
        end if;
      end if;

      v_row := jsonb_build_object(
        'rfq_line_id', v_rl.id, 'supplier_id', v_inv.supplier_id, 'quote_id', v_q.id, 'quote_line_id', v_ql.id,
        'outcome', v_outcome, 'reasons', to_jsonb(coalesce(v_reasons, '{}')),
        'unit', v_rl.unit,
        'normalized_quantity', v_ev ->> 'quantity',
        'coverage_pct', case when v_ev ->> 'quantity' is null then null
                             else round((v_ev ->> 'quantity')::numeric / v_rl.quantity * 100, 4) end,
        'unit_net_price', case when v_ev ->> 'unit_net' is null then null else round((v_ev ->> 'unit_net')::numeric, 4) end,
        'net_amount', case when v_ev ->> 'net' is null then null else round((v_ev ->> 'net')::numeric, 2) end,
        'vat_amount', case when v_ev ->> 'vat' is null then null else round((v_ev ->> 'vat')::numeric, 2) end,
        'allocated_charges', case when v_alloc is null then null else round(v_alloc, 2) end,
        'comparable_total', case when v_outcome = 'comparable'
                                 then round((v_ev ->> 'net')::numeric + coalesce(v_alloc, 0), 2) end,
        'amount_sources', coalesce(v_ev -> 'sources', '{}'::jsonb)
          || jsonb_build_object('original_price', v_ql.price, 'original_price_basis', v_ql.price_basis));
      v_rows := v_rows || v_row;
    end loop;

    -- Ranking por renglón entre comparables (empates por igualdad a 2 decimales).
    select min((x ->> 'comparable_total')::numeric), count(*) filter (where true)
      into v_best, v_nbest
      from jsonb_array_elements(v_rows) x where x ->> 'outcome' = 'comparable';
    select count(*) into v_nbest from jsonb_array_elements(v_rows) x
     where x ->> 'outcome' = 'comparable' and (x ->> 'comparable_total')::numeric = v_best;
    for v_row in select x from jsonb_array_elements(v_rows) x loop
      if v_row ->> 'outcome' = 'comparable' then
        select 1 + count(*) into v_rank from jsonb_array_elements(v_rows) y
         where y ->> 'outcome' = 'comparable'
           and (y ->> 'comparable_total')::numeric < (v_row ->> 'comparable_total')::numeric;
        v_row := v_row || jsonb_build_object(
          'rank', v_rank,
          'outcome', case when (v_row ->> 'comparable_total')::numeric = v_best
                          then case when v_nbest > 1 then 'tie_best' else 'best' end else 'comparable' end,
          'diff_vs_best_amount', (v_row ->> 'comparable_total')::numeric - v_best,
          'diff_vs_best_pct', case when v_best = 0 then null
                                   else round(((v_row ->> 'comparable_total')::numeric - v_best) / v_best * 100, 4) end);
      end if;
      v_out := v_out || v_row;
    end loop;
  end loop;

  return jsonb_build_object(
    'algorithm', pwa_erp_private.comparison_algorithm(),
    'lines', v_out,
    'summary', jsonb_build_object(
      'rfq_lines', (select count(*) from public.pwa_erp_rfq_lines where rfq_id = p_rfq_id),
      'lines_with_best', (select count(distinct x ->> 'rfq_line_id') from jsonb_array_elements(v_out) x
                           where x ->> 'outcome' in ('best', 'tie_best')),
      'lines_with_tie', (select count(distinct x ->> 'rfq_line_id') from jsonb_array_elements(v_out) x
                          where x ->> 'outcome' = 'tie_best'),
      'outcomes', (select coalesce(jsonb_object_agg(o, n), '{}'::jsonb)
                     from (select x ->> 'outcome' o, count(*) n from jsonb_array_elements(v_out) x group by 1) t),
      -- Totales por proveedor solo sobre SUS renglones comparables (no es un total de compra).
      'per_supplier', (select coalesce(jsonb_agg(jsonb_build_object('supplier_id', s, 'comparable_lines', n,
                          'comparable_total_own_lines', t, 'best_or_tie_lines', b) order by s), '[]'::jsonb)
                         from (select x ->> 'supplier_id' s,
                                      count(*) filter (where x ->> 'outcome' in ('best', 'tie_best', 'comparable')) n,
                                      sum((x ->> 'comparable_total')::numeric) t,
                                      count(*) filter (where x ->> 'outcome' in ('best', 'tie_best')) b
                                 from jsonb_array_elements(v_out) x group by 1) t)));
end $$;

-- Vista previa de solo lectura (sin persistir), útil en la UI.
create or replace function public.pwa_erp_preview_comparison(p_rfq_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v public.pwa_erp_rfqs;
begin
  select * into v from public.pwa_erp_rfqs where id = p_rfq_id;
  if not found then
    raise exception 'RFQ inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v.scenario_id, false);
  return pwa_erp_private.compute_comparison(p_rfq_id);
end $$;

-- ensure_due_comparisons: RFQ enviados (simulado o confirmado), no cancelados,
-- con deadline <= hora de negocio. Crea tareas idempotentes. NO genera correos.
create or replace function public.pwa_erp_ensure_due_comparisons(p_scenario_id uuid)
returns table (rfq_id uuid, run_id uuid, created boolean, input_fingerprint text)
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_rfq public.pwa_erp_rfqs;
  v_inputs jsonb;
  v_fp text;
  v_run uuid;
  v_created boolean;
begin
  perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  v_now := pwa_erp_private.business_now_of(p_scenario_id);
  for v_rfq in select * from public.pwa_erp_rfqs r
                where r.scenario_id = p_scenario_id and r.status in ('sent_simulated', 'sent_confirmed')
                  and r.deadline_at <= v_now
                order by r.deadline_at, r.id loop
    v_inputs := pwa_erp_private.comparison_inputs(v_rfq.id);
    v_fp := pwa_erp_private.sha256_hex(v_inputs);
    if exists (select 1 from public.pwa_erp_comparisons c
                where c.rfq_id = v_rfq.id and c.rfq_revision = v_rfq.revision and c.input_fingerprint = v_fp
                  and c.algorithm_version = pwa_erp_private.comparison_algorithm()) then
      continue;
    end if;
    select e.run_id, e.created into v_run, v_created
      from pwa_erp_private.enqueue_run(p_scenario_id, 'comparison', 'automatic', 'rfq', v_rfq.id, v_rfq.revision,
             v_inputs, 'comparison:' || v_rfq.id || ':r' || v_rfq.revision || ':' || v_fp || ':'
                       || pwa_erp_private.comparison_algorithm()) e;
    rfq_id := v_rfq.id; run_id := v_run; created := v_created; input_fingerprint := v_fp;
    return next;
  end loop;
end $$;

-- build_comparison: el trabajador materializa la comparativa (resultado numérico
-- y cambio de vigencia en la misma transacción). Si los insumos cambiaron, la
-- ejecución queda superseded y no se publica nada.
create or replace function public.pwa_erp_build_comparison(p_run_id uuid, p_worker text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
  v_rfq public.pwa_erp_rfqs;
  v_calc jsonb;
  v_id uuid;
  v_inputs jsonb;
begin
  r := pwa_erp_private.lock_owned_run(p_run_id, p_worker);
  if r.agent <> 'comparison' then
    raise exception 'La ejecución no es de comparativa' using errcode = '22023';
  end if;
  select * into v_rfq from public.pwa_erp_rfqs where id = r.entity_id for update;
  v_inputs := pwa_erp_private.comparison_inputs(v_rfq.id);
  if pwa_erp_private.sha256_hex(v_inputs) <> r.input_hash or v_rfq.status = 'cancelled' then
    perform pwa_erp_private.supersede_run(r, 'Cambiaron las ofertas o el RFQ: se generará otra comparativa');
    return jsonb_build_object('status', 'superseded');
  end if;
  select c.id into v_id from public.pwa_erp_comparisons c
   where c.rfq_id = v_rfq.id and c.rfq_revision = v_rfq.revision and c.input_fingerprint = r.input_hash
     and c.algorithm_version = pwa_erp_private.comparison_algorithm();
  if v_id is null then
    v_calc := pwa_erp_private.compute_comparison(v_rfq.id);
    update public.pwa_erp_comparisons set is_current = false, status = 'superseded'
     where rfq_id = v_rfq.id and is_current;
    insert into public.pwa_erp_comparisons
      (scenario_id, rfq_id, rfq_revision, input_fingerprint, algorithm_version, data_cutoff_at, business_now,
       result, input_snapshot, agent_run_id)
    values (r.scenario_id, v_rfq.id, v_rfq.revision, r.input_hash, pwa_erp_private.comparison_algorithm(),
            r.queued_at, r.business_now, v_calc -> 'summary', v_inputs, r.id)
    returning id into v_id;
    insert into public.pwa_erp_comparison_lines
      (scenario_id, comparison_id, rfq_line_id, supplier_id, quote_id, quote_line_id, outcome, rank, coverage_pct,
       normalized_quantity, unit, unit_net_price, net_amount, vat_amount, allocated_charges, comparable_total,
       diff_vs_best_amount, diff_vs_best_pct, is_comparable, amount_sources, reasons)
    select r.scenario_id, v_id, (x ->> 'rfq_line_id')::uuid, (x ->> 'supplier_id')::uuid, (x ->> 'quote_id')::uuid,
           (x ->> 'quote_line_id')::uuid, x ->> 'outcome', (x ->> 'rank')::integer, (x ->> 'coverage_pct')::numeric,
           (x ->> 'normalized_quantity')::numeric, x ->> 'unit', (x ->> 'unit_net_price')::numeric,
           (x ->> 'net_amount')::numeric, (x ->> 'vat_amount')::numeric, (x ->> 'allocated_charges')::numeric,
           (x ->> 'comparable_total')::numeric, (x ->> 'diff_vs_best_amount')::numeric,
           (x ->> 'diff_vs_best_pct')::numeric, x ->> 'outcome' in ('best', 'tie_best', 'comparable'),
           x -> 'amount_sources', array(select jsonb_array_elements_text(x -> 'reasons'))
      from jsonb_array_elements(v_calc -> 'lines') x;
  end if;
  update public.pwa_erp_agent_runs set result_refs = result_refs || jsonb_build_object('comparison_id', v_id)
   where id = r.id;
  perform pwa_erp_private.run_event(r.id, 'step_finished', 'Comparativa numérica materializada', jsonb_build_object('comparison_id', v_id), 'compute');
  return jsonb_build_object('status', 'computed', 'comparison_id', v_id);
end $$;

-- Comentario IA, separado del resultado numérico.
create or replace function public.pwa_erp_set_comparison_comment(
  p_comparison_id uuid, p_run_id uuid, p_worker text, p_comment text)
returns public.pwa_erp_comparisons
language plpgsql security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
  v public.pwa_erp_comparisons;
begin
  r := pwa_erp_private.lock_owned_run(p_run_id, p_worker);
  select * into v from public.pwa_erp_comparisons where id = p_comparison_id for update;
  if not found or v.scenario_id <> r.scenario_id or v.agent_run_id <> r.id then
    raise exception 'La comparativa no corresponde a esta ejecución' using errcode = 'P0001';
  end if;
  if not v.is_current then
    raise exception 'La comparativa ya no es vigente' using errcode = '40001';
  end if;
  update public.pwa_erp_comparisons
     set ai_comment = left(p_comment, 6000), ai_comment_run_id = r.id, ai_commented_at = now()
   where id = p_comparison_id returning * into v;
  return v;
end $$;
