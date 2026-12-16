-- =============================================================================
-- PWA ERP · 07 Órdenes de compra, recepciones y asignaciones de cantidades
-- =============================================================================

create or replace function pwa_erp_private.purging()
returns boolean language sql stable set search_path = '' as $$
  select coalesce(current_setting('pwa_erp.purge', true), '') = 'on' and pwa_erp_private.trusted_write()
$$;

create table public.pwa_erp_purchase_orders (
  id                      uuid primary key default gen_random_uuid(),
  scenario_id             uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  number                  text not null,
  supplier_id             uuid not null,
  rfq_id                  uuid,
  comparison_id           uuid,
  status                  text not null default 'open' check (status in
                            ('open', 'partially_received', 'received', 'cancelled', 'closed')),
  order_date              date not null,
  origin                  text not null check (origin in ('award', 'seed', 'manual')),
  currency                text not null default 'ARS' check (currency = 'ARS'),
  payment_terms           text,
  delivery_place          text,
  awarded_by              uuid,
  awarded_at              timestamptz,
  award_note              text,
  award_idempotency_key   text,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  version                 integer not null default 1,
  unique (scenario_id, number),
  unique (scenario_id, id),
  foreign key (scenario_id, supplier_id) references public.pwa_erp_suppliers (scenario_id, id),
  foreign key (scenario_id, rfq_id) references public.pwa_erp_rfqs (scenario_id, id),
  foreign key (scenario_id, comparison_id) references public.pwa_erp_comparisons (scenario_id, id),
  check (origin <> 'award' or (rfq_id is not null and awarded_by is not null and awarded_at is not null))
);
create unique index pwa_erp_purchase_orders_award_key_uq on public.pwa_erp_purchase_orders
  (scenario_id, award_idempotency_key, supplier_id) where award_idempotency_key is not null;
create index pwa_erp_purchase_orders_supplier_idx on public.pwa_erp_purchase_orders (scenario_id, supplier_id, status);
select pwa_erp_private.install_std_triggers('public.pwa_erp_purchase_orders', true);

create table public.pwa_erp_purchase_order_lines (
  id                uuid primary key default gen_random_uuid(),
  scenario_id       uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  po_id             uuid not null,
  line_no           integer not null check (line_no between 1 and 999),
  rfq_line_id       uuid,
  quote_line_id     uuid,
  catalog_item_id   uuid,
  description       text not null,
  specs             jsonb not null default '{}'::jsonb check (jsonb_typeof(specs) = 'object'),
  unit              text not null check (unit ~ '^[a-z0-9_]{1,20}$'),
  quantity          numeric(18, 4) not null check (quantity > 0),
  unit_price        numeric(20, 4) not null check (unit_price >= 0),
  vat_rate          numeric(5, 2) check (vat_rate is null or vat_rate in (0, 2.5, 5, 10.5, 21, 27)),
  committed_date    date,
  delivery_place    text,
  status            text not null default 'open' check (status in ('open', 'cancelled', 'closed')),
  status_reason     text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  version           integer not null default 1,
  unique (po_id, line_no),
  unique (scenario_id, id),
  foreign key (scenario_id, po_id) references public.pwa_erp_purchase_orders (scenario_id, id) on delete cascade,
  foreign key (scenario_id, rfq_line_id) references public.pwa_erp_rfq_lines (scenario_id, id),
  foreign key (scenario_id, quote_line_id) references public.pwa_erp_quote_lines (scenario_id, id),
  foreign key (scenario_id, catalog_item_id) references public.pwa_erp_catalog_items (scenario_id, id)
);
create index pwa_erp_po_lines_due_idx on public.pwa_erp_purchase_order_lines (scenario_id, status, committed_date);
select pwa_erp_private.install_std_triggers('public.pwa_erp_purchase_order_lines', true);

create or replace function pwa_erp_private.tg_trusted_only()
returns trigger language plpgsql set search_path = '' as $$
begin
  if not pwa_erp_private.trusted_write() then
    raise exception '% solo se modifica vía RPC', tg_table_name using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;
create trigger trg_pwa_erp_purchase_orders_trusted before insert or update or delete on public.pwa_erp_purchase_orders
  for each row execute function pwa_erp_private.tg_trusted_only();
create trigger trg_pwa_erp_po_lines_trusted before insert or update or delete on public.pwa_erp_purchase_order_lines
  for each row execute function pwa_erp_private.tg_trusted_only();

-- -----------------------------------------------------------------------------
-- Recepciones. Nunca se borran: se anulan (status = voided).
-- -----------------------------------------------------------------------------
create table public.pwa_erp_receipts (
  id                uuid primary key default gen_random_uuid(),
  scenario_id       uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  number            text not null,
  po_id             uuid not null,
  receipt_date      date not null,
  status            text not null default 'valid' check (status in ('valid', 'voided')),
  notes             text,
  idempotency_key   text,
  received_by       uuid,
  voided_at         timestamptz,
  voided_by         uuid,
  void_reason       text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  version           integer not null default 1,
  unique (scenario_id, number),
  unique (scenario_id, id),
  foreign key (scenario_id, po_id) references public.pwa_erp_purchase_orders (scenario_id, id),
  check (status = 'valid' or (voided_at is not null and void_reason is not null))
);
create unique index pwa_erp_receipts_idem_uq on public.pwa_erp_receipts (scenario_id, idempotency_key)
  where idempotency_key is not null;
create index pwa_erp_receipts_po_idx on public.pwa_erp_receipts (po_id);
select pwa_erp_private.install_std_triggers('public.pwa_erp_receipts', true);

create table public.pwa_erp_receipt_lines (
  id            uuid primary key default gen_random_uuid(),
  scenario_id   uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  receipt_id    uuid not null,
  po_line_id    uuid not null,
  quantity      numeric(18, 4) not null check (quantity > 0),
  created_at    timestamptz not null default now(),
  unique (receipt_id, po_line_id),
  unique (scenario_id, id),
  foreign key (scenario_id, receipt_id) references public.pwa_erp_receipts (scenario_id, id) on delete cascade,
  foreign key (scenario_id, po_line_id) references public.pwa_erp_purchase_order_lines (scenario_id, id)
);
create index pwa_erp_receipt_lines_po_line_idx on public.pwa_erp_receipt_lines (po_line_id);

create or replace function pwa_erp_private.tg_receipt_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' and not pwa_erp_private.purging() then
    raise exception 'Las recepciones no se borran: se anulan con pwa_erp_void_receipt' using errcode = '42501';
  end if;
  if not pwa_erp_private.trusted_write() then
    raise exception 'Las recepciones se registran vía RPC' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' then
    if old.status = 'voided' then
      raise exception 'Una recepción anulada no se modifica' using errcode = 'P0001';
    end if;
    if new.po_id <> old.po_id or new.receipt_date <> old.receipt_date then
      raise exception 'Solo se puede anular una recepción; no editarla' using errcode = 'P0001';
    end if;
  end if;
  return coalesce(new, old);
end $$;
create trigger trg_pwa_erp_receipts_guard before insert or update or delete on public.pwa_erp_receipts
  for each row execute function pwa_erp_private.tg_receipt_guard();

-- Contra sobre-recepción: se bloquea la fila del renglón de OC y se suma lo
-- recibido válido. Dos recepciones concurrentes quedan serializadas.
create or replace function pwa_erp_private.tg_receipt_line_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_pol public.pwa_erp_purchase_order_lines;
  v_rec public.pwa_erp_receipts;
  v_received numeric;
begin
  if tg_op = 'DELETE' then
    if not pwa_erp_private.purging() then
      raise exception 'Los renglones de recepción no se borran' using errcode = '42501';
    end if;
    return old;
  end if;
  if not pwa_erp_private.trusted_write() then
    raise exception 'Las recepciones se registran vía RPC' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' then
    raise exception 'Los renglones de recepción no se editan; anular la recepción' using errcode = 'P0001';
  end if;
  select * into v_rec from public.pwa_erp_receipts where id = new.receipt_id;
  select * into v_pol from public.pwa_erp_purchase_order_lines where id = new.po_line_id for update;
  if v_pol.po_id <> v_rec.po_id then
    raise exception 'El renglón no pertenece a la OC de la recepción' using errcode = '23514';
  end if;
  if v_pol.status <> 'open' then
    raise exception 'El renglón % de la OC no está abierto (%)', v_pol.line_no, v_pol.status using errcode = 'P0001';
  end if;
  select coalesce(sum(rl.quantity), 0) into v_received
    from public.pwa_erp_receipt_lines rl
    join public.pwa_erp_receipts r on r.id = rl.receipt_id
   where rl.po_line_id = new.po_line_id and r.status = 'valid';
  if v_received + new.quantity > v_pol.quantity then
    raise exception 'Sobre-recepción: renglón % pide %, ya recibido %, se intenta recibir %',
      v_pol.line_no, v_pol.quantity, v_received, new.quantity using errcode = '23514';
  end if;
  return new;
end $$;
create trigger trg_pwa_erp_receipt_lines_guard before insert or update or delete on public.pwa_erp_receipt_lines
  for each row execute function pwa_erp_private.tg_receipt_line_guard();

-- -----------------------------------------------------------------------------
-- Libro de asignaciones de cantidades de cada renglón de requisición.
--   kind = plan_group : reserva por plan APROBADO (vence en expires_at)
--   kind = rfq_line   : fuente de un renglón de RFQ (= "rfq_line_sources")
--   kind = po_line    : cantidad adjudicada en un renglón de OC
-- Invariante: suma de asignaciones activas y vigentes <= cantidad del renglón.
-- Al pasar de etapa, la asignación anterior queda 'consumed' y la nueva la
-- referencia en parent_allocation_id (trazabilidad completa).
-- -----------------------------------------------------------------------------
create table public.pwa_erp_requisition_allocations (
  id                    uuid primary key default gen_random_uuid(),
  scenario_id           uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  requisition_line_id   uuid not null,
  kind                  text not null check (kind in ('plan_group', 'rfq_line', 'po_line')),
  plan_group_line_id    uuid,
  rfq_line_id           uuid,
  po_line_id            uuid,
  parent_allocation_id  uuid,
  quantity              numeric(18, 4) not null check (quantity > 0),
  status                text not null default 'active' check (status in ('active', 'consumed', 'released')),
  expires_at            timestamptz,
  released_at           timestamptz,
  release_reason        text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (scenario_id, id),
  foreign key (scenario_id, requisition_line_id) references public.pwa_erp_requisition_lines (scenario_id, id),
  foreign key (scenario_id, plan_group_line_id) references public.pwa_erp_plan_group_lines (scenario_id, id),
  foreign key (scenario_id, rfq_line_id) references public.pwa_erp_rfq_lines (scenario_id, id),
  foreign key (scenario_id, po_line_id) references public.pwa_erp_purchase_order_lines (scenario_id, id),
  foreign key (scenario_id, parent_allocation_id) references public.pwa_erp_requisition_allocations (scenario_id, id),
  check (
    (kind = 'plan_group' and plan_group_line_id is not null and rfq_line_id is null and po_line_id is null and expires_at is not null)
    or (kind = 'rfq_line' and rfq_line_id is not null and plan_group_line_id is null and po_line_id is null)
    or (kind = 'po_line' and po_line_id is not null and plan_group_line_id is null and rfq_line_id is null)
  ),
  check (status = 'active' or released_at is not null)
);
create index pwa_erp_alloc_line_idx on public.pwa_erp_requisition_allocations (requisition_line_id, status);
create index pwa_erp_alloc_rfq_line_idx on public.pwa_erp_requisition_allocations (rfq_line_id) where rfq_line_id is not null;
create index pwa_erp_alloc_po_line_idx on public.pwa_erp_requisition_allocations (po_line_id) where po_line_id is not null;
create unique index pwa_erp_alloc_rfq_source_uq on public.pwa_erp_requisition_allocations (rfq_line_id, requisition_line_id)
  where kind = 'rfq_line' and status <> 'released';
create unique index pwa_erp_alloc_po_source_uq on public.pwa_erp_requisition_allocations (po_line_id, requisition_line_id)
  where kind = 'po_line' and status <> 'released';
create unique index pwa_erp_alloc_plan_uq on public.pwa_erp_requisition_allocations (plan_group_line_id)
  where kind = 'plan_group' and status <> 'released';
select pwa_erp_private.install_std_triggers('public.pwa_erp_requisition_allocations', false);

create or replace function pwa_erp_private.allocation_counts(a public.pwa_erp_requisition_allocations)
returns boolean language sql stable set search_path = '' as $$
  select a.status = 'active' and (a.expires_at is null or a.expires_at > now())
$$;

create or replace function pwa_erp_private.tg_allocation_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_line public.pwa_erp_requisition_lines;
  v_req_status text;
  v_rfq_line public.pwa_erp_rfq_lines;
  v_used numeric;
begin
  if tg_op = 'DELETE' then
    if not pwa_erp_private.purging() then
      raise exception 'Las asignaciones no se borran: se liberan o consumen' using errcode = '42501';
    end if;
    return old;
  end if;
  if not pwa_erp_private.trusted_write() then
    raise exception 'Las asignaciones solo cambian vía RPC' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' then
    if new.requisition_line_id <> old.requisition_line_id or new.kind <> old.kind
       or new.quantity <> old.quantity
       or new.rfq_line_id is distinct from old.rfq_line_id or new.po_line_id is distinct from old.po_line_id
       or new.plan_group_line_id is distinct from old.plan_group_line_id then
      raise exception 'Una asignación es inmutable salvo su estado' using errcode = 'P0001';
    end if;
    if old.status <> 'active' and new.status <> old.status then
      raise exception 'Una asignación % no vuelve a cambiar de estado', old.status using errcode = 'P0001';
    end if;
    if new.status <> 'active' and new.released_at is null then
      new.released_at := now();
    end if;
    return new;
  end if;

  -- INSERT: serializar por renglón de requisición y validar disponible.
  select * into v_line from public.pwa_erp_requisition_lines where id = new.requisition_line_id for update;
  select status into v_req_status from public.pwa_erp_requisitions where id = v_line.requisition_id;
  if v_line.status <> 'active' or v_req_status in ('draft', 'cancelled', 'closed') then
    raise exception 'El renglón % de la requisición no admite asignaciones (renglón %, requisición %)',
      v_line.line_no, v_line.status, v_req_status using errcode = 'P0001';
  end if;
  if new.status = 'active' then
    select coalesce(sum(a.quantity), 0) into v_used
      from public.pwa_erp_requisition_allocations a
     where a.requisition_line_id = new.requisition_line_id
       and pwa_erp_private.allocation_counts(a);
    if v_used + new.quantity > v_line.quantity then
      raise exception 'Cantidad excedida en renglón de requisición: necesidad %, comprometido %, solicitado %',
        v_line.quantity, v_used, new.quantity using errcode = '23514';
    end if;
  end if;
  if new.kind = 'rfq_line' then
    select * into v_rfq_line from public.pwa_erp_rfq_lines where id = new.rfq_line_id;
    if v_rfq_line.unit <> v_line.unit then
      raise exception 'Unidad incompatible: el renglón de RFQ usa % y la necesidad %', v_rfq_line.unit, v_line.unit
        using errcode = '23514';
    end if;
    if v_rfq_line.catalog_item_id is not null and v_line.catalog_item_id is not null
       and v_rfq_line.catalog_item_id <> v_line.catalog_item_id then
      raise exception 'Artículos distintos no se agrupan en un mismo renglón de RFQ' using errcode = '23514';
    end if;
    if not (v_rfq_line.specs @> v_line.specs) then
      raise exception 'Especificaciones incompatibles: el renglón de RFQ no incluye las de la necesidad %', v_line.line_no
        using errcode = '23514';
    end if;
  elsif new.kind = 'po_line' then
    if (select unit from public.pwa_erp_purchase_order_lines where id = new.po_line_id) <> v_line.unit then
      raise exception 'Unidad incompatible entre OC y necesidad' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
create trigger trg_pwa_erp_allocations_guard before insert or update or delete on public.pwa_erp_requisition_allocations
  for each row execute function pwa_erp_private.tg_allocation_guard();
