-- =============================================================================
-- PWA ERP · 04 Requisiciones, renglones y planificación de compras
-- =============================================================================

-- Escrituras "confiables": las que ejecuta una RPC SECURITY DEFINER (current_user
-- es el dueño de la función) o un administrador con conexión directa. Una
-- escritura directa del cliente llega como authenticated (o service_role) y no
-- puede falsificar current_user. No depende de variables de sesión.
create or replace function pwa_erp_private.trusted_write()
returns boolean language sql stable set search_path = '' as $$
  select current_user::text not in ('anon', 'authenticated', 'service_role', 'authenticator')
$$;

-- Marca explícita (documental) de que la RPC hará escrituras confiables.
create or replace function pwa_erp_private.begin_trusted_write()
returns void language sql set search_path = '' as $$
  select null::void
$$;

create table public.pwa_erp_requisitions (
  id                      uuid primary key default gen_random_uuid(),
  scenario_id             uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  number                  text not null,
  external_code           text,
  requester_id            uuid not null,
  area_id                 uuid not null,
  cost_center             text not null,
  destination             text not null check (length(btrim(destination)) >= 3),
  justification           text,
  priority                text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
  status                  text not null default 'draft' check (status in
                            ('draft', 'submitted', 'in_sourcing', 'ready_for_rfq', 'partially_ordered',
                             'ordered', 'closed', 'cancelled')),
  origin                  text not null default 'manual' check (origin in ('manual', 'seed', 'import')),
  submitted_at            timestamptz,
  submitted_business_at   timestamptz,
  submit_idempotency_key  text,
  requirements_version    integer not null default 1 check (requirements_version >= 1),
  created_by              uuid default auth.uid(),
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  version                 integer not null default 1,
  unique (scenario_id, number),
  unique (scenario_id, id),
  foreign key (scenario_id, requester_id) references public.pwa_erp_requesters (scenario_id, id),
  foreign key (scenario_id, area_id) references public.pwa_erp_areas (scenario_id, id),
  check ((status = 'draft') = (submitted_at is null) or status = 'cancelled')
);
create unique index pwa_erp_requisitions_external_uq on public.pwa_erp_requisitions (scenario_id, external_code)
  where external_code is not null;
create unique index pwa_erp_requisitions_submit_key_uq on public.pwa_erp_requisitions (scenario_id, submit_idempotency_key)
  where submit_idempotency_key is not null;
create index pwa_erp_requisitions_status_idx on public.pwa_erp_requisitions (scenario_id, status);
create index pwa_erp_requisitions_requester_idx on public.pwa_erp_requisitions (scenario_id, requester_id);
create index pwa_erp_requisitions_area_idx on public.pwa_erp_requisitions (scenario_id, area_id);
select pwa_erp_private.install_std_triggers('public.pwa_erp_requisitions', true);

create or replace function pwa_erp_private.tg_requisition_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  ok boolean;
begin
  if tg_op = 'INSERT' then
    if not pwa_erp_private.trusted_write() and (new.status <> 'draft' or new.submitted_at is not null) then
      raise exception 'Una requisición nueva nace en borrador; se envía con pwa_erp_submit_requisition' using errcode = '42501';
    end if;
    if not pwa_erp_private.trusted_write() then
      new.number := pwa_erp_private.next_doc_number(new.scenario_id, 'REQ');
      new.requirements_version := 1;
      new.origin := 'manual';
      new.created_by := auth.uid();
      new.submit_idempotency_key := null;
    end if;
    return new;
  end if;

  if tg_op = 'DELETE' then
    if old.status <> 'draft' and not pwa_erp_private.trusted_write() then
      raise exception 'Solo se pueden borrar requisiciones en borrador' using errcode = '42501';
    end if;
    return old;
  end if;

  -- UPDATE
  if not pwa_erp_private.trusted_write() then
    if old.status <> 'draft' then
      raise exception 'La requisición % ya fue enviada: la edición está cerrada', old.number using errcode = '42501';
    end if;
    if new.status is distinct from old.status or new.submitted_at is distinct from old.submitted_at
       or new.number is distinct from old.number or new.requirements_version is distinct from old.requirements_version
       or new.submit_idempotency_key is distinct from old.submit_idempotency_key or new.origin is distinct from old.origin then
      raise exception 'Estado, número y versión de requisitos solo cambian vía RPC' using errcode = '42501';
    end if;
  end if;

  if new.status <> old.status then
    ok := case old.status
      when 'draft'             then new.status in ('submitted', 'cancelled')
      when 'submitted'         then new.status in ('in_sourcing', 'ready_for_rfq', 'partially_ordered', 'ordered', 'cancelled')
      when 'in_sourcing'       then new.status in ('ready_for_rfq', 'partially_ordered', 'ordered', 'cancelled')
      when 'ready_for_rfq'     then new.status in ('in_sourcing', 'partially_ordered', 'ordered', 'cancelled')
      when 'partially_ordered' then new.status in ('ordered', 'ready_for_rfq', 'in_sourcing', 'closed')
      when 'ordered'           then new.status in ('partially_ordered', 'closed')
      else false
    end;
    if not ok then
      raise exception 'Transición de requisición inválida: % -> %', old.status, new.status using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;
create trigger trg_pwa_erp_requisitions_guard before insert or update or delete on public.pwa_erp_requisitions
  for each row execute function pwa_erp_private.tg_requisition_guard();

create table public.pwa_erp_requisition_lines (
  id                    uuid primary key default gen_random_uuid(),
  scenario_id           uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  requisition_id        uuid not null,
  line_no               integer not null check (line_no between 1 and 999),
  catalog_item_id       uuid,
  description           text not null check (length(btrim(description)) >= 3),
  quantity              numeric(18, 4) not null check (quantity > 0),
  unit                  text not null check (unit ~ '^[a-z0-9_]{1,20}$'),
  required_date         date,
  delivery_place        text,
  specs                 jsonb not null default '{}'::jsonb check (jsonb_typeof(specs) = 'object'),
  status                text not null default 'active' check (status in ('active', 'cancelled')),
  requirements_version  integer not null default 1 check (requirements_version >= 1),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  version               integer not null default 1,
  unique (requisition_id, line_no),
  unique (scenario_id, id),
  foreign key (scenario_id, requisition_id) references public.pwa_erp_requisitions (scenario_id, id) on delete cascade,
  foreign key (scenario_id, catalog_item_id) references public.pwa_erp_catalog_items (scenario_id, id)
);
create index pwa_erp_requisition_lines_req_idx on public.pwa_erp_requisition_lines (scenario_id, requisition_id);
create index pwa_erp_requisition_lines_item_idx on public.pwa_erp_requisition_lines (scenario_id, catalog_item_id);
create index pwa_erp_requisition_lines_date_idx on public.pwa_erp_requisition_lines (scenario_id, required_date);
select pwa_erp_private.install_std_triggers('public.pwa_erp_requisition_lines', true);

-- Cambio material = descripción, cantidad, unidad, artículo, fecha, lugar o especificaciones.
create or replace function pwa_erp_private.line_is_material_change(o public.pwa_erp_requisition_lines, n public.pwa_erp_requisition_lines)
returns boolean language sql immutable set search_path = '' as $$
  select o.description is distinct from n.description
      or o.quantity is distinct from n.quantity
      or o.unit is distinct from n.unit
      or o.catalog_item_id is distinct from n.catalog_item_id
      or o.required_date is distinct from n.required_date
      or o.delivery_place is distinct from n.delivery_place
      or o.specs is distinct from n.specs
      or o.status is distinct from n.status
$$;

create or replace function pwa_erp_private.tg_requisition_line_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_req_status text;
  v_req_id uuid := coalesce(new.requisition_id, old.requisition_id);
begin
  select status into v_req_status from public.pwa_erp_requisitions where id = v_req_id;
  if not pwa_erp_private.trusted_write() and v_req_status is distinct from 'draft' then
    raise exception 'La requisición ya fue enviada: sus renglones solo cambian con pwa_erp_revise_requisition_line'
      using errcode = '42501';
  end if;
  if tg_op = 'INSERT' and not pwa_erp_private.trusted_write() then
    new.requirements_version := 1;
    new.status := 'active';
  end if;
  if tg_op = 'UPDATE' then
    if new.requisition_id is distinct from old.requisition_id or new.line_no is distinct from old.line_no then
      raise exception 'No se puede mover un renglón a otra requisición ni renumerarlo' using errcode = '42501';
    end if;
    if not pwa_erp_private.trusted_write() and new.requirements_version is distinct from old.requirements_version then
      raise exception 'La versión de requisitos se administra en el servidor' using errcode = '42501';
    end if;
    if v_req_status <> 'draft' and pwa_erp_private.line_is_material_change(old, new)
       and new.requirements_version = old.requirements_version then
      new.requirements_version := old.requirements_version + 1;
    end if;
  end if;
  return coalesce(new, old);
end $$;
create trigger trg_pwa_erp_requisition_lines_guard before insert or update or delete on public.pwa_erp_requisition_lines
  for each row execute function pwa_erp_private.tg_requisition_line_guard();

-- -----------------------------------------------------------------------------
-- Planes de compra (propuestas del agente de planificación).
-- Una propuesta NO reserva cantidades; la aprobación sí (ver allocations).
-- -----------------------------------------------------------------------------
create table public.pwa_erp_purchase_plans (
  id                       uuid primary key default gen_random_uuid(),
  scenario_id              uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  number                   text not null,
  filters                  jsonb not null default '{}'::jsonb check (jsonb_typeof(filters) = 'object'),
  data_cutoff_at           timestamptz not null,
  business_now             timestamptz not null,
  rationale                text,
  status                   text not null default 'proposed' check (status in ('proposed', 'approved', 'rejected', 'superseded')),
  agent_run_id             uuid,
  decided_by               uuid,
  decided_at               timestamptz,
  decision_note            text,
  reservation_expires_at   timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  version                  integer not null default 1,
  unique (scenario_id, number),
  unique (scenario_id, id),
  foreign key (scenario_id, agent_run_id) references public.pwa_erp_agent_runs (scenario_id, id),
  check (status = 'proposed' or decided_at is not null or status = 'superseded')
);
create index pwa_erp_purchase_plans_status_idx on public.pwa_erp_purchase_plans (scenario_id, status);
select pwa_erp_private.install_std_triggers('public.pwa_erp_purchase_plans', true);

create table public.pwa_erp_plan_groups (
  id               uuid primary key default gen_random_uuid(),
  scenario_id      uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  plan_id          uuid not null,
  group_no         integer not null check (group_no between 1 and 999),
  title            text not null,
  grouping_reason  text not null check (length(btrim(grouping_reason)) >= 5),
  category_id      uuid,
  unit             text not null check (unit ~ '^[a-z0-9_]{1,20}$'),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (plan_id, group_no),
  unique (scenario_id, id),
  foreign key (scenario_id, plan_id) references public.pwa_erp_purchase_plans (scenario_id, id) on delete cascade,
  foreign key (scenario_id, category_id) references public.pwa_erp_categories (scenario_id, id)
);
select pwa_erp_private.install_std_triggers('public.pwa_erp_plan_groups', false);

create table public.pwa_erp_plan_group_lines (
  id                   uuid primary key default gen_random_uuid(),
  scenario_id          uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  group_id             uuid not null,
  requisition_line_id  uuid not null,
  quantity             numeric(18, 4) not null check (quantity > 0),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (group_id, requisition_line_id),
  unique (scenario_id, id),
  foreign key (scenario_id, group_id) references public.pwa_erp_plan_groups (scenario_id, id) on delete cascade,
  foreign key (scenario_id, requisition_line_id) references public.pwa_erp_requisition_lines (scenario_id, id)
);
create index pwa_erp_plan_group_lines_line_idx on public.pwa_erp_plan_group_lines (requisition_line_id);
select pwa_erp_private.install_std_triggers('public.pwa_erp_plan_group_lines', false);

-- Grupos y renglones de un plan solo cambian mientras está propuesto.
create or replace function pwa_erp_private.tg_plan_children_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_status text;
  v_plan uuid;
begin
  if tg_table_name = 'pwa_erp_plan_groups' then
    v_plan := coalesce(new.plan_id, old.plan_id);
  else
    select g.plan_id into v_plan from public.pwa_erp_plan_groups g where g.id = coalesce(new.group_id, old.group_id);
  end if;
  select status into v_status from public.pwa_erp_purchase_plans where id = v_plan;
  if v_status <> 'proposed' and not pwa_erp_private.trusted_write() then
    raise exception 'El plan ya no está en estado propuesto' using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;
create trigger trg_pwa_erp_plan_groups_guard before insert or update or delete on public.pwa_erp_plan_groups
  for each row execute function pwa_erp_private.tg_plan_children_guard();
create trigger trg_pwa_erp_plan_group_lines_guard before insert or update or delete on public.pwa_erp_plan_group_lines
  for each row execute function pwa_erp_private.tg_plan_children_guard();
