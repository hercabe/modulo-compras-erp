-- =============================================================================
-- PWA ERP · 14 RPC: importación del Excel de cotizaciones (staging + asistente)
--
-- Flujo:
--   1. pwa_erp_import_begin_batch    (hash SHA-256 del archivo; re-importar el mismo archivo devuelve el lote existente)
--   2. pwa_erp_import_stage_rows     (por bloques; TODAS las filas se preservan con raw JSON)
--   3. pwa_erp_import_finalize_batch (control de conteo, revisiones posibles, estadísticas)
--   4. pwa_erp_import_set_category / pwa_erp_import_confirm_goods_categories (clasificación explícita)
--   5. pwa_erp_import_resolve_revision (elegir la revisión vigente cuando hay varias)
--   6. pwa_erp_import_promote_rfq    (asistente: RFQ simulado con cantidades, unidad, base de precio, IVA, deadline)
-- =============================================================================

create or replace function pwa_erp_private.expected_import_header()
returns jsonb language sql immutable set search_path = '' as $$
  select '["Solicitud","Fecha ingreso a Compras","Artículo / servicio","Rubro","Proveedor","Fecha cotización","Moneda cotizada","Precio en moneda cotizada","Observación"]'::jsonb
$$;

-- Clasificación por defecto de los rubros observados en el archivo de referencia.
-- Es una PROPUESTA: los bienes quedan pendientes de confirmación del docente.
create or replace function pwa_erp_private.default_rubro_kinds()
returns table (rubro text, kind text) language sql immutable set search_path = '' as $$
  values
    ('Tornillería y fijaciones', 'goods'), ('Piezas y componentes mecánicos', 'goods'),
    ('Pinturas, barnices y tintas', 'goods'), ('Pilas, baterías y cargadores', 'goods'),
    ('Adhesivos y pegamentos', 'goods'), ('Hilos y avíos textiles', 'goods'),
    ('Etiquetas y stickers', 'goods'), ('Resinas y compuestos plásticos', 'goods'),
    ('Telas y rellenos', 'goods'), ('Repuestos de inyectoras y moldes', 'goods'),
    ('Láminas, tubos y perfiles plásticos', 'goods'), ('Cajas y cartonería', 'goods'),
    ('Motores y actuadores', 'goods'), ('Lubricantes y grasas', 'goods'),
    ('Placas, módulos y sensores electrónicos', 'goods'), ('Film y cintas de embalaje', 'goods'),
    ('Solventes y catalizadores', 'goods'), ('Filtros y válvulas industriales', 'goods'),
    ('Masterbatch y colorantes plásticos', 'goods'), ('Componentes electrónicos discretos', 'goods'),
    ('Rodamientos', 'goods'), ('Correas de transmisión', 'goods'),
    ('Bolsas y envases plásticos', 'goods'), ('Químicos de limpieza y desengrase', 'goods'),
    ('Cables y conectores', 'goods'), ('Pallets', 'goods'), ('Chapas y materiales metálicos', 'goods'),
    ('Transporte de personal y visitas', 'services'), ('Fletes y distribución de cargas', 'services'),
    ('Gestión de residuos y reciclado', 'services'), ('Catering y comedor', 'services'),
    ('Capacitación y formación', 'services'), ('Mantenimiento de edificios e instalaciones', 'services'),
    ('Alquiler de equipos y maquinaria', 'services'), ('Control de plagas', 'services'),
    ('Seguridad y vigilancia', 'services'), ('Telecomunicaciones y conectividad', 'services'),
    ('Seguros', 'services'), ('Servicios legales y contables', 'services'),
    ('Software y soporte IT', 'services'), ('Calibración y metrología', 'services'),
    ('Mantenimiento de matricería y moldes', 'services'), ('Alquiler de inmuebles', 'services'),
    ('Publicidad y marketing', 'services'), ('Consultoría de procesos', 'services'),
    -- "Limpieza" puede ser insumo o servicio: revisión manual obligatoria.
    ('Limpieza', 'ambiguous')
$$;

create or replace function pwa_erp_private.norm_text(p text)
returns text language sql immutable set search_path = '' as $$
  select nullif(btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g')), '')
$$;

-- Estado y motivos de una fila según moneda, rubro, duplicados y revisiones.
create or replace function pwa_erp_private.classify_import_row(p_row public.pwa_erp_import_rows)
returns table (status text, reasons text[])
language plpgsql stable security definer set search_path = '' as $$
declare
  v_map public.pwa_erp_import_category_map;
  v_excl text[] := '{}';
  v_map_r text[] := '{}';
begin
  if p_row.currency_original is distinct from 'ARS' then
    v_excl := v_excl || ('moneda_no_ars:' || coalesce(p_row.currency_original, 'vacia'));
  end if;
  select * into v_map from public.pwa_erp_import_category_map m
   where m.scenario_id = p_row.scenario_id and m.rubro = p_row.rubro;
  if v_map.id is null then
    v_map_r := array_append(v_map_r, 'rubro_sin_clasificar'::text);
  elsif v_map.kind = 'services' then
    v_excl := array_append(v_excl, 'rubro_de_servicios'::text);
  elsif v_map.kind = 'ambiguous' then
    v_map_r := array_append(v_map_r, 'rubro_ambiguo_revision_manual'::text);
  elsif v_map.confirmed_at is null then
    v_map_r := array_append(v_map_r, 'rubro_de_bienes_pendiente_de_confirmar'::text);
  end if;
  if p_row.price_original = 0 then
    v_map_r := array_append(v_map_r, 'precio_cero'::text);
  end if;
  if exists (select 1 from public.pwa_erp_import_rows o
              where o.scenario_id = p_row.scenario_id and o.import_key = p_row.import_key
                and o.batch_id <> p_row.batch_id and o.created_at < p_row.created_at
                and o.status in ('eligible', 'imported', 'needs_mapping')) then
    v_excl := array_append(v_excl, 'duplicado_de_importacion_previa'::text);
  end if;
  if coalesce(p_row.mapping ->> 'revision_choice', '') = 'discarded' then
    v_excl := array_append(v_excl, 'revision_no_elegida'::text);
  elsif coalesce(p_row.mapping ->> 'revision_choice', '') <> 'kept'
        and exists (select 1 from public.pwa_erp_import_rows o
                     where o.scenario_id = p_row.scenario_id and o.version_group_key = p_row.version_group_key
                       and o.import_key <> p_row.import_key and o.id <> p_row.id
                       and o.status <> 'error'
                       and coalesce(o.mapping ->> 'revision_choice', '') <> 'discarded') then
    v_map_r := array_append(v_map_r, 'posible_revision_misma_solicitud_articulo_proveedor'::text);
  end if;
  status := case when cardinality(v_excl) > 0 then 'excluded'
                 when cardinality(v_map_r) > 0 then 'needs_mapping' else 'eligible' end;
  reasons := v_excl || v_map_r;
  return next;
end $$;

create or replace function pwa_erp_private.reclassify_import_rows(p_scenario_id uuid, p_rubro text default null, p_batch_id uuid default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  n integer;
begin
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_import_rows r set status = c.status, reasons = c.reasons
    from public.pwa_erp_import_rows r2
    cross join lateral pwa_erp_private.classify_import_row(r2) c
   where r2.id = r.id and r.scenario_id = p_scenario_id
     and r.status not in ('error', 'imported')
     and (p_rubro is null or r.rubro = p_rubro)
     and (p_batch_id is null or r.batch_id = p_batch_id)
     and (r.status, r.reasons) is distinct from (c.status, c.reasons);
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.pwa_erp_import_begin_batch(
  p_scenario_id uuid, p_file_name text, p_file_sha256 text, p_sheet_name text, p_header jsonb, p_expected_rows integer)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_import_batches;
begin
  perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  perform pwa_erp_private.assert_worker_or_owner();
  if p_header is distinct from pwa_erp_private.expected_import_header() then
    raise exception 'Encabezado inesperado. Se esperan exactamente: %', pwa_erp_private.expected_import_header()
      using errcode = '22023';
  end if;
  select * into v from public.pwa_erp_import_batches
   where scenario_id = p_scenario_id and file_sha256 = lower(p_file_sha256) and sheet_name = p_sheet_name;
  if found then
    return jsonb_build_object('batch_id', v.id, 'existing', true, 'status', v.status);
  end if;
  perform pwa_erp_private.begin_trusted_write();
  insert into public.pwa_erp_import_batches (scenario_id, file_name, file_sha256, sheet_name, header, expected_rows, created_by)
  values (p_scenario_id, p_file_name, lower(p_file_sha256), p_sheet_name, p_header, p_expected_rows, auth.uid())
  returning * into v;
  insert into public.pwa_erp_import_category_map (scenario_id, rubro, kind, source)
  select p_scenario_id, d.rubro, d.kind, 'import_default' from pwa_erp_private.default_rubro_kinds() d
  on conflict (scenario_id, rubro) do nothing;
  perform pwa_erp_private.audit(p_scenario_id, 'import.batch_started', 'import_batch', v.id, null, 'staging', null, v.version,
    jsonb_build_object('file_name', p_file_name, 'file_sha256', v.file_sha256, 'expected_rows', p_expected_rows));
  return jsonb_build_object('batch_id', v.id, 'existing', false, 'status', v.status);
end $$;

-- p_rows: [{row_number, values: [9 textos tal como vienen del archivo]}]
create or replace function public.pwa_erp_import_stage_rows(p_batch_id uuid, p_rows jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_batch public.pwa_erp_import_batches;
  x jsonb;
  vals jsonb;
  v_raw jsonb;
  v_header jsonb := pwa_erp_private.expected_import_header();
  v_err text[];
  v_req text; v_item text; v_rubro text; v_sup text; v_cur text; v_obs text;
  v_intake date; v_qdate date; v_price numeric;
  v_s text;
  v_inserted integer := 0;
  v_skipped integer := 0;
  v_norm jsonb;
  i integer;
begin
  perform pwa_erp_private.assert_worker_or_owner();
  select * into v_batch from public.pwa_erp_import_batches where id = p_batch_id for update;
  if not found then
    raise exception 'Lote inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_batch.scenario_id, true);
  if v_batch.status <> 'staging' then
    raise exception 'El lote ya fue cerrado para staging' using errcode = 'P0001';
  end if;
  if jsonb_array_length(coalesce(p_rows, '[]'::jsonb)) > 2000 then
    raise exception 'Máximo 2000 filas por bloque' using errcode = '22023';
  end if;
  perform pwa_erp_private.begin_trusted_write();
  for x in select * from jsonb_array_elements(p_rows) loop
    vals := x -> 'values';
    if jsonb_typeof(vals) <> 'array' or jsonb_array_length(vals) <> 9 then
      raise exception 'Fila %: se esperan 9 columnas', x ->> 'row_number' using errcode = '22023';
    end if;
    v_raw := '{}'::jsonb;
    for i in 0..8 loop
      v_raw := v_raw || jsonb_build_object(v_header ->> i, vals -> i);
    end loop;
    v_err := '{}';
    v_req := upper(pwa_erp_private.norm_text(vals ->> 0));
    v_item := upper(pwa_erp_private.norm_text(vals ->> 2));
    v_rubro := pwa_erp_private.norm_text(vals ->> 3);
    v_sup := upper(pwa_erp_private.norm_text(vals ->> 4));
    v_cur := upper(pwa_erp_private.norm_text(vals ->> 6));
    v_obs := pwa_erp_private.norm_text(vals ->> 8);
    v_s := pwa_erp_private.norm_text(vals ->> 1);
    v_intake := case when v_s ~ '^\d{4}-\d{2}-\d{2}$' then v_s::date end;
    if v_intake is null then v_err := array_append(v_err, 'fecha_ingreso_invalida'::text); end if;
    v_s := pwa_erp_private.norm_text(vals ->> 5);
    v_qdate := case when v_s ~ '^\d{4}-\d{2}-\d{2}$' then v_s::date end;
    if v_qdate is null then v_err := array_append(v_err, 'fecha_cotizacion_invalida'::text); end if;
    v_s := pwa_erp_private.norm_text(vals ->> 7);
    v_price := case when v_s ~ '^\d+(\.\d+)?$' then v_s::numeric end;
    if v_price is null then v_err := array_append(v_err, 'precio_invalido'::text); end if;
    if v_req is null then v_err := array_append(v_err, 'falta_solicitud'::text); end if;
    if v_item is null then v_err := array_append(v_err, 'falta_articulo'::text); end if;
    if v_sup is null then v_err := array_append(v_err, 'falta_proveedor'::text); end if;
    if v_rubro is null then v_err := array_append(v_err, 'falta_rubro'::text); end if;
    if v_cur is null then v_err := array_append(v_err, 'falta_moneda'::text); end if;

    v_norm := jsonb_build_array(v_req, v_intake, v_item, v_rubro, v_sup, v_qdate, v_cur,
                                case when v_price is null then null else trim_scale(v_price)::text end, v_obs);
    insert into public.pwa_erp_import_rows
      (scenario_id, batch_id, row_number, raw, requisition_code, intake_date, item_code, rubro, supplier_code,
       quote_date, currency_original, price_original, observation, row_fingerprint, import_key, version_group_key,
       status, reasons)
    values
      (v_batch.scenario_id, p_batch_id, (x ->> 'row_number')::integer, v_raw, v_req, v_intake, v_item, v_rubro, v_sup,
       v_qdate, v_cur, v_price, v_obs, pwa_erp_private.sha256_hex(v_raw), pwa_erp_private.sha256_hex(v_norm),
       v_req || '|' || v_item || '|' || v_sup,
       case when cardinality(v_err) > 0 then 'error' else 'needs_mapping' end,
       case when cardinality(v_err) > 0 then v_err else array['pendiente_de_clasificar'] end)
    on conflict (batch_id, row_number) do nothing;
    if found then v_inserted := v_inserted + 1; else v_skipped := v_skipped + 1; end if;
  end loop;
  return jsonb_build_object('inserted', v_inserted, 'skipped_existing', v_skipped);
end $$;

create or replace function pwa_erp_private.import_batch_stats(p_batch_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'rows', (select count(*) from public.pwa_erp_import_rows where batch_id = p_batch_id),
    'by_status', (select coalesce(jsonb_object_agg(status, n), '{}'::jsonb)
                    from (select status, count(*) n from public.pwa_erp_import_rows where batch_id = p_batch_id group by 1) t),
    'by_currency', (select coalesce(jsonb_object_agg(coalesce(currency_original, '?'), n), '{}'::jsonb)
                      from (select currency_original, count(*) n from public.pwa_erp_import_rows where batch_id = p_batch_id group by 1) t),
    'by_reason', (select coalesce(jsonb_object_agg(reason, n), '{}'::jsonb)
                    from (select split_part(reason, ':', 1) reason, count(*) n
                            from public.pwa_erp_import_rows, unnest(reasons) reason
                           where batch_id = p_batch_id group by 1) t))
$$;

create or replace function public.pwa_erp_import_finalize_batch(p_batch_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_batch public.pwa_erp_import_batches;
  v_count integer;
  v_stats jsonb;
begin
  perform pwa_erp_private.assert_worker_or_owner();
  select * into v_batch from public.pwa_erp_import_batches where id = p_batch_id for update;
  if not found then
    raise exception 'Lote inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_batch.scenario_id, true);
  if v_batch.status <> 'staging' then
    return jsonb_build_object('batch_id', p_batch_id, 'status', v_batch.status, 'stats', v_batch.stats);
  end if;
  select count(*) into v_count from public.pwa_erp_import_rows where batch_id = p_batch_id;
  if v_count <> v_batch.expected_rows then
    raise exception 'Se esperaban % filas y hay % en staging', v_batch.expected_rows, v_count using errcode = 'P0001';
  end if;
  perform pwa_erp_private.reclassify_import_rows(v_batch.scenario_id, null, p_batch_id);
  v_stats := pwa_erp_private.import_batch_stats(p_batch_id);
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_import_batches set status = 'staged', stats = v_stats where id = p_batch_id;
  perform pwa_erp_private.audit(v_batch.scenario_id, 'import.batch_staged', 'import_batch', p_batch_id, 'staging', 'staged',
    v_batch.version, v_batch.version + 1, v_stats);
  return jsonb_build_object('batch_id', p_batch_id, 'status', 'staged', 'stats', v_stats);
end $$;

-- Clasificación explícita de un rubro por el docente.
create or replace function public.pwa_erp_import_set_category(
  p_scenario_id uuid, p_rubro text, p_kind text, p_category_id uuid default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  n integer;
begin
  perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  perform pwa_erp_private.require_owner();
  if p_kind not in ('goods', 'services', 'ambiguous') then
    raise exception 'Clasificación inválida' using errcode = '22023';
  end if;
  insert into public.pwa_erp_import_category_map (scenario_id, rubro, kind, category_id, source, confirmed_by, confirmed_at)
  values (p_scenario_id, p_rubro, p_kind, p_category_id, 'manual',
          case when p_kind <> 'ambiguous' then auth.uid() end, case when p_kind <> 'ambiguous' then now() end)
  on conflict (scenario_id, rubro) do update
    set kind = excluded.kind, category_id = coalesce(excluded.category_id, public.pwa_erp_import_category_map.category_id),
        source = 'manual', confirmed_by = excluded.confirmed_by, confirmed_at = excluded.confirmed_at;
  n := pwa_erp_private.reclassify_import_rows(p_scenario_id, p_rubro, null);
  perform pwa_erp_private.audit(p_scenario_id, 'import.category_set', 'import_category_map', null, null, p_kind, null, null,
    jsonb_build_object('rubro', p_rubro, 'kind', p_kind, 'rows_reclassified', n));
  return jsonb_build_object('rubro', p_rubro, 'kind', p_kind, 'rows_reclassified', n);
end $$;

-- Confirma de una vez la propuesta por defecto (solo rubros 'goods' y 'services';
-- los ambiguos siguen requiriendo decisión individual).
create or replace function public.pwa_erp_import_confirm_default_categories(p_scenario_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  n integer;
  m integer;
begin
  perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  perform pwa_erp_private.require_owner();
  update public.pwa_erp_import_category_map
     set confirmed_by = auth.uid(), confirmed_at = now()
   where scenario_id = p_scenario_id and kind in ('goods', 'services') and confirmed_at is null;
  get diagnostics n = row_count;
  m := pwa_erp_private.reclassify_import_rows(p_scenario_id, null, null);
  perform pwa_erp_private.audit(p_scenario_id, 'import.categories_confirmed', 'import_category_map', null, null, null, null, null,
    jsonb_build_object('rubros_confirmed', n, 'rows_reclassified', m));
  return jsonb_build_object('rubros_confirmed', n, 'rows_reclassified', m);
end $$;

-- Varias filas para la misma solicitud+artículo+proveedor con distinto contenido:
-- el docente elige cuál queda; las demás se excluyen (se conservan en staging).
create or replace function public.pwa_erp_import_resolve_revision(p_keep_row_id uuid, p_note text default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v public.pwa_erp_import_rows;
  n integer;
begin
  perform pwa_erp_private.require_owner();
  select * into v from public.pwa_erp_import_rows where id = p_keep_row_id;
  if not found then
    raise exception 'Fila inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v.scenario_id, true);
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_import_rows
     set mapping = coalesce(mapping, '{}'::jsonb) || jsonb_build_object(
           'revision_choice', case when id = p_keep_row_id then 'kept' else 'discarded' end, 'revision_note', p_note),
         mapped_by = auth.uid(), mapped_at = now()
   where scenario_id = v.scenario_id and version_group_key = v.version_group_key and status <> 'imported';
  get diagnostics n = row_count;
  perform pwa_erp_private.reclassify_import_rows(v.scenario_id, null, null);
  perform pwa_erp_private.audit(v.scenario_id, 'import.revision_resolved', 'import_row', p_keep_row_id, null, null, null, null,
    jsonb_build_object('group', v.version_group_key, 'rows', n, 'note', p_note));
  return jsonb_build_object('kept_row_id', p_keep_row_id, 'rows_in_group', n);
end $$;

-- -----------------------------------------------------------------------------
-- Asistente de promoción: agrupa filas elegibles en un RFQ simulado.
-- p_payload: {
--   subject, deadline_at, sent_at,
--   requisition_defaults: {requester_id, area_id, destination},
--   lines: [{line_no, requisition_code, item_code, description, unit, quantity, required_date?, specs?, delivery_place?}],
--   rows:  [{row_id, rfq_line_no, received_at, offered_quantity?, unit?, price_basis, vat_treatment, vat_rate?,
--            delivery_days?}] }
-- Lo desconocido se envía como null / 'unknown': la oferta se carga, pero la
-- comparativa la marcará como información insuficiente (sin ranking).
-- -----------------------------------------------------------------------------
create or replace function public.pwa_erp_import_promote_rfq(p_batch_id uuid, p_payload jsonb, p_idempotency_key text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_batch public.pwa_erp_import_batches;
  v_sid uuid;
  v_defaults jsonb := p_payload -> 'requisition_defaults';
  v_area public.pwa_erp_areas;
  ln jsonb;
  rw jsonb;
  v_row public.pwa_erp_import_rows;
  v_req_id uuid;
  v_req_line_id uuid;
  v_item_id uuid;
  v_cat_id uuid;
  v_line_map jsonb := '{}'::jsonb;   -- line_no -> {requisition_line_id, quantity, item_code, requisition_code}
  v_rfq_lines jsonb := '[]'::jsonb;
  v_suppliers jsonb := '{}'::jsonb;  -- supplier_code -> supplier_id
  v_sup_lines jsonb := '{}'::jsonb;  -- supplier_code -> [line_no]
  v_invitations jsonb := '[]'::jsonb;
  v_rfq_id uuid;
  v_quote_ids uuid[] := '{}';
  v_code text;
  v_sup_id uuid;
  v_qpayload jsonb;
  v_keys jsonb;
  v_qid uuid;
  v_first_row public.pwa_erp_import_rows;
  v_rfq public.pwa_erp_rfqs;
  v_line_no integer;
begin
  perform pwa_erp_private.require_owner();
  select * into v_batch from public.pwa_erp_import_batches where id = p_batch_id;
  if not found then
    raise exception 'Lote inexistente' using errcode = 'P0002';
  end if;
  v_sid := v_batch.scenario_id;
  perform pwa_erp_private.assert_scenario(v_sid, true);
  if v_batch.status <> 'staged' then
    raise exception 'El lote debe estar en estado staged' using errcode = 'P0001';
  end if;
  select id into v_rfq_id from public.pwa_erp_rfqs where scenario_id = v_sid and create_idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('rfq_id', v_rfq_id, 'replayed', true);
  end if;
  select * into v_area from public.pwa_erp_areas where id = (v_defaults ->> 'area_id')::uuid and scenario_id = v_sid;
  if not found or not exists (select 1 from public.pwa_erp_requesters
                               where id = (v_defaults ->> 'requester_id')::uuid and scenario_id = v_sid) then
    raise exception 'Solicitante/área por defecto inexistentes en el escenario' using errcode = '23503';
  end if;
  if (p_payload ->> 'deadline_at') is null or (p_payload ->> 'sent_at') is null then
    raise exception 'El RFQ simulado requiere deadline_at y sent_at explícitos' using errcode = '22023';
  end if;

  perform pwa_erp_private.begin_trusted_write();

  -- Validar filas y bloquearlas.
  for rw in select * from jsonb_array_elements(coalesce(p_payload -> 'rows', '[]'::jsonb)) loop
    select * into v_row from public.pwa_erp_import_rows where id = (rw ->> 'row_id')::uuid and batch_id = p_batch_id for update;
    if not found then
      raise exception 'Fila % ajena al lote', rw ->> 'row_id' using errcode = '23503';
    end if;
    if v_row.status <> 'eligible' then
      raise exception 'Fila % (hoja fila %) no elegible: % %', v_row.id, v_row.row_number, v_row.status, v_row.reasons
        using errcode = 'P0001';
    end if;
    if (rw ->> 'received_at') is null then
      raise exception 'Fila %: received_at de negocio obligatorio', v_row.row_number using errcode = '22023';
    end if;
  end loop;

  -- Requisiciones (una por código de Solicitud) y renglones.
  for ln in select * from jsonb_array_elements(coalesce(p_payload -> 'lines', '[]'::jsonb)) loop
    if length(btrim(coalesce(ln ->> 'description', ''))) < 15 then
      raise exception 'Renglón %: falta descripción técnica suficiente (el Excel no la trae)', ln ->> 'line_no'
        using errcode = '22023';
    end if;
    if (ln ->> 'quantity') is null or (ln ->> 'unit') is null then
      raise exception 'Renglón %: cantidad y unidad son obligatorias para el RFQ', ln ->> 'line_no' using errcode = '22023';
    end if;
    select r.rubro into v_code from public.pwa_erp_import_rows r
     where r.batch_id = p_batch_id and r.item_code = upper(ln ->> 'item_code') limit 1;
    select category_id into v_cat_id from public.pwa_erp_import_category_map where scenario_id = v_sid and rubro = v_code;
    if v_cat_id is null then
      insert into public.pwa_erp_categories (scenario_id, code, name, kind, classification_source, classification_confirmed, confirmed_by, confirmed_at)
      values (v_sid, 'RUB-' || upper(substr(md5(v_code), 1, 8)), v_code, 'goods', 'import_default', true, auth.uid(), now())
      on conflict (scenario_id, name) do update set kind = public.pwa_erp_categories.kind
      returning id into v_cat_id;
      update public.pwa_erp_import_category_map set category_id = v_cat_id where scenario_id = v_sid and rubro = v_code;
    end if;
    select id into v_item_id from public.pwa_erp_catalog_items where scenario_id = v_sid and external_code = upper(ln ->> 'item_code');
    if v_item_id is null then
      insert into public.pwa_erp_catalog_items (scenario_id, code, external_code, category_id, status, status_reason, origin)
      values (v_sid, upper(ln ->> 'item_code'), upper(ln ->> 'item_code'), v_cat_id, 'incomplete',
              'Importado del Excel: código y rubro sin descripción técnica ni unidad', 'import')
      on conflict (scenario_id, code) do update set external_code = excluded.external_code
      returning id into v_item_id;
    end if;
    select id into v_req_id from public.pwa_erp_requisitions
     where scenario_id = v_sid and external_code = upper(ln ->> 'requisition_code');
    if v_req_id is null then
      select * into v_first_row from public.pwa_erp_import_rows
       where batch_id = p_batch_id and requisition_code = upper(ln ->> 'requisition_code') order by row_number limit 1;
      insert into public.pwa_erp_requisitions
        (scenario_id, number, external_code, requester_id, area_id, cost_center, destination, justification, status,
         origin, submitted_at, submitted_business_at)
      values (v_sid, pwa_erp_private.next_doc_number(v_sid, 'REQ'), upper(ln ->> 'requisition_code'),
              (v_defaults ->> 'requester_id')::uuid, v_area.id, v_area.cost_center,
              coalesce(v_defaults ->> 'destination', 'Depósito central'),
              'Importada del Excel histórico de cotizaciones', 'ready_for_rfq', 'import', now(),
              (v_first_row.intake_date::timestamp + time '09:00') at time zone 'America/Argentina/Buenos_Aires')
      returning id into v_req_id;
    end if;
    select coalesce(max(line_no), 0) + 1 into v_line_no from public.pwa_erp_requisition_lines where requisition_id = v_req_id;
    insert into public.pwa_erp_requisition_lines
      (scenario_id, requisition_id, line_no, catalog_item_id, description, quantity, unit, required_date, delivery_place, specs)
    values (v_sid, v_req_id, v_line_no, v_item_id, ln ->> 'description', (ln ->> 'quantity')::numeric, ln ->> 'unit',
            (ln ->> 'required_date')::date, ln ->> 'delivery_place', coalesce(ln -> 'specs', '{}'::jsonb))
    returning id into v_req_line_id;
    v_line_map := v_line_map || jsonb_build_object(ln ->> 'line_no', jsonb_build_object(
      'requisition_line_id', v_req_line_id, 'item_code', upper(ln ->> 'item_code'),
      'requisition_code', upper(ln ->> 'requisition_code')));
    v_rfq_lines := v_rfq_lines || jsonb_build_object(
      'description', ln ->> 'description', 'specs', coalesce(ln -> 'specs', '{}'::jsonb), 'unit', ln ->> 'unit',
      'catalog_item_id', v_item_id, 'category_id', v_cat_id, 'delivery_place', ln ->> 'delivery_place',
      'required_date', ln ->> 'required_date',
      'sources', jsonb_build_array(jsonb_build_object('requisition_line_id', v_req_line_id, 'quantity', (ln ->> 'quantity')::numeric)));
  end loop;
  if jsonb_array_length(v_rfq_lines) = 0 then
    raise exception 'El asistente requiere renglones' using errcode = '22023';
  end if;

  -- Proveedores históricos (solo código; sin datos inventados) e invitaciones.
  for rw in select * from jsonb_array_elements(p_payload -> 'rows') loop
    select * into v_row from public.pwa_erp_import_rows where id = (rw ->> 'row_id')::uuid;
    if v_line_map -> (rw ->> 'rfq_line_no') is null then
      raise exception 'Fila %: renglón de RFQ % inexistente', v_row.row_number, rw ->> 'rfq_line_no' using errcode = '23503';
    end if;
    if v_line_map -> (rw ->> 'rfq_line_no') ->> 'item_code' <> v_row.item_code
       or v_line_map -> (rw ->> 'rfq_line_no') ->> 'requisition_code' <> v_row.requisition_code then
      raise exception 'Fila %: su solicitud/artículo no coincide con el renglón %', v_row.row_number, rw ->> 'rfq_line_no'
        using errcode = '23514';
    end if;
    if v_suppliers ? v_row.supplier_code then
      if v_sup_lines -> v_row.supplier_code @> to_jsonb((rw ->> 'rfq_line_no')::integer) then
        raise exception 'Dos filas del proveedor % para el mismo renglón: resolver revisión primero', v_row.supplier_code
          using errcode = '23514';
      end if;
    else
      select id into v_sup_id from public.pwa_erp_suppliers where scenario_id = v_sid and external_code = v_row.supplier_code;
      if v_sup_id is null then
        insert into public.pwa_erp_suppliers (scenario_id, code, external_code, name, origin, status, jurisdiction)
        values (v_sid, 'H-' || v_row.supplier_code, v_row.supplier_code, 'Proveedor histórico ' || v_row.supplier_code,
                'historical_code_only', 'active', 'unknown')
        returning id into v_sup_id;
      end if;
      v_suppliers := v_suppliers || jsonb_build_object(v_row.supplier_code, v_sup_id);
      v_sup_lines := v_sup_lines || jsonb_build_object(v_row.supplier_code, '[]'::jsonb);
    end if;
    v_sup_lines := jsonb_set(v_sup_lines, array[v_row.supplier_code],
                             (v_sup_lines -> v_row.supplier_code) || to_jsonb((rw ->> 'rfq_line_no')::integer));
  end loop;
  for v_code in select jsonb_object_keys(v_suppliers) loop
    v_invitations := v_invitations || jsonb_build_object('supplier_id', v_suppliers ->> v_code,
      'selection_origin', 'import', 'line_nos', v_sup_lines -> v_code);
  end loop;

  v_rfq_id := pwa_erp_private.create_rfq_core(v_sid,
    jsonb_build_object('subject', p_payload ->> 'subject', 'conditions', p_payload ->> 'conditions',
                       'deadline_at', p_payload ->> 'deadline_at', 'lines', v_rfq_lines, 'invitations', v_invitations),
    p_idempotency_key, 'import', false);
  update public.pwa_erp_rfqs set import_batch_id = p_batch_id, status = 'sent_simulated',
         sent_at = (p_payload ->> 'sent_at')::timestamptz
   where id = v_rfq_id returning * into v_rfq;

  -- Ofertas por proveedor (precio ORIGINAL; base e IVA según asignación del docente).
  for v_code in select jsonb_object_keys(v_suppliers) loop
    v_qpayload := jsonb_build_object('lines', '[]'::jsonb);
    v_keys := '{}'::jsonb;
    for rw in select * from jsonb_array_elements(p_payload -> 'rows') loop
      select * into v_row from public.pwa_erp_import_rows where id = (rw ->> 'row_id')::uuid;
      continue when v_row.supplier_code <> v_code;
      if v_qpayload ? 'received_at' and v_qpayload ->> 'received_at' <> rw ->> 'received_at' then
        raise exception 'Las filas de % deben compartir received_at', v_code using errcode = '22023';
      end if;
      v_qpayload := v_qpayload || jsonb_build_object('received_at', rw ->> 'received_at', 'origin', 'import');
      v_qpayload := jsonb_set(v_qpayload, '{lines}', (v_qpayload -> 'lines') || jsonb_build_object(
        'rfq_line_no', (rw ->> 'rfq_line_no')::integer, 'line_status', 'quoted',
        'offered_quantity', rw -> 'offered_quantity', 'unit', rw -> 'unit',
        'price', v_row.price_original, 'price_basis', coalesce(rw ->> 'price_basis', 'unknown'),
        'vat_treatment', coalesce(rw ->> 'vat_treatment', 'unknown'), 'vat_rate', rw -> 'vat_rate',
        'delivery_days', rw -> 'delivery_days', 'original_quote_date', v_row.quote_date,
        'observations', v_row.observation,
        'provenance', jsonb_build_object('import_batch_id', p_batch_id, 'file_sha256', v_batch.file_sha256,
          'sheet', v_batch.sheet_name, 'row_number', v_row.row_number, 'currency_original', v_row.currency_original,
          'price_original', v_row.price_original, 'import_row_id', v_row.id)));
      v_keys := v_keys || jsonb_build_object(rw ->> 'rfq_line_no', v_row.import_key);
    end loop;
    v_qid := pwa_erp_private.record_quote_core(v_rfq_id, (v_suppliers ->> v_code)::uuid, v_qpayload, 'import', v_keys);
    v_quote_ids := v_quote_ids || v_qid;
  end loop;

  update public.pwa_erp_import_rows r
     set status = 'imported', reasons = '{}',
         mapping = coalesce(r.mapping, '{}'::jsonb) || rw.value, mapped_by = auth.uid(), mapped_at = now(),
         target_quote_line_id = ql.id
    from jsonb_array_elements(p_payload -> 'rows') rw, public.pwa_erp_quote_lines ql
   where r.id = (rw.value ->> 'row_id')::uuid and ql.scenario_id = v_sid and ql.import_key = r.import_key;

  perform pwa_erp_private.audit(v_sid, 'import.promoted_rfq', 'rfq', v_rfq_id, null, 'sent_simulated', null, v_rfq.version,
    jsonb_build_object('batch_id', p_batch_id, 'rows', jsonb_array_length(p_payload -> 'rows'), 'quotes', cardinality(v_quote_ids)));
  return jsonb_build_object('rfq_id', v_rfq_id, 'quote_ids', to_jsonb(v_quote_ids), 'replayed', false);
end $$;
