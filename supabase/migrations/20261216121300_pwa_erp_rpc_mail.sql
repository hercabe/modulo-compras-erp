-- =============================================================================
-- PWA ERP · 13 RPC: borradores de correo y protocolo de creación en Gmail
--
-- Protocolo (la llamada a Gmail ocurre en el servidor, FUERA de la BD):
--   1. pwa_erp_begin_gmail_draft(draft, revision)   prepared|failed -> creating
--        devuelve el marcador de reconciliación y el contenido a crear
--   2. servidor llama a Gmail users.drafts.create (NUNCA send)
--   3a. OK confirmado   -> pwa_erp_confirm_gmail_draft(draft, marker, ids)  -> created
--   3b. error definido sin creación -> pwa_erp_fail_gmail_draft(..., 'not_created') -> failed
--   3c. timeout / respuesta incierta -> pwa_erp_fail_gmail_draft(..., 'uncertain') -> needs_reconciliation
--        (no se reintenta a ciegas: primero se busca el marcador en Gmail)
-- =============================================================================

-- Datos vigentes que respaldan un borrador (para detectar stale).
create or replace function pwa_erp_private.draft_current_data(p_draft_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  d public.pwa_erp_mail_drafts;
  v_rfq jsonb;
begin
  select * into d from public.pwa_erp_mail_drafts where id = p_draft_id;
  if d.kind = 'rfq' then
    v_rfq := pwa_erp_private.rfq_snapshot(d.rfq_id);
    return jsonb_build_object(
      'rfq', v_rfq - 'invitations',
      'invitation', (select x from jsonb_array_elements(v_rfq -> 'invitations') x
                      where (x ->> 'supplier_id')::uuid = d.supplier_id));
  end if;
  return jsonb_build_object('lines', coalesce((
    select jsonb_agg(jsonb_build_object(
             'po_line_id', l.id, 'po_number', po.number, 'line_no', l.line_no, 'description', l.description,
             'unit', l.unit, 'ordered', l.quantity, 'pending', l.quantity - pwa_erp_private.po_line_received(l.id),
             'committed_date', l.committed_date, 'status', l.status) order by po.number, l.line_no)
      from public.pwa_erp_draft_sources ds
      join public.pwa_erp_purchase_order_lines l on l.id = ds.po_line_id
      join public.pwa_erp_purchase_orders po on po.id = l.po_id
     where ds.mail_draft_id = d.id), '[]'::jsonb));
end $$;

-- Publicación de borradores redactados por el agente (rfq_drafting o delivery_follow_up).
-- p_drafts: [{supplier_id, to_emails: [...], cc_emails?: [...], subject, body}]
create or replace function public.pwa_erp_publish_mail_drafts(p_run_id uuid, p_worker text, p_drafts jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.pwa_erp_agent_runs;
  d jsonb;
  v_id uuid;
  v_ids uuid[] := '{}';
  v_supplier uuid;
  v_inv public.pwa_erp_rfq_invitations;
  v_data jsonb;
  ln jsonb;
begin
  r := pwa_erp_private.lock_owned_run(p_run_id, p_worker);
  if r.agent not in ('rfq_drafting', 'delivery_follow_up') then
    raise exception 'La ejecución no redacta correos' using errcode = '22023';
  end if;
  if pwa_erp_private.run_is_stale(r) then
    perform pwa_erp_private.supersede_run(r, 'Los datos cambiaron durante la redacción');
    return jsonb_build_object('status', 'superseded');
  end if;
  perform pwa_erp_private.begin_trusted_write();
  for d in select * from jsonb_array_elements(coalesce(p_drafts, '[]'::jsonb)) loop
    v_supplier := (d ->> 'supplier_id')::uuid;
    if r.agent = 'rfq_drafting' then
      select * into v_inv from public.pwa_erp_rfq_invitations
       where rfq_id = r.entity_id and supplier_id = v_supplier and status = 'active';
      if not found then
        raise exception 'Borrador para un proveedor no invitado' using errcode = 'P0001';
      end if;
      update public.pwa_erp_mail_drafts set status = 'stale'
       where rfq_id = r.entity_id and supplier_id = v_supplier and kind = 'rfq' and status in ('prepared', 'failed');
    else
      if v_supplier <> r.entity_id then
        raise exception 'El reclamo corresponde a otro proveedor' using errcode = 'P0001';
      end if;
      update public.pwa_erp_mail_drafts set status = 'stale'
       where scenario_id = r.scenario_id and supplier_id = v_supplier and kind = 'follow_up' and status in ('prepared', 'failed');
    end if;

    insert into public.pwa_erp_mail_drafts
      (scenario_id, number, kind, supplier_id, rfq_id, to_emails, cc_emails, subject, body, data_snapshot, data_hash,
       origin, agent_run_id, idempotency_key)
    values (r.scenario_id, pwa_erp_private.next_doc_number(r.scenario_id, 'MAIL'),
            case when r.agent = 'rfq_drafting' then 'rfq' else 'follow_up' end, v_supplier,
            case when r.agent = 'rfq_drafting' then r.entity_id end,
            array(select jsonb_array_elements_text(d -> 'to_emails')),
            coalesce(array(select jsonb_array_elements_text(d -> 'cc_emails')), '{}'),
            d ->> 'subject', d ->> 'body', '{}'::jsonb, repeat('0', 64), 'agent', r.id,
            'mail:' || r.id || ':' || v_supplier)
    on conflict (scenario_id, idempotency_key) do nothing
    returning id into v_id;
    if v_id is null then
      continue; -- ya publicado por este mismo run
    end if;

    if r.agent = 'rfq_drafting' then
      insert into public.pwa_erp_draft_sources (scenario_id, mail_draft_id, invitation_id)
      values (r.scenario_id, v_id, v_inv.id);
    else
      for ln in select * from jsonb_array_elements(r.input_snapshot -> 'lines') loop
        insert into public.pwa_erp_draft_sources
          (scenario_id, mail_draft_id, po_line_id, quantity_snapshot, pending_snapshot, date_snapshot)
        values (r.scenario_id, v_id, (ln ->> 'po_line_id')::uuid, (ln ->> 'ordered')::numeric,
                (ln ->> 'pending')::numeric, (ln ->> 'committed_date')::date);
      end loop;
    end if;
    v_data := pwa_erp_private.draft_current_data(v_id);
    update public.pwa_erp_mail_drafts set data_snapshot = v_data, data_hash = pwa_erp_private.sha256_hex(v_data)
     where id = v_id;
    v_ids := v_ids || v_id;
  end loop;

  update public.pwa_erp_agent_runs set status = 'waiting_review',
         result_refs = result_refs || jsonb_build_object('mail_draft_ids', to_jsonb(v_ids))
   where id = r.id;
  perform pwa_erp_private.run_event(r.id, 'waiting_review', 'Borradores preparados (aún no creados en Gmail)',
    jsonb_build_object('drafts', cardinality(v_ids)));
  return jsonb_build_object('status', 'waiting_review', 'mail_draft_ids', to_jsonb(v_ids));
end $$;

create or replace function public.pwa_erp_begin_gmail_draft(p_draft_id uuid, p_expected_revision integer)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  d public.pwa_erp_mail_drafts;
  v_data jsonb;
  v_rfq_status text;
begin
  perform pwa_erp_private.assert_worker_or_owner();
  select * into d from public.pwa_erp_mail_drafts where id = p_draft_id for update;
  if not found then
    raise exception 'Borrador inexistente' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(d.scenario_id, true);
  if d.status not in ('prepared', 'failed') then
    raise exception 'El borrador está %: no se crea otra vez (si es needs_reconciliation, reconciliar primero)', d.status
      using errcode = 'P0001';
  end if;
  if d.revision <> p_expected_revision then
    raise exception 'El borrador fue editado: revisión esperada %, actual %', p_expected_revision, d.revision using errcode = '40001';
  end if;
  perform pwa_erp_private.begin_trusted_write();
  v_data := pwa_erp_private.draft_current_data(d.id);
  if d.kind = 'rfq' then
    select status into v_rfq_status from public.pwa_erp_rfqs where id = d.rfq_id;
  end if;
  if pwa_erp_private.sha256_hex(v_data) <> d.data_hash or coalesce(v_rfq_status, 'draft') not in ('draft', 'drafts_ready') then
    update public.pwa_erp_mail_drafts set status = 'stale' where id = d.id;
    return jsonb_build_object('status', 'stale');
  end if;
  update public.pwa_erp_mail_drafts
     set status = 'creating', creating_started_at = now(), creating_revision = revision, last_error = null
   where id = d.id returning * into d;
  perform pwa_erp_private.audit(d.scenario_id, 'mail_draft.creating', 'mail_draft', d.id, 'prepared', 'creating',
    d.version - 1, d.version, jsonb_build_object('revision', d.revision));
  return jsonb_build_object('status', 'creating', 'reconciliation_marker', d.reconciliation_marker,
    'to', to_jsonb(d.to_emails), 'cc', to_jsonb(d.cc_emails), 'subject', d.subject, 'body', d.body,
    'revision', d.revision);
end $$;

create or replace function pwa_erp_private.refresh_rfq_drafts_ready(p_rfq_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.pwa_erp_rfqs where id = p_rfq_id and status = 'draft')
     and exists (select 1 from public.pwa_erp_rfq_invitations where rfq_id = p_rfq_id and status = 'active')
     and not exists (
       select 1 from public.pwa_erp_rfq_invitations i
        where i.rfq_id = p_rfq_id and i.status = 'active'
          and not exists (select 1 from public.pwa_erp_mail_drafts d
                           where d.rfq_id = p_rfq_id and d.supplier_id = i.supplier_id and d.status = 'created')) then
    perform pwa_erp_private.begin_trusted_write();
    update public.pwa_erp_rfqs set status = 'drafts_ready' where id = p_rfq_id;
  end if;
end $$;

create or replace function public.pwa_erp_confirm_gmail_draft(
  p_draft_id uuid, p_marker uuid, p_gmail_draft_id text, p_gmail_message_id text default null,
  p_gmail_thread_id text default null)
returns public.pwa_erp_mail_drafts
language plpgsql security definer set search_path = '' as $$
declare
  d public.pwa_erp_mail_drafts;
  v_old text;
begin
  perform pwa_erp_private.assert_worker_or_owner();
  select * into d from public.pwa_erp_mail_drafts where id = p_draft_id for update;
  if not found or d.reconciliation_marker <> p_marker then
    raise exception 'Borrador o marcador inválido' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(d.scenario_id, false);
  if d.status = 'created' and d.gmail_draft_id = p_gmail_draft_id then
    return d; -- confirmación repetida
  end if;
  if d.status not in ('creating', 'needs_reconciliation') then
    raise exception 'El borrador está %: no espera confirmación', d.status using errcode = 'P0001';
  end if;
  if p_gmail_draft_id is null or length(p_gmail_draft_id) < 3 then
    raise exception 'Falta el id de borrador devuelto por Gmail' using errcode = '22023';
  end if;
  v_old := d.status;
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_mail_drafts
     set status = 'created', gmail_draft_id = p_gmail_draft_id, gmail_message_id = p_gmail_message_id,
         gmail_thread_id = p_gmail_thread_id, created_in_gmail_at = now(),
         reconciled_at = case when v_old = 'needs_reconciliation' then now() end
   where id = d.id returning * into d;
  if d.kind = 'rfq' then
    perform pwa_erp_private.refresh_rfq_drafts_ready(d.rfq_id);
  end if;
  perform pwa_erp_private.audit(d.scenario_id, 'mail_draft.created', 'mail_draft', d.id, v_old, 'created',
    d.version - 1, d.version, jsonb_build_object('gmail_draft_id', p_gmail_draft_id));
  return d;
end $$;

create or replace function public.pwa_erp_fail_gmail_draft(p_draft_id uuid, p_marker uuid, p_outcome text, p_error text)
returns public.pwa_erp_mail_drafts
language plpgsql security definer set search_path = '' as $$
declare
  d public.pwa_erp_mail_drafts;
  v_old text;
begin
  perform pwa_erp_private.assert_worker_or_owner();
  if p_outcome not in ('not_created', 'uncertain') then
    raise exception 'p_outcome debe ser not_created o uncertain' using errcode = '22023';
  end if;
  select * into d from public.pwa_erp_mail_drafts where id = p_draft_id for update;
  if not found or d.reconciliation_marker <> p_marker then
    raise exception 'Borrador o marcador inválido' using errcode = 'P0002';
  end if;
  perform pwa_erp_private.assert_scenario(d.scenario_id, false);
  if d.status not in ('creating', 'needs_reconciliation') then
    raise exception 'El borrador está %', d.status using errcode = 'P0001';
  end if;
  if d.status = 'needs_reconciliation' and p_outcome = 'uncertain' then
    return d;
  end if;
  v_old := d.status;
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_mail_drafts
     set status = case when p_outcome = 'not_created' then 'failed' else 'needs_reconciliation' end,
         last_error = pwa_erp_private.sanitize_error(p_error),
         reconciled_at = case when v_old = 'needs_reconciliation' then now() end
   where id = d.id returning * into d;
  perform pwa_erp_private.audit(d.scenario_id, 'mail_draft.' || d.status, 'mail_draft', d.id, v_old, d.status,
    d.version - 1, d.version, jsonb_build_object('error', d.last_error));
  return d;
end $$;

-- Borradores que quedaron en 'creating' (proceso caído) pasan a reconciliación.
create or replace function public.pwa_erp_flag_stuck_gmail_drafts(p_scenario_id uuid, p_older_than_seconds integer default 120)
returns integer
language plpgsql security definer set search_path = '' as $$
declare
  n integer;
begin
  perform pwa_erp_private.assert_scenario(p_scenario_id, false);
  perform pwa_erp_private.begin_trusted_write();
  update public.pwa_erp_mail_drafts
     set status = 'needs_reconciliation', last_error = 'Creación sin confirmación: verificar en Gmail por marcador'
   where scenario_id = p_scenario_id and status = 'creating'
     and creating_started_at < now() - make_interval(secs => greatest(p_older_than_seconds, 30));
  get diagnostics n = row_count;
  return n;
end $$;
