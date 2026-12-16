-- =============================================================================
-- PWA ERP · 16 RLS, grants y permisos de funciones
--
-- Modelo: un único docente (pwa_erp_settings.owner_user_id).
--   anon                      -> sin acceso a nada del módulo
--   authenticated no-owner    -> sin filas (RLS) y sin RPC útiles (assert_scenario)
--   authenticated owner       -> SELECT de todo su escenario; escritura directa
--                                solo en maestros y borradores; el resto vía RPC
--   service_role (trabajador) -> SELECT + RPC (cada RPC valida el alcance)
-- Desde el 30/10/2026 Supabase no otorga acceso automático a tablas nuevas de
-- public: todos los GRANT están explícitos aquí.
-- =============================================================================

do $$
declare
  t text;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind = 'r' and c.relname like 'pwa_erp\_%' loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from public, anon, authenticated, service_role', t);
    execute format('grant select on table public.%I to authenticated, service_role', t);
  end loop;
end $$;

-- Contadores de numeración: solo funciones internas.
revoke select on public.pwa_erp_doc_counters from authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Políticas
-- -----------------------------------------------------------------------------
create policy pwa_erp_settings_select on public.pwa_erp_settings
  for select to authenticated using (owner_user_id = (select auth.uid()));
create policy pwa_erp_settings_update on public.pwa_erp_settings
  for update to authenticated
  using (owner_user_id = (select auth.uid()))
  with check (owner_user_id = (select auth.uid()));
grant update (allowed_jurisdictions, default_clock_mode, max_runs_per_hour, max_concurrent_runs, max_run_attempts,
              run_lease_seconds, plan_reservation_days)
  on public.pwa_erp_settings to authenticated;

create policy pwa_erp_scenarios_select on public.pwa_erp_scenarios
  for select to authenticated
  using (owner_id = (select auth.uid()) and (select pwa_erp_private.is_owner()));
create policy pwa_erp_scenarios_insert on public.pwa_erp_scenarios
  for insert to authenticated
  with check (owner_id = (select auth.uid()) and (select pwa_erp_private.is_owner()) and origin in ('manual', 'import') and seed_key is null);
create policy pwa_erp_scenarios_update on public.pwa_erp_scenarios
  for update to authenticated
  using (owner_id = (select auth.uid()) and (select pwa_erp_private.is_owner()))
  with check (owner_id = (select auth.uid()) and (select pwa_erp_private.is_owner()));
grant insert (code, name, description, origin, reference_date) on public.pwa_erp_scenarios to authenticated;
grant update (name, description, status, reference_date) on public.pwa_erp_scenarios to authenticated;

-- Lectura por escenario para todas las tablas con scenario_id.
do $$
declare
  t text;
begin
  for t in select c.relname from pg_class c
             join pg_namespace n on n.oid = c.relnamespace
             join pg_attribute a on a.attrelid = c.oid and a.attname = 'scenario_id' and not a.attisdropped
            where n.nspname = 'public' and c.relkind = 'r' and c.relname like 'pwa_erp\_%'
              and c.relname not in ('pwa_erp_doc_counters', 'pwa_erp_audit_events') loop
    execute format(
      'create policy %I on public.%I for select to authenticated using ((select pwa_erp_private.can_access_scenario(scenario_id)))',
      t || '_select', t);
  end loop;
end $$;

create policy pwa_erp_audit_events_select on public.pwa_erp_audit_events
  for select to authenticated
  using (scenario_id is not null and (select pwa_erp_private.can_access_scenario(scenario_id)));

-- Escritura directa (maestros y borradores). WITH CHECK = USING: no se puede
-- cambiar de escenario ni escribir en uno ajeno. Los triggers restringen
-- además qué columnas y estados se pueden tocar.
do $$
declare
  t text;
  ops text[];
  op text;
begin
  for t, ops in
    select * from (values
      ('pwa_erp_areas',              array['insert', 'update', 'delete']),
      ('pwa_erp_requesters',         array['insert', 'update', 'delete']),
      ('pwa_erp_categories',         array['insert', 'update']),
      ('pwa_erp_catalog_items',      array['insert', 'update']),
      ('pwa_erp_suppliers',          array['insert', 'update']),
      ('pwa_erp_supplier_contacts',  array['insert', 'update']),
      ('pwa_erp_requisitions',       array['insert', 'update', 'delete']),
      ('pwa_erp_requisition_lines',  array['insert', 'update', 'delete']),
      ('pwa_erp_rfqs',               array['update']),
      ('pwa_erp_mail_drafts',        array['update', 'delete']),
      ('pwa_erp_plan_groups',        array['update']),
      ('pwa_erp_plan_group_lines',   array['update', 'delete'])
    ) v(t, ops)
  loop
    foreach op in array ops loop
      execute format('grant %s on table public.%I to authenticated', op, t);
      if op = 'insert' then
        execute format('create policy %I on public.%I for insert to authenticated with check ((select pwa_erp_private.can_access_scenario(scenario_id)))',
                       t || '_insert', t);
      elsif op = 'update' then
        execute format('create policy %I on public.%I for update to authenticated using ((select pwa_erp_private.can_access_scenario(scenario_id))) with check ((select pwa_erp_private.can_access_scenario(scenario_id)))',
                       t || '_update', t);
      else
        execute format('create policy %I on public.%I for delete to authenticated using ((select pwa_erp_private.can_access_scenario(scenario_id)))',
                       t || '_delete', t);
      end if;
    end loop;
  end loop;
end $$;

-- Columnas que el cliente NO puede escribir directamente en tablas con UPDATE.
revoke update on public.pwa_erp_rfqs from authenticated;
grant update (subject, conditions, deadline_at) on public.pwa_erp_rfqs to authenticated;
revoke update on public.pwa_erp_mail_drafts from authenticated;
grant update (subject, body, to_emails, cc_emails) on public.pwa_erp_mail_drafts to authenticated;
revoke update on public.pwa_erp_suppliers from authenticated;
grant update (name, tax_id, website, address, locality, partido, jurisdiction, status) on public.pwa_erp_suppliers to authenticated;
revoke insert on public.pwa_erp_suppliers from authenticated;
grant insert (scenario_id, code, external_code, name, tax_id, website, address, locality, partido, jurisdiction, origin, status)
  on public.pwa_erp_suppliers to authenticated;

-- Vistas
grant select on public.pwa_erp_v_requisition_line_availability, public.pwa_erp_v_rfq_line_sources,
                public.pwa_erp_v_po_line_delivery to authenticated, service_role;
revoke all on public.pwa_erp_v_requisition_line_availability, public.pwa_erp_v_rfq_line_sources,
              public.pwa_erp_v_po_line_delivery from anon, public;

-- -----------------------------------------------------------------------------
-- Funciones. Supabase otorga EXECUTE por defecto a anon/authenticated en
-- public: se revoca a PUBLIC y anon en TODAS las del módulo y se otorga
-- explícitamente. Cada RPC valida además actor y escenario.
-- -----------------------------------------------------------------------------
do $$
declare
  f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname like 'pwa_erp\_%' loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'pwa_erp_private' loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
  end loop;
end $$;

-- Helpers que necesitan las políticas RLS, las vistas y los triggers de las
-- tablas editables directamente (se ejecutan con privilegios de quien consulta).
grant usage on schema pwa_erp_private to authenticated, service_role;
grant execute on function
  pwa_erp_private.is_owner(),
  pwa_erp_private.is_privileged(),
  pwa_erp_private.owner_user_id(),
  pwa_erp_private.can_access_scenario(uuid),
  pwa_erp_private.trusted_write(),
  pwa_erp_private.purging(),
  pwa_erp_private.next_doc_number(uuid, text),
  pwa_erp_private.line_is_material_change(public.pwa_erp_requisition_lines, public.pwa_erp_requisition_lines),
  pwa_erp_private.business_date_of(uuid),
  pwa_erp_private.po_line_received(uuid)
to authenticated, service_role;

-- La tabla de credenciales Gmail queda sin ningún grant (solo el rol dueño de
-- la BD, usado por funciones del servidor que se agregarán en el prompt 2).
revoke all on table pwa_erp_private.gmail_credentials from public, anon, authenticated, service_role;
