-- =============================================================================
-- PWA ERP · 12 RPC: adjudicación, órdenes de compra y recepciones
-- =============================================================================

create or replace function pwa_erp_private.po_line_received(p_po_line_id uuid)
returns numeric language sql stable security definer set search_path = '' as $$
  select coalesce(sum(rl.quantity), 0)
    from public.pwa_erp_receipt_lines rl join public.pwa_erp_receipts r on r.id = rl.receipt_id
   where rl.po_line_id = p_po_line_id and r.status = 'valid'
$$;

create or replace function pwa_erp_private.refresh_po_status(p_po_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_status text;
  v_new text;
  v_open integer;
  v_full integer;
  v_any integer;
  v_live integer;
begin
  select status into v_status from public.pwa_erp_purchase_orders where id = p_po_id for update;
  select count(*) filter (where l.status <> 'cancelled'),
         count(*) filter (where l.status = 'open'),
         count(*) filter (where l.status = 'closed' or pwa_erp_private.po_line_received(l.id) >= l.quantity),
         count(*) filter (where pwa_erp_private.po_line_received(l.id) > 0)
    into v_live, v_open, v_full, v_any
    from public.pwa_erp_purchase_order_lines l where l.po_id = p_po_id;
  v_new := case
    when v_live = 0 then 'cancelled'
    when v_full = v_live then case when v_open = 0 and exists (select 1 from public.pwa_erp_purchase_order_lines x
                                                                where x.po_id = p_po_id and x.status = 'closed')
                                   then 'closed' else 'received' end
    when v_any > 0 then 'partially_received'
    else 'open' end;
  if v_new <> v_status then
    perform pwa_erp_private.begin_trusted_write();
    update public.pwa_erp_purchase_orders set status = v_new where id = p_po_id;
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- Adjudicación (decisión humana). Genera OC por proveedor y sus asignaciones en
-- UNA transacción, con bloqueo del RFQ y de cada asignación/renglón afectado.
-- p_awards: [{quote_line_id, quantity, committed_date?, sources?: [{requisition_line_id, quantity}]}]
-- -----------------------------------------------------------------------------
create or replace function public.pwa_erp_award(
  p_rfq_id uuid, p_expected_version integer, p_awards jsonb, p_comparison_id uuid default null,
  p_note text default null, p_idempotency_key text default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_rfq public.pwa_erp_rfqs;
  aw jsonb;
  src jsonb;
  v_ql public.pwa_erp_quote_lines;
  v_q public.pwa_erp_supplier_quotes;
  v_rl public.pwa_erp_rfq_lines;
  v_ev jsonb;
  v_po_by_supplier jsonb := '{}'::jsonb;
  v_po_id uuid;
  v_pol_id uuid;
  v_line_no integer;
  v_remaining jsonb := '{}'::jsonb;  -- allocation_id -> cantidad aún asignable
  v_need numeric;
  v_take numeric;
  v_alloc record;
  v_awarded_lines uuid[] := '{}';
  v_req uuid;
  v_existing jsonb;
  v_bdate date;
begin
  perform pwa_erp_private.require_owner();
  if p_idempotency_key is null or length(p_idempotency_key) < 8 then
    raise exception 'Se requiere una idempotency key' using errcode = '22023';
  end if;
  v_rfq := pwa_erp_private.lock_rfq(p_rfq_id, null);

  select jsonb_agg(po.id order by po.number) into v_existing from public.pwa_erp_purchase_orders po
   where po.scenario_id = v_rfq.scenario_id and po.award_idempotency_key = p_idempotency_key;
  if v_existing is not null then
    return jsonb_build_object('purchase_order_ids', v_existing, 'replayed', true);
  end if;
  if v_rfq.version <> p_expected_version then
    raise exception 'Conflicto de versión del RFQ: esperada %, actual %', p_expected_version, v_rfq.version using errcode = '40001';
  end if;
  if v_rfq.status not in ('sent_simulated', 'sent_confirmed') then
    raise exception 'El RFQ está %: no se puede adjudicar', v_rfq.status using errcode = 'P0001';
  end if;
  if p_comparison_id is not null and not exists (
       select 1 from public.pwa_erp_comparisons where id = p_comparison_id and rfq_id = p_rfq_id) then
    raise exception 'La comparativa no corresponde al RFQ' using errcode = '23503';
  end if;
  if jsonb_array_length(coalesce(p_awards, '[]'::jsonb)) = 0 then
    raise exception 'Indicar al menos una adjudicación' using errcode = '22023';
  end if;

  -- 1) Validar renglones adjudicados y totales por renglón de RFQ.
  for aw in select * from jsonb_array_elements(p_awards) loop
    select * into v_ql from public.pwa_erp_quote_lines where id = (aw ->> 'quote_line_id')::uuid;
    if not found then
      raise exception 'Renglón de oferta inexistente' using errcode = 'P0002';
    end if;
    select * into v_q from public.pwa_erp_supplier_quotes where id = v_ql.quote_id;
    if v_q.rfq_id <> p_rfq_id or not v_q.is_current then
      raise exception 'La oferta no es la revisión vigente de este RFQ' using errcode = 'P0001';
    end if;
    if v_q.is_late and not v_q.late_exception then
      raise exception 'Oferta tardía sin excepción registrada del docente' using errcode = 'P0001';
    end if;
    if v_ql.line_status <> 'quoted' then
      raise exception 'El renglón no fue cotizado' using errcode = 'P0001';
    end if;
    if (aw ->> 'quantity')::numeric is null or (aw ->> 'quantity')::numeric <= 0 then
      raise exception 'Cantidad adjudicada inválida' using errcode = '22023';
    end if;
    select * into v_rl from public.pwa_erp_rfq_lines where id = v_ql.rfq_line_id;
    v_ev := pwa_erp_private.eval_quote_line(v_ql, v_rl);
    if not (v_ev ->> 'ok')::boolean then
      raise exception 'Renglón %: información insuficiente para adjudicar (%)', v_rl.line_no, v_ev -> 'reasons'
        using errcode = 'P0001';
    end if;
    if (aw ->> 'quantity')::numeric > (v_ev ->> 'quantity')::numeric then
      raise exception 'Renglón %: se adjudica más de lo ofrecido', v_rl.line_no using errcode = '23514';
    end if;
    if not v_rl.id = any (v_awarded_lines) then
      v_awarded_lines := v_awarded_lines || v_rl.id;
    end if;
  end loop;
  if exists (select 1 from jsonb_array_elements(p_awards) a
               join public.pwa_erp_quote_lines ql on ql.id = (a ->> 'quote_line_id')::uuid
               join public.pwa_erp_rfq_lines rl on rl.id = ql.rfq_line_id
              group by rl.id, rl.quantity having sum((a ->> 'quantity')::numeric) > rl.quantity) then
    raise exception 'La adjudicación excede la cantidad solicitada en algún renglón' using errcode = '23514';
  end if;

  -- 2) Bloquear asignaciones activas del RFQ (orden estable) y registrar disponibles.
  for v_alloc in select a.* from public.pwa_erp_requisition_allocations a
                   join public.pwa_erp_rfq_lines l on l.id = a.rfq_line_id
                  where l.rfq_id = p_rfq_id and a.status = 'active'
                  order by a.id for update of a loop
    v_remaining := v_remaining || jsonb_build_object(v_alloc.id::text, v_alloc.quantity);
  end loop;

  -- 3) Cerrar las asignaciones del RFQ: consumidas si el renglón se adjudica, liberadas si no.
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_requisition_allocations a
     set status = case when a.rfq_line_id = any (v_awarded_lines) then 'consumed' else 'released' end,
         release_reason = case when a.rfq_line_id = any (v_awarded_lines) then 'Adjudicado' else 'RFQ cerrado sin adjudicar el renglón' end
    from public.pwa_erp_rfq_lines l
   where l.id = a.rfq_line_id and l.rfq_id = p_rfq_id and a.status = 'active';

  -- 4) Crear OC por proveedor, renglones y asignaciones po_line ligadas a su origen.
  v_bdate := pwa_erp_private.business_date_of(v_rfq.scenario_id);
  for aw in select * from jsonb_array_elements(p_awards) loop
    select * into v_ql from public.pwa_erp_quote_lines where id = (aw ->> 'quote_line_id')::uuid;
    select * into v_q from public.pwa_erp_supplier_quotes where id = v_ql.quote_id;
    select * into v_rl from public.pwa_erp_rfq_lines where id = v_ql.rfq_line_id;
    v_ev := pwa_erp_private.eval_quote_line(v_ql, v_rl);

    v_po_id := (v_po_by_supplier ->> v_q.supplier_id::text)::uuid;
    if v_po_id is null then
      insert into public.pwa_erp_purchase_orders
        (scenario_id, number, supplier_id, rfq_id, comparison_id, order_date, origin, payment_terms,
         delivery_place, awarded_by, awarded_at, award_note, award_idempotency_key)
      values (v_rfq.scenario_id, pwa_erp_private.next_doc_number(v_rfq.scenario_id, 'OC'), v_q.supplier_id, p_rfq_id,
              p_comparison_id, v_bdate, 'award', v_q.payment_terms, v_rl.delivery_place, auth.uid(), now(), p_note,
              p_idempotency_key)
      returning id into v_po_id;
      v_po_by_supplier := v_po_by_supplier || jsonb_build_object(v_q.supplier_id::text, v_po_id);
    end if;
    select coalesce(max(line_no), 0) + 1 into v_line_no from public.pwa_erp_purchase_order_lines where po_id = v_po_id;
    insert into public.pwa_erp_purchase_order_lines
      (scenario_id, po_id, line_no, rfq_line_id, quote_line_id, catalog_item_id, description, specs, unit,
       quantity, unit_price, vat_rate, committed_date, delivery_place)
    values (v_rfq.scenario_id, v_po_id, v_line_no, v_rl.id, v_ql.id, v_rl.catalog_item_id, v_rl.description, v_rl.specs,
            v_rl.unit, (aw ->> 'quantity')::numeric, round((v_ev ->> 'unit_net')::numeric, 4), v_ql.vat_rate,
            coalesce((aw ->> 'committed_date')::date, v_ql.delivery_date,
                     case when v_ql.delivery_days is null then null else v_bdate + v_ql.delivery_days end),
            v_rl.delivery_place)
    returning id into v_pol_id;

    v_need := (aw ->> 'quantity')::numeric;
    if aw ? 'sources' then
      for src in select * from jsonb_array_elements(aw -> 'sources') loop
        select a.* into v_alloc from public.pwa_erp_requisition_allocations a
         where a.rfq_line_id = v_rl.id and a.requisition_line_id = (src ->> 'requisition_line_id')::uuid
           and a.status = 'consumed' and a.kind = 'rfq_line';
        if v_alloc.id is null then
          raise exception 'Fuente indicada ajena al renglón del RFQ' using errcode = '23503';
        end if;
        v_take := (src ->> 'quantity')::numeric;
        if v_take > (v_remaining ->> v_alloc.id::text)::numeric then
          raise exception 'La fuente no tiene cantidad suficiente' using errcode = '23514';
        end if;
        insert into public.pwa_erp_requisition_allocations
          (scenario_id, requisition_line_id, kind, po_line_id, parent_allocation_id, quantity)
        values (v_rfq.scenario_id, v_alloc.requisition_line_id, 'po_line', v_pol_id, v_alloc.id, v_take);
        v_remaining := jsonb_set(v_remaining, array[v_alloc.id::text],
                                 to_jsonb((v_remaining ->> v_alloc.id::text)::numeric - v_take));
        v_need := v_need - v_take;
      end loop;
      if v_need <> 0 then
        raise exception 'Las fuentes no suman la cantidad adjudicada' using errcode = '23514';
      end if;
    else
      -- Reparto automático por fecha requerida (FIFO) entre las necesidades del renglón.
      for v_alloc in select a.* from public.pwa_erp_requisition_allocations a
                       join public.pwa_erp_requisition_lines rl on rl.id = a.requisition_line_id
                      where a.rfq_line_id = v_rl.id and a.status = 'consumed' and a.kind = 'rfq_line'
                        and (v_remaining ->> a.id::text) is not null
                      order by rl.required_date nulls last, a.id loop
        exit when v_need <= 0;
        v_take := least(v_need, (v_remaining ->> v_alloc.id::text)::numeric);
        continue when v_take <= 0;
        insert into public.pwa_erp_requisition_allocations
          (scenario_id, requisition_line_id, kind, po_line_id, parent_allocation_id, quantity)
        values (v_rfq.scenario_id, v_alloc.requisition_line_id, 'po_line', v_pol_id, v_alloc.id, v_take);
        v_remaining := jsonb_set(v_remaining, array[v_alloc.id::text],
                                 to_jsonb((v_remaining ->> v_alloc.id::text)::numeric - v_take));
        v_need := v_need - v_take;
      end loop;
      if v_need > 0 then
        raise exception 'Las necesidades de origen no cubren la cantidad adjudicada' using errcode = '23514';
      end if;
    end if;
  end loop;

  update public.pwa_erp_rfqs set status = 'closed', closed_at = now(), close_reason = 'Adjudicado'
   where id = p_rfq_id returning * into v_rfq;
  if p_comparison_id is not null then
    update public.pwa_erp_comparisons set status = 'reviewed' where id = p_comparison_id and status = 'computed';
  end if;
  for v_req in select distinct rl.requisition_id
                 from public.pwa_erp_requisition_allocations a
                 join public.pwa_erp_rfq_lines l on l.id = a.rfq_line_id and l.rfq_id = p_rfq_id
                 join public.pwa_erp_requisition_lines rl on rl.id = a.requisition_line_id loop
    perform pwa_erp_private.refresh_requisition_status(v_req);
  end loop;

  select jsonb_agg(value order by value) into v_existing from jsonb_each_text(v_po_by_supplier);
  perform pwa_erp_private.audit(v_rfq.scenario_id, 'rfq.awarded', 'rfq', p_rfq_id, 'sent', 'closed',
    v_rfq.version - 1, v_rfq.version,
    jsonb_build_object('purchase_order_ids', v_existing, 'awards', p_awards, 'comparison_id', p_comparison_id, 'note', p_note));
  return jsonb_build_object('purchase_order_ids', v_existing, 'replayed', false);
end $$;

-- -----------------------------------------------------------------------------
-- Recepciones
-- p_lines: [{po_line_id, quantity}]
-- -----------------------------------------------------------------------------
create or replace function public.pwa_erp_record_receipt(
  p_po_id uuid, p_receipt_date date, p_lines jsonb, p_idempotency_key text, p_notes text default null)
returns public.pwa_erp_receipts
language plpgsql security definer set search_path = '' as $$
declare
  v_po public.pwa_erp_purchase_orders;
  v_rec public.pwa_erp_receipts;
  ln jsonb;
begin
  perform pwa_erp_private.require_owner_or_admin();
  select * into v_po from public.pwa_erp_purchase_orders where id = p_po_id;
  if not found then
    raise exception 'OC inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_po.scenario_id, true);
  if p_idempotency_key is not null then
    select * into v_rec from public.pwa_erp_receipts
     where scenario_id = v_po.scenario_id and idempotency_key = p_idempotency_key;
    if found then
      return v_rec;
    end if;
  end if;
  -- Bloqueo de la OC: serializa recepciones concurrentes de la misma orden.
  select * into v_po from public.pwa_erp_purchase_orders where id = p_po_id for update;
  if v_po.status not in ('open', 'partially_received') then
    raise exception 'La OC % está %', v_po.number, v_po.status using errcode = 'P0001';
  end if;
  if p_receipt_date is null then
    raise exception 'Fecha de recepción obligatoria' using errcode = '22023';
  end if;
  if jsonb_array_length(coalesce(p_lines, '[]'::jsonb)) = 0 then
    raise exception 'La recepción necesita renglones' using errcode = '22023';
  end if;
  perform pwa_erp_private.begin_trusted_write();
  insert into public.pwa_erp_receipts (scenario_id, number, po_id, receipt_date, notes, idempotency_key, received_by)
  values (v_po.scenario_id, pwa_erp_private.next_doc_number(v_po.scenario_id, 'REC'), p_po_id, p_receipt_date,
          p_notes, p_idempotency_key, auth.uid())
  returning * into v_rec;
  for ln in select * from jsonb_array_elements(p_lines) order by value ->> 'po_line_id' loop
    insert into public.pwa_erp_receipt_lines (scenario_id, receipt_id, po_line_id, quantity)
    values (v_po.scenario_id, v_rec.id, (ln ->> 'po_line_id')::uuid, (ln ->> 'quantity')::numeric);
  end loop;
  perform pwa_erp_private.refresh_po_status(p_po_id);
  perform pwa_erp_private.audit(v_po.scenario_id, 'receipt.recorded', 'receipt', v_rec.id, null, 'valid', null, v_rec.version,
    jsonb_build_object('po_id', p_po_id, 'lines', p_lines, 'receipt_date', p_receipt_date));
  return v_rec;
end $$;

create or replace function public.pwa_erp_void_receipt(p_receipt_id uuid, p_expected_version integer, p_reason text)
returns public.pwa_erp_receipts
language plpgsql security definer set search_path = '' as $$
declare
  v_rec public.pwa_erp_receipts;
begin
  perform pwa_erp_private.require_owner();
  if p_reason is null or length(btrim(p_reason)) < 5 then
    raise exception 'Indicar el motivo de la anulación' using errcode = '22023';
  end if;
  select * into v_rec from public.pwa_erp_receipts where id = p_receipt_id;
  if not found then
    raise exception 'Recepción inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_rec.scenario_id, true);
  perform 1 from public.pwa_erp_purchase_orders where id = v_rec.po_id for update;
  select * into v_rec from public.pwa_erp_receipts where id = p_receipt_id for update;
  if v_rec.version <> p_expected_version then
    raise exception 'Conflicto de versión de la recepción' using errcode = '40001';
  end if;
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_receipts
     set status = 'voided', voided_at = now(), voided_by = auth.uid(), void_reason = p_reason
   where id = p_receipt_id returning * into v_rec;
  perform pwa_erp_private.refresh_po_status(v_rec.po_id);
  perform pwa_erp_private.audit(v_rec.scenario_id, 'receipt.voided', 'receipt', v_rec.id, 'valid', 'voided',
    v_rec.version - 1, v_rec.version, jsonb_build_object('reason', p_reason));
  return v_rec;
end $$;

-- Cancelar el pendiente de un renglón de OC. Sin recepciones: cancela y libera
-- las asignaciones. Con recepciones parciales: cierre corto (pendiente = 0).
create or replace function public.pwa_erp_cancel_po_line(p_po_line_id uuid, p_expected_version integer, p_reason text)
returns public.pwa_erp_purchase_order_lines
language plpgsql security definer set search_path = '' as $$
declare
  v_line public.pwa_erp_purchase_order_lines;
  v_po public.pwa_erp_purchase_orders;
  v_received numeric;
  v_req uuid;
begin
  perform pwa_erp_private.require_owner();
  select * into v_line from public.pwa_erp_purchase_order_lines where id = p_po_line_id;
  if not found then
    raise exception 'Renglón de OC inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(v_line.scenario_id, true);
  select * into v_po from public.pwa_erp_purchase_orders where id = v_line.po_id for update;
  select * into v_line from public.pwa_erp_purchase_order_lines where id = p_po_line_id for update;
  if v_line.version <> p_expected_version then
    raise exception 'Conflicto de versión del renglón de OC' using errcode = '40001';
  end if;
  if v_line.status <> 'open' then
    raise exception 'El renglón ya está %', v_line.status using errcode = 'P0001';
  end if;
  v_received := pwa_erp_private.po_line_received(v_line.id);
  perform pwa_erp_private.begin_trusted_write();
  if v_received = 0 then
    update public.pwa_erp_purchase_order_lines set status = 'cancelled', status_reason = p_reason
     where id = p_po_line_id returning * into v_line;
    update public.pwa_erp_requisition_allocations set status = 'released', release_reason = 'Renglón de OC cancelado'
     where po_line_id = p_po_line_id and status = 'active';
  else
    update public.pwa_erp_purchase_order_lines set status = 'closed', status_reason = 'Cierre corto: ' || p_reason
     where id = p_po_line_id returning * into v_line;
  end if;
  perform pwa_erp_private.refresh_po_status(v_po.id);
  for v_req in select distinct rl.requisition_id from public.pwa_erp_requisition_allocations a
                 join public.pwa_erp_requisition_lines rl on rl.id = a.requisition_line_id
                where a.po_line_id = p_po_line_id loop
    perform pwa_erp_private.refresh_requisition_status(v_req);
  end loop;
  perform pwa_erp_private.audit(v_line.scenario_id, 'po_line.' || v_line.status, 'po_line', v_line.id, 'open',
    v_line.status, v_line.version - 1, v_line.version, jsonb_build_object('reason', p_reason, 'received', v_received));
  return v_line;
end $$;

-- -----------------------------------------------------------------------------
-- Seguimiento de entregas: snapshot y solicitud de reclamo (sin correo directo)
-- -----------------------------------------------------------------------------
create or replace function pwa_erp_private.follow_up_snapshot(p_scenario_id uuid, p_supplier_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'supplier_id', p_supplier_id,
    'business_date', pwa_erp_private.business_date_of(p_scenario_id),
    'lines', coalesce(jsonb_agg(jsonb_build_object(
        'po_line_id', l.id, 'po_id', po.id, 'po_number', po.number, 'line_no', l.line_no,
        'description', l.description, 'unit', l.unit, 'ordered', l.quantity,
        'received', pwa_erp_private.po_line_received(l.id),
        'pending', l.quantity - pwa_erp_private.po_line_received(l.id),
        'committed_date', l.committed_date) order by po.number, l.line_no), '[]'::jsonb))
  from public.pwa_erp_purchase_order_lines l
  join public.pwa_erp_purchase_orders po on po.id = l.po_id
 where po.scenario_id = p_scenario_id and po.supplier_id = p_supplier_id
   and po.status in ('open', 'partially_received') and l.status = 'open'
   and l.committed_date is not null
   and l.committed_date < pwa_erp_private.business_date_of(p_scenario_id)
   and l.quantity - pwa_erp_private.po_line_received(l.id) > 0
$$;

create or replace function public.pwa_erp_request_follow_up(p_scenario_id uuid, p_supplier_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_snap jsonb;
  v_run uuid;
  v_created boolean;
begin
  perform pwa_erp_private.assert_scenario(p_scenario_id, true);
  perform pwa_erp_private.require_owner();
  v_snap := pwa_erp_private.follow_up_snapshot(p_scenario_id, p_supplier_id);
  if jsonb_array_length(v_snap -> 'lines') = 0 then
    raise exception 'El proveedor no tiene entregas atrasadas para reclamar' using errcode = 'P0001';
  end if;
  select e.run_id, e.created into v_run, v_created
    from pwa_erp_private.enqueue_run(p_scenario_id, 'delivery_follow_up', 'manual', 'supplier', p_supplier_id, null,
           v_snap, 'follow_up:' || p_supplier_id || ':' || pwa_erp_private.sha256_hex(v_snap)) e;
  return jsonb_build_object('run_id', v_run, 'created', v_created, 'lines', jsonb_array_length(v_snap -> 'lines'));
end $$;
