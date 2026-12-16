-- Stub MÍNIMO del entorno Supabase para correr las migraciones en un Postgres
-- local embebido (solo pruebas). NO se aplica nunca en Supabase: allá estos
-- objetos ya existen y los administra la plataforma.
--
-- Reproduce lo que las migraciones usan:
--   * roles anon / authenticated / service_role (service_role con BYPASSRLS)
--   * esquema auth con auth.users, auth.uid(), auth.role(), auth.jwt()
-- auth.uid() lee el claim "sub" de request.jwt.claims, igual que en Supabase.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
end $$;

create schema if not exists auth;
create schema if not exists extensions;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  created_at timestamptz not null default now()
);

create or replace function auth.jwt() returns jsonb
language sql stable as $$
  -- Igual que Supabase: NULL cuando no hay claims.
  select coalesce(nullif(current_setting('request.jwt.claim', true), ''),
                  nullif(current_setting('request.jwt.claims', true), ''))::jsonb
$$;

create or replace function auth.uid() returns uuid
language sql stable as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid
$$;

create or replace function auth.role() returns text
language sql stable as $$
  select nullif(auth.jwt() ->> 'role', '')
$$;

grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid(), auth.role(), auth.jwt() to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
