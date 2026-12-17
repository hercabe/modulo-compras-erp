-- =============================================================================
-- RFQ en borrador: sincronizar invitaciones con los datos actuales
-- Antes: la invitación copiaba el email del proveedor al crearse y no había forma
-- de sumar proveedores aprobados después. Un RFQ con proveedores sin email quedaba
-- trabado (0 correos, nunca "borradores listos").
-- Ahora:
--   - pwa_erp_sync_rfq_invitations (acción explícita del docente): completa el email
--     de invitaciones sin contacto y suma a los proveedores aprobados después.
--   - pwa_erp_request_rfq_drafts completa los emails antes de redactar (no suma proveedores).
--   - "Borradores listos" considera solo a los invitados con email.
-- =============================================================================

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
     where p_add_suppliers and rl.rfq_id = v.id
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

create or replace function public.pwa_erp_sync_rfq_invitations(p_rfq_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_rfqs;
begin
  perform pwa_erp_private.require_owner();
  v := pwa_erp_private.lock_rfq(p_rfq_id, null);
  if v.status <> 'draft' then
    raise exception 'Solo se actualizan los invitados de un RFQ en borrador (reabrilo primero)' using errcode = 'P0001';
  end if;
  return pwa_erp_private.sync_rfq_invitations(v.id, true);
end $$;

-- Redactar: completa primero los emails cargados después; informa quiénes siguen sin email.
create or replace function public.pwa_erp_request_rfq_drafts(p_rfq_id uuid, p_expected_version integer)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_rfqs;
  v_run uuid;
  v_created boolean;
  v_snap jsonb;
  v_sync jsonb;
begin
  perform pwa_erp_private.require_owner();
  v := pwa_erp_private.lock_rfq(p_rfq_id, p_expected_version);
  if v.status <> 'draft' then
    raise exception 'Solo un RFQ en borrador genera borradores de correo' using errcode = 'P0001';
  end if;
  v_sync := pwa_erp_private.sync_rfq_invitations(v.id, false); -- solo completa emails; no suma proveedores
  if not exists (select 1 from public.pwa_erp_rfq_invitations where rfq_id = v.id and status = 'active') then
    raise exception 'El RFQ no tiene proveedores invitados' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.pwa_erp_rfq_invitations
                  where rfq_id = v.id and status = 'active' and contact_email is not null) then
    raise exception 'Ningún proveedor invitado tiene email. Cargá el contacto en Agente 1 · Proveedores («Cargar contacto verificado») o aprobá proveedores con email, y volvé a redactar.'
      using errcode = 'P0001';
  end if;
  v_snap := pwa_erp_private.rfq_snapshot(v.id);
  select e.run_id, e.created into v_run, v_created
    from pwa_erp_private.enqueue_run(v.scenario_id, 'rfq_drafting', 'manual', 'rfq', v.id, v.revision, v_snap,
           'rfq_drafting:' || v.id || ':r' || v.revision || ':' || pwa_erp_private.sha256_hex(v_snap)) e;
  return jsonb_build_object('run_id', v_run, 'created', v_created) || v_sync
    || jsonb_build_object('without_email', (select count(*) from public.pwa_erp_rfq_invitations
                                             where rfq_id = v.id and status = 'active' and contact_email is null));
end $$;

-- "Borradores listos": todos los invitados CON email tienen su borrador creado en Gmail.
-- Los invitados sin email no bloquean (no hay a quién escribirle).
create or replace function pwa_erp_private.refresh_rfq_drafts_ready(p_rfq_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.pwa_erp_rfqs where id = p_rfq_id and status = 'draft')
     and exists (select 1 from public.pwa_erp_rfq_invitations
                  where rfq_id = p_rfq_id and status = 'active' and contact_email is not null)
     and not exists (
       select 1 from public.pwa_erp_rfq_invitations i
        where i.rfq_id = p_rfq_id and i.status = 'active' and i.contact_email is not null
          and not exists (select 1 from public.pwa_erp_mail_drafts d
                           where d.rfq_id = p_rfq_id and d.supplier_id = i.supplier_id and d.status = 'created')) then
    perform pwa_erp_private.begin_trusted_write();
    update public.pwa_erp_rfqs set status = 'drafts_ready' where id = p_rfq_id;
  end if;
end $$;

revoke all on function public.pwa_erp_sync_rfq_invitations(uuid) from public, anon;
grant execute on function public.pwa_erp_sync_rfq_invitations(uuid) to authenticated, service_role;
revoke all on function pwa_erp_private.sync_rfq_invitations(uuid, boolean) from public, anon, authenticated, service_role;
