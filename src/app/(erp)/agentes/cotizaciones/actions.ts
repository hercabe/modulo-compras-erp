"use server";

import { refresh } from "next/cache";
import { ownerAction, ok, invalid, str, int, type FormAction } from "@/lib/erp/action";
import { dispatchGmailDraft, dispatchGmailReconcile, dispatchRun } from "@/lib/runtime/dispatch";
import { validEmail } from "@/lib/gmail/mime";
import { gmailConfigured } from "@/lib/gmail/client";
import { env } from "@/lib/env";
import type { Owner } from "@/lib/auth";
import { itemKey } from "@/lib/agents/planning";

/** "2026-12-20T15:00" (hora de Buenos Aires) → ISO con −03:00. */
function baLocalToIso(v: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  return `${v}:00-03:00`;
}

function syncSummary(r: { emails_updated: number; suppliers_added: number }): string {
  const parts = [];
  if (r.suppliers_added) parts.push(`${r.suppliers_added} proveedor/es aprobados sumados`);
  if (r.emails_updated) parts.push(`${r.emails_updated} email/s de contacto actualizados`);
  return parts.length ? `${parts.join(" y ")}.` : "sin proveedores ni emails nuevos.";
}

type Approved = Map<string, Set<string>>; // supplier_id → requisition_line_ids aprobados vigentes

async function approvedSuppliers(owner: Owner, reqLineIds: string[]): Promise<Approved> {
  const { data } = await owner.db
    .from("pwa_erp_sourcing_candidate_lines")
    .select("requisition_line_id, approved_requirements_version, approval_status, candidate:pwa_erp_sourcing_candidates!inner(supplier_id, is_current), line:pwa_erp_requisition_lines!inner(requirements_version)")
    .in("requisition_line_id", reqLineIds)
    .eq("approval_status", "approved");
  const out: Approved = new Map();
  for (const r of (data ?? []) as unknown as Array<{ requisition_line_id: string; approved_requirements_version: number | null; candidate: { supplier_id: string; is_current: boolean }; line: { requirements_version: number } }>) {
    if (!r.candidate?.is_current || r.approved_requirements_version !== r.line?.requirements_version) continue;
    const s = out.get(r.candidate.supplier_id) ?? new Set<string>();
    s.add(r.requisition_line_id);
    out.set(r.candidate.supplier_id, s);
  }
  return out;
}

/** Crea (o reutiliza, misma clave) un RFQ con las necesidades disponibles de una requisición. */
export const createRfqFromRequisition: FormAction = async (_p, form) =>
  ownerAction(async ({ owner, scenario }) => {
    const reqId = str(form, "requisition_id");
    const deadline = baLocalToIso(str(form, "deadline"));
    if (!deadline) return invalid("Indicá fecha y hora de vencimiento.");
    const { data: req } = await owner.db.from("pwa_erp_requisitions").select("id, number, requirements_version, destination").eq("id", reqId).eq("scenario_id", scenario.id).maybeSingle();
    if (!req) return invalid("Requisición inexistente.");
    // Si ya existe el RFQ de esta requisición, se reutiliza y se actualizan sus invitados
    // (emails cargados después y proveedores aprobados después).
    const { data: existing } = await owner.db.from("pwa_erp_rfqs").select("id, number, status")
      .eq("scenario_id", scenario.id).eq("create_idempotency_key", `rfq:req:${req.id}:v${req.requirements_version}`).maybeSingle();
    if (existing && existing.status !== "cancelled") {
      if (existing.status !== "draft") {
        return ok(`Ya existe ${existing.number} (${existing.status}). Para sumar proveedores, reabrilo.`, { href: `/agentes/cotizaciones?rfq=${existing.id}` });
      }
      const { data: sync, error: syncErr } = await owner.db.rpc("pwa_erp_sync_rfq_invitations", { p_rfq_id: existing.id });
      if (syncErr) throw syncErr;
      const r = sync as { emails_updated: number; suppliers_added: number };
      refresh();
      return ok(`Se reutiliza ${existing.number}: ${syncSummary(r)} Siguiente paso: redactar los correos.`, { href: `/agentes/cotizaciones?rfq=${existing.id}` });
    }
    const { data: avail } = await owner.db.from("pwa_erp_v_requisition_line_availability").select("requisition_line_id, line_no, available, line_status").eq("requisition_id", reqId).order("line_no");
    const lines = (avail ?? []).filter((a) => a.line_status === "active" && Number(a.available) > 0);
    if (!lines.length) return invalid("La requisición no tiene cantidades disponibles (ya están en otro RFQ, plan u OC).");
    const approved = await approvedSuppliers(owner, lines.map((l) => l.requisition_line_id!));
    const invitations = [...approved.entries()]
      .map(([supplier_id, set]) => ({
        supplier_id, selection_origin: "sourcing_approval",
        line_nos: lines.map((l, i) => (set.has(l.requisition_line_id!) ? i + 1 : null)).filter((x): x is number => x !== null),
      }))
      .filter((i) => i.line_nos.length);
    if (!invitations.length) return invalid("No hay proveedores aprobados con requisitos vigentes para estos renglones.");
    const { data: rfq, error } = await owner.db.rpc("pwa_erp_create_rfq", {
      p_scenario_id: scenario.id,
      p_idempotency_key: `rfq:req:${req.id}:v${req.requirements_version}`,
      p_payload: {
        subject: str(form, "subject") || `Pedido de cotización · ${req.number}`,
        conditions: str(form, "conditions") || null,
        deadline_at: deadline,
        lines: lines.map((l) => ({ sources: [{ requisition_line_id: l.requisition_line_id, quantity: l.available }] })),
        invitations,
      },
    });
    if (error) throw error;
    refresh();
    return ok(`RFQ ${rfq.number} listo (${invitations.length} proveedor/es invitados). Siguiente paso: redactar los correos.`, { href: `/agentes/cotizaciones?rfq=${rfq.id}` });
  });

/**
 * Convierte un grupo de plan aprobado (agrupación por rubro) en un RFQ conservando sus
 * asignaciones: un renglón por artículo (las necesidades del mismo artículo se suman).
 * Se invita, por el grupo completo, a los proveedores aprobados en el Agente 1 para al
 * menos una necesidad del grupo. Sin ninguno, el RFQ queda en borrador sin invitados.
 */
export const createRfqFromGroup: FormAction = async (_p, form) =>
  ownerAction(async ({ owner, scenario }) => {
    const groupId = str(form, "group_id");
    const deadline = baLocalToIso(str(form, "deadline"));
    if (!deadline) return invalid("Indicá fecha y hora de vencimiento.");
    const { data: group } = await owner.db.from("pwa_erp_plan_groups").select("id, title, category_id, plan_id").eq("id", groupId).eq("scenario_id", scenario.id).maybeSingle();
    if (!group) return invalid("Grupo inexistente.");
    const { data: gl } = await owner.db.from("pwa_erp_plan_group_lines")
      .select("requisition_line_id, quantity, line:pwa_erp_requisition_lines!inner(catalog_item_id, description, specs, unit, required_date, req:pwa_erp_requisitions!inner(destination))")
      .eq("group_id", groupId);
    if (!gl?.length) return invalid("El grupo no tiene renglones.");
    type GL = { requisition_line_id: string; quantity: number | string; line: { catalog_item_id: string | null; description: string; specs: unknown; unit: string; required_date: string | null; req: { destination: string | null } } };
    const rfqLines = new Map<string, GL[]>();
    for (const l of gl as unknown as GL[]) {
      const k = itemKey(l.line, l.line.req.destination);
      rfqLines.set(k, [...(rfqLines.get(k) ?? []), l]);
    }
    const lines = [...rfqLines.values()].map((srcs) => {
      // La primera necesidad define descripción, lugar y fecha del renglón: se ordena por fecha (la más temprana).
      const sorted = [...srcs].sort((a, b) => (a.line.required_date ?? "9999").localeCompare(b.line.required_date ?? "9999"));
      // Rubro: el del artículo de catálogo (lo resuelve la base); el del grupo solo para descripciones libres.
      const category = !sorted[0].line.catalog_item_id && group.category_id ? { category_id: group.category_id } : {};
      return { ...category, sources: sorted.map((l) => ({ requisition_line_id: l.requisition_line_id, quantity: l.quantity })) };
    });
    const approved = await approvedSuppliers(owner, gl.map((l) => l.requisition_line_id));
    const supplierIds = [...approved.keys()];
    const { data: sups } = supplierIds.length
      ? await owner.db.from("pwa_erp_suppliers").select("id, origin, status").in("id", supplierIds)
      : { data: [] };
    const invitable = (sups ?? []).filter((s) => s.origin !== "historical_code_only" && s.status !== "inactive").map((s) => s.id);
    const { data: rfq, error } = await owner.db.rpc("pwa_erp_create_rfq", {
      p_scenario_id: scenario.id,
      p_idempotency_key: `rfq:group:${group.id}`,
      p_payload: {
        subject: `Pedido de cotización · ${group.title}`.slice(0, 200),
        deadline_at: deadline,
        plan_group_id: group.id,
        lines,
        invitations: invitable.map((supplier_id) => ({ supplier_id, selection_origin: "plan_group", line_nos: lines.map((_, i) => i + 1) })),
      },
    });
    if (error) throw error;
    refresh();
    const next = invitable.length
      ? `${invitable.length} proveedor/es invitados por el grupo completo. Siguiente paso: redactar los correos.`
      : "Todavía no hay proveedores aprobados para estas necesidades: aprobalos en el Agente 1 y usá «Sumar proveedores aprobados».";
    return ok(`RFQ ${rfq.number} creado desde el grupo (${lines.length} renglón/es). ${next}`, { href: `/agentes/cotizaciones?rfq=${rfq.id}` });
  });

/** Suma al RFQ en borrador los proveedores aprobados después y completa emails cargados después. */
export const syncInvitations: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const { data, error } = await owner.db.rpc("pwa_erp_sync_rfq_invitations", { p_rfq_id: str(form, "rfq_id") });
    if (error) throw error;
    refresh();
    return ok(`Invitados actualizados: ${syncSummary(data as { emails_updated: number; suppliers_added: number })} Siguiente paso: redactar los correos.`);
  });

/** Agente 2: redactar un correo por proveedor (no crea nada en Gmail). */
export const requestDrafts: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const { data, error } = await owner.db.rpc("pwa_erp_request_rfq_drafts", { p_rfq_id: str(form, "rfq_id"), p_expected_version: int(form, "version") });
    if (error) throw error;
    const res = data as { run_id: string; created: boolean; emails_updated: number; suppliers_added: number; without_email: number };
    if (res.created) await dispatchRun(res.run_id, owner.db);
    refresh();
    const missing = res.without_email ? ` ${res.without_email} proveedor/es siguen sin email: cargá el contacto en Agente 1 · Proveedores y volvé a redactar.` : "";
    if (!res.created) {
      return ok(`No hubo cambios desde la última redacción (mismos proveedores y emails).${missing}`, { runId: res.run_id });
    }
    return ok(`Redacción iniciada. ${syncSummary(res)}${missing}`, { runId: res.run_id });
  });

export const editDraft: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const split = (k: string) => str(form, k).split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    const to = split("to");
    const cc = split("cc");
    if (!to.length || ![...to, ...cc].every(validEmail)) return invalid("Revisá los destinatarios (emails válidos, separados por coma).");
    const subject = str(form, "subject");
    const body = String(form.get("body") ?? "");
    if (!subject || /[\r\n]/.test(subject)) return invalid("Asunto inválido.");
    if (body.trim().length < 20) return invalid("El cuerpo es demasiado corto.");
    const { error, count } = await owner.db
      .from("pwa_erp_mail_drafts")
      .update({ to_emails: to, cc_emails: cc, subject, body }, { count: "exact" })
      .eq("id", str(form, "id"))
      .eq("version", int(form, "version"))
      .in("status", ["prepared", "failed"]);
    if (error) throw error;
    if (!count) return invalid("El borrador cambió o ya está en Gmail. Recargá la página.");
    refresh();
    return ok("Borrador actualizado (nueva revisión).");
  });

/** Acción explícita del docente: crear UN borrador en Gmail. Éxito solo con ID devuelto por Gmail. */
export const createInGmail: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const cfg = gmailConfigured();
    if (!cfg.ok) return invalid(`Gmail no está configurado en el servidor (falta ${cfg.missing.join(", ")}).`);
    if (!env.hasSupabaseSecretKey()) return invalid("Falta SUPABASE_SECRET_KEY en el servidor.");
    const { data: st } = await owner.db.rpc("pwa_erp_gmail_status");
    if (!(st as { connected?: boolean } | null)?.connected) return invalid("Conectá la cuenta de Gmail en Configuración.");
    const draftId = str(form, "id");
    const { data, error } = await owner.db.rpc("pwa_erp_begin_gmail_draft", { p_draft_id: draftId, p_expected_revision: int(form, "revision") });
    if (error) throw error;
    const b = data as { status: string; reconciliation_marker?: string; to?: string[]; cc?: string[]; subject?: string; body?: string };
    if (b.status === "stale") {
      refresh();
      return invalid("El borrador quedó desactualizado (cambió el RFQ o sus datos). Volvé a redactar.");
    }
    try {
      await dispatchGmailDraft(draftId, b.reconciliation_marker!, { to: b.to ?? [], cc: b.cc ?? [], subject: b.subject ?? "", body: b.body ?? "" });
    } catch (e) {
      // El borrador queda en "creating": el barrido lo pasa a reconciliación, nunca se repite a ciegas.
      refresh();
      return invalid(`No se pudo iniciar la creación (${(e as Error).message.slice(0, 120)}). Quedará para verificación.`);
    }
    refresh();
    return ok("Creando en Gmail… el estado se actualiza solo. «Creado en Gmail» aparece solo cuando Gmail devuelve el ID.");
  });

export const reconcileDraft: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const { data: d } = await owner.db.from("pwa_erp_mail_drafts").select("id, status, reconciliation_marker").eq("id", str(form, "id")).maybeSingle();
    if (!d || d.status !== "needs_reconciliation") return invalid("Este borrador no requiere verificación.");
    await dispatchGmailReconcile(d.id, d.reconciliation_marker);
    refresh();
    return ok("Verificando en Gmail por marcador…");
  });

export const markSentSimulated: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const { error } = await owner.db.rpc("pwa_erp_mark_rfq_sent_simulated", { p_rfq_id: str(form, "rfq_id"), p_expected_version: int(form, "version") });
    if (error) throw error;
    refresh();
    return ok("RFQ marcado como «envío simulado». No se envió ningún correo.");
  });

export const confirmSent: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const { error } = await owner.db.rpc("pwa_erp_confirm_rfq_sent", { p_rfq_id: str(form, "rfq_id"), p_expected_version: int(form, "version") });
    if (error) throw error;
    refresh();
    return ok("Envío manual confirmado por el docente.");
  });

export const reopenRfq: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const reason = str(form, "reason");
    if (reason.length < 5) return invalid("Indicá el motivo.");
    const { error } = await owner.db.rpc("pwa_erp_reopen_rfq", { p_rfq_id: str(form, "rfq_id"), p_expected_version: int(form, "version"), p_reason: reason });
    if (error) throw error;
    refresh();
    return ok("RFQ reabierto como borrador (nueva revisión). Los borradores anteriores quedan desactualizados.");
  });

export const cancelRfq: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const reason = str(form, "reason");
    if (reason.length < 5) return invalid("Indicá el motivo.");
    const { error } = await owner.db.rpc("pwa_erp_cancel_rfq", { p_rfq_id: str(form, "rfq_id"), p_expected_version: int(form, "version"), p_reason: reason });
    if (error) throw error;
    refresh();
    return ok("RFQ cancelado; se liberaron las cantidades. Los borradores existentes en Gmail no se borran.");
  });
