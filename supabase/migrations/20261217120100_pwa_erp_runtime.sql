-- =============================================================================
-- Runtime de agentes (prompt 2) — migración ADITIVA. No borra ni reescribe datos.
--   1. Outbox de despacho en agent_runs (la fila es el trabajo; el despacho al
--      runtime durable se registra aparte y puede reintentarse).
--   2. Claim de una ejecución puntual (el workflow recibe su run_id).
--   3. Reclamos de entrega con selección explícita de renglones.
--   4. Credenciales Gmail: acceso solo del servidor (service_role) vía RPC.
--   5. Parámetros de búsqueda y territorio configurables.
--   6. Identidad de proveedores reales por dominio (evita duplicados).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Outbox de despacho
-- -----------------------------------------------------------------------------
alter table public.pwa_erp_agent_runs
  add column dispatch_status   text not null default 'pending'
                               check (dispatch_status in ('pending', 'dispatched', 'failed')),
  add column dispatched_at     timestamptz,
  add column dispatch_attempts integer not null default 0 check (dispatch_attempts >= 0),
  add column dispatch_error    text check (dispatch_error is null or length(dispatch_error) <= 500);

-- Tipos de evento nuevos (se conserva la lista previa completa).
do $$
declare v_con text;
begin
  select conname into v_con from pg_constraint
   where conrelid = 'public.pwa_erp_agent_run_events'::regclass and contype = 'c'
     and pg_get_constraintdef(oid) like '%event_type%';
  execute format('alter table public.pwa_erp_agent_run_events drop constraint %I', v_con);
end $$;
alter table public.pwa_erp_agent_run_events add constraint pwa_erp_agent_run_events_event_type_check
  check (event_type in
    ('dispatched', 'claimed', 'step_started', 'step_finished', 'heartbeat', 'lease_expired',
     'waiting_review', 'succeeded', 'failed', 'cancelled', 'superseded', 'needs_reconciliation',
     'retry_scheduled', 'note', 'runtime_dispatched', 'runtime_dispatch_failed', 'tool_call', 'warning'));

create index pwa_erp_agent_runs_dispatch_idx
  on public.pwa_erp_agent_runs (scenario_id, dispatch_status, queued_at) where status = 'queued';

create or replace function public.pwa_erp_mark_run_dispatched(p_run_id uuid, p_runtime_run_id text)
returns void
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
  if p_runtime_run_id is null or p_runtime_run_id !~ '^[A-Za-z0-9._:-]{3,120}$' then
    raise exception 'Identificador de runtime inválido' using errcode = '22023';
  end if;
  update public.pwa_erp_agent_runs
     set dispatch_status = 'dispatched', dispatched_at = now(), dispatch_attempts = dispatch_attempts + 1,
         dispatch_error = null,
         -- Si ya está en curso, el workflow que la reclamó registró su propio id.
         runtime_run_id = case when status = 'queued' then p_runtime_run_id else runtime_run_id end
   where id = p_run_id;
  perform pwa_erp_private.run_event(p_run_id, 'runtime_dispatched', 'Despachada al runtime durable',
    jsonb_build_object('runtime_run_id', p_runtime_run_id, 'attempt', r.dispatch_attempts + 1));
end $$;

create or replace function public.pwa_erp_mark_run_dispatch_failed(p_run_id uuid, p_error text)
returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
  v_err text := left(pwa_erp_private.sanitize_error(p_error), 500);
begin
  perform pwa_erp_private.assert_worker_or_owner();
  select * into r from public.pwa_erp_agent_runs where id = p_run_id for update;
  if not found then
    raise exception 'Ejecución inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(r.scenario_id, false);
  update public.pwa_erp_agent_runs
     set dispatch_status = 'failed', dispatch_attempts = dispatch_attempts + 1, dispatch_error = v_err
   where id = p_run_id and status = 'queued';
  perform pwa_erp_private.run_event(p_run_id, 'runtime_dispatch_failed',
    'No se pudo despachar al runtime; queda pendiente de reintento', jsonb_build_object('error', v_err));
end $$;

-- Ejecuciones a (re)despachar: nunca despachadas, con despacho fallido, o
-- despachadas hace rato sin que ningún workflow las haya tomado; además las
-- que quedaron "running" con lease vencido (el claim por id las recupera).
create or replace function public.pwa_erp_runs_needing_dispatch(
  p_scenario_id uuid, p_stale_seconds integer default 180, p_limit integer default 20)
returns setof public.pwa_erp_agent_runs
language plpgsql stable security definer set search_path = '' as $$
begin
  perform pwa_erp_private.assert_worker_or_owner();
  perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  return query
  select r.* from public.pwa_erp_agent_runs r
   where r.scenario_id = p_scenario_id
     and r.dispatch_attempts < 20
     and ((r.status = 'queued'
            and (r.dispatch_status in ('pending', 'failed') and r.queued_at < now() - interval '3 seconds'
                 or r.dispatch_status = 'dispatched'
                    and r.dispatched_at < now() - make_interval(secs => greatest(p_stale_seconds, 30))))
          or (r.status = 'running' and r.lease_expires_at < now()))
   order by r.queued_at
   limit least(greatest(p_limit, 1), 50);
end $$;

-- -----------------------------------------------------------------------------
-- 2. Claim de una ejecución puntual
--    Devuelve {claimed, reason, run}. Idempotente para el mismo trabajador
--    (reintento de un paso): si ya la tiene con lease vigente, la reanuda.
-- -----------------------------------------------------------------------------
create or replace function public.pwa_erp_claim_agent_run_by_id(
  p_run_id uuid, p_worker text, p_lease_seconds integer default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_settings public.pwa_erp_settings;
  r public.pwa_erp_agent_runs;
  v_lease integer;
  v_sc public.pwa_erp_scenarios;
begin
  perform pwa_erp_private.assert_worker_or_owner();
  if p_worker is null or p_worker !~ '^[A-Za-z0-9._:-]{3,80}$' then
    raise exception 'Identificador de trabajador inválido' using errcode = '22023';
  end if;
  select * into r from public.pwa_erp_agent_runs where id = p_run_id for update skip locked;
  if not found then
    if exists (select 1 from public.pwa_erp_agent_runs where id = p_run_id) then
      return jsonb_build_object('claimed', false, 'reason', 'busy');
    end if;
    return jsonb_build_object('claimed', false, 'reason', 'not_found');
  end if;
  v_sc := pwa_erp_private.assert_scenario(r.scenario_id, false);
  if v_sc.status <> 'active' then
    return jsonb_build_object('claimed', false, 'reason', 'scenario_inactive');
  end if;
  select * into v_settings from public.pwa_erp_settings where id;
  v_lease := coalesce(p_lease_seconds, v_settings.run_lease_seconds, 300);

  if r.status = 'running' and r.lease_owner = p_worker and r.lease_expires_at >= now() then
    update public.pwa_erp_agent_runs
       set lease_expires_at = now() + make_interval(secs => v_lease), heartbeat_at = now()
     where id = r.id returning * into r;
    return jsonb_build_object('claimed', true, 'reason', 'resumed', 'run', to_jsonb(r));
  end if;
  if r.status = 'running' and r.lease_expires_at >= now() then
    return jsonb_build_object('claimed', false, 'reason', 'running_elsewhere');
  end if;
  if r.status = 'running' then
    -- Lease vencido: vuelve a la cola o falla si no quedan intentos.
    if r.attempts >= r.max_attempts then
      update public.pwa_erp_agent_runs set status = 'failed', error_code = 'lease_expired',
             error_message = 'Se agotaron los intentos sin completar' where id = r.id;
      perform pwa_erp_private.run_event(r.id, 'failed', 'Lease vencido sin intentos restantes');
      return jsonb_build_object('claimed', false, 'reason', 'attempts_exhausted');
    end if;
    update public.pwa_erp_agent_runs set status = 'queued' where id = r.id returning * into r;
    perform pwa_erp_private.run_event(r.id, 'lease_expired', 'Lease vencido; se retoma');
  end if;
  if r.status <> 'queued' then
    return jsonb_build_object('claimed', false, 'reason', 'status:' || r.status);
  end if;

  if (select count(*) from public.pwa_erp_agent_runs x
        join public.pwa_erp_scenarios sc on sc.id = x.scenario_id and sc.owner_id = v_sc.owner_id
       where x.status = 'running' and x.lease_expires_at >= now()) >= v_settings.max_concurrent_runs then
    return jsonb_build_object('claimed', false, 'reason', 'concurrency_limit');
  end if;
  if (select count(*) from public.pwa_erp_agent_runs x
        join public.pwa_erp_scenarios sc on sc.id = x.scenario_id and sc.owner_id = v_sc.owner_id
       where x.started_at > now() - interval '1 hour') >= v_settings.max_runs_per_hour then
    return jsonb_build_object('claimed', false, 'reason', 'hourly_limit');
  end if;

  update public.pwa_erp_agent_runs
     set status = 'running', attempts = attempts + 1, lease_owner = p_worker,
         lease_expires_at = now() + make_interval(secs => v_lease), heartbeat_at = now(),
         started_at = coalesce(started_at, now()), finished_at = null,
         runtime_run_id = coalesce(runtime_run_id, p_worker)
   where id = r.id
  returning * into r;
  perform pwa_erp_private.run_event(r.id, 'claimed', null, jsonb_build_object('worker', p_worker, 'attempt', r.attempts));

  if r.agent = 'sourcing' then
    update public.pwa_erp_requisitions set status = 'in_sourcing'
     where id = r.entity_id and status = 'submitted';
  end if;
  return jsonb_build_object('claimed', true, 'reason', 'claimed', 'run', to_jsonb(r));
end $$;

-- Estado liviano para puntos seguros de cancelación cooperativa.
create or replace function public.pwa_erp_run_status(p_run_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
begin
  perform pwa_erp_private.assert_worker_or_owner();
  select * into r from public.pwa_erp_agent_runs where id = p_run_id;
  if not found then
    return jsonb_build_object('exists', false);
  end if;
  perform pwa_erp_private.assert_scenario(r.scenario_id, false);
  return jsonb_build_object('exists', true, 'status', r.status, 'lease_owner', r.lease_owner,
                            'stale', case when r.status = 'running' then pwa_erp_private.run_is_stale(r) end);
end $$;

-- -----------------------------------------------------------------------------
-- 3. Reclamos con selección explícita de renglones de OC
-- -----------------------------------------------------------------------------
create or replace function pwa_erp_private.follow_up_selection_snapshot(
  p_scenario_id uuid, p_supplier_id uuid, p_po_line_ids uuid[])
returns jsonb language sql stable security definer set search_path = '' as $$
  with bd as (select pwa_erp_private.business_date_of(p_scenario_id) as d),
  sel as (select distinct unnest(p_po_line_ids) as id)
  select jsonb_build_object(
    'supplier_id', p_supplier_id,
    'business_date', (select d from bd),
    'selection', coalesce((select jsonb_agg(id order by id) from sel), '[]'::jsonb),
    'lines', coalesce(jsonb_agg(jsonb_build_object(
        'po_line_id', l.id, 'po_id', po.id, 'po_number', po.number, 'line_no', l.line_no,
        'description', l.description, 'unit', l.unit, 'ordered', l.quantity,
        'received', pwa_erp_private.po_line_received(l.id),
        'pending', l.quantity - pwa_erp_private.po_line_received(l.id),
        'committed_date', l.committed_date,
        'state', case when l.committed_date is null then 'missing_commitment_date'
                      when l.committed_date < (select d from bd) then 'overdue'
                      else 'future' end,
        'days_overdue', case when l.committed_date < (select d from bd)
                             then (select d from bd) - l.committed_date else 0 end)
      order by po.number, l.line_no), '[]'::jsonb))
  from public.pwa_erp_purchase_order_lines l
  join public.pwa_erp_purchase_orders po on po.id = l.po_id
 where l.id in (select id from sel)
   and po.scenario_id = p_scenario_id and po.supplier_id = p_supplier_id
   and po.status in ('open', 'partially_received') and l.status = 'open'
   and l.quantity - pwa_erp_private.po_line_received(l.id) > 0
$$;

create or replace function pwa_erp_private.current_run_snapshot(r public.pwa_erp_agent_runs)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  return case r.agent
    when 'sourcing'           then pwa_erp_private.requisition_snapshot(r.entity_id)
    when 'purchase_planning'  then pwa_erp_private.planning_snapshot(r.scenario_id, r.input_snapshot -> 'filters')
    when 'comparison'         then pwa_erp_private.comparison_inputs(r.entity_id)
    when 'rfq_drafting'       then pwa_erp_private.rfq_snapshot(r.entity_id)
    when 'delivery_follow_up' then
      case when r.input_snapshot ? 'selection'
           then pwa_erp_private.follow_up_selection_snapshot(r.scenario_id, r.entity_id,
                  array(select jsonb_array_elements_text(r.input_snapshot -> 'selection'))::uuid[])
           else pwa_erp_private.follow_up_snapshot(r.scenario_id, r.entity_id) end
  end;
end $$;

create or replace function public.pwa_erp_request_follow_up_selection(
  p_scenario_id uuid, p_supplier_id uuid, p_po_line_ids uuid[], p_new_revision boolean default false)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_snap jsonb;
  v_run uuid;
  v_created boolean;
  v_key text;
  v_invalid integer;
begin
  perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  perform pwa_erp_private.require_owner();
  if p_po_line_ids is null or cardinality(p_po_line_ids) = 0 then
    raise exception 'Seleccioná al menos un renglón pendiente' using errcode = '22023';
  end if;
  if cardinality(p_po_line_ids) > 100 then
    raise exception 'Demasiados renglones en un solo reclamo (máx. 100)' using errcode = '22023';
  end if;
  v_snap := pwa_erp_private.follow_up_selection_snapshot(p_scenario_id, p_supplier_id, p_po_line_ids);
  v_invalid := (select count(distinct x) from unnest(p_po_line_ids) x) - jsonb_array_length(v_snap -> 'lines');
  if v_invalid > 0 then
    raise exception '% renglón(es) seleccionados no pertenecen al proveedor o ya no tienen saldo pendiente', v_invalid
      using errcode = 'P0001';
  end if;
  v_key := 'follow_up:' || p_supplier_id || ':' || pwa_erp_private.sha256_hex(v_snap);
  if p_new_revision then
    v_key := v_key || ':r' || replace(gen_random_uuid()::text, '-', '');
  end if;
  select e.run_id, e.created into v_run, v_created
    from pwa_erp_private.enqueue_run(p_scenario_id, 'delivery_follow_up', 'manual', 'supplier', p_supplier_id, null,
           v_snap, v_key) e;
  return jsonb_build_object('run_id', v_run, 'created', v_created, 'lines', jsonb_array_length(v_snap -> 'lines'));
end $$;

-- -----------------------------------------------------------------------------
-- 4. Credenciales Gmail (solo service_role; el token llega ya cifrado)
-- -----------------------------------------------------------------------------
create or replace function pwa_erp_private.require_service_role()
returns void language plpgsql stable set search_path = '' as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Solo el servidor puede operar credenciales' using errcode = '42501';
  end if;
end $$;

create or replace function public.pwa_erp_gmail_save_credentials(
  p_google_email text, p_token_ciphertext_b64 text, p_key_id text, p_scopes text[])
returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := pwa_erp_private.owner_user_id();
begin
  perform pwa_erp_private.require_service_role();
  if v_owner is null then
    raise exception 'Falta configurar el propietario' using errcode = 'P0001';
  end if;
  if p_google_email !~ '^[^@\s]+@[^@\s]+$' or p_key_id !~ '^[A-Za-z0-9._-]{1,40}$'
     or coalesce(length(p_token_ciphertext_b64), 0) < 20 then
    raise exception 'Credenciales inválidas' using errcode = '22023';
  end if;
  insert into pwa_erp_private.gmail_credentials
    (owner_user_id, google_account_email, encrypted_refresh_token, encryption_key_id, scopes)
  values (v_owner, lower(p_google_email), decode(p_token_ciphertext_b64, 'base64'), p_key_id, p_scopes)
  on conflict (owner_user_id) do update
     set google_account_email = excluded.google_account_email,
         encrypted_refresh_token = excluded.encrypted_refresh_token,
         encryption_key_id = excluded.encryption_key_id, scopes = excluded.scopes, updated_at = now();
end $$;

create or replace function public.pwa_erp_gmail_get_credentials()
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  c pwa_erp_private.gmail_credentials;
begin
  perform pwa_erp_private.require_service_role();
  select * into c from pwa_erp_private.gmail_credentials where owner_user_id = pwa_erp_private.owner_user_id();
  if not found then
    return null;
  end if;
  return jsonb_build_object('google_account_email', c.google_account_email,
                            'token_ciphertext_b64', encode(c.encrypted_refresh_token, 'base64'),
                            'key_id', c.encryption_key_id, 'scopes', to_jsonb(c.scopes));
end $$;

create or replace function public.pwa_erp_gmail_delete_credentials()
returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform pwa_erp_private.require_service_role();
  delete from pwa_erp_private.gmail_credentials where owner_user_id = pwa_erp_private.owner_user_id();
  return found;
end $$;

-- Estado visible para el docente (sin token).
create or replace function public.pwa_erp_gmail_status()
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  c pwa_erp_private.gmail_credentials;
begin
  perform pwa_erp_private.assert_worker_or_owner();
  select * into c from pwa_erp_private.gmail_credentials where owner_user_id = pwa_erp_private.owner_user_id();
  if not found then
    return jsonb_build_object('connected', false);
  end if;
  return jsonb_build_object('connected', true, 'google_account_email', c.google_account_email,
                            'scopes', to_jsonb(c.scopes), 'updated_at', c.updated_at);
end $$;

-- -----------------------------------------------------------------------------
-- 5. Parámetros de búsqueda y territorio (configurables por el docente)
-- -----------------------------------------------------------------------------
alter table public.pwa_erp_settings
  add column sourcing_max_candidates integer not null default 5 check (sourcing_max_candidates between 1 and 10),
  add column sourcing_max_searches   integer not null default 8 check (sourcing_max_searches between 1 and 30),
  add column sourcing_max_fetches    integer not null default 10 check (sourcing_max_fetches between 0 and 40),
  add column territory jsonb not null default jsonb_build_object(
    'CABA', jsonb_build_array('CABA', 'Ciudad Autónoma de Buenos Aires', 'Ciudad de Buenos Aires', 'Capital Federal'),
    'GBA', jsonb_build_object(
      'Almirante Brown', jsonb_build_array('Adrogué', 'Burzaco', 'Longchamps', 'Rafael Calzada', 'Claypole', 'José Mármol', 'Glew'),
      'Avellaneda', jsonb_build_array('Sarandí', 'Wilde', 'Dock Sud', 'Gerli', 'Villa Domínico'),
      'Berazategui', jsonb_build_array('Hudson', 'Ranelagh', 'Plátanos'),
      'Esteban Echeverría', jsonb_build_array('Monte Grande', 'Luis Guillón', '9 de Abril', 'El Jagüel'),
      'Ezeiza', jsonb_build_array('Tristán Suárez', 'Carlos Spegazzini', 'La Unión'),
      'Florencio Varela', jsonb_build_array('Bosques', 'Zeballos', 'Villa Vatteone'),
      'General San Martín', jsonb_build_array('San Martín', 'Villa Ballester', 'José León Suárez', 'Billinghurst', 'Villa Lynch'),
      'Hurlingham', jsonb_build_array('William C. Morris', 'Villa Tesei'),
      'Ituzaingó', jsonb_build_array('Villa Udaondo'),
      'José C. Paz', jsonb_build_array('José C. Paz'),
      'La Matanza', jsonb_build_array('San Justo', 'Ramos Mejía', 'Lomas del Mirador', 'Isidro Casanova', 'González Catán', 'Laferrere', 'Tapiales', 'Villa Madero', 'Ciudad Evita', 'Virrey del Pino'),
      'Lanús', jsonb_build_array('Remedios de Escalada', 'Valentín Alsina', 'Monte Chingolo', 'Gerli'),
      'Lomas de Zamora', jsonb_build_array('Banfield', 'Temperley', 'Turdera', 'Llavallol', 'Ingeniero Budge', 'Villa Fiorito'),
      'Malvinas Argentinas', jsonb_build_array('Grand Bourg', 'Los Polvorines', 'Tortuguitas', 'Pablo Nogués'),
      'Merlo', jsonb_build_array('Parque San Martín', 'San Antonio de Padua', 'Libertad', 'Pontevedra'),
      'Moreno', jsonb_build_array('Paso del Rey', 'Francisco Álvarez', 'La Reja', 'Trujui'),
      'Morón', jsonb_build_array('Haedo', 'Castelar', 'El Palomar', 'Villa Sarmiento'),
      'Quilmes', jsonb_build_array('Bernal', 'Ezpeleta', 'San Francisco Solano', 'Don Bosco'),
      'San Fernando', jsonb_build_array('Victoria', 'Virreyes'),
      'San Isidro', jsonb_build_array('Martínez', 'Acassuso', 'Beccar', 'Boulogne', 'Villa Adelina'),
      'San Miguel', jsonb_build_array('Bella Vista', 'Muñiz'),
      'Tigre', jsonb_build_array('General Pacheco', 'Don Torcuato', 'El Talar', 'Benavídez', 'Troncos del Talar', 'Rincón de Milberg'),
      'Tres de Febrero', jsonb_build_array('Caseros', 'Ciudadela', 'Santos Lugares', 'Sáenz Peña', 'Martín Coronado', 'Pablo Podestá', 'Loma Hermosa', 'Villa Bosch'),
      'Vicente López', jsonb_build_array('Olivos', 'Florida', 'Munro', 'Villa Martelli', 'La Lucila', 'Carapachay', 'Villa Adelina'))),
  add constraint pwa_erp_settings_territory_chk check (
    jsonb_typeof(territory -> 'CABA') = 'array' and jsonb_typeof(territory -> 'GBA') = 'object');

grant update (sourcing_max_candidates, sourcing_max_searches, sourcing_max_fetches, territory)
  on public.pwa_erp_settings to authenticated;

-- -----------------------------------------------------------------------------
-- 6. Identidad de proveedores reales por dominio
-- -----------------------------------------------------------------------------
alter table public.pwa_erp_suppliers
  add column website_domain text generated always as (
    nullif(lower(regexp_replace(coalesce(website, ''), '^https?://(www\.)?([^/:?#]+).*$', '\2', 'i')), '')) stored;
create unique index pwa_erp_suppliers_real_domain_uq
  on public.pwa_erp_suppliers (scenario_id, website_domain)
  where origin = 'verified_real' and website_domain is not null;

-- -----------------------------------------------------------------------------
-- Permisos de las funciones nuevas
-- -----------------------------------------------------------------------------
revoke all on function public.pwa_erp_mark_run_dispatched(uuid, text) from public, anon;
revoke all on function public.pwa_erp_mark_run_dispatch_failed(uuid, text) from public, anon;
revoke all on function public.pwa_erp_runs_needing_dispatch(uuid, integer, integer) from public, anon;
revoke all on function public.pwa_erp_claim_agent_run_by_id(uuid, text, integer) from public, anon;
revoke all on function public.pwa_erp_run_status(uuid) from public, anon;
revoke all on function public.pwa_erp_request_follow_up_selection(uuid, uuid, uuid[], boolean) from public, anon;
revoke all on function public.pwa_erp_gmail_save_credentials(text, text, text, text[]) from public, anon, authenticated;
revoke all on function public.pwa_erp_gmail_get_credentials() from public, anon, authenticated;
revoke all on function public.pwa_erp_gmail_delete_credentials() from public, anon, authenticated;
revoke all on function public.pwa_erp_gmail_status() from public, anon;
revoke all on function pwa_erp_private.follow_up_selection_snapshot(uuid, uuid, uuid[]) from public;
revoke all on function pwa_erp_private.require_service_role() from public;

grant execute on function public.pwa_erp_mark_run_dispatched(uuid, text) to authenticated, service_role;
grant execute on function public.pwa_erp_mark_run_dispatch_failed(uuid, text) to authenticated, service_role;
grant execute on function public.pwa_erp_runs_needing_dispatch(uuid, integer, integer) to authenticated, service_role;
grant execute on function public.pwa_erp_claim_agent_run_by_id(uuid, text, integer) to service_role;
grant execute on function public.pwa_erp_run_status(uuid) to authenticated, service_role;
grant execute on function public.pwa_erp_request_follow_up_selection(uuid, uuid, uuid[], boolean) to authenticated, service_role;
grant execute on function public.pwa_erp_gmail_save_credentials(text, text, text, text[]) to service_role;
grant execute on function public.pwa_erp_gmail_get_credentials() to service_role;
grant execute on function public.pwa_erp_gmail_delete_credentials() to service_role;
grant execute on function public.pwa_erp_gmail_status() to authenticated, service_role;
