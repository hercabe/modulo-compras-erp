-- =============================================================================
-- PWA ERP · 17 Seed didáctico (independiente del Excel) y reinicio de escenario
--
-- * Todas las fechas son relativas a p_demo_date (fecha de demo explícita).
-- * El reloj del escenario queda CONGELADO en p_demo_date 10:00 (Buenos Aires),
--   así los casos (vencido / no vencido / atrasado / futuro) siguen valiendo
--   semanas después sin tocar código. Para "mover" el tiempo:
--   pwa_erp_set_scenario_clock(...).
-- * No dispara búsquedas, IA ni Gmail: no crea agent_runs ni mail_drafts.
-- * Proveedores y personas: ficticios, identificados como tales, emails @example.com.
-- =============================================================================

create or replace function pwa_erp_private.seed_requisition(
  p_sid uuid, p_requester text, p_destination text, p_justification text, p_priority text, p_status text,
  p_submitted_at timestamptz, p_lines jsonb)
returns uuid[]
language plpgsql security definer set search_path = '' as $$
declare
  v_req uuid;
  v_area uuid;
  v_cc text;
  v_rq uuid;
  ln jsonb;
  n integer := 0;
  v_ids uuid[] := '{}';
  v_id uuid;
begin
  select r.id, r.area_id, a.cost_center into v_rq, v_area, v_cc
    from public.pwa_erp_requesters r join public.pwa_erp_areas a on a.id = r.area_id
   where r.scenario_id = p_sid and r.code = p_requester;
  insert into public.pwa_erp_requisitions
    (scenario_id, number, requester_id, area_id, cost_center, destination, justification, priority, status, origin,
     submitted_at, submitted_business_at)
  values (p_sid, pwa_erp_private.next_doc_number(p_sid, 'REQ'), v_rq, v_area, v_cc, p_destination, p_justification,
          p_priority, p_status, 'seed',
          case when p_status = 'draft' then null else p_submitted_at end,
          case when p_status = 'draft' then null else p_submitted_at end)
  returning id into v_req;
  v_ids := v_ids || v_req;
  for ln in select * from jsonb_array_elements(p_lines) loop
    n := n + 1;
    insert into public.pwa_erp_requisition_lines
      (scenario_id, requisition_id, line_no, catalog_item_id, description, quantity, unit, required_date, delivery_place, specs)
    select p_sid, v_req, n, ci.id, ci.description, (ln ->> 'qty')::numeric, ci.unit, (ln ->> 'date')::date,
           p_destination, ci.specs
      from public.pwa_erp_catalog_items ci where ci.scenario_id = p_sid and ci.code = ln ->> 'item'
    returning id into v_id;
    v_ids := v_ids || v_id;
  end loop;
  return v_ids;  -- [requisition_id, line1_id, line2_id, ...]
end $$;

create or replace function pwa_erp_private.seed_supplier_id(p_sid uuid, p_code text)
returns uuid language sql stable security definer set search_path = '' as $$
  select id from public.pwa_erp_suppliers where scenario_id = p_sid and code = p_code
$$;

-- RFQ semilla enviado (sent_simulated) con ofertas.
create or replace function pwa_erp_private.seed_rfq(
  p_sid uuid, p_subject text, p_sent_at timestamptz, p_deadline timestamptz, p_lines jsonb, p_suppliers text[],
  p_quotes jsonb)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_rfq uuid;
  v_inv jsonb := '[]'::jsonb;
  s text;
  q jsonb;
  v_all jsonb;
begin
  select jsonb_agg(g) into v_all from generate_series(1, jsonb_array_length(p_lines)) g;
  foreach s in array p_suppliers loop
    v_inv := v_inv || jsonb_build_object('supplier_id', pwa_erp_private.seed_supplier_id(p_sid, s),
                                         'selection_origin', 'seed', 'line_nos', v_all);
  end loop;
  v_rfq := pwa_erp_private.create_rfq_core(p_sid,
    jsonb_build_object('subject', p_subject, 'deadline_at', p_deadline,
                       'conditions', 'Precios en ARS. Indicar si incluyen IVA, plazo de entrega y validez de la oferta. Entrega en planta.',
                       'lines', p_lines, 'invitations', v_inv),
    null, 'seed', false);
  update public.pwa_erp_rfqs set status = 'sent_simulated', sent_at = p_sent_at where id = v_rfq;
  for q in select * from jsonb_array_elements(coalesce(p_quotes, '[]'::jsonb)) loop
    perform pwa_erp_private.record_quote_core(v_rfq, pwa_erp_private.seed_supplier_id(p_sid, q ->> 'supplier'),
                                              q - 'supplier', 'demo');
  end loop;
  return v_rfq;
end $$;

-- OC semilla (ya adjudicada) directamente contra necesidades.
-- p_lines: [{requisition_line_id, unit_price, vat_rate, committed_date}]
create or replace function pwa_erp_private.seed_po(
  p_sid uuid, p_supplier text, p_order_date date, p_lines jsonb, p_receipts jsonb default '[]'::jsonb)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_po uuid;
  v_pol uuid;
  ln jsonb;
  rc jsonb;
  v_rl public.pwa_erp_requisition_lines;
  n integer := 0;
  v_rec uuid;
  v_pols uuid[] := '{}';
begin
  insert into public.pwa_erp_purchase_orders (scenario_id, number, supplier_id, order_date, origin, payment_terms, delivery_place)
  values (p_sid, pwa_erp_private.next_doc_number(p_sid, 'OC'), pwa_erp_private.seed_supplier_id(p_sid, p_supplier),
          p_order_date, 'seed', 'Transferencia a 30 días', 'Planta Ficticia - Depósito central')
  returning id into v_po;
  for ln in select * from jsonb_array_elements(p_lines) loop
    n := n + 1;
    select * into v_rl from public.pwa_erp_requisition_lines where id = (ln ->> 'requisition_line_id')::uuid;
    insert into public.pwa_erp_purchase_order_lines
      (scenario_id, po_id, line_no, catalog_item_id, description, specs, unit, quantity, unit_price, vat_rate,
       committed_date, delivery_place)
    values (p_sid, v_po, n, v_rl.catalog_item_id, v_rl.description, v_rl.specs, v_rl.unit, v_rl.quantity,
            (ln ->> 'unit_price')::numeric, (ln ->> 'vat_rate')::numeric, (ln ->> 'committed_date')::date, v_rl.delivery_place)
    returning id into v_pol;
    v_pols := v_pols || v_pol;
    insert into public.pwa_erp_requisition_allocations (scenario_id, requisition_line_id, kind, po_line_id, quantity)
    values (p_sid, v_rl.id, 'po_line', v_pol, v_rl.quantity);
    perform pwa_erp_private.refresh_requisition_status(v_rl.requisition_id);
  end loop;
  for rc in select * from jsonb_array_elements(p_receipts) loop
    insert into public.pwa_erp_receipts (scenario_id, number, po_id, receipt_date, notes)
    values (p_sid, pwa_erp_private.next_doc_number(p_sid, 'REC'), v_po, (rc ->> 'date')::date, 'Recepción semilla')
    returning id into v_rec;
    insert into public.pwa_erp_receipt_lines (scenario_id, receipt_id, po_line_id, quantity)
    values (p_sid, v_rec, v_pols[(rc ->> 'line')::integer], (rc ->> 'qty')::numeric);
  end loop;
  perform pwa_erp_private.refresh_po_status(v_po);
  return v_po;
end $$;

create or replace function pwa_erp_private.seed_into(p_sid uuid, d date)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  tz constant text := 'America/Argentina/Buenos_Aires';
  A timestamptz := (d::timestamp + time '10:00') at time zone tz;  -- "ahora" de negocio
  r1 uuid[]; r2 uuid[]; r3 uuid[]; r4 uuid[]; r5 uuid[]; r6 uuid[]; r7 uuid[]; r8 uuid[];
  r9 uuid[]; r10 uuid[]; r11 uuid[]; r12 uuid[];
  v_c uuid;
  v_rfq1 uuid; v_rfq2 uuid; v_rfq3 uuid; v_rfq4 uuid;
  v_dest constant text := 'Planta Ficticia - Depósito central';
begin
  perform pwa_erp_private.begin_trusted_write();

  -- Áreas y solicitantes (datos de negocio, no cuentas)
  insert into public.pwa_erp_areas (scenario_id, code, name, cost_center) values
    (p_sid, 'PRD', 'Producción', 'CC-100'),
    (p_sid, 'MNT', 'Mantenimiento', 'CC-200'),
    (p_sid, 'LOG', 'Logística y Expedición', 'CC-300');
  insert into public.pwa_erp_requesters (scenario_id, code, full_name, area_id, cost_center, email)
  select p_sid, x.code, x.name, a.id, a.cost_center, x.email
    from (values ('R01', 'Laura Gómez (ficticia)', 'PRD', 'laura.gomez@example.com'),
                 ('R02', 'Martín Sosa (ficticio)', 'MNT', 'martin.sosa@example.com'),
                 ('R03', 'Carla Ibáñez (ficticia)', 'LOG', 'carla.ibanez@example.com'),
                 ('R04', 'Diego Ferreyra (ficticio)', 'PRD', 'diego.ferreyra@example.com')) x(code, name, area, email)
    join public.pwa_erp_areas a on a.scenario_id = p_sid and a.code = x.area;

  -- Rubros (bienes, confirmados) y 8 artículos con especificación suficiente
  insert into public.pwa_erp_categories (scenario_id, code, name, kind, classification_source, classification_confirmed) values
    (p_sid, 'TOR', 'Tornillería y fijaciones', 'goods', 'seed', true),
    (p_sid, 'CAJ', 'Cajas y cartonería', 'goods', 'seed', true),
    (p_sid, 'PAL', 'Pallets', 'goods', 'seed', true),
    (p_sid, 'FIL', 'Film y cintas de embalaje', 'goods', 'seed', true),
    (p_sid, 'LUB', 'Lubricantes y grasas', 'goods', 'seed', true),
    (p_sid, 'ROD', 'Rodamientos', 'goods', 'seed', true),
    (p_sid, 'FLT', 'Filtros y válvulas industriales', 'goods', 'seed', true);
  insert into public.pwa_erp_catalog_items (scenario_id, code, description, category_id, unit, specs, status, origin)
  select p_sid, x.code, x.descr, c.id, x.unit, x.specs::jsonb, 'active', 'seed'
    from (values
      ('TOR-M8X30', 'TOR', 'un', 'Tornillo hexagonal M8 x 30 mm, acero clase 8.8, zincado, rosca métrica gruesa (DIN 933)',
       '{"norma":"DIN 933","medida":"M8x30","material":"acero 8.8","acabado":"zincado"}'),
      ('TOR-TUERCA-M8', 'TOR', 'un', 'Tuerca hexagonal autofrenante M8 con inserto de nylon, acero zincado (DIN 985)',
       '{"norma":"DIN 985","medida":"M8","material":"acero","acabado":"zincado","tipo":"autofrenante nylon"}'),
      ('CAJ-403030', 'CAJ', 'un', 'Caja de cartón corrugado doble onda 400 x 300 x 300 mm, kraft, ECT mínimo 7 kN/m, sin impresión',
       '{"medidas_mm":"400x300x300","onda":"doble","ect_kn_m":7,"impresion":"no"}'),
      ('PAL-1210-HT', 'PAL', 'un', 'Pallet de madera 1200 x 1000 mm, 4 entradas, carga dinámica 1000 kg, tratamiento HT NIMF-15 sellado',
       '{"medidas_mm":"1200x1000","entradas":4,"carga_dinamica_kg":1000,"tratamiento":"HT NIMF-15"}'),
      ('FIL-STRETCH-500', 'FIL', 'rollo', 'Film stretch manual transparente 500 mm de ancho x 23 micrones, rollo de 4 kg aprox.',
       '{"ancho_mm":500,"espesor_um":23,"peso_rollo_kg":4,"uso":"manual"}'),
      ('LUB-HID-68', 'LUB', 'balde', 'Aceite hidráulico mineral antidesgaste ISO VG 68, balde de 20 litros',
       '{"viscosidad":"ISO VG 68","tipo":"mineral AW","envase_l":20}'),
      ('ROD-6205-2RS', 'ROD', 'un', 'Rodamiento rígido de bolas 6205-2RS, 25 x 52 x 15 mm, sellado con goma en ambos lados',
       '{"designacion":"6205-2RS","d_mm":25,"D_mm":52,"B_mm":15,"sello":"2RS"}'),
      ('FLT-AIRE-COMP', 'FLT', 'un', 'Elemento filtrante de aire para compresor a tornillo 15 kW, 100 x 200 mm, eficiencia 99,9 % a 3 micrones',
       '{"equipo":"compresor tornillo 15 kW","medidas_mm":"100x200","eficiencia":"99.9% @ 3um"}')
    ) x(code, cat, unit, descr, specs)
    join public.pwa_erp_categories c on c.scenario_id = p_sid and c.code = x.cat;

  -- Proveedores ficticios (zona CABA/GBA declarada solo para práctica offline)
  insert into public.pwa_erp_suppliers (scenario_id, code, name, address, locality, partido, jurisdiction, origin, status) values
    (p_sid, 'FIC-ALFA',   'Alfa Fijaciones (ficticio)',     'Dirección ficticia s/n', 'Ciudad Autónoma de Buenos Aires', null, 'CABA', 'fictional_demo', 'active'),
    (p_sid, 'FIC-BETA',   'Beta Embalajes (ficticio)',      'Dirección ficticia s/n', 'Avellaneda', 'Avellaneda', 'GBA', 'fictional_demo', 'active'),
    (p_sid, 'FIC-GAMMA',  'Gamma Industrial (ficticio)',    'Dirección ficticia s/n', 'San Martín', 'General San Martín', 'GBA', 'fictional_demo', 'active'),
    (p_sid, 'FIC-DELTA',  'Delta Suministros (ficticio)',   'Dirección ficticia s/n', 'Ciudad Autónoma de Buenos Aires', null, 'CABA', 'fictional_demo', 'active'),
    (p_sid, 'FIC-EPSILON','Épsilon Rodamientos (ficticio)', 'Dirección ficticia s/n', 'Lanús', 'Lanús', 'GBA', 'fictional_demo', 'active'),
    (p_sid, 'FIC-ZETA',   'Zeta Pallets (ficticio)',        'Dirección ficticia s/n', 'Pilar', 'Pilar', 'GBA', 'fictional_demo', 'active');
  insert into public.pwa_erp_supplier_contacts (scenario_id, supplier_id, full_name, role, email, is_primary, source)
  select p_sid, s.id, 'Contacto ficticio ' || initcap(lower(substr(s.code, 5))), 'Ventas',
         'ventas.' || lower(substr(s.code, 5)) || '@example.com', true, 'seed'
    from public.pwa_erp_suppliers s where s.scenario_id = p_sid and s.origin = 'fictional_demo';
  -- Códigos históricos del Excel: SOLO el código. Sin nombre real, dirección ni email.
  insert into public.pwa_erp_suppliers (scenario_id, code, external_code, name, origin, status) values
    (p_sid, 'H-PR0007', 'PR0007', 'Proveedor histórico PR0007', 'historical_code_only', 'active'),
    (p_sid, 'H-PR0012', 'PR0012', 'Proveedor histórico PR0012', 'historical_code_only', 'active');

  -- 12 requisiciones (1–3 renglones). Ninguna dispara búsqueda.
  r1  := pwa_erp_private.seed_requisition(p_sid, 'R01', v_dest, 'Reposición de fijaciones para línea de ensamble', 'normal', 'ready_for_rfq', A - interval '20 days',
           jsonb_build_array(jsonb_build_object('item', 'TOR-M8X30', 'qty', 2000, 'date', d + 10),
                             jsonb_build_object('item', 'TOR-TUERCA-M8', 'qty', 2000, 'date', d + 10)));
  r2  := pwa_erp_private.seed_requisition(p_sid, 'R03', v_dest, 'Embalaje para despachos del mes', 'high', 'ready_for_rfq', A - interval '18 days',
           jsonb_build_array(jsonb_build_object('item', 'CAJ-403030', 'qty', 500, 'date', d + 7),
                             jsonb_build_object('item', 'FIL-STRETCH-500', 'qty', 40, 'date', d + 7)));
  r3  := pwa_erp_private.seed_requisition(p_sid, 'R03', v_dest, 'Pallets para exportación (requieren NIMF-15)', 'high', 'ready_for_rfq', A - interval '16 days',
           jsonb_build_array(jsonb_build_object('item', 'PAL-1210-HT', 'qty', 120, 'date', d + 5)));
  r4  := pwa_erp_private.seed_requisition(p_sid, 'R02', v_dest, 'Cambio de aceite de prensas hidráulicas', 'normal', 'ready_for_rfq', A - interval '6 days',
           jsonb_build_array(jsonb_build_object('item', 'LUB-HID-68', 'qty', 10, 'date', d + 15)));
  r5  := pwa_erp_private.seed_requisition(p_sid, 'R02', v_dest, 'Rodamientos para mantenimiento preventivo de bombas', 'urgent', 'ready_for_rfq', A - interval '30 days',
           jsonb_build_array(jsonb_build_object('item', 'ROD-6205-2RS', 'qty', 40, 'date', d - 7)));
  r6  := pwa_erp_private.seed_requisition(p_sid, 'R02', v_dest, 'Filtros de aire para compresores', 'normal', 'ready_for_rfq', A - interval '25 days',
           jsonb_build_array(jsonb_build_object('item', 'FLT-AIRE-COMP', 'qty', 10, 'date', d + 2)));
  r7  := pwa_erp_private.seed_requisition(p_sid, 'R04', v_dest, 'Stock de tornillería para nueva línea', 'low', 'ready_for_rfq', A - interval '12 days',
           jsonb_build_array(jsonb_build_object('item', 'TOR-M8X30', 'qty', 5000, 'date', d + 14)));
  r8  := pwa_erp_private.seed_requisition(p_sid, 'R03', v_dest, 'Pallets para depósito', 'normal', 'ready_for_rfq', A - interval '28 days',
           jsonb_build_array(jsonb_build_object('item', 'PAL-1210-HT', 'qty', 60, 'date', d - 10)));
  r9  := pwa_erp_private.seed_requisition(p_sid, 'R04', v_dest, 'Embalaje para muestras a clientes', 'normal', 'in_sourcing', A - interval '3 days',
           jsonb_build_array(jsonb_build_object('item', 'CAJ-403030', 'qty', 300, 'date', d + 20),
                             jsonb_build_object('item', 'FIL-STRETCH-500', 'qty', 20, 'date', d + 20)));
  r10 := pwa_erp_private.seed_requisition(p_sid, 'R02', v_dest, 'Kit de mantenimiento trimestral', 'normal', 'submitted', A - interval '1 day',
           jsonb_build_array(jsonb_build_object('item', 'LUB-HID-68', 'qty', 4, 'date', d + 25),
                             jsonb_build_object('item', 'ROD-6205-2RS', 'qty', 20, 'date', d + 25),
                             jsonb_build_object('item', 'FLT-AIRE-COMP', 'qty', 6, 'date', d + 25)));
  r11 := pwa_erp_private.seed_requisition(p_sid, 'R01', v_dest, 'Tuercas para reparación de tableros (borrador)', 'normal', 'draft', null,
           jsonb_build_array(jsonb_build_object('item', 'TOR-TUERCA-M8', 'qty', 1000, 'date', d + 30)));
  r12 := pwa_erp_private.seed_requisition(p_sid, 'R03', v_dest, 'Film para palletizado de stock', 'normal', 'ready_for_rfq', A - interval '4 days',
           jsonb_build_array(jsonb_build_object('item', 'FIL-STRETCH-500', 'qty', 30, 'date', d + 12)));

  -- Candidatos ficticios para pruebas offline (claramente marcados como seed).
  insert into public.pwa_erp_sourcing_candidates (scenario_id, requisition_id, requirements_version, supplier_id, status, summary, criteria, origin)
  values (p_sid, r9[1], 1, pwa_erp_private.seed_supplier_id(p_sid, 'FIC-BETA'), 'pending_review',
          'CANDIDATO FICTICIO (seed, sin búsqueda real): embalajes corrugados y film.',
          '[{"criterion":"zone","assessment":"ok","note":"Proveedor ficticio declarado en GBA"}]', 'seed')
  returning id into v_c;
  insert into public.pwa_erp_sourcing_candidate_lines (scenario_id, candidate_id, requisition_line_id, line_requirements_version, technical_fit, zone_status, notes)
  values (p_sid, v_c, r9[2], 1, 'compliant', 'verified', 'Ficticio: cubre la caja doble onda'),
         (p_sid, v_c, r9[3], 1, 'compliant', 'verified', 'Ficticio: cubre film 23 µm');
  insert into public.pwa_erp_sourcing_candidates (scenario_id, requisition_id, requirements_version, supplier_id, status, summary, criteria, origin)
  values (p_sid, r9[1], 1, pwa_erp_private.seed_supplier_id(p_sid, 'FIC-DELTA'), 'pending_review',
          'CANDIDATO FICTICIO (seed): distribuidor general; ECT de la caja sin confirmar.',
          '[{"criterion":"technical","assessment":"unknown","note":"No informa ECT"}]', 'seed')
  returning id into v_c;
  insert into public.pwa_erp_sourcing_candidate_lines (scenario_id, candidate_id, requisition_line_id, line_requirements_version, technical_fit, zone_status, notes)
  values (p_sid, v_c, r9[2], 1, 'unknown', 'verified', 'Ficticio: ECT no informado'),
         (p_sid, v_c, r9[3], 1, 'compliant', 'verified', null);
  -- r12 ya aprobada (lista para armar un RFQ en clase).
  insert into public.pwa_erp_sourcing_candidates (scenario_id, requisition_id, requirements_version, supplier_id, status, summary, origin, reviewed_at)
  values (p_sid, r12[1], 1, pwa_erp_private.seed_supplier_id(p_sid, 'FIC-BETA'), 'approved', 'CANDIDATO FICTICIO (seed) aprobado', 'seed', A - interval '2 days')
  returning id into v_c;
  insert into public.pwa_erp_sourcing_candidate_lines (scenario_id, candidate_id, requisition_line_id, line_requirements_version, technical_fit, zone_status,
                                                       approval_status, approved_by, approved_at, approved_requirements_version)
  values (p_sid, v_c, r12[2], 1, 'compliant', 'verified', 'approved', pwa_erp_private.owner_user_id(), A - interval '2 days', 1);
  insert into public.pwa_erp_sourcing_candidates (scenario_id, requisition_id, requirements_version, supplier_id, status, summary, origin, reviewed_at)
  values (p_sid, r12[1], 1, pwa_erp_private.seed_supplier_id(p_sid, 'FIC-DELTA'), 'approved', 'CANDIDATO FICTICIO (seed) aprobado', 'seed', A - interval '2 days')
  returning id into v_c;
  insert into public.pwa_erp_sourcing_candidate_lines (scenario_id, candidate_id, requisition_line_id, line_requirements_version, technical_fit, zone_status,
                                                       approval_status, approved_by, approved_at, approved_requirements_version)
  values (p_sid, v_c, r12[2], 1, 'compliant', 'verified', 'approved', pwa_erp_private.owner_user_id(), A - interval '2 days', 1);

  -- RFQ 1 (vencido): 3 proveedores, comparable; EMPATE en tuercas.
  v_rfq1 := pwa_erp_private.seed_rfq(p_sid, 'Pedido de cotización - Tornillería M8 (demo)',
    A - interval '10 days', A - interval '3 days' + interval '2 hours',
    jsonb_build_array(
      jsonb_build_object('sources', jsonb_build_array(jsonb_build_object('requisition_line_id', r1[2], 'quantity', 2000))),
      jsonb_build_object('sources', jsonb_build_array(jsonb_build_object('requisition_line_id', r1[3], 'quantity', 2000)))),
    array['FIC-ALFA', 'FIC-GAMMA', 'FIC-DELTA'],
    jsonb_build_array(
      jsonb_build_object('supplier', 'FIC-ALFA', 'received_at', A - interval '6 days', 'payment_terms', '30 días', 'valid_until', d + 20,
        'lines', jsonb_build_array(
          jsonb_build_object('rfq_line_no', 1, 'offered_quantity', 2000, 'unit', 'un', 'price', 95.50, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21, 'delivery_days', 5),
          jsonb_build_object('rfq_line_no', 2, 'offered_quantity', 2000, 'unit', 'un', 'price', 60.00, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21, 'delivery_days', 5))),
      jsonb_build_object('supplier', 'FIC-GAMMA', 'received_at', A - interval '5 days', 'payment_terms', 'Contado',
        'lines', jsonb_build_array(
          jsonb_build_object('rfq_line_no', 1, 'offered_quantity', 2000, 'unit', 'un', 'price', 98.00, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21, 'delivery_days', 3),
          jsonb_build_object('rfq_line_no', 2, 'offered_quantity', 2000, 'unit', 'un', 'price', 60.00, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21, 'delivery_days', 3))),
      jsonb_build_object('supplier', 'FIC-DELTA', 'received_at', A - interval '4 days', 'payment_terms', '15 días',
        'lines', jsonb_build_array(
          jsonb_build_object('rfq_line_no', 1, 'offered_quantity', 2000, 'unit', 'un', 'price', 188000, 'price_basis', 'line_total', 'vat_treatment', 'gross', 'vat_rate', 21, 'delivery_days', 7),
          jsonb_build_object('rfq_line_no', 2, 'offered_quantity', 2000, 'unit', 'un', 'price', 62.50, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21, 'delivery_days', 7)))));

  -- RFQ 2 (vencido): oferta parcial / no cotizado, IVA desconocido y base desconocida.
  v_rfq2 := pwa_erp_private.seed_rfq(p_sid, 'Pedido de cotización - Cajas y film (demo)',
    A - interval '9 days', A - interval '2 days' + interval '2 hours',
    jsonb_build_array(
      jsonb_build_object('sources', jsonb_build_array(jsonb_build_object('requisition_line_id', r2[2], 'quantity', 500))),
      jsonb_build_object('sources', jsonb_build_array(jsonb_build_object('requisition_line_id', r2[3], 'quantity', 40)))),
    array['FIC-BETA', 'FIC-DELTA', 'FIC-GAMMA'],
    jsonb_build_array(
      jsonb_build_object('supplier', 'FIC-BETA', 'received_at', A - interval '5 days',
        'lines', jsonb_build_array(
          jsonb_build_object('rfq_line_no', 1, 'offered_quantity', 500, 'unit', 'un', 'price', 1450, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21),
          jsonb_build_object('rfq_line_no', 2, 'offered_quantity', 40, 'unit', 'rollo', 'price', 9800, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21))),
      jsonb_build_object('supplier', 'FIC-DELTA', 'received_at', A - interval '4 days',
        'lines', jsonb_build_array(
          jsonb_build_object('rfq_line_no', 1, 'offered_quantity', 500, 'unit', 'un', 'price', 1390, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21),
          jsonb_build_object('rfq_line_no', 2, 'line_status', 'not_quoted', 'observations', 'No trabaja film stretch'))),
      jsonb_build_object('supplier', 'FIC-GAMMA', 'received_at', A - interval '3 days',
        'lines', jsonb_build_array(
          jsonb_build_object('rfq_line_no', 1, 'offered_quantity', 500, 'unit', 'un', 'price', 1420, 'price_basis', 'unit', 'vat_treatment', 'unknown',
                             'observations', 'No aclara si incluye IVA'),
          jsonb_build_object('rfq_line_no', 2, 'unit', 'rollo', 'price', 395000, 'price_basis', 'unknown', 'vat_treatment', 'net', 'vat_rate', 21,
                             'observations', 'Precio sin indicar si es unitario o total')))));

  -- RFQ 3 (vencido): flete común prorrateado y oferta TARDÍA.
  v_rfq3 := pwa_erp_private.seed_rfq(p_sid, 'Pedido de cotización - Pallets NIMF-15 (demo)',
    A - interval '8 days', A - interval '1 day' + interval '2 hours',
    jsonb_build_array(
      jsonb_build_object('sources', jsonb_build_array(jsonb_build_object('requisition_line_id', r3[2], 'quantity', 120)))),
    array['FIC-ZETA', 'FIC-DELTA', 'FIC-GAMMA'],
    jsonb_build_array(
      jsonb_build_object('supplier', 'FIC-ZETA', 'received_at', A - interval '3 days',
        'lines', jsonb_build_array(
          jsonb_build_object('rfq_line_no', 1, 'offered_quantity', 120, 'unit', 'un', 'price', 18500, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21, 'delivery_days', 4)),
        'charges', jsonb_build_array(
          jsonb_build_object('charge_type', 'freight', 'description', 'Flete a planta', 'amount', 120000, 'vat_treatment', 'net', 'vat_rate', 21, 'allocation_policy', 'by_line_value'))),
      jsonb_build_object('supplier', 'FIC-DELTA', 'received_at', A - interval '2 days',
        'lines', jsonb_build_array(
          jsonb_build_object('rfq_line_no', 1, 'offered_quantity', 120, 'unit', 'un', 'price', 19200, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21, 'delivery_days', 6))),
      jsonb_build_object('supplier', 'FIC-GAMMA', 'received_at', A - interval '1 day' + interval '7 hours',
        'lines', jsonb_build_array(
          jsonb_build_object('rfq_line_no', 1, 'offered_quantity', 120, 'unit', 'un', 'price', 17900, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21, 'delivery_days', 5)))));

  -- RFQ 4 (NO vencido): vence en 5 días; una oferta recibida.
  v_rfq4 := pwa_erp_private.seed_rfq(p_sid, 'Pedido de cotización - Aceite hidráulico ISO VG 68 (demo)',
    A - interval '2 days', A + interval '5 days',
    jsonb_build_array(
      jsonb_build_object('sources', jsonb_build_array(jsonb_build_object('requisition_line_id', r4[2], 'quantity', 10)))),
    array['FIC-GAMMA', 'FIC-DELTA', 'FIC-ALFA'],
    jsonb_build_array(
      jsonb_build_object('supplier', 'FIC-GAMMA', 'received_at', A - interval '1 day',
        'lines', jsonb_build_array(
          jsonb_build_object('rfq_line_no', 1, 'offered_quantity', 10, 'unit', 'balde', 'price', 98500, 'price_basis', 'unit', 'vat_treatment', 'net', 'vat_rate', 21)))));

  -- 4 OC ya adjudicadas: atrasada, parcial, futura y completa.
  perform pwa_erp_private.seed_po(p_sid, 'FIC-EPSILON', d - 20,
    jsonb_build_array(jsonb_build_object('requisition_line_id', r5[2], 'unit_price', 6200, 'vat_rate', 21, 'committed_date', d - 5)));
  perform pwa_erp_private.seed_po(p_sid, 'FIC-GAMMA', d - 15,
    jsonb_build_array(jsonb_build_object('requisition_line_id', r6[2], 'unit_price', 45800, 'vat_rate', 21, 'committed_date', d + 3)),
    jsonb_build_array(jsonb_build_object('line', 1, 'qty', 4, 'date', d - 1)));
  perform pwa_erp_private.seed_po(p_sid, 'FIC-ALFA', d - 6,
    jsonb_build_array(jsonb_build_object('requisition_line_id', r7[2], 'unit_price', 92, 'vat_rate', 21, 'committed_date', d + 12)));
  perform pwa_erp_private.seed_po(p_sid, 'FIC-ZETA', d - 22,
    jsonb_build_array(jsonb_build_object('requisition_line_id', r8[2], 'unit_price', 18300, 'vat_rate', 21, 'committed_date', d - 8)),
    jsonb_build_array(jsonb_build_object('line', 1, 'qty', 60, 'date', d - 9)));

  return jsonb_build_object('rfqs', jsonb_build_array(v_rfq1, v_rfq2, v_rfq3, v_rfq4),
                            'requisitions', 12, 'purchase_orders', 4, 'business_now', A);
end $$;

-- Borra SOLO los datos de un escenario (nunca Gmail, nunca otros escenarios).
create or replace function pwa_erp_private.purge_scenario_data(p_sid uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_gmail integer;
begin
  select count(*) into v_gmail from public.pwa_erp_mail_drafts
   where scenario_id = p_sid and status in ('created', 'creating', 'needs_reconciliation');
  perform set_config('pwa_erp.purge', 'on', true);
  perform pwa_erp_private.begin_trusted_write();
  delete from public.pwa_erp_draft_sources where scenario_id = p_sid;
  delete from public.pwa_erp_mail_drafts where scenario_id = p_sid;
  delete from public.pwa_erp_receipt_lines where scenario_id = p_sid;
  delete from public.pwa_erp_receipts where scenario_id = p_sid;
  update public.pwa_erp_requisition_allocations set parent_allocation_id = null where scenario_id = p_sid;
  delete from public.pwa_erp_requisition_allocations where scenario_id = p_sid;
  delete from public.pwa_erp_purchase_order_lines where scenario_id = p_sid;
  delete from public.pwa_erp_purchase_orders where scenario_id = p_sid;
  delete from public.pwa_erp_comparison_lines where scenario_id = p_sid;
  delete from public.pwa_erp_comparisons where scenario_id = p_sid;
  update public.pwa_erp_import_rows set target_quote_line_id = null where scenario_id = p_sid;
  delete from public.pwa_erp_quote_charges where scenario_id = p_sid;
  delete from public.pwa_erp_quote_lines where scenario_id = p_sid;
  update public.pwa_erp_supplier_quotes set supersedes_quote_id = null where scenario_id = p_sid;
  delete from public.pwa_erp_supplier_quotes where scenario_id = p_sid;
  delete from public.pwa_erp_rfq_invitation_lines where scenario_id = p_sid;
  delete from public.pwa_erp_rfq_invitations where scenario_id = p_sid;
  delete from public.pwa_erp_rfq_lines where scenario_id = p_sid;
  delete from public.pwa_erp_rfqs where scenario_id = p_sid;
  delete from public.pwa_erp_import_rows where scenario_id = p_sid;
  delete from public.pwa_erp_import_category_map where scenario_id = p_sid;
  delete from public.pwa_erp_import_batches where scenario_id = p_sid;
  delete from public.pwa_erp_evidence where scenario_id = p_sid;
  delete from public.pwa_erp_sourcing_candidate_lines where scenario_id = p_sid;
  delete from public.pwa_erp_sourcing_candidates where scenario_id = p_sid;
  delete from public.pwa_erp_plan_group_lines where scenario_id = p_sid;
  delete from public.pwa_erp_plan_groups where scenario_id = p_sid;
  delete from public.pwa_erp_purchase_plans where scenario_id = p_sid;
  update public.pwa_erp_agent_runs set superseded_by_run_id = null where scenario_id = p_sid;
  delete from public.pwa_erp_agent_run_events where scenario_id = p_sid;
  delete from public.pwa_erp_agent_runs where scenario_id = p_sid;
  delete from public.pwa_erp_requisition_lines where scenario_id = p_sid;
  delete from public.pwa_erp_requisitions where scenario_id = p_sid;
  delete from public.pwa_erp_supplier_contacts where scenario_id = p_sid;
  delete from public.pwa_erp_suppliers where scenario_id = p_sid;
  delete from public.pwa_erp_catalog_items where scenario_id = p_sid;
  delete from public.pwa_erp_categories where scenario_id = p_sid;
  delete from public.pwa_erp_requesters where scenario_id = p_sid;
  delete from public.pwa_erp_areas where scenario_id = p_sid;
  delete from public.pwa_erp_doc_counters where scenario_id = p_sid;
  perform set_config('pwa_erp.purge', 'off', true);
  return jsonb_build_object('gmail_drafts_left_untouched', v_gmail);
end $$;

-- Crea (o devuelve) el escenario semilla. Idempotente: si ya existe y
-- p_reset = false no cambia nada. Con p_reset = true reinicia SOLO ese escenario.
create or replace function public.pwa_erp_seed_demo_scenario(
  p_demo_date date default null, p_code text default 'DEMO-COMPRAS', p_reset boolean default false)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_sc public.pwa_erp_scenarios;
  v_date date := coalesce(p_demo_date, (now() at time zone 'America/Argentina/Buenos_Aires')::date);
  v_anchor timestamptz;
  v_purge jsonb := '{}'::jsonb;
  v_res jsonb;
begin
  if not (pwa_erp_private.is_owner() or pwa_erp_private.is_privileged()) then
    raise exception 'Sin permiso' using errcode = '42501';
  end if;
  if pwa_erp_private.owner_user_id() is null then
    raise exception 'Primero configurar el propietario con pwa_erp_private.admin_set_owner(uuid)' using errcode = 'P0001';
  end if;
  v_anchor := (v_date::timestamp + time '10:00') at time zone 'America/Argentina/Buenos_Aires';
  select * into v_sc from public.pwa_erp_scenarios where seed_key = p_code for update;
  if found then
    if not p_reset then
      return jsonb_build_object('scenario_id', v_sc.id, 'existing', true, 'reference_date', v_sc.reference_date);
    end if;
    if v_sc.origin <> 'demo' or v_sc.seed_key is null then
      raise exception 'Solo se reinician escenarios semilla' using errcode = '42501';
    end if;
    v_purge := pwa_erp_private.purge_scenario_data(v_sc.id);
    update public.pwa_erp_scenarios
       set reference_date = v_date, clock_mode = 'frozen', clock_business_anchor = v_anchor, clock_real_anchor = null,
           status = 'active'
     where id = v_sc.id returning * into v_sc;
  else
    insert into public.pwa_erp_scenarios (code, name, description, origin, seed_key, reference_date, clock_mode, clock_business_anchor)
    values (p_code, 'Demo Compras (datos ficticios)',
            'Escenario semilla reproducible. Proveedores y personas ficticios; dominios example.com. Reloj congelado en la fecha de demo.',
            'demo', p_code, v_date, 'frozen', v_anchor)
    returning * into v_sc;
  end if;
  v_res := pwa_erp_private.seed_into(v_sc.id, v_date);
  perform pwa_erp_private.audit(v_sc.id, case when p_reset then 'scenario.reset' else 'scenario.seeded' end, 'scenario', v_sc.id,
    null, 'active', null, v_sc.version, v_res || v_purge || jsonb_build_object('demo_date', v_date));
  return jsonb_build_object('scenario_id', v_sc.id, 'existing', false, 'reference_date', v_date) || v_res || v_purge;
end $$;

-- Reinicio explícito por id (solo escenarios semilla).
create or replace function public.pwa_erp_reset_seed_scenario(p_scenario_id uuid, p_demo_date date default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_sc public.pwa_erp_scenarios;
begin
  v_sc := pwa_erp_private.assert_scenario(p_scenario_id, false);
  if v_sc.origin <> 'demo' or v_sc.seed_key is null then
    raise exception 'Solo se reinician escenarios semilla; los importados o manuales no se borran' using errcode = '42501';
  end if;
  return public.pwa_erp_seed_demo_scenario(coalesce(p_demo_date, v_sc.reference_date), v_sc.seed_key, true);
end $$;

-- Permisos de las funciones de esta migración (mismo criterio que la 16).
do $$
declare
  f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('pwa_erp_seed_demo_scenario', 'pwa_erp_reset_seed_scenario') loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'pwa_erp_private'
              and p.proname in ('seed_requisition', 'seed_supplier_id', 'seed_rfq', 'seed_po', 'seed_into', 'purge_scenario_data') loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
  end loop;
end $$;
