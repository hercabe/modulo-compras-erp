-- =============================================================================
-- PWA ERP · 02 Maestros: áreas, solicitantes, rubros, artículos, proveedores
-- =============================================================================

-- Áreas (dato de negocio; no son cuentas de usuario)
create table public.pwa_erp_areas (
  id           uuid primary key default gen_random_uuid(),
  scenario_id  uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  code         text not null check (code ~ '^[A-Z0-9][A-Z0-9_-]{0,19}$'),
  name         text not null check (length(btrim(name)) >= 2),
  cost_center  text not null check (length(btrim(cost_center)) >= 2),
  active       boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  version      integer not null default 1,
  unique (scenario_id, code),
  unique (scenario_id, id)
);
select pwa_erp_private.install_std_triggers('public.pwa_erp_areas', true);

-- Solicitantes (ser solicitante NO otorga acceso a la app)
create table public.pwa_erp_requesters (
  id           uuid primary key default gen_random_uuid(),
  scenario_id  uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  code         text not null check (code ~ '^[A-Z0-9][A-Z0-9_-]{0,19}$'),
  full_name    text not null check (length(btrim(full_name)) >= 3),
  area_id      uuid not null,
  cost_center  text,
  email        text check (email is null or email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  phone        text,
  active       boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  version      integer not null default 1,
  unique (scenario_id, code),
  unique (scenario_id, id),
  foreign key (scenario_id, area_id) references public.pwa_erp_areas (scenario_id, id)
);
create index pwa_erp_requesters_area_idx on public.pwa_erp_requesters (scenario_id, area_id);
select pwa_erp_private.install_std_triggers('public.pwa_erp_requesters', true);

-- Rubros. kind clasifica explícitamente bienes / servicios / ambiguo.
-- Solo 'goods' puede pasar a operaciones de la demo.
create table public.pwa_erp_categories (
  id                     uuid primary key default gen_random_uuid(),
  scenario_id            uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  code                   text not null check (code ~ '^[A-Z0-9][A-Z0-9_-]{0,29}$'),
  name                   text not null check (length(btrim(name)) >= 2),
  kind                   text not null check (kind in ('goods', 'services', 'ambiguous')),
  classification_source  text not null default 'manual' check (classification_source in ('manual', 'seed', 'import_default')),
  classification_confirmed boolean not null default false,
  confirmed_by           uuid,
  confirmed_at           timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  version                integer not null default 1,
  unique (scenario_id, code),
  unique (scenario_id, name),
  unique (scenario_id, id),
  check (not classification_confirmed or kind <> 'ambiguous')
);
select pwa_erp_private.install_std_triggers('public.pwa_erp_categories', true);

-- Artículos de catálogo. Un rubro no sustituye una descripción técnica:
-- un artículo sin descripción técnica suficiente queda 'incomplete'.
create table public.pwa_erp_catalog_items (
  id             uuid primary key default gen_random_uuid(),
  scenario_id    uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  code           text not null check (code ~ '^[A-Z0-9][A-Z0-9_.-]{0,29}$'),
  external_code  text,
  description    text,
  category_id    uuid,
  unit           text check (unit is null or unit ~ '^[a-z0-9_]{1,20}$'),
  specs          jsonb not null default '{}'::jsonb check (jsonb_typeof(specs) = 'object'),
  status         text not null default 'incomplete' check (status in ('active', 'incomplete', 'inactive')),
  status_reason  text,
  origin         text not null default 'manual' check (origin in ('manual', 'seed', 'import')),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  version        integer not null default 1,
  unique (scenario_id, code),
  unique (scenario_id, id),
  foreign key (scenario_id, category_id) references public.pwa_erp_categories (scenario_id, id),
  constraint pwa_erp_catalog_items_active_complete_chk check (
    status <> 'active'
    or (description is not null and length(btrim(description)) >= 15 and unit is not null and category_id is not null)
  )
);
create unique index pwa_erp_catalog_items_external_uq on public.pwa_erp_catalog_items (scenario_id, external_code)
  where external_code is not null;
create index pwa_erp_catalog_items_category_idx on public.pwa_erp_catalog_items (scenario_id, category_id);
select pwa_erp_private.install_std_triggers('public.pwa_erp_catalog_items', true);

-- Proveedores.
--   historical_code_only: códigos PRxxxx del Excel. NO son empresas verificadas:
--                         sin dirección, web, email ni CUIT inventados.
--   fictional_demo:       proveedores ficticios para pruebas offline; nombre con
--                         "(ficticio)" y emails solo en dominios reservados.
--   verified_real:        empresas reales con evidencia verificable.
create table public.pwa_erp_suppliers (
  id              uuid primary key default gen_random_uuid(),
  scenario_id     uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  code            text not null check (code ~ '^[A-Z0-9][A-Z0-9_-]{0,29}$'),
  external_code   text,
  name            text not null check (length(btrim(name)) >= 2),
  tax_id          text check (tax_id is null or tax_id ~ '^\d{2}-?\d{8}-?\d$'),
  website         text check (website is null or website ~* '^https?://'),
  address         text,
  locality        text,
  partido         text,
  jurisdiction    text not null default 'unknown' check (jurisdiction in ('CABA', 'GBA', 'other', 'unknown')),
  origin          text not null check (origin in ('historical_code_only', 'fictional_demo', 'verified_real')),
  status          text not null default 'active' check (status in ('active', 'pending_verification', 'inactive')),
  evidence        jsonb not null default '[]'::jsonb check (jsonb_typeof(evidence) = 'array'),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  version         integer not null default 1,
  unique (scenario_id, code),
  unique (scenario_id, id),
  constraint pwa_erp_suppliers_historical_chk check (
    origin <> 'historical_code_only'
    or (external_code is not null and tax_id is null and website is null and address is null
        and locality is null and partido is null and jurisdiction = 'unknown')
  ),
  constraint pwa_erp_suppliers_fictional_chk check (
    origin <> 'fictional_demo' or name ilike '%ficticio%' or name ilike '%ficticia%'
  ),
  constraint pwa_erp_suppliers_verified_chk check (
    origin <> 'verified_real' or status = 'pending_verification' or jsonb_array_length(evidence) > 0
  )
);
create unique index pwa_erp_suppliers_external_uq on public.pwa_erp_suppliers (scenario_id, external_code)
  where external_code is not null;
select pwa_erp_private.install_std_triggers('public.pwa_erp_suppliers', true);

-- Contactos de proveedor. Emails de proveedores ficticios solo en dominios
-- reservados (example.com / .net / .org); los históricos no tienen contactos.
create table public.pwa_erp_supplier_contacts (
  id            uuid primary key default gen_random_uuid(),
  scenario_id   uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  supplier_id   uuid not null,
  full_name     text,
  role          text,
  email         text not null check (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  phone         text,
  is_primary    boolean not null default false,
  source        text not null check (source in ('seed', 'manual', 'agent_evidence')),
  source_url    text,
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       integer not null default 1,
  unique (scenario_id, id),
  unique (supplier_id, email),
  foreign key (scenario_id, supplier_id) references public.pwa_erp_suppliers (scenario_id, id) on delete cascade
);
create unique index pwa_erp_supplier_contacts_primary_uq on public.pwa_erp_supplier_contacts (supplier_id)
  where is_primary and active;
select pwa_erp_private.install_std_triggers('public.pwa_erp_supplier_contacts', true);

create or replace function pwa_erp_private.tg_supplier_contact_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_origin text;
begin
  select origin into v_origin from public.pwa_erp_suppliers where id = new.supplier_id;
  if v_origin = 'historical_code_only' then
    raise exception 'Un proveedor histórico (código PRxxxx) no tiene contactos: no inventar datos' using errcode = '23514';
  end if;
  if v_origin = 'fictional_demo' and lower(split_part(new.email, '@', 2)) not in ('example.com', 'example.net', 'example.org') then
    raise exception 'Los proveedores ficticios solo admiten emails en dominios reservados example.*' using errcode = '23514';
  end if;
  if v_origin = 'verified_real' and new.source <> 'manual' and new.source_url is null then
    raise exception 'Un contacto de proveedor real requiere la URL donde se verificó' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger trg_pwa_erp_supplier_contacts_guard before insert or update on public.pwa_erp_supplier_contacts
  for each row execute function pwa_erp_private.tg_supplier_contact_guard();
