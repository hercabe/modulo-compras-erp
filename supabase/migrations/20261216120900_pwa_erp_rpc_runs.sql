-- =============================================================================
-- PWA ERP · 09 RPC: ciclo de vida de agent_runs
-- Contrato para el trabajador servidor (prompt 2):
--   1. pwa_erp_claim_agent_run(worker, agents[])         -> toma una ejecución (lease)
--   2. pwa_erp_heartbeat_agent_run(run, worker)           -> extiende el lease
--   3. pwa_erp_publish_*(run, worker, payload)            -> publica resultados de forma atómica
--   4. pwa_erp_complete_agent_run(run, worker, status...) -> cierra (o superseded si cambió el snapshot)
-- =============================================================================

create or replace function pwa_erp_private.assert_worker_or_owner()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not (pwa_erp_private.is_owner() or pwa_erp_private.is_privileged()) then
    raise exception 'Sin permiso' using errcode = '42501';
  end if;
end $$;

create or replace function pwa_erp_private.sanitize_error(p text)
returns text language sql immutable set search_path = '' as $$
  select left(regexp_replace(coalesce(p, ''),
    '(bearer\s+[A-Za-z0-9._~+/=-]+|sk-[A-Za-z0-9_-]{8,}|sb_secret_[A-Za-z0-9_-]+|sb_publishable_[A-Za-z0-9_-]+|ya29\.[A-Za-z0-9._-]+|1//[A-Za-z0-9._-]{10,}|eyJ[A-Za-z0-9._-]{20,})',
    '[redactado]', 'gi'), 1000)
$$;

-- Snapshot vigente de la entidad de una ejecución (para detectar resultados obsoletos).
-- Las funciones de snapshot por agente se definen en migraciones posteriores.
create or replace function pwa_erp_private.current_run_snapshot(r public.pwa_erp_agent_runs)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  return case r.agent
    when 'sourcing'           then pwa_erp_private.requisition_snapshot(r.entity_id)
    when 'purchase_planning'  then pwa_erp_private.planning_snapshot(r.scenario_id, r.input_snapshot -> 'filters')
    when 'comparison'         then pwa_erp_private.comparison_inputs(r.entity_id)
    when 'rfq_drafting'       then pwa_erp_private.rfq_snapshot(r.entity_id)
    when 'delivery_follow_up' then pwa_erp_private.follow_up_snapshot(r.scenario_id, r.entity_id)
  end;
end $$;

create or replace function pwa_erp_private.run_is_stale(r public.pwa_erp_agent_runs)
returns boolean language sql stable security definer set search_path = '' as $$
  select pwa_erp_private.sha256_hex(pwa_erp_private.current_run_snapshot(r)) <> r.input_hash
$$;

-- Bloquea una ejecución que debe estar en curso y pertenecer al trabajador.
create or replace function pwa_erp_private.lock_owned_run(p_run_id uuid, p_worker text)
returns public.pwa_erp_agent_runs
language plpgsql security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
begin
  perform pwa_erp_private.assert_worker_or_owner();
  select * into r from public.pwa_erp_agent_runs where id = p_run_id for update;
  if not found then
    raise exception 'Ejecución inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(r.scenario_id, false);
  if r.status <> 'running' or r.lease_owner is distinct from p_worker then
    raise exception 'La ejecución % no está en curso para el trabajador % (estado %)', p_run_id, p_worker, r.status
      using errcode = '40001';
  end if;
  if r.lease_expires_at < now() then
    raise exception 'El lease de la ejecución % venció', p_run_id using errcode = '40001';
  end if;
  return r;
end $$;

-- Marca superseded una ejecución cuyos insumos cambiaron.
create or replace function pwa_erp_private.supersede_run(r public.pwa_erp_agent_runs, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.pwa_erp_agent_runs set status = 'superseded',
         result_refs = result_refs || jsonb_build_object('superseded_reason', p_reason)
   where id = r.id;
  perform pwa_erp_private.run_event(r.id, 'superseded', p_reason);
end $$;

create or replace function public.pwa_erp_claim_agent_run(
  p_worker text, p_agents text[] default null, p_scenario_id uuid default null, p_lease_seconds integer default null)
returns setof public.pwa_erp_agent_runs
language plpgsql security definer set search_path = '' as $$
declare
  v_settings public.pwa_erp_settings;
  v_run public.pwa_erp_agent_runs;
  v_lease integer;
  v_owner uuid;
begin
  perform pwa_erp_private.assert_worker_or_owner();
  if p_worker is null or p_worker !~ '^[A-Za-z0-9._:-]{3,80}$' then
    raise exception 'Identificador de trabajador inválido' using errcode = '22023';
  end if;
  if p_scenario_id is not null then
    perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  end if;
  select * into v_settings from public.pwa_erp_settings where id;
  v_owner := v_settings.owner_user_id;
  v_lease := coalesce(p_lease_seconds, v_settings.run_lease_seconds, 300);

  -- Recuperar leases vencidos.
  for v_run in
    select r.* from public.pwa_erp_agent_runs r
      join public.pwa_erp_scenarios sc on sc.id = r.scenario_id and sc.owner_id = v_owner
     where r.status = 'running' and r.lease_expires_at < now()
     for update of r skip locked
  loop
    if v_run.attempts < v_run.max_attempts then
      update public.pwa_erp_agent_runs set status = 'queued' where id = v_run.id;
      perform pwa_erp_private.run_event(v_run.id, 'lease_expired', 'Lease vencido; vuelve a la cola');
    else
      update public.pwa_erp_agent_runs set status = 'failed', error_code = 'lease_expired',
             error_message = 'Se agotaron los intentos sin completar' where id = v_run.id;
      perform pwa_erp_private.run_event(v_run.id, 'failed', 'Lease vencido sin intentos restantes');
    end if;
  end loop;

  if (select count(*) from public.pwa_erp_agent_runs r
        join public.pwa_erp_scenarios sc on sc.id = r.scenario_id and sc.owner_id = v_owner
       where r.status = 'running') >= v_settings.max_concurrent_runs then
    return;
  end if;
  if (select count(*) from public.pwa_erp_agent_runs r
        join public.pwa_erp_scenarios sc on sc.id = r.scenario_id and sc.owner_id = v_owner
       where r.started_at > now() - interval '1 hour') >= v_settings.max_runs_per_hour then
    return;
  end if;

  select r.* into v_run from public.pwa_erp_agent_runs r
    join public.pwa_erp_scenarios sc on sc.id = r.scenario_id and sc.owner_id = v_owner and sc.status = 'active'
   where r.status = 'queued'
     and (p_agents is null or r.agent = any (p_agents))
     and (p_scenario_id is null or r.scenario_id = p_scenario_id)
   order by r.queued_at, r.id
   for update of r skip locked
   limit 1;
  if not found then
    return;
  end if;

  update public.pwa_erp_agent_runs
     set status = 'running', attempts = attempts + 1, lease_owner = p_worker,
         lease_expires_at = now() + make_interval(secs => v_lease), heartbeat_at = now(),
         started_at = coalesce(started_at, now()), finished_at = null
   where id = v_run.id
  returning * into v_run;
  perform pwa_erp_private.run_event(v_run.id, 'claimed', null,
    jsonb_build_object('worker', p_worker, 'attempt', v_run.attempts));

  if v_run.agent = 'sourcing' then
    perform pwa_erp_private.begin_trusted_write();
    update public.pwa_erp_requisitions set status = 'in_sourcing'
     where id = v_run.entity_id and status = 'submitted';
  end if;
  return next v_run;
end $$;

create or replace function public.pwa_erp_heartbeat_agent_run(
  p_run_id uuid, p_worker text, p_runtime_run_id text default null, p_lease_seconds integer default null)
returns public.pwa_erp_agent_runs
language plpgsql security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
begin
  r := pwa_erp_private.lock_owned_run(p_run_id, p_worker);
  update public.pwa_erp_agent_runs
     set heartbeat_at = now(),
         lease_expires_at = now() + make_interval(secs => coalesce(p_lease_seconds,
                              (select run_lease_seconds from public.pwa_erp_settings where id), 300)),
         runtime_run_id = coalesce(p_runtime_run_id, runtime_run_id)
   where id = p_run_id
  returning * into r;
  return r;
end $$;

create or replace function public.pwa_erp_add_run_event(
  p_run_id uuid, p_worker text, p_event_type text, p_step text default null,
  p_message text default null, p_data jsonb default '{}'::jsonb, p_duration_ms integer default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform pwa_erp_private.lock_owned_run(p_run_id, p_worker);
  if p_event_type not in ('step_started', 'step_finished', 'heartbeat', 'note') then
    raise exception 'Tipo de evento no permitido para el trabajador: %', p_event_type using errcode = '22023';
  end if;
  perform pwa_erp_private.run_event(p_run_id, p_event_type, pwa_erp_private.sanitize_error(p_message),
    p_data, p_step, p_duration_ms);
end $$;

create or replace function public.pwa_erp_complete_agent_run(
  p_run_id uuid, p_worker text, p_status text,
  p_result_refs jsonb default '{}'::jsonb, p_provider text default null, p_model text default null,
  p_error_code text default null, p_error_message text default null, p_retryable boolean default false)
returns public.pwa_erp_agent_runs
language plpgsql security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
  v_target text := p_status;
begin
  r := pwa_erp_private.lock_owned_run(p_run_id, p_worker);
  if p_status not in ('succeeded', 'waiting_review', 'failed', 'needs_reconciliation') then
    raise exception 'Estado final inválido: %', p_status using errcode = '22023';
  end if;
  if p_status in ('succeeded', 'waiting_review') and pwa_erp_private.run_is_stale(r) then
    perform pwa_erp_private.supersede_run(r, 'Los datos de entrada cambiaron durante la ejecución');
    select * into r from public.pwa_erp_agent_runs where id = p_run_id;
    return r;
  end if;
  if p_status = 'failed' and p_retryable and r.attempts < r.max_attempts then
    v_target := 'queued';
  end if;
  update public.pwa_erp_agent_runs
     set status = v_target,
         result_refs = result_refs || coalesce(p_result_refs, '{}'::jsonb),
         provider = coalesce(p_provider, provider),
         model = coalesce(p_model, model),
         error_code = case when p_status = 'failed' or p_status = 'needs_reconciliation' then p_error_code else null end,
         error_message = case when p_error_message is null then null else pwa_erp_private.sanitize_error(p_error_message) end
   where id = p_run_id
  returning * into r;
  perform pwa_erp_private.run_event(p_run_id,
    case when v_target = 'queued' then 'retry_scheduled' else v_target end,
    case when p_error_message is null then null else pwa_erp_private.sanitize_error(p_error_message) end,
    jsonb_build_object('result_refs', coalesce(p_result_refs, '{}'::jsonb)));
  return r;
end $$;

create or replace function public.pwa_erp_cancel_agent_run(p_run_id uuid, p_reason text default null)
returns public.pwa_erp_agent_runs
language plpgsql security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
begin
  select * into r from public.pwa_erp_agent_runs where id = p_run_id for update;
  if not found then
    raise exception 'Ejecución inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(r.scenario_id, false);
  update public.pwa_erp_agent_runs set status = 'cancelled' where id = p_run_id returning * into r;
  perform pwa_erp_private.run_event(p_run_id, 'cancelled', p_reason);
  perform pwa_erp_private.audit(r.scenario_id, 'agent_run.cancelled', 'agent_run', r.id, null, 'cancelled',
    r.version - 1, r.version, jsonb_build_object('reason', p_reason));
  return r;
end $$;

create or replace function public.pwa_erp_retry_agent_run(p_run_id uuid)
returns public.pwa_erp_agent_runs
language plpgsql security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
begin
  select * into r from public.pwa_erp_agent_runs where id = p_run_id for update;
  if not found then
    raise exception 'Ejecución inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(r.scenario_id, true);
  if r.status <> 'failed' then
    raise exception 'Solo se reintenta una ejecución fallida' using errcode = 'P0001';
  end if;
  if pwa_erp_private.run_is_stale(r) then
    raise exception 'Los datos cambiaron desde esta ejecución: crear una nueva' using errcode = 'P0001';
  end if;
  update public.pwa_erp_agent_runs set status = 'queued', max_attempts = least(attempts + 1, 10)
   where id = p_run_id returning * into r;
  perform pwa_erp_private.run_event(p_run_id, 'retry_scheduled', 'Reintento manual');
  perform pwa_erp_private.audit(r.scenario_id, 'agent_run.retried', 'agent_run', r.id, 'failed', 'queued',
    r.version - 1, r.version);
  return r;
end $$;
