-- =============================================================================
-- 1. pwa_erp_add_run_event acepta los tipos de evento del runtime.
--    La migración 20261217120100 amplió el CHECK de la tabla con 'tool_call' y
--    'warning', pero la RPC del trabajador seguía rechazándolos: el evento de
--    progreso de la investigación web hacía fallar la ejecución del Agente 1.
-- 2. Zona de búsqueda genérica: pwa_erp_settings.territory gana la clave "zone"
--    (texto libre, p. ej. "Buenos Aires"). CABA/GBA quedan como alias opcionales
--    que se suman al nomenclador interno de la app.
-- =============================================================================

create or replace function public.pwa_erp_add_run_event(
  p_run_id uuid, p_worker text, p_event_type text, p_step text default null,
  p_message text default null, p_data jsonb default '{}'::jsonb, p_duration_ms integer default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform pwa_erp_private.lock_owned_run(p_run_id, p_worker);
  if p_event_type not in ('step_started', 'step_finished', 'heartbeat', 'note', 'tool_call', 'warning') then
    raise exception 'Tipo de evento no permitido para el trabajador: %', p_event_type using errcode = '22023';
  end if;
  perform pwa_erp_private.run_event(p_run_id, p_event_type, pwa_erp_private.sanitize_error(p_message),
    p_data, p_step, p_duration_ms);
end $$;

alter table public.pwa_erp_settings
  alter column territory set default jsonb_build_object(
    'zone', 'Buenos Aires', 'CABA', jsonb_build_array(), 'GBA', jsonb_build_object());

update public.pwa_erp_settings
   set territory = jsonb_build_object('zone', 'Buenos Aires') || territory
 where not (territory ? 'zone');

alter table public.pwa_erp_settings
  add constraint pwa_erp_settings_territory_zone_chk check (
    not (territory ? 'zone')
    or (jsonb_typeof(territory -> 'zone') = 'string' and length(territory ->> 'zone') between 1 and 200));
