-- Corrige la detección del administrador (SQL Editor / psql).
-- En Supabase, auth.jwt() devuelve NULL (no '{}') cuando no hay claims, y el
-- SQL Editor puede ejecutar con role = 'none' o 'postgres'. La versión anterior
-- exigía jwt = '{}' y role = 'none', por lo que el administrador real era rechazado.
-- Las llamadas por la Data API siguen excluidas: llegan con session_user
-- 'authenticator' y role anon/authenticated/service_role.
create or replace function pwa_erp_private.is_privileged()
returns boolean language sql stable set search_path = '' as $$
  -- coalesce(..., false): nunca devuelve NULL (un NULL hacía pasar `if not ...`
  -- en algunas funciones y fallar en otras).
  select coalesce(
    coalesce(auth.role(), '') = 'service_role'
    or (coalesce(auth.jwt(), '{}'::jsonb) = '{}'::jsonb
        and current_setting('role') not in ('anon', 'authenticated', 'service_role', 'authenticator')
        and session_user::text not in ('anon', 'authenticated', 'authenticator', 'service_role')),
    false)
$$;
