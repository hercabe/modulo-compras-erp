-- =============================================================================
-- PWA ERP · Módulo de Compras (demo didáctica) · 01 Fundamentos
-- -----------------------------------------------------------------------------
-- Convenciones de todo el módulo:
--   * Tablas en "public" con prefijo pwa_erp_ (aisladas de cualquier otra cosa).
--   * Funciones internas, credenciales y helpers en el esquema pwa_erp_private,
--     que NO se expone por la Data API.
--   * PK uuid interna + código legible separado, created_at / updated_at,
--     columna version (bloqueo optimista) donde hay edición.
--   * Toda tabla de negocio lleva scenario_id y sus FK son compuestas
--     (scenario_id, <fk>) -> (scenario_id, id) para impedir referencias cruzadas
--     entre escenarios.
--   * Funciones SECURITY DEFINER con search_path = '' y nombres calificados.
--   * Ningún trigger llama servicios externos: solo se registra trabajo pendiente.
-- =============================================================================

create schema if not exists pwa_erp_private;
revoke all on schema pwa_erp_private from public;
comment on schema pwa_erp_private is
  'Helpers internos, credenciales cifradas y lógica privilegiada del módulo de Compras. No exponer en la Data API.';

-- -----------------------------------------------------------------------------
-- Triggers genéricos
-- -----------------------------------------------------------------------------
create or replace function pwa_erp_private.tg_set_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- Bloqueo optimista: el cliente filtra por version (WHERE version = :v) y el
-- trigger incrementa. Si otro proceso ya actualizó, la actualización afecta 0 filas.
create or replace function pwa_erp_private.tg_bump_version()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.version is distinct from old.version then
    raise exception 'La versión se administra en el servidor; no se puede asignar manualmente'
      using errcode = 'P0001';
  end if;
  new.version := old.version + 1;
  return new;
end $$;

create or replace function pwa_erp_private.tg_forbid_scenario_change()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.scenario_id is distinct from old.scenario_id then
    raise exception 'No se puede mover un registro a otro escenario' using errcode = '42501';
  end if;
  return new;
end $$;

-- Aplica los triggers estándar a una tabla.
create or replace function pwa_erp_private.install_std_triggers(p_table regclass, p_versioned boolean, p_scoped boolean default true)
returns void language plpgsql set search_path = '' as $$
declare
  v_name text := (select relname from pg_class where oid = p_table);
begin
  execute format('create trigger %I before update on %s for each row execute function pwa_erp_private.tg_set_updated_at()',
                 'trg_' || v_name || '_updated_at', p_table);
  if p_versioned then
    execute format('create trigger %I before update on %s for each row execute function pwa_erp_private.tg_bump_version()',
                   'trg_' || v_name || '_version', p_table);
  end if;
  if p_scoped then
    execute format('create trigger %I before update of scenario_id on %s for each row execute function pwa_erp_private.tg_forbid_scenario_change()',
                   'trg_' || v_name || '_scenario_lock', p_table);
  end if;
end $$;
revoke all on function pwa_erp_private.install_std_triggers(regclass, boolean, boolean) from public;

-- -----------------------------------------------------------------------------
-- settings: singleton. El propietario se da de alta SOLO por procedimiento
-- administrativo (SQL editor / conexión directa). Ningún registro de usuario
-- lo convierte en owner.
-- -----------------------------------------------------------------------------
create table public.pwa_erp_settings (
  id                     boolean primary key default true check (id),
  owner_user_id          uuid not null unique references auth.users (id) on delete restrict,
  zone_code              text not null default 'CABA_GBA' check (zone_code = 'CABA_GBA'),
  allowed_jurisdictions  text[] not null default array['CABA', 'GBA'],
  timezone               text not null default 'America/Argentina/Buenos_Aires'
                         check (timezone = 'America/Argentina/Buenos_Aires'),
  default_clock_mode     text not null default 'frozen' check (default_clock_mode in ('real', 'frozen', 'offset')),
  max_runs_per_hour      integer not null default 30 check (max_runs_per_hour between 1 and 1000),
  max_concurrent_runs    integer not null default 3 check (max_concurrent_runs between 1 and 50),
  max_run_attempts       integer not null default 3 check (max_run_attempts between 1 and 10),
  run_lease_seconds      integer not null default 300 check (run_lease_seconds between 30 and 3600),
  plan_reservation_days  integer not null default 14 check (plan_reservation_days between 1 and 90),
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  version                integer not null default 1,
  constraint pwa_erp_settings_jurisdictions_chk
    check (cardinality(allowed_jurisdictions) > 0 and allowed_jurisdictions <@ array['CABA', 'GBA'])
);
comment on table public.pwa_erp_settings is
  'Configuración única del módulo. Sin secretos: tokens OAuth y claves API viven fuera de tablas públicas.';
select pwa_erp_private.install_std_triggers('public.pwa_erp_settings', true, false);

-- -----------------------------------------------------------------------------
-- Identidad del actor
-- -----------------------------------------------------------------------------
create or replace function pwa_erp_private.owner_user_id()
returns uuid language sql stable security definer set search_path = '' as $$
  select s.owner_user_id from public.pwa_erp_settings s where s.id
$$;

create or replace function pwa_erp_private.is_owner()
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null
     and exists (select 1 from public.pwa_erp_settings s where s.id and s.owner_user_id = auth.uid())
$$;

-- Trabajador servidor (clave secreta → rol service_role) o administrador
-- conectado directamente (SQL editor / psql, sin JWT y sin SET ROLE de PostgREST).
create or replace function pwa_erp_private.is_privileged()
returns boolean language sql stable set search_path = '' as $$
  select coalesce(auth.role(), '') = 'service_role'
      or (auth.jwt() = '{}'::jsonb
          and current_setting('role') = 'none'
          and session_user::text not in ('anon', 'authenticated', 'authenticator', 'service_role'))
$$;

create or replace function pwa_erp_private.actor_kind()
returns text language sql stable set search_path = '' as $$
  select case
    when pwa_erp_private.is_owner() then 'owner'
    when coalesce(auth.role(), '') = 'service_role' then 'service'
    when pwa_erp_private.is_privileged() then 'admin'
    else 'denied' end
$$;

-- -----------------------------------------------------------------------------
-- scenarios
-- -----------------------------------------------------------------------------
create table public.pwa_erp_scenarios (
  id                     uuid primary key default gen_random_uuid(),
  code                   text not null unique check (code ~ '^[A-Z0-9][A-Z0-9_-]{1,39}$'),
  name                   text not null check (length(btrim(name)) between 3 and 120),
  description            text,
  status                 text not null default 'active' check (status in ('active', 'archived')),
  owner_id               uuid not null references auth.users (id) on delete restrict,
  origin                 text not null check (origin in ('demo', 'import', 'manual')),
  seed_key               text unique,
  reference_date         date,
  -- Reloj de negocio: no se toca el reloj del sistema.
  --   real   -> business_now = now()
  --   frozen -> business_now = clock_business_anchor
  --   offset -> business_now = clock_business_anchor + (now() - clock_real_anchor)
  clock_mode             text not null default 'real' check (clock_mode in ('real', 'frozen', 'offset')),
  clock_business_anchor  timestamptz,
  clock_real_anchor      timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  version                integer not null default 1,
  constraint pwa_erp_scenarios_clock_chk check (
    (clock_mode = 'real')
    or (clock_mode = 'frozen' and clock_business_anchor is not null)
    or (clock_mode = 'offset' and clock_business_anchor is not null and clock_real_anchor is not null)
  ),
  constraint pwa_erp_scenarios_seed_chk check (seed_key is null or origin = 'demo')
);
comment on table public.pwa_erp_scenarios is
  'Escenarios de práctica. Separan datos y permiten reiniciar un ejercicio semilla sin tocar otros escenarios ni Gmail.';
select pwa_erp_private.install_std_triggers('public.pwa_erp_scenarios', true, false);
create index pwa_erp_scenarios_owner_idx on public.pwa_erp_scenarios (owner_id);

-- El propietario no viene del cliente: se fuerza y no se puede cambiar.
create or replace function pwa_erp_private.tg_scenarios_owner()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if pwa_erp_private.is_owner() then
      new.owner_id := auth.uid();
    elsif pwa_erp_private.is_privileged() then
      new.owner_id := pwa_erp_private.owner_user_id();
      if new.owner_id is null then
        raise exception 'Falta configurar el propietario (pwa_erp_settings)' using errcode = 'P0001';
      end if;
    else
      raise exception 'Sin permiso para crear escenarios' using errcode = '42501';
    end if;
  elsif new.owner_id is distinct from old.owner_id then
    raise exception 'No se puede cambiar el propietario de un escenario' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger trg_pwa_erp_scenarios_owner before insert or update on public.pwa_erp_scenarios
  for each row execute function pwa_erp_private.tg_scenarios_owner();

create or replace function pwa_erp_private.can_access_scenario(p_scenario_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select pwa_erp_private.is_owner()
     and exists (select 1 from public.pwa_erp_scenarios sc
                 where sc.id = p_scenario_id and sc.owner_id = auth.uid())
$$;

-- Validación de alcance para RPC: dueño autenticado, o trabajador/administrador
-- actuando sobre un escenario del dueño configurado. Devuelve el escenario.
create or replace function pwa_erp_private.assert_scenario(p_scenario_id uuid, p_require_active boolean default true)
returns public.pwa_erp_scenarios
language plpgsql stable security definer set search_path = '' as $$
declare
  v_sc public.pwa_erp_scenarios;
begin
  select * into v_sc from public.pwa_erp_scenarios where id = p_scenario_id;
  if not found then
    raise exception 'Escenario inexistente o sin acceso' using errcode = '42501';
  end if;
  if pwa_erp_private.is_owner() then
    if v_sc.owner_id <> auth.uid() then
      raise exception 'Escenario inexistente o sin acceso' using errcode = '42501';
    end if;
  elsif pwa_erp_private.is_privileged() then
    if v_sc.owner_id is distinct from pwa_erp_private.owner_user_id() then
      raise exception 'El escenario no pertenece al propietario configurado' using errcode = '42501';
    end if;
  else
    raise exception 'Escenario inexistente o sin acceso' using errcode = '42501';
  end if;
  if p_require_active and v_sc.status <> 'active' then
    raise exception 'El escenario está archivado' using errcode = 'P0001';
  end if;
  return v_sc;
end $$;

-- -----------------------------------------------------------------------------
-- Reloj de negocio
-- -----------------------------------------------------------------------------
create or replace function public.pwa_erp_business_now(p_scenario_id uuid)
returns timestamptz language plpgsql stable security definer set search_path = '' as $$
declare
  v_sc public.pwa_erp_scenarios;
begin
  v_sc := pwa_erp_private.assert_scenario(p_scenario_id, false);
  return pwa_erp_private.business_now_unchecked(v_sc);
end $$;

create or replace function pwa_erp_private.business_now_unchecked(p_sc public.pwa_erp_scenarios)
returns timestamptz language sql stable set search_path = '' as $$
  select case p_sc.clock_mode
    when 'real'   then now()
    when 'frozen' then p_sc.clock_business_anchor
    when 'offset' then p_sc.clock_business_anchor + (now() - p_sc.clock_real_anchor)
  end
$$;

create or replace function pwa_erp_private.business_now_of(p_scenario_id uuid)
returns timestamptz language sql stable security definer set search_path = '' as $$
  select pwa_erp_private.business_now_unchecked(sc) from public.pwa_erp_scenarios sc where sc.id = p_scenario_id
$$;

create or replace function pwa_erp_private.business_date_of(p_scenario_id uuid)
returns date language sql stable security definer set search_path = '' as $$
  select (pwa_erp_private.business_now_of(p_scenario_id) at time zone 'America/Argentina/Buenos_Aires')::date
$$;

create or replace function public.pwa_erp_business_date(p_scenario_id uuid)
returns date language sql stable security definer set search_path = '' as $$
  select (public.pwa_erp_business_now(p_scenario_id) at time zone 'America/Argentina/Buenos_Aires')::date
$$;

-- Cambiar el reloj del escenario (congelar, avanzar o volver a tiempo real).
create or replace function public.pwa_erp_set_scenario_clock(
  p_scenario_id uuid, p_mode text, p_business_at timestamptz default null, p_expected_version integer default null)
returns public.pwa_erp_scenarios
language plpgsql security definer set search_path = '' as $$
declare
  v_sc public.pwa_erp_scenarios;
begin
  perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  select * into v_sc from public.pwa_erp_scenarios where id = p_scenario_id for update;
  if p_expected_version is not null and v_sc.version <> p_expected_version then
    raise exception 'Conflicto de versión del escenario' using errcode = '40001';
  end if;
  if p_mode not in ('real', 'frozen', 'offset') then
    raise exception 'Modo de reloj inválido: %', p_mode using errcode = '22023';
  end if;
  if p_mode <> 'real' and p_business_at is null then
    raise exception 'Los modos frozen/offset requieren p_business_at' using errcode = '22023';
  end if;
  update public.pwa_erp_scenarios
     set clock_mode = p_mode,
         clock_business_anchor = case when p_mode = 'real' then null else p_business_at end,
         clock_real_anchor = case when p_mode = 'offset' then now() else null end
   where id = p_scenario_id
  returning * into v_sc;
  perform pwa_erp_private.audit(p_scenario_id, 'scenario.clock_changed', 'scenario', p_scenario_id,
    null, p_mode, v_sc.version - 1, v_sc.version, jsonb_build_object('business_at', p_business_at));
  return v_sc;
end $$;

-- -----------------------------------------------------------------------------
-- Numeración por escenario y tipo de documento (sin MAX()+1: fila contador
-- bloqueada por UPDATE ... RETURNING).
-- -----------------------------------------------------------------------------
create table public.pwa_erp_doc_counters (
  scenario_id  uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  doc_type     text not null check (doc_type in ('REQ', 'PLAN', 'RFQ', 'OC', 'REC', 'MAIL')),
  last_value   bigint not null default 0 check (last_value >= 0),
  primary key (scenario_id, doc_type)
);

create or replace function pwa_erp_private.next_doc_number(p_scenario_id uuid, p_doc_type text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v bigint;
begin
  insert into public.pwa_erp_doc_counters (scenario_id, doc_type, last_value)
  values (p_scenario_id, p_doc_type, 1)
  on conflict (scenario_id, doc_type) do update
    set last_value = public.pwa_erp_doc_counters.last_value + 1
  returning last_value into v;
  return p_doc_type || '-' || lpad(v::text, 6, '0');
end $$;

-- -----------------------------------------------------------------------------
-- audit_events: acciones humanas y transiciones. Nunca guardar secretos.
-- -----------------------------------------------------------------------------
create table public.pwa_erp_audit_events (
  id             uuid primary key default gen_random_uuid(),
  scenario_id    uuid references public.pwa_erp_scenarios (id) on delete cascade,
  occurred_at    timestamptz not null default now(),
  business_at    timestamptz,
  actor_user_id  uuid,
  actor_kind     text not null check (actor_kind in ('owner', 'service', 'admin', 'system')),
  action         text not null,
  entity_type    text not null,
  entity_id      uuid,
  from_status    text,
  to_status      text,
  old_version    integer,
  new_version    integer,
  changes        jsonb not null default '{}'::jsonb check (jsonb_typeof(changes) = 'object')
);
create index pwa_erp_audit_entity_idx on public.pwa_erp_audit_events (entity_type, entity_id, occurred_at desc);
create index pwa_erp_audit_scenario_idx on public.pwa_erp_audit_events (scenario_id, occurred_at desc);

create or replace function pwa_erp_private.audit(
  p_scenario_id uuid, p_action text, p_entity_type text, p_entity_id uuid,
  p_from_status text, p_to_status text, p_old_version integer, p_new_version integer,
  p_changes jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_kind text := pwa_erp_private.actor_kind();
begin
  insert into public.pwa_erp_audit_events
    (scenario_id, business_at, actor_user_id, actor_kind, action, entity_type, entity_id,
     from_status, to_status, old_version, new_version, changes)
  values
    (p_scenario_id,
     case when p_scenario_id is null then null else pwa_erp_private.business_now_of(p_scenario_id) end,
     auth.uid(), case when v_kind = 'denied' then 'system' else v_kind end,
     p_action, p_entity_type, p_entity_id, p_from_status, p_to_status, p_old_version, p_new_version,
     coalesce(p_changes, '{}'::jsonb));
end $$;

-- -----------------------------------------------------------------------------
-- Alta administrativa del propietario (ejecutar SOLO desde SQL editor / psql).
-- -----------------------------------------------------------------------------
create or replace function pwa_erp_private.admin_set_owner(p_user_id uuid)
returns public.pwa_erp_settings
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_settings;
begin
  if not pwa_erp_private.is_privileged() or coalesce(auth.role(), '') = 'service_role' then
    raise exception 'Solo un administrador con conexión directa puede asignar el propietario' using errcode = '42501';
  end if;
  if not exists (select 1 from auth.users where id = p_user_id) then
    raise exception 'El usuario % no existe en auth.users', p_user_id using errcode = '23503';
  end if;
  if exists (select 1 from public.pwa_erp_settings where id and owner_user_id <> p_user_id) then
    raise exception 'Ya hay un propietario configurado. Cambiarlo es una operación manual documentada.' using errcode = 'P0001';
  end if;
  insert into public.pwa_erp_settings (id, owner_user_id) values (true, p_user_id)
  on conflict (id) do nothing;
  select * into v from public.pwa_erp_settings where id;
  perform pwa_erp_private.audit(null, 'settings.owner_assigned', 'settings', null, null, null, null, v.version,
    jsonb_build_object('owner_user_id', p_user_id));
  return v;
end $$;
revoke all on function pwa_erp_private.admin_set_owner(uuid) from public;
