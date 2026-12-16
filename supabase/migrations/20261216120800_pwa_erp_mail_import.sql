-- =============================================================================
-- PWA ERP · 08 Borradores de correo, fuentes, importación y credenciales
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Borradores de correo. La app NUNCA envía: solo crea borradores en el Gmail del
-- docente. 'created' únicamente tras respuesta confirmada de Gmail. Si el
-- resultado externo es incierto -> needs_reconciliation (no reintentar a ciegas).
-- -----------------------------------------------------------------------------
create table public.pwa_erp_mail_drafts (
  id                      uuid primary key default gen_random_uuid(),
  scenario_id             uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  number                  text not null,
  kind                    text not null check (kind in ('rfq', 'follow_up')),
  supplier_id             uuid not null,
  rfq_id                  uuid,
  to_emails               text[] not null check (cardinality(to_emails) between 1 and 10),
  cc_emails               text[] not null default '{}',
  subject                 text not null check (length(btrim(subject)) between 3 and 300),
  body                    text not null check (length(body) between 10 and 20000),
  data_snapshot           jsonb not null default '{}'::jsonb check (jsonb_typeof(data_snapshot) = 'object'),
  data_hash               text not null check (data_hash ~ '^[0-9a-f]{64}$'),
  revision                integer not null default 1 check (revision >= 1),
  origin                  text not null check (origin in ('agent', 'manual', 'template')),
  agent_run_id            uuid,
  idempotency_key         text not null check (length(idempotency_key) between 8 and 200),
  status                  text not null default 'prepared' check (status in
                            ('prepared', 'creating', 'created', 'failed', 'needs_reconciliation', 'stale')),
  -- Marcador único que se incluye en el borrador (p. ej. cabecera X-PWA-ERP-Draft)
  -- para poder encontrarlo en Gmail al reconciliar.
  reconciliation_marker   uuid not null default gen_random_uuid(),
  creating_started_at     timestamptz,
  creating_revision       integer,
  gmail_draft_id          text,
  gmail_message_id        text,
  gmail_thread_id         text,
  created_in_gmail_at     timestamptz,
  last_error              text check (last_error is null or length(last_error) <= 1000),
  reconciled_at           timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  version                 integer not null default 1,
  unique (scenario_id, number),
  unique (scenario_id, idempotency_key),
  unique (scenario_id, id),
  unique (reconciliation_marker),
  foreign key (scenario_id, supplier_id) references public.pwa_erp_suppliers (scenario_id, id),
  foreign key (scenario_id, rfq_id) references public.pwa_erp_rfqs (scenario_id, id),
  foreign key (scenario_id, agent_run_id) references public.pwa_erp_agent_runs (scenario_id, id),
  check (kind <> 'rfq' or rfq_id is not null),
  check (status <> 'created' or (gmail_draft_id is not null and created_in_gmail_at is not null)),
  check (status <> 'creating' or creating_started_at is not null)
);
create unique index pwa_erp_mail_drafts_gmail_uq on public.pwa_erp_mail_drafts (gmail_draft_id) where gmail_draft_id is not null;
create index pwa_erp_mail_drafts_status_idx on public.pwa_erp_mail_drafts (scenario_id, status);
select pwa_erp_private.install_std_triggers('public.pwa_erp_mail_drafts', true);

create or replace function pwa_erp_private.tg_mail_draft_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_origin text;
  e text;
  ok boolean;
begin
  if tg_op = 'DELETE' then
    if pwa_erp_private.purging() then
      return old;
    end if;
    if old.status in ('creating', 'created', 'needs_reconciliation') then
      raise exception 'Un borrador que existe (o puede existir) en Gmail no se borra; marcarlo stale' using errcode = '42501';
    end if;
    return old;
  end if;

  if tg_op = 'INSERT' and not pwa_erp_private.trusted_write() then
    raise exception 'Los borradores se preparan vía RPC' using errcode = '42501';
  end if;

  select origin into v_origin from public.pwa_erp_suppliers where id = new.supplier_id;
  if v_origin = 'fictional_demo' then
    foreach e in array (new.to_emails || new.cc_emails) loop
      if lower(split_part(e, '@', 2)) not in ('example.com', 'example.net', 'example.org') then
        raise exception 'Correo a proveedor ficticio con destinatario fuera de example.*: %', e using errcode = '23514';
      end if;
    end loop;
  elsif v_origin = 'historical_code_only' then
    raise exception 'Un proveedor histórico sin datos verificados no puede recibir correos' using errcode = '23514';
  end if;

  if tg_op = 'UPDATE' then
    if not pwa_erp_private.trusted_write() then
      -- Edición directa del docente: solo asunto/cuerpo/destinatarios y solo
      -- antes de crear en Gmail. Cada edición incrementa la revisión.
      if old.status not in ('prepared', 'failed') then
        raise exception 'El borrador está en estado %: no se edita', old.status using errcode = '42501';
      end if;
      if new.status <> old.status or new.gmail_draft_id is distinct from old.gmail_draft_id
         or new.gmail_message_id is distinct from old.gmail_message_id
         or new.data_snapshot <> old.data_snapshot or new.idempotency_key <> old.idempotency_key
         or new.revision <> old.revision or new.kind <> old.kind or new.supplier_id <> old.supplier_id then
        raise exception 'Solo se editan asunto, cuerpo y destinatarios' using errcode = '42501';
      end if;
      if (new.subject, new.body, new.to_emails, new.cc_emails) is distinct from
         (old.subject, old.body, old.to_emails, old.cc_emails) then
        new.revision := old.revision + 1;
        if old.status = 'failed' then
          new.status := 'prepared';
        end if;
      end if;
    end if;
    if new.status <> old.status then
      ok := case old.status
        when 'prepared'             then new.status in ('creating', 'stale')
        when 'creating'             then new.status in ('created', 'failed', 'needs_reconciliation')
        when 'failed'               then new.status in ('prepared', 'creating', 'stale')
        when 'needs_reconciliation' then new.status in ('created', 'failed')
        when 'created'              then new.status in ('stale')
        else false
      end;
      if not ok then
        raise exception 'Transición de borrador inválida: % -> %', old.status, new.status using errcode = 'P0001';
      end if;
    end if;
  end if;
  return new;
end $$;
create trigger trg_pwa_erp_mail_drafts_guard before insert or update or delete on public.pwa_erp_mail_drafts
  for each row execute function pwa_erp_private.tg_mail_draft_guard();

-- Fuentes del correo: invitaciones (RFQ) o renglones de OC reclamados, con las
-- cantidades y fechas usadas al redactar.
create table public.pwa_erp_draft_sources (
  id                  uuid primary key default gen_random_uuid(),
  scenario_id         uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  mail_draft_id       uuid not null,
  invitation_id       uuid,
  po_line_id          uuid,
  quantity_snapshot   numeric(18, 4),
  pending_snapshot    numeric(18, 4),
  date_snapshot       date,
  created_at          timestamptz not null default now(),
  unique (scenario_id, id),
  foreign key (scenario_id, mail_draft_id) references public.pwa_erp_mail_drafts (scenario_id, id) on delete cascade,
  foreign key (scenario_id, invitation_id) references public.pwa_erp_rfq_invitations (scenario_id, id),
  foreign key (scenario_id, po_line_id) references public.pwa_erp_purchase_order_lines (scenario_id, id),
  check ((invitation_id is null) <> (po_line_id is null))
);
create unique index pwa_erp_draft_sources_inv_uq on public.pwa_erp_draft_sources (mail_draft_id, invitation_id) where invitation_id is not null;
create unique index pwa_erp_draft_sources_pol_uq on public.pwa_erp_draft_sources (mail_draft_id, po_line_id) where po_line_id is not null;

create or replace function pwa_erp_private.tg_draft_source_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_draft public.pwa_erp_mail_drafts;
  v_supplier uuid;
begin
  if not pwa_erp_private.trusted_write() then
    raise exception 'Las fuentes de borrador se registran vía RPC' using errcode = '42501';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  select * into v_draft from public.pwa_erp_mail_drafts where id = new.mail_draft_id;
  if new.invitation_id is not null then
    if v_draft.kind <> 'rfq' then
      raise exception 'Una invitación solo puede ser fuente de un correo de RFQ' using errcode = '23514';
    end if;
    select supplier_id into v_supplier from public.pwa_erp_rfq_invitations where id = new.invitation_id;
  else
    if v_draft.kind <> 'follow_up' then
      raise exception 'Un renglón de OC solo puede ser fuente de un reclamo' using errcode = '23514';
    end if;
    select po.supplier_id into v_supplier
      from public.pwa_erp_purchase_order_lines l join public.pwa_erp_purchase_orders po on po.id = l.po_id
     where l.id = new.po_line_id;
  end if;
  if v_supplier <> v_draft.supplier_id then
    raise exception 'La fuente pertenece a otro proveedor' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger trg_pwa_erp_draft_sources_guard before insert or update or delete on public.pwa_erp_draft_sources
  for each row execute function pwa_erp_private.tg_draft_source_guard();

-- -----------------------------------------------------------------------------
-- Importación (staging). Se preservan TODAS las filas; solo ARS + rubros de
-- bienes confirmados pueden promoverse a operaciones.
-- -----------------------------------------------------------------------------
create table public.pwa_erp_import_batches (
  id             uuid primary key default gen_random_uuid(),
  scenario_id    uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  file_name      text not null,
  file_sha256    text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  sheet_name     text not null,
  header         jsonb not null check (jsonb_typeof(header) = 'array'),
  expected_rows  integer not null check (expected_rows >= 0),
  status         text not null default 'staging' check (status in ('staging', 'staged', 'closed')),
  stats          jsonb not null default '{}'::jsonb check (jsonb_typeof(stats) = 'object'),
  created_by     uuid,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  version        integer not null default 1,
  unique (scenario_id, file_sha256, sheet_name),
  unique (scenario_id, id)
);
select pwa_erp_private.install_std_triggers('public.pwa_erp_import_batches', true);

alter table public.pwa_erp_rfqs
  add constraint pwa_erp_rfqs_import_batch_fk foreign key (scenario_id, import_batch_id)
  references public.pwa_erp_import_batches (scenario_id, id);

-- Clasificación explícita de rubros del archivo (bienes / servicios / ambiguo).
create table public.pwa_erp_import_category_map (
  id            uuid primary key default gen_random_uuid(),
  scenario_id   uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  rubro         text not null,
  kind          text not null check (kind in ('goods', 'services', 'ambiguous')),
  category_id   uuid,
  source        text not null default 'import_default' check (source in ('import_default', 'manual')),
  confirmed_by  uuid,
  confirmed_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (scenario_id, rubro),
  unique (scenario_id, id),
  foreign key (scenario_id, category_id) references public.pwa_erp_categories (scenario_id, id)
);
select pwa_erp_private.install_std_triggers('public.pwa_erp_import_category_map', false);

create table public.pwa_erp_import_rows (
  id                   uuid primary key default gen_random_uuid(),
  scenario_id          uuid not null references public.pwa_erp_scenarios (id) on delete cascade,
  batch_id             uuid not null,
  row_number           integer not null check (row_number >= 2),
  raw                  jsonb not null check (jsonb_typeof(raw) = 'object'),
  requisition_code     text,
  intake_date          date,
  item_code            text,
  rubro                text,
  supplier_code        text,
  quote_date           date,
  currency_original    text,
  price_original       numeric(20, 4),
  observation          text,
  row_fingerprint      text not null check (row_fingerprint ~ '^[0-9a-f]{64}$'),
  import_key           text not null check (import_key ~ '^[0-9a-f]{64}$'),
  version_group_key    text,
  status               text not null check (status in ('eligible', 'excluded', 'needs_mapping', 'error', 'imported')),
  reasons              text[] not null default '{}',
  -- Asignaciones confirmadas por el docente en el asistente:
  -- {rfq_line_no, quantity, unit, price_basis, vat_treatment, vat_rate, ...}
  mapping              jsonb,
  mapped_by            uuid,
  mapped_at            timestamptz,
  target_quote_line_id uuid,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  version              integer not null default 1,
  unique (batch_id, row_number),
  unique (scenario_id, id),
  foreign key (scenario_id, batch_id) references public.pwa_erp_import_batches (scenario_id, id) on delete cascade,
  foreign key (scenario_id, target_quote_line_id) references public.pwa_erp_quote_lines (scenario_id, id),
  check (status <> 'imported' or target_quote_line_id is not null),
  check (status not in ('excluded', 'error', 'needs_mapping') or cardinality(reasons) > 0)
);
create index pwa_erp_import_rows_status_idx on public.pwa_erp_import_rows (batch_id, status);
create index pwa_erp_import_rows_key_idx on public.pwa_erp_import_rows (scenario_id, import_key);
create index pwa_erp_import_rows_group_idx on public.pwa_erp_import_rows (scenario_id, version_group_key);
create index pwa_erp_import_rows_req_idx on public.pwa_erp_import_rows (batch_id, requisition_code);
select pwa_erp_private.install_std_triggers('public.pwa_erp_import_rows', true);

create trigger trg_pwa_erp_import_rows_trusted before insert or update or delete on public.pwa_erp_import_rows
  for each row execute function pwa_erp_private.tg_trusted_only();
create trigger trg_pwa_erp_import_batches_trusted before insert or update or delete on public.pwa_erp_import_batches
  for each row execute function pwa_erp_private.tg_trusted_only();

-- -----------------------------------------------------------------------------
-- Credenciales OAuth de Gmail: esquema privado (no expuesto), cifradas por el
-- servidor antes de guardarse, sin GRANT a anon/authenticated. RLS activo sin
-- políticas. Las migraciones no contienen tokens.
-- -----------------------------------------------------------------------------
create table pwa_erp_private.gmail_credentials (
  owner_user_id            uuid primary key references auth.users (id) on delete cascade,
  google_account_email     text not null,
  encrypted_refresh_token  bytea not null,
  encryption_key_id        text not null,
  scopes                   text[] not null,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  check (scopes <@ array['https://www.googleapis.com/auth/gmail.compose', 'openid', 'email'])
);
alter table pwa_erp_private.gmail_credentials enable row level security;
revoke all on table pwa_erp_private.gmail_credentials from public;
comment on table pwa_erp_private.gmail_credentials is
  'Refresh token cifrado (AES-GCM en el servidor, clave fuera de la BD). Alcance gmail.compose (el mínimo que permite crear borradores; también habilitaría enviar, por eso la app nunca invoca messages.send ni drafts.send).';
