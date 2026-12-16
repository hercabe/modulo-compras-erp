-- =============================================================================
-- PWA ERP · 06 Pedidos de cotización (RFQ), invitaciones, ofertas y comparativas
-- =============================================================================

create table public.pwa_erp_rfqs (
  id                    uuid primary key default gen_random_uuid(),
  scenario_id           uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  number                text not null,
  revision              integer not null default 1 check (revision >= 1),
  subject               text not null check (length(btrim(subject)) >= 5),
  conditions            text,
  deadline_at           timestamptz not null,
  status                text not null default 'draft' check (status in
                          ('draft', 'drafts_ready', 'sent_simulated', 'sent_confirmed', 'closed', 'cancelled')),
  origin                text not null default 'manual' check (origin in ('manual', 'plan', 'import', 'seed')),
  purchase_plan_id      uuid,
  plan_group_id         uuid,
  import_batch_id       uuid,
  sent_at               timestamptz,
  sent_confirmed_by     uuid,
  closed_at             timestamptz,
  close_reason          text,
  create_idempotency_key text,
  created_by            uuid default auth.uid(),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  version               integer not null default 1,
  unique (scenario_id, number),
  unique (scenario_id, id),
  foreign key (scenario_id, purchase_plan_id) references public.pwa_erp_purchase_plans (scenario_id, id),
  foreign key (scenario_id, plan_group_id) references public.pwa_erp_plan_groups (scenario_id, id),
  check (status <> 'sent_confirmed' or sent_confirmed_by is not null),
  check (status not in ('sent_simulated', 'sent_confirmed') or sent_at is not null)
);
create unique index pwa_erp_rfqs_plan_group_uq on public.pwa_erp_rfqs (plan_group_id)
  where plan_group_id is not null and status <> 'cancelled';
create unique index pwa_erp_rfqs_create_key_uq on public.pwa_erp_rfqs (scenario_id, create_idempotency_key)
  where create_idempotency_key is not null;
create index pwa_erp_rfqs_due_idx on public.pwa_erp_rfqs (scenario_id, status, deadline_at);
select pwa_erp_private.install_std_triggers('public.pwa_erp_rfqs', true);

create or replace function pwa_erp_private.tg_rfq_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  ok boolean;
begin
  if tg_op = 'INSERT' then
    if not pwa_erp_private.trusted_write() then
      raise exception 'Los RFQ se crean con pwa_erp_create_rfq' using errcode = '42501';
    end if;
    return new;
  end if;
  if not pwa_erp_private.trusted_write() then
    if old.status <> 'draft' or new.status <> old.status or new.revision <> old.revision
       or new.number <> old.number or new.sent_at is distinct from old.sent_at
       or new.origin <> old.origin then
      raise exception 'Solo se editan asunto, condiciones y vencimiento de un RFQ en borrador' using errcode = '42501';
    end if;
  end if;
  if new.status <> old.status then
    ok := case old.status
      when 'draft'          then new.status in ('drafts_ready', 'sent_simulated', 'cancelled')
      when 'drafts_ready'   then new.status in ('draft', 'sent_confirmed', 'cancelled')
      when 'sent_simulated' then new.status in ('closed', 'cancelled')
      when 'sent_confirmed' then new.status in ('closed', 'cancelled')
      else false
    end;
    if not ok then
      raise exception 'Transición de RFQ inválida: % -> %', old.status, new.status using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
create trigger trg_pwa_erp_rfqs_guard before insert or update on public.pwa_erp_rfqs
  for each row execute function pwa_erp_private.tg_rfq_guard();

-- Renglones del RFQ: descripción, especificación, cantidad y unidad CONGELADAS.
create table public.pwa_erp_rfq_lines (
  id                uuid primary key default gen_random_uuid(),
  scenario_id       uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  rfq_id            uuid not null,
  line_no           integer not null check (line_no between 1 and 999),
  catalog_item_id   uuid,
  category_id       uuid,
  description       text not null check (length(btrim(description)) >= 3),
  specs             jsonb not null default '{}'::jsonb check (jsonb_typeof(specs) = 'object'),
  quantity          numeric(18, 4) not null check (quantity > 0),
  unit              text not null check (unit ~ '^[a-z0-9_]{1,20}$'),
  delivery_place    text,
  required_date     date,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (rfq_id, line_no),
  unique (scenario_id, id),
  foreign key (scenario_id, rfq_id) references public.pwa_erp_rfqs (scenario_id, id) on delete cascade,
  foreign key (scenario_id, catalog_item_id) references public.pwa_erp_catalog_items (scenario_id, id),
  foreign key (scenario_id, category_id) references public.pwa_erp_categories (scenario_id, id)
);
select pwa_erp_private.install_std_triggers('public.pwa_erp_rfq_lines', false);

create or replace function pwa_erp_private.tg_rfq_child_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if not pwa_erp_private.trusted_write() then
    raise exception 'Renglones e invitaciones de RFQ solo cambian vía RPC' using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;
create trigger trg_pwa_erp_rfq_lines_guard before insert or update or delete on public.pwa_erp_rfq_lines
  for each row execute function pwa_erp_private.tg_rfq_child_guard();

-- Invitaciones: una por RFQ y proveedor. Invitar no implica respuesta.
create table public.pwa_erp_rfq_invitations (
  id                 uuid primary key default gen_random_uuid(),
  scenario_id        uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  rfq_id             uuid not null,
  rfq_revision       integer not null,
  supplier_id        uuid not null,
  contact_id         uuid,
  contact_email      text,
  selection_origin   text not null check (selection_origin in ('sourcing_approval', 'manual', 'import', 'seed')),
  status             text not null default 'active' check (status in ('active', 'withdrawn')),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (rfq_id, supplier_id),
  unique (scenario_id, id),
  foreign key (scenario_id, rfq_id) references public.pwa_erp_rfqs (scenario_id, id) on delete cascade,
  foreign key (scenario_id, supplier_id) references public.pwa_erp_suppliers (scenario_id, id),
  foreign key (scenario_id, contact_id) references public.pwa_erp_supplier_contacts (scenario_id, id)
);
create index pwa_erp_rfq_invitations_supplier_idx on public.pwa_erp_rfq_invitations (scenario_id, supplier_id);
select pwa_erp_private.install_std_triggers('public.pwa_erp_rfq_invitations', false);
create trigger trg_pwa_erp_rfq_invitations_guard before insert or update or delete on public.pwa_erp_rfq_invitations
  for each row execute function pwa_erp_private.tg_rfq_child_guard();

-- Renglones invitados y la aprobación de búsqueda que lo habilita.
create table public.pwa_erp_rfq_invitation_lines (
  id                         uuid primary key default gen_random_uuid(),
  scenario_id                uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  invitation_id              uuid not null,
  rfq_line_id                uuid not null,
  sourcing_candidate_line_id uuid,
  created_at                 timestamptz not null default now(),
  unique (invitation_id, rfq_line_id),
  unique (scenario_id, id),
  foreign key (scenario_id, invitation_id) references public.pwa_erp_rfq_invitations (scenario_id, id) on delete cascade,
  foreign key (scenario_id, rfq_line_id) references public.pwa_erp_rfq_lines (scenario_id, id) on delete cascade,
  foreign key (scenario_id, sourcing_candidate_line_id) references public.pwa_erp_sourcing_candidate_lines (scenario_id, id)
);
create trigger trg_pwa_erp_rfq_invitation_lines_guard before insert or update or delete on public.pwa_erp_rfq_invitation_lines
  for each row execute function pwa_erp_private.tg_rfq_child_guard();

-- -----------------------------------------------------------------------------
-- Ofertas de proveedores. Las revisiones anteriores se conservan (is_current).
-- received_at es la fecha de NEGOCIO (se ingresa explícitamente);
-- loaded_at es la fecha real de carga.
-- -----------------------------------------------------------------------------
create table public.pwa_erp_supplier_quotes (
  id                        uuid primary key default gen_random_uuid(),
  scenario_id               uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  rfq_id                    uuid not null,
  rfq_revision              integer not null,
  invitation_id             uuid not null,
  supplier_id               uuid not null,
  revision                  integer not null default 1 check (revision >= 1),
  is_current                boolean not null default true,
  supersedes_quote_id       uuid,
  received_at               timestamptz not null,
  loaded_at                 timestamptz not null default now(),
  valid_until               date,
  payment_terms             text,
  currency                  text not null default 'ARS' check (currency = 'ARS'),
  origin                    text not null check (origin in ('manual', 'import', 'demo')),
  content_hash              text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  is_late                   boolean not null default false,
  late_exception            boolean not null default false,
  late_exception_by         uuid,
  late_exception_at         timestamptz,
  late_exception_reason     text,
  notes                     text,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  version                   integer not null default 1,
  unique (rfq_id, supplier_id, revision),
  unique (scenario_id, id),
  foreign key (scenario_id, rfq_id) references public.pwa_erp_rfqs (scenario_id, id) on delete cascade,
  foreign key (scenario_id, invitation_id) references public.pwa_erp_rfq_invitations (scenario_id, id),
  foreign key (scenario_id, supplier_id) references public.pwa_erp_suppliers (scenario_id, id),
  foreign key (scenario_id, supersedes_quote_id) references public.pwa_erp_supplier_quotes (scenario_id, id),
  check (not late_exception or (is_late and late_exception_by is not null and late_exception_reason is not null))
);
create unique index pwa_erp_supplier_quotes_current_uq on public.pwa_erp_supplier_quotes (rfq_id, supplier_id)
  where is_current;
select pwa_erp_private.install_std_triggers('public.pwa_erp_supplier_quotes', true);

create or replace function pwa_erp_private.tg_quote_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_rfq public.pwa_erp_rfqs;
  v_inv public.pwa_erp_rfq_invitations;
begin
  if not pwa_erp_private.trusted_write() then
    raise exception 'Las ofertas se registran con pwa_erp_record_quote' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  select * into v_rfq from public.pwa_erp_rfqs where id = new.rfq_id;
  select * into v_inv from public.pwa_erp_rfq_invitations where id = new.invitation_id;
  if v_inv.rfq_id <> new.rfq_id or v_inv.supplier_id <> new.supplier_id then
    raise exception 'La oferta no corresponde a la invitación indicada' using errcode = '23514';
  end if;
  if v_rfq.status not in ('sent_simulated', 'sent_confirmed', 'closed') then
    raise exception 'El RFQ % no fue enviado: no puede recibir ofertas', v_rfq.number using errcode = 'P0001';
  end if;
  new.is_late := new.received_at > v_rfq.deadline_at;
  return new;
end $$;
create trigger trg_pwa_erp_supplier_quotes_guard before insert or update or delete on public.pwa_erp_supplier_quotes
  for each row execute function pwa_erp_private.tg_quote_guard();

-- Renglones de oferta. Desconocidos quedan NULL / 'unknown' y bloquean las
-- comparaciones que los necesiten: nunca se rellenan con 1, 0 ni datos ajenos.
create table public.pwa_erp_quote_lines (
  id                     uuid primary key default gen_random_uuid(),
  scenario_id            uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  quote_id               uuid not null,
  rfq_line_id            uuid not null,
  line_status            text not null default 'quoted' check (line_status in ('quoted', 'not_quoted')),
  offered_quantity       numeric(18, 4) check (offered_quantity is null or offered_quantity > 0),
  unit                   text check (unit is null or unit ~ '^[a-z0-9_]{1,20}$'),
  price                  numeric(20, 4) check (price is null or price >= 0),
  price_basis            text not null default 'unknown' check (price_basis in ('unit', 'line_total', 'unknown')),
  discount_pct           numeric(7, 4) check (discount_pct is null or (discount_pct >= 0 and discount_pct < 100)),
  vat_treatment          text not null default 'unknown' check (vat_treatment in ('net', 'gross', 'exempt', 'unknown')),
  vat_rate               numeric(5, 2) check (vat_rate is null or vat_rate in (0, 2.5, 5, 10.5, 21, 27)),
  delivery_days          integer check (delivery_days is null or delivery_days >= 0),
  delivery_date          date,
  is_alternative         boolean not null default false,
  alternative_description text,
  observations           text,
  original_quote_date    date,
  provenance             jsonb not null default '{}'::jsonb check (jsonb_typeof(provenance) = 'object'),
  import_key             text,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (quote_id, rfq_line_id),
  unique (scenario_id, id),
  foreign key (scenario_id, quote_id) references public.pwa_erp_supplier_quotes (scenario_id, id) on delete cascade,
  foreign key (scenario_id, rfq_line_id) references public.pwa_erp_rfq_lines (scenario_id, id),
  check (line_status = 'quoted' or (price is null and offered_quantity is null)),
  check (line_status = 'not_quoted' or price is not null),
  check (not is_alternative or alternative_description is not null),
  check (vat_treatment <> 'exempt' or coalesce(vat_rate, 0) = 0)
);
create unique index pwa_erp_quote_lines_import_key_uq on public.pwa_erp_quote_lines (scenario_id, import_key)
  where import_key is not null;
select pwa_erp_private.install_std_triggers('public.pwa_erp_quote_lines', false);

create or replace function pwa_erp_private.tg_quote_child_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if not pwa_erp_private.trusted_write() then
    raise exception 'Los renglones y costos de oferta se registran vía RPC' using errcode = '42501';
  end if;
  if tg_op <> 'DELETE' and tg_table_name = 'pwa_erp_quote_lines' then
    if (select q.rfq_id from public.pwa_erp_supplier_quotes q where q.id = new.quote_id)
       is distinct from (select l.rfq_id from public.pwa_erp_rfq_lines l where l.id = new.rfq_line_id) then
      raise exception 'El renglón cotizado no pertenece al RFQ de la oferta' using errcode = '23514';
    end if;
  end if;
  return coalesce(new, old);
end $$;
create trigger trg_pwa_erp_quote_lines_guard before insert or update or delete on public.pwa_erp_quote_lines
  for each row execute function pwa_erp_private.tg_quote_child_guard();

-- Costos comunes de la oferta (flete, embalaje...). No se repiten por renglón.
create table public.pwa_erp_quote_charges (
  id                  uuid primary key default gen_random_uuid(),
  scenario_id         uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  quote_id            uuid not null,
  charge_type         text not null check (charge_type in ('freight', 'packaging', 'insurance', 'other')),
  description         text,
  amount              numeric(20, 4) not null check (amount >= 0),
  vat_treatment       text not null default 'unknown' check (vat_treatment in ('net', 'gross', 'exempt', 'unknown')),
  vat_rate            numeric(5, 2) check (vat_rate is null or vat_rate in (0, 2.5, 5, 10.5, 21, 27)),
  -- Política explícita para costo puesto en destino:
  --   none          -> se informa aparte, no entra en el total comparable
  --   by_line_value -> prorrateo por valor neto de los renglones cotizados
  --   by_quantity   -> prorrateo por cantidad (solo si todas las unidades coinciden)
  --   equal         -> partes iguales entre renglones cotizados
  allocation_policy   text not null default 'none' check (allocation_policy in ('none', 'by_line_value', 'by_quantity', 'equal')),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (scenario_id, id),
  foreign key (scenario_id, quote_id) references public.pwa_erp_supplier_quotes (scenario_id, id) on delete cascade
);
create index pwa_erp_quote_charges_quote_idx on public.pwa_erp_quote_charges (quote_id);
select pwa_erp_private.install_std_triggers('public.pwa_erp_quote_charges', false);
create trigger trg_pwa_erp_quote_charges_guard before insert or update or delete on public.pwa_erp_quote_charges
  for each row execute function pwa_erp_private.tg_quote_child_guard();

-- -----------------------------------------------------------------------------
-- Comparativas: resultado numérico (SQL determinista) y comentario IA separado.
-- -----------------------------------------------------------------------------
create table public.pwa_erp_comparisons (
  id                   uuid primary key default gen_random_uuid(),
  scenario_id          uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  rfq_id               uuid not null,
  rfq_revision         integer not null,
  input_fingerprint    text not null check (input_fingerprint ~ '^[0-9a-f]{64}$'),
  algorithm_version    text not null,
  data_cutoff_at       timestamptz not null,
  business_now         timestamptz not null,
  status               text not null default 'computed' check (status in ('computed', 'reviewed', 'superseded')),
  is_current           boolean not null default true,
  result               jsonb not null default '{}'::jsonb check (jsonb_typeof(result) = 'object'),
  input_snapshot       jsonb not null default '{}'::jsonb check (jsonb_typeof(input_snapshot) = 'object'),
  ai_comment           text check (ai_comment is null or length(ai_comment) <= 6000),
  ai_comment_run_id    uuid,
  ai_commented_at      timestamptz,
  agent_run_id         uuid,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  version              integer not null default 1,
  unique (rfq_id, rfq_revision, input_fingerprint, algorithm_version),
  unique (scenario_id, id),
  foreign key (scenario_id, rfq_id) references public.pwa_erp_rfqs (scenario_id, id) on delete cascade,
  foreign key (scenario_id, agent_run_id) references public.pwa_erp_agent_runs (scenario_id, id),
  foreign key (scenario_id, ai_comment_run_id) references public.pwa_erp_agent_runs (scenario_id, id)
);
create unique index pwa_erp_comparisons_current_uq on public.pwa_erp_comparisons (rfq_id) where is_current;
select pwa_erp_private.install_std_triggers('public.pwa_erp_comparisons', true);

create table public.pwa_erp_comparison_lines (
  id                      uuid primary key default gen_random_uuid(),
  scenario_id             uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  comparison_id           uuid not null,
  rfq_line_id             uuid not null,
  supplier_id             uuid not null,
  quote_id                uuid,
  quote_line_id           uuid,
  outcome                 text not null check (outcome in
                            ('best', 'tie_best', 'comparable', 'partial_offer', 'not_quoted',
                             'insufficient_information', 'late_excluded', 'technical_alternative')),
  rank                    integer check (rank is null or rank >= 1),
  coverage_pct            numeric(9, 4),
  normalized_quantity     numeric(18, 4),
  unit                    text,
  unit_net_price          numeric(20, 4),
  net_amount              numeric(20, 2),
  vat_amount              numeric(20, 2),
  allocated_charges       numeric(20, 2),
  comparable_total        numeric(20, 2),
  diff_vs_best_amount     numeric(20, 2),
  diff_vs_best_pct        numeric(9, 4),
  is_comparable           boolean not null,
  amount_sources          jsonb not null default '{}'::jsonb check (jsonb_typeof(amount_sources) = 'object'),
  reasons                 text[] not null default '{}',
  created_at              timestamptz not null default now(),
  unique (comparison_id, rfq_line_id, supplier_id),
  unique (scenario_id, id),
  foreign key (scenario_id, comparison_id) references public.pwa_erp_comparisons (scenario_id, id) on delete cascade,
  foreign key (scenario_id, rfq_line_id) references public.pwa_erp_rfq_lines (scenario_id, id),
  foreign key (scenario_id, supplier_id) references public.pwa_erp_suppliers (scenario_id, id),
  foreign key (scenario_id, quote_id) references public.pwa_erp_supplier_quotes (scenario_id, id),
  foreign key (scenario_id, quote_line_id) references public.pwa_erp_quote_lines (scenario_id, id),
  check (is_comparable = (outcome in ('best', 'tie_best', 'comparable'))),
  check (not is_comparable or comparable_total is not null)
);
create index pwa_erp_comparison_lines_cmp_idx on public.pwa_erp_comparison_lines (comparison_id, rfq_line_id, rank);
