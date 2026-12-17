-- =============================================================================
-- Agente 1: iniciar (o repetir) la búsqueda de una requisición YA enviada.
-- Hasta ahora la búsqueda solo se encolaba al enviar o al revisar un renglón: las
-- requisiciones de la semilla (que no crea ejecuciones) no se podían buscar nunca.
-- - Si ya hay una búsqueda en cola o en curso, se devuelve esa (no se duplica).
-- - No cambia requisitos ni aprobaciones; al publicar no se pisa lo ya aprobado.
-- =============================================================================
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
  if v_req.status not in ('submitted', 'in_sourcing', 'ready_for_rfq', 'partially_ordered') then
    raise exception 'La requisición % está en estado %: no admite búsqueda de proveedores', v_req.number, v_req.status
      using errcode = 'P0001';
  end if;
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

revoke all on function public.pwa_erp_request_sourcing(uuid) from public, anon;
grant execute on function public.pwa_erp_request_sourcing(uuid) to authenticated, service_role;
