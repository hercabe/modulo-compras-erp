-- =============================================================================
-- PWA ERP · 03 Ejecuciones de agentes (agent_runs) y sus eventos
-- La BD solo registra trabajo pendiente; IA, búsquedas y Gmail se ejecutan en
-- el trabajador servidor (prompt 2), fuera de transacciones SQL.
-- =============================================================================

create table public.pwa_erp_agent_runs (
  id                 uuid primary key default gen_random_uuid(),
  scenario_id        uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  agent              text not null check (agent in
                       ('sourcing', 'purchase_planning', 'rfq_drafting', 'comparison', 'delivery_follow_up')),
  trigger_kind       text not null check (trigger_kind in ('automatic', 'manual')),
  entity_type        text not null check (entity_type in
                       ('requisition', 'purchase_plan', 'planning_request', 'rfq', 'purchase_order', 'supplier')),
  entity_id          uuid,
  entity_version     integer,
  input_snapshot     jsonb not null default '{}'::jsonb check (jsonb_typeof(input_snapshot) = 'object'),
  input_hash         text not null check (input_hash ~ '^[0-9a-f]{64}$'),
  business_now       timestamptz not null,
  idempotency_key    text not null check (length(idempotency_key) between 8 and 200),
  status             text not null default 'queued' check (status in
                       ('queued', 'running', 'waiting_review', 'succeeded', 'failed', 'cancelled',
                        'superseded', 'needs_reconciliation')),
  provider           text,
  model              text,
  attempts           integer not null default 0 check (attempts >= 0),
  max_attempts       integer not null default 3 check (max_attempts between 1 and 10),
  runtime_run_id     text,
  lease_owner        text,
  lease_expires_at   timestamptz,
  heartbeat_at       timestamptz,
  queued_at          timestamptz not null default now(),
  started_at         timestamptz,
  finished_at        timestamptz,
  error_code         text check (error_code is null or error_code ~ '^[a-z0-9_.:-]{1,80}$'),
  error_message      text check (error_message is null or length(error_message) <= 1000),
  result_refs        jsonb not null default '{}'::jsonb check (jsonb_typeof(result_refs) = 'object'),
  superseded_by_run_id uuid,
  requested_by       uuid,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  version            integer not null default 1,
  unique (scenario_id, idempotency_key),
  unique (scenario_id, id),
  foreign key (scenario_id, superseded_by_run_id) references public.pwa_erp_agent_runs (scenario_id, id),
  check (status <> 'running' or (lease_owner is not null and lease_expires_at is not null)),
  check (attempts <= max_attempts)
);
comment on table public.pwa_erp_agent_runs is
  'Cola y bitácora de ejecuciones de los cinco agentes. idempotency_key única por escenario. Sin razonamiento privado, secretos ni tokens.';
create index pwa_erp_agent_runs_queue_idx on public.pwa_erp_agent_runs (status, queued_at)
  where status in ('queued', 'running');
create index pwa_erp_agent_runs_entity_idx on public.pwa_erp_agent_runs (scenario_id, entity_type, entity_id, created_at desc);
select pwa_erp_private.install_std_triggers('public.pwa_erp_agent_runs', true);

create or replace function pwa_erp_private.tg_agent_run_transition()
returns trigger language plpgsql set search_path = '' as $$
declare
  ok boolean;
begin
  if new.status = old.status then
    return new;
  end if;
  ok := case old.status
    when 'queued'               then new.status in ('running', 'cancelled', 'superseded')
    when 'running'              then new.status in ('succeeded', 'failed', 'waiting_review', 'superseded',
                                                    'needs_reconciliation', 'queued', 'cancelled')
    when 'waiting_review'       then new.status in ('succeeded', 'superseded', 'cancelled')
    when 'failed'               then new.status in ('queued', 'cancelled')
    when 'needs_reconciliation' then new.status in ('succeeded', 'failed', 'cancelled')
    else false
  end;
  if not ok then
    raise exception 'Transición de ejecución inválida: % -> %', old.status, new.status using errcode = 'P0001';
  end if;
  if new.status <> 'running' then
    new.lease_owner := null;
    new.lease_expires_at := null;
  end if;
  if new.status in ('succeeded', 'failed', 'cancelled', 'superseded', 'waiting_review', 'needs_reconciliation')
     and new.finished_at is null then
    new.finished_at := now();
  end if;
  return new;
end $$;
create trigger trg_pwa_erp_agent_runs_transition before update of status on public.pwa_erp_agent_runs
  for each row execute function pwa_erp_private.tg_agent_run_transition();

create table public.pwa_erp_agent_run_events (
  id           bigint generated always as identity primary key,
  scenario_id  uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  run_id       uuid not null,
  event_type   text not null check (event_type in
                 ('dispatched', 'claimed', 'step_started', 'step_finished', 'heartbeat', 'lease_expired',
                  'waiting_review', 'succeeded', 'failed', 'cancelled', 'superseded', 'needs_reconciliation',
                  'retry_scheduled', 'note')),
  step         text check (step is null or length(step) <= 80),
  message      text check (message is null or length(message) <= 2000),
  data         jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object'),
  duration_ms  integer check (duration_ms is null or duration_ms >= 0),
  occurred_at  timestamptz not null default now(),
  foreign key (scenario_id, run_id) references public.pwa_erp_agent_runs (scenario_id, id) on delete cascade
);
comment on table public.pwa_erp_agent_run_events is
  'Pasos, tiempos y resumen operativo. Prohibido: razonamiento privado del modelo, secretos, tokens.';
create index pwa_erp_agent_run_events_run_idx on public.pwa_erp_agent_run_events (run_id, id);

create or replace function pwa_erp_private.run_event(
  p_run_id uuid, p_event_type text, p_message text default null, p_data jsonb default '{}'::jsonb,
  p_step text default null, p_duration_ms integer default null)
returns void language sql security definer set search_path = '' as $$
  insert into public.pwa_erp_agent_run_events (scenario_id, run_id, event_type, message, data, step, duration_ms)
  select r.scenario_id, r.id, p_event_type, left(p_message, 2000), coalesce(p_data, '{}'::jsonb), p_step, p_duration_ms
    from public.pwa_erp_agent_runs r where r.id = p_run_id
$$;

create or replace function pwa_erp_private.sha256_hex(p jsonb)
returns text language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(coalesce(p, 'null'::jsonb)::text, 'UTF8')), 'hex')
$$;

-- Encola una ejecución de forma idempotente. Devuelve (run_id, created).
create or replace function pwa_erp_private.enqueue_run(
  p_scenario_id uuid, p_agent text, p_trigger text, p_entity_type text, p_entity_id uuid,
  p_entity_version integer, p_snapshot jsonb, p_idempotency_key text)
returns table (run_id uuid, created boolean)
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_max integer;
begin
  select coalesce((select max_run_attempts from public.pwa_erp_settings where id), 3) into v_max;
  insert into public.pwa_erp_agent_runs
    (scenario_id, agent, trigger_kind, entity_type, entity_id, entity_version,
     input_snapshot, input_hash, business_now, idempotency_key, max_attempts, requested_by)
  values
    (p_scenario_id, p_agent, p_trigger, p_entity_type, p_entity_id, p_entity_version,
     p_snapshot, pwa_erp_private.sha256_hex(p_snapshot), pwa_erp_private.business_now_of(p_scenario_id),
     p_idempotency_key, v_max, auth.uid())
  on conflict (scenario_id, idempotency_key) do nothing
  returning id into v_id;
  if v_id is not null then
    perform pwa_erp_private.run_event(v_id, 'dispatched', 'Ejecución encolada',
      jsonb_build_object('agent', p_agent, 'trigger', p_trigger));
    return query select v_id, true;
  else
    return query select r.id, false from public.pwa_erp_agent_runs r
      where r.scenario_id = p_scenario_id and r.idempotency_key = p_idempotency_key;
  end if;
end $$;
