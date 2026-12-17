import { sleep } from "workflow";
import { createAdminClient } from "@/lib/supabase/admin";
import { createDraft, findDraftByMarker } from "@/lib/gmail/client";

// =============================================================================
// Creación de UN borrador en Gmail (nunca envío).
// Precondición: el docente ya ejecutó pwa_erp_begin_gmail_draft (prepared ->
// creating), que es su acción explícita y fija el marcador de reconciliación.
// - Crear NO se reintenta automáticamente (Gmail no es idempotente).
// - Resultado incierto -> needs_reconciliation -> se busca el marcador en Gmail
//   y recién entonces se confirma o se marca "no creado".
// =============================================================================

type DraftPayload = { to: string[]; cc: string[]; subject: string; body: string };

export async function gmailDraftWorkflow(draftId: string, marker: string, payload: DraftPayload) {
  "use workflow";
  const first = await createDraftStep(draftId, marker, payload);
  if (first !== "uncertain") return { draftId, outcome: first };
  // Dar tiempo a que Gmail indexe el borrador antes de buscarlo.
  for (const wait of ["20s", "2m"] as const) {
    await sleep(wait);
    const r = await reconcileStep(draftId, marker, false);
    if (r !== "pending") return { draftId, outcome: r };
  }
  const last = await reconcileStep(draftId, marker, true);
  return { draftId, outcome: last };
}

/** Solo reconciliación (borradores marcados needs_reconciliation por el barrido o a pedido). */
export async function gmailReconcileWorkflow(draftId: string, marker: string) {
  "use workflow";
  const r = await reconcileStep(draftId, marker, true);
  return { draftId, outcome: r };
}

async function createDraftStep(draftId: string, marker: string, p: DraftPayload): Promise<"created" | "not_created" | "uncertain" | "skipped"> {
  "use step";
  const db = createAdminClient();
  // ¿Sigue en "creating" con este marcador? (un reintento del paso no duplica)
  const { data: d } = await db.from("pwa_erp_mail_drafts").select("status, reconciliation_marker").eq("id", draftId).maybeSingle();
  if (!d || d.reconciliation_marker !== marker) return "skipped";
  if (d.status === "created") return "created";
  if (d.status !== "creating") return "skipped";

  const res = await createDraft({ to: p.to, cc: p.cc, subject: p.subject, body: p.body, marker });
  if (res.outcome === "created") {
    const { error } = await db.rpc("pwa_erp_confirm_gmail_draft", {
      p_draft_id: draftId, p_marker: marker, p_gmail_draft_id: res.draftId,
      ...(res.messageId ? { p_gmail_message_id: res.messageId } : {}),
      ...(res.threadId ? { p_gmail_thread_id: res.threadId } : {}),
    });
    if (error) throw error; // confirmar es idempotente: el reintento del paso vuelve a confirmar
    return "created";
  }
  const { error } = await db.rpc("pwa_erp_fail_gmail_draft", {
    p_draft_id: draftId, p_marker: marker, p_outcome: res.outcome, p_error: res.error,
  });
  if (error) throw error;
  return res.outcome;
}
// Nunca reintentar la creación a ciegas.
createDraftStep.maxRetries = 0;

async function reconcileStep(draftId: string, marker: string, final: boolean): Promise<"created" | "not_created" | "pending"> {
  "use step";
  const db = createAdminClient();
  const { data: d } = await db.from("pwa_erp_mail_drafts").select("status, reconciliation_marker").eq("id", draftId).maybeSingle();
  if (!d || d.reconciliation_marker !== marker) return "not_created";
  if (d.status === "created") return "created";
  if (d.status !== "needs_reconciliation") return "not_created";
  const found = await findDraftByMarker(marker);
  if (found) {
    const { error } = await db.rpc("pwa_erp_confirm_gmail_draft", {
      p_draft_id: draftId, p_marker: marker, p_gmail_draft_id: found.draftId,
      ...(found.messageId ? { p_gmail_message_id: found.messageId } : {}),
      ...(found.threadId ? { p_gmail_thread_id: found.threadId } : {}),
    });
    if (error) throw error;
    return "created";
  }
  if (!final) return "pending";
  const { error } = await db.rpc("pwa_erp_fail_gmail_draft", {
    p_draft_id: draftId, p_marker: marker, p_outcome: "not_created",
    p_error: "Reconciliación: el marcador no aparece en los borradores de Gmail; se puede volver a crear.",
  });
  if (error) throw error;
  return "not_created";
}
reconcileStep.maxRetries = 3;
