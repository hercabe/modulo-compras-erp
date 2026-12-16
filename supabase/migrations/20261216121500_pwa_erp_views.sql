-- =============================================================================
-- PWA ERP · 15 Vistas (security_invoker: respetan RLS de quien consulta)
-- =============================================================================

-- Disponible por necesidad = cantidad - asignaciones activas vigentes.
create view public.pwa_erp_v_requisition_line_availability
with (security_invoker = true) as
select l.scenario_id, l.id as requisition_line_id, l.requisition_id, r.number as requisition_number, r.status as requisition_status,
       l.line_no, l.catalog_item_id, l.description, l.unit, l.quantity, l.required_date, l.status as line_status,
       l.requirements_version,
       coalesce(sum(a.quantity) filter (where a.kind = 'plan_group' and a.status = 'active' and a.expires_at > now()), 0) as reserved_by_plan,
       coalesce(sum(a.quantity) filter (where a.kind = 'rfq_line' and a.status = 'active'), 0) as in_rfq,
       coalesce(sum(a.quantity) filter (where a.kind = 'po_line' and a.status = 'active'), 0) as ordered,
       l.quantity - coalesce(sum(a.quantity) filter (where a.status = 'active' and (a.expires_at is null or a.expires_at > now())), 0) as available
  from public.pwa_erp_requisition_lines l
  join public.pwa_erp_requisitions r on r.id = l.requisition_id
  left join public.pwa_erp_requisition_allocations a on a.requisition_line_id = l.id
 group by l.id, r.id;

-- Trazabilidad renglón de RFQ <- necesidades (equivale a "rfq_line_sources").
create view public.pwa_erp_v_rfq_line_sources
with (security_invoker = true) as
select a.scenario_id, a.id as allocation_id, l.rfq_id, a.rfq_line_id, l.line_no as rfq_line_no,
       a.requisition_line_id, rl.requisition_id, rl.line_no as requisition_line_no, a.quantity, a.status,
       a.parent_allocation_id, gl.group_id as plan_group_id
  from public.pwa_erp_requisition_allocations a
  join public.pwa_erp_rfq_lines l on l.id = a.rfq_line_id
  join public.pwa_erp_requisition_lines rl on rl.id = a.requisition_line_id
  left join public.pwa_erp_requisition_allocations pa on pa.id = a.parent_allocation_id
  left join public.pwa_erp_plan_group_lines gl on gl.id = pa.plan_group_line_id
 where a.kind = 'rfq_line';

-- Estado de entrega por renglón de OC.
--   pendiente = adjudicado activo - recibido válido
--   atrasado  = pendiente > 0 y fecha comprometida < día de negocio (Buenos Aires)
--   sin fecha comprometida -> 'missing_commitment_date' (no se considera vencido)
--   cancelados y totalmente recibidos no se reclaman
create view public.pwa_erp_v_po_line_delivery
with (security_invoker = true) as
select x.*,
       case
         when x.line_status = 'cancelled' then 'cancelled'
         when x.line_status = 'closed' and x.pending_quantity = 0 and x.received_quantity < x.ordered_quantity then 'short_closed'
         when x.pending_quantity = 0 then 'complete'
         when x.committed_date is null then 'missing_commitment_date'
         when x.committed_date < x.business_date then 'overdue'
         when x.received_quantity > 0 then 'partial'
         else 'future'
       end as delivery_state,
       (x.pending_quantity > 0 and x.committed_date is not null and x.committed_date < x.business_date) as is_overdue,
       case when x.pending_quantity > 0 and x.committed_date < x.business_date
            then x.business_date - x.committed_date end as days_overdue
  from (
    select l.scenario_id, l.id as po_line_id, l.po_id, po.number as po_number, po.supplier_id, po.status as po_status,
           l.line_no, l.description, l.unit, l.status as line_status, l.committed_date, l.unit_price,
           l.quantity as ordered_quantity,
           pwa_erp_private.po_line_received(l.id) as received_quantity,
           case when l.status = 'open' then l.quantity - pwa_erp_private.po_line_received(l.id) else 0 end as pending_quantity,
           pwa_erp_private.business_date_of(l.scenario_id) as business_date
      from public.pwa_erp_purchase_order_lines l
      join public.pwa_erp_purchase_orders po on po.id = l.po_id
  ) x;
