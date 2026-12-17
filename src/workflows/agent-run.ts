import { FatalError, getWorkflowMetadata, sleep } from "workflow";
import type Anthropic from "@anthropic-ai/sdk";
import type { Json } from "@/lib/erp/database.types";
import { createAdminClient } from "@/lib/supabase/admin";
import { env, MissingConfigError } from "@/lib/env";
import { AI_PROVIDER, aiModel, isRetryableAiError, researchTurn, AiRefusalError } from "@/lib/ai/claude";
import { parseTerritory, websiteIn } from "@/lib/ai/evidence";
import {
  claimRun, completeRun, contextOf, event, heartbeat, isLostLease, runStatus, workerId, type RunContext,
} from "@/lib/runtime/worker";
import {
  MAX_EXTRA_ROUNDS, SOURCING_PROMPT_VERSION, SOURCING_SYSTEM, corpusFromTranscript, extractCandidates, needsMore,
  offlineCandidates, researchMessages, supplierKey, verifyCandidates, type RequisitionSnapshot,
} from "@/lib/agents/sourcing";
import { PLANNING_PROMPT_VERSION, prepareNeeds, proposePlanOffline, proposePlanWithAi, type ItemCategories, type PlanningCategory, type PlanningExtra, type PlanningLine } from "@/lib/agents/planning";
import { MAIL_PROMPT_VERSION, draftFollowUp, draftRfqEmails, type FollowUpLine } from "@/lib/agents/mail";
import { COMPARISON_PROMPT_VERSION, commentOffline, commentWithAi, type ComparisonRow } from "@/lib/agents/comparison";
import type { AgentName, SourcingResultsPayload } from "@/lib/erp/contracts";

// =============================================================================
// Workflow durable de una ejecución de agente (Workflow SDK).
// - Recibe el run_id ya registrado transaccionalmente (outbox en agent_runs).
// - El claim por id garantiza un solo trabajador aunque se despache dos veces.
// - Cada paso renueva el lease; si la ejecución fue cancelada, reasignada o el
//   escenario se reinició, el paso se detiene sin efectos.
// - Publicar resultados vuelve a verificar el snapshot: una respuesta tardía de
//   una versión vieja queda "superseded" y nunca reemplaza lo vigente.
// =============================================================================

type ResearchTurn = { messages: Anthropic.MessageParam[]; containerId: string | null; done: boolean };
/** Proveedores acumulados entre vueltas; "more" indica qué falta (null = alcanza). */
type Found = { payload: SourcingResultsPayload; known: Array<{ key: string; name: string }>; more: { missingLines: number[] } | null };
type StepResult<T = undefined> = { ok: true; data: T } | { ok: false; stop: true; reason: string };
const LEASE_SECONDS = 600;

export async function agentRunWorkflow(runId: string) {
  "use workflow";
  const worker = workerId(getWorkflowMetadata().workflowRunId);

  let claim = await claimStep(runId, worker);
  for (let i = 0; !claim.claimed && claim.retryLater && i < 20; i++) {
    await sleep("30s"); // límite de concurrencia/hora: esperar sin consumir cómputo
    claim = await claimStep(runId, worker);
  }
  if (!claim.claimed) return { runId, outcome: claim.reason };

  try {
    switch (claim.agent) {
      case "sourcing": {
        if (claim.offline) {
          await sourcingOfflineStep(runId, worker);
          break;
        }
        // Vuelta 0 + vueltas extra mientras haya pocos proveedores o renglones sin ninguno.
        // Una vuelta extra que falla no hace perder lo ya encontrado.
        let found: Found = { payload: { candidates: [] }, known: [], more: null };
        for (let round = 0; round <= MAX_EXTRA_ROUNDS; round++) {
          let transcript: Anthropic.MessageParam[] = [];
          let containerId: string | null = null;
          for (let turn = 0; turn < 4; turn++) {
            const t: StepResult<ResearchTurn> = await sourcingResearchTurnStep(runId, worker, transcript, containerId, turn, round, found);
            if (!t.ok) return { runId, outcome: t.reason };
            transcript = t.data.messages;
            containerId = t.data.containerId;
            if (t.data.done) break;
          }
          const ex: StepResult<Found> = await sourcingExtractStep(runId, worker, transcript, round, found);
          if (!ex.ok) return { runId, outcome: ex.reason };
          found = ex.data;
          if (!found.more) break;
        }
        await sourcingPublishStep(runId, worker, found.payload as unknown as Record<string, unknown>);
        break;
      }
      case "purchase_planning":
        await planningStep(runId, worker, claim.offline);
        break;
      case "rfq_drafting":
        await rfqDraftingStep(runId, worker, claim.offline);
        break;
      case "delivery_follow_up":
        await followUpStep(runId, worker, claim.offline);
        break;
      case "comparison": {
        const built = await comparisonBuildStep(runId, worker);
        if (built.ok && built.data.comparisonId) await comparisonCommentStep(runId, worker, built.data.comparisonId, claim.offline);
        break;
      }
    }
  } catch (err) {
    // Se agotaron los reintentos de un paso: se registra como fallo reintentable.
    await failRunStep(runId, worker, "step_failed", err instanceof Error ? err.message : String(err), true);
    return { runId, outcome: "failed" };
  }
  return { runId, outcome: "done" };
}

// -----------------------------------------------------------------------------
// Pasos
// -----------------------------------------------------------------------------
async function claimStep(runId: string, worker: string) {
  "use step";
  const c = await claimRun(runId, worker, LEASE_SECONDS);
  if (!c.claimed) return { claimed: false as const, reason: c.reason, retryLater: c.retryLater };
  const offline = env.aiMode() === "offline";
  await event(runId, worker, "step_started", "start",
    `${c.resumed ? "Reanudada" : "Iniciada"} (${offline ? "modo demo offline: sin IA ni búsqueda real" : `modo real, modelo ${aiModel()}`})`,
    { mode: offline ? "offline" : "real", runtime: "workflow-sdk" });
  return { claimed: true as const, agent: c.run.agent as AgentName, offline, reason: "claimed", retryLater: false };
}

/** Renueva lease y devuelve el contexto; null si la ejecución ya no es de este trabajador. */
async function begin(runId: string, worker: string): Promise<RunContext | null> {
  try {
    const run = await heartbeat(runId, worker, LEASE_SECONDS);
    return contextOf(run, worker);
  } catch (err) {
    if (isLostLease(err)) return null;
    throw err;
  }
}

/** Traduce un error a fallo explicado (sin reintento) o lo relanza (reintento acotado del paso). */
async function handle(runId: string, worker: string, step: string, err: unknown): Promise<never> {
  if (isLostLease(err)) throw new FatalError(`La ejecución fue cancelada, reasignada o reiniciada (${step}).`);
  const definitive =
    err instanceof MissingConfigError || err instanceof AiRefusalError || !isRetryableAiError(err) && !isTransientDb(err);
  const message = errorText(err);
  if (definitive) {
    await completeRun({
      runId, worker, status: "failed", retryable: false, provider: AI_PROVIDER, model: aiModel(),
      errorCode: err instanceof MissingConfigError ? "missing_config" : err instanceof AiRefusalError ? "ai_refusal" : `${step}_error`,
      errorMessage: message,
    }).catch(() => undefined);
    throw new FatalError(message);
  }
  await event(runId, worker, "warning", step, `Error transitorio, se reintenta: ${message.slice(0, 300)}`).catch(() => undefined);
  throw err;
}

/** Texto legible de un error (los de Supabase/PostgREST son objetos planos, no Error). */
function errorText(err: unknown): string {
  if (/credit balance is too low/i.test(String((err as { message?: unknown } | null)?.message ?? ""))) {
    return "La cuenta de Anthropic no tiene saldo: cargá crédito en console.anthropic.com → Billing y tocá «Reintentar».";
  }
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object") {
    const e = err as { message?: unknown; details?: unknown; code?: unknown };
    if (typeof e.message === "string") return [e.message, e.details, e.code ? `(${e.code})` : null].filter(Boolean).join(" ");
    try { return JSON.stringify(err).slice(0, 500); } catch { /* sigue */ }
  }
  return String(err);
}

function isTransientDb(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return !e?.code && /fetch failed|ECONNRESET|ETIMEDOUT|network/i.test(e?.message ?? "");
}

async function failRunStep(runId: string, worker: string, code: string, message: string, retryable: boolean) {
  "use step";
  const st = await runStatus(runId).catch(() => null);
  if (!st?.exists || st.status !== "running") return;
  await completeRun({ runId, worker, status: "failed", errorCode: code, errorMessage: message, retryable }).catch(() => undefined);
}

// ---------------------------------- Agente 1 ---------------------------------
async function sourcingSettings(scenarioId: string) {
  const db = createAdminClient();
  const { data: s } = await db.from("pwa_erp_settings").select("*").maybeSingle();
  void scenarioId;
  return {
    territory: parseTerritory(s?.territory),
    maxCandidates: s?.sourcing_max_candidates ?? 10,
    maxSearches: s?.sourcing_max_searches ?? 15,
    maxFetches: s?.sourcing_max_fetches ?? 25,
  };
}

async function sourcingResearchTurnStep(
  runId: string, worker: string, transcript: Anthropic.MessageParam[], containerId: string | null, turn: number,
  round: number, found: Found,
): Promise<StepResult<ResearchTurn>> {
  "use step";
  const ctx = await begin(runId, worker);
  if (!ctx) return { ok: false, stop: true, reason: "lease_lost" };
  try {
    const cfg = await sourcingSettings(ctx.scenarioId);
    const snap = ctx.snapshot as unknown as RequisitionSnapshot;
    const messages = transcript.length ? transcript : researchMessages(snap, cfg.territory, cfg.maxCandidates,
      round > 0 ? { known: found.known.map((k) => k.name), missingLines: found.more?.missingLines ?? [] } : undefined);
    if (turn === 0) {
      await event(runId, worker, "step_started", "research",
        round > 0
          ? `Sigue buscando (vuelta ${round + 1}): hay ${found.payload.candidates.length} proveedores${found.more?.missingLines.length ? `; faltan para el renglón ${found.more.missingLines.join(", ")}` : ""}. Se amplían los términos`
          : `Búsqueda web de hasta ${cfg.maxCandidates} proveedores (máx. ${cfg.maxSearches} búsquedas y ${cfg.maxFetches} lecturas)`,
        { prompt_version: SOURCING_PROMPT_VERSION });
    }
    const t0 = Date.now();
    const res = await researchTurn({
      system: SOURCING_SYSTEM, messages, containerId,
      limits: { maxSearches: cfg.maxSearches, maxFetches: cfg.maxFetches, timeoutMs: 240_000 },
    });
    const next: Anthropic.MessageParam[] = [...messages, { role: "assistant", content: res.content }];
    const { corpus } = corpusFromTranscript(next);
    await event(runId, worker, "tool_call", "research",
      `Turno ${turn + 1}: ${res.usage.searches} búsquedas; ${corpus.fetched.length} páginas leídas en total`,
      { fetched: corpus.fetched.map((p) => ({ url: p.url, retrieved_at: p.retrievedAt })).slice(0, 40), input_tokens: res.usage.input, output_tokens: res.usage.output },
      Date.now() - t0).catch(() => undefined); // la bitácora nunca debe hacer perder la investigación
    return { ok: true, data: { messages: next, containerId: res.containerId, done: res.stopReason !== "pause_turn" } };
  } catch (err) {
    if (round > 0 && !isLostLease(err)) {
      await event(runId, worker, "warning", "research", `No se pudo completar la vuelta ${round + 1}: ${errorText(err).slice(0, 200)}`).catch(() => undefined);
      return { ok: true, data: { messages: transcript, containerId, done: true } };
    }
    return handle(runId, worker, "research", err);
  }
}
sourcingResearchTurnStep.maxRetries = 1;

async function sourcingExtractStep(
  runId: string, worker: string, transcript: Anthropic.MessageParam[], round: number, found: Found,
): Promise<StepResult<Found>> {
  "use step";
  const ctx = await begin(runId, worker);
  if (!ctx) return { ok: false as const, stop: true as const, reason: "lease_lost" };
  if (round > 0 && !transcript.length) return { ok: true, data: { ...found, more: null } }; // la vuelta extra falló
  try {
    const cfg = await sourcingSettings(ctx.scenarioId);
    const snap = ctx.snapshot as unknown as RequisitionSnapshot;
    const { corpus, notes } = corpusFromTranscript(transcript);
    if (corpus.fetched.length === 0) {
      await event(runId, worker, "warning", "extract", "No se leyó ninguna página: no hay evidencia para recomendar proveedores").catch(() => undefined);
    }
    await event(runId, worker, "step_started", "extract",
      `Analizando ${corpus.fetched.length} páginas y verificando los datos de cada proveedor (puede tardar un minuto)`).catch(() => undefined);
    const t0 = Date.now();
    const ex = await extractCandidates(snap, corpus, notes, cfg.maxCandidates);
    const db = createAdminClient();
    const { data: existing } = await db.from("pwa_erp_suppliers").select("id, name, website")
      .eq("scenario_id", ctx.scenarioId).eq("origin", "verified_real");
    const byDomain = new Map((existing ?? []).map((s) => [supplierKey(s.website, s.name), s.id]));
    const { payload, stats } = verifyCandidates({
      snap, candidates: ex.candidates, corpus, territory: cfg.territory, existingByDomain: byDomain,
      maxCandidates: cfg.maxCandidates, exclude: new Set(found.known.map((k) => k.key)),
    });
    await event(runId, worker, "step_finished", "verify",
      `${stats.kept} candidatos (${stats.zoneVerified} con ubicación verificada, ${stats.contactsVerified} con contacto verificado; ${stats.downgraded} afirmaciones técnicas sin evidencia quedaron pendientes)`,
      { ...stats }, Date.now() - t0);
    if (stats.noWebsite + stats.duplicates > 0) {
      await event(runId, worker, "note", "verify",
        `${stats.noWebsite} sin web publicada (se muestran igual); ${stats.duplicates} repetidos, unificados`).catch(() => undefined);
    }
    const merged: SourcingResultsPayload = { candidates: [...found.payload.candidates, ...payload.candidates] };
    const known = [...found.known, ...ex.candidates.map((c) => ({ key: supplierKey(websiteIn(c.website), c.company_name), name: c.company_name }))];
    return { ok: true, data: { payload: merged, known, more: needsMore(snap, merged) } };
  } catch (err) {
    if (round > 0 && !isLostLease(err)) {
      await event(runId, worker, "warning", "extract", `No se pudo analizar la vuelta ${round + 1}: ${errorText(err).slice(0, 200)}`).catch(() => undefined);
      return { ok: true, data: { ...found, more: null } };
    }
    return handle(runId, worker, "extract", err);
  }
}
sourcingExtractStep.maxRetries = 1;

async function sourcingPublishStep(runId: string, worker: string, payload: Record<string, unknown>) {
  "use step";
  const ctx = await begin(runId, worker);
  if (!ctx) return;
  try {
    const db = createAdminClient();
    const { data, error } = await db.rpc("pwa_erp_publish_sourcing_results", { p_run_id: runId, p_worker: worker, p_results: payload as Json });
    if (error) throw error;
    await completeOk(runId, worker, data as { status: string });
  } catch (err) {
    return handle(runId, worker, "publish", err);
  }
}

async function sourcingOfflineStep(runId: string, worker: string) {
  "use step";
  const ctx = await begin(runId, worker);
  if (!ctx) return;
  try {
    const db = createAdminClient();
    const { data: fict } = await db.from("pwa_erp_suppliers").select("id, name")
      .eq("scenario_id", ctx.scenarioId).eq("origin", "fictional_demo").eq("status", "active").order("code");
    const payload = offlineCandidates(ctx.snapshot as unknown as RequisitionSnapshot, fict ?? []);
    await event(runId, worker, "note", "offline", "Modo demo offline: se proponen proveedores FICTICIOS rotulados; no hubo búsqueda web");
    const { data, error } = await db.rpc("pwa_erp_publish_sourcing_results", { p_run_id: runId, p_worker: worker, p_results: payload as unknown as Json });
    if (error) throw error;
    await completeOk(runId, worker, data as { status: string }, "offline");
  } catch (err) {
    return handle(runId, worker, "offline", err);
  }
}

/** Tras publicar (la RPC deja waiting_review o superseded), registra proveedor/modelo. */
async function completeOk(runId: string, worker: string, res: { status: string }, mode: "real" | "offline" = "real") {
  if (res.status === "superseded") return; // los datos cambiaron: no se publicó como vigente
  await event(runId, worker, "step_finished", "publish", "Resultados publicados para revisión",
    { provider: mode === "offline" ? "offline-fixture" : AI_PROVIDER, model: mode === "offline" ? null : aiModel() });
}

// ---------------------------------- Agente 3 ---------------------------------
async function planningStep(runId: string, worker: string, offline: boolean) {
  "use step";
  const ctx = await begin(runId, worker);
  if (!ctx) return;
  try {
    const db = createAdminClient();
    const lines = ((ctx.snapshot.lines ?? []) as PlanningLine[]);
    const reqIds = [...new Set(lines.map((l) => l.requisition_id))];
    const { data: reqs } = await db.from("pwa_erp_requisitions")
      .select("id, destination, priority, requester:pwa_erp_requesters(full_name), area:pwa_erp_areas(name)")
      .in("id", reqIds.length ? reqIds : ["00000000-0000-0000-0000-000000000000"]);
    const extra: PlanningExtra = {};
    for (const r of reqs ?? []) {
      const req = r as unknown as { id: string; destination: string | null; priority: string; requester: { full_name: string } | null; area: { name: string } | null };
      extra[req.id] = { destination: req.destination, priority: req.priority, requester: req.requester?.full_name ?? "", area: req.area?.name ?? "" };
    }
    const itemIds = [...new Set(lines.map((l) => l.catalog_item_id).filter((x): x is string => !!x))];
    const [{ data: cats }, { data: items }] = await Promise.all([
      db.from("pwa_erp_categories").select("id, code, name, kind").eq("scenario_id", ctx.scenarioId).order("code"),
      db.from("pwa_erp_catalog_items").select("id, category_id").in("id", itemIds.length ? itemIds : ["00000000-0000-0000-0000-000000000000"]),
    ]);
    const categories: PlanningCategory[] = cats ?? [];
    const itemCats: ItemCategories = Object.fromEntries((items ?? []).map((i) => [i.id, i.category_id]));
    const needs = prepareNeeds(lines, extra, itemCats, categories);
    await event(runId, worker, "step_finished", "needs",
      `${needs.length} necesidades disponibles (${needs.filter((n) => n.category).length} con rubro de catálogo)`, { prompt_version: PLANNING_PROMPT_VERSION });
    const t0 = Date.now();
    const result = offline ? proposePlanOffline(needs, categories) : await proposePlanWithAi(needs, categories);
    await event(runId, worker, "step_finished", "propose",
      `${result.stats.groups} agrupaciones por rubro propuestas (${result.stats.discarded} descartadas por las reglas: mínimo 2 necesidades, ventana de fechas, sin mezclar bienes y servicios)`, { ...result.stats }, Date.now() - t0);
    const { data, error } = await db.rpc("pwa_erp_publish_purchase_plan", { p_run_id: runId, p_worker: worker, p_plan: result.payload as unknown as Json });
    if (error) throw error;
    await completeOk(runId, worker, data as { status: string }, offline ? "offline" : "real");
  } catch (err) {
    return handle(runId, worker, "planning", err);
  }
}
planningStep.maxRetries = 1;

// ---------------------------------- Agente 2 ---------------------------------
async function rfqDraftingStep(runId: string, worker: string, offline: boolean) {
  "use step";
  const ctx = await begin(runId, worker);
  if (!ctx) return;
  try {
    const snap = ctx.snapshot as unknown as Parameters<typeof draftRfqEmails>[0];
    // Los proveedores que ya tienen su borrador en Gmail (o en curso) no se vuelven a redactar:
    // así, sumar un proveedor o cargar un email no duplica los borradores existentes.
    const db = createAdminClient();
    const { data: live } = await db.from("pwa_erp_mail_drafts").select("supplier_id")
      .eq("rfq_id", ctx.entityId!).eq("kind", "rfq").in("status", ["creating", "created", "needs_reconciliation"]);
    const inGmail = new Set((live ?? []).map((d) => d.supplier_id));
    const pending = { ...snap, invitations: snap.invitations.filter((i) => !inGmail.has(i.supplier_id)) };
    for (const i of snap.invitations.filter((x) => inGmail.has(x.supplier_id))) {
      await event(runId, worker, "note", "draft", `${i.supplier_name}: ya tiene su borrador en Gmail, no se vuelve a redactar`).catch(() => undefined);
    }
    const res = await draftRfqEmails(pending, !offline);
    for (const s of res.skipped) await event(runId, worker, "warning", "draft", `${s.supplier}: ${s.reason}`).catch(() => undefined);
    await event(runId, worker, "step_finished", "draft",
      `${res.drafts.length} correos preparados${res.aiUsed ? " (apertura/cierre redactados con IA)" : " (plantilla sin IA)"}`,
      { prompt_version: MAIL_PROMPT_VERSION, skipped: res.skipped });
    const { data, error } = await db.rpc("pwa_erp_publish_mail_drafts", { p_run_id: runId, p_worker: worker, p_drafts: res.drafts as unknown as Json });
    if (error) throw error;
    await completeOk(runId, worker, data as { status: string }, offline ? "offline" : "real");
  } catch (err) {
    return handle(runId, worker, "rfq_drafting", err);
  }
}
rfqDraftingStep.maxRetries = 1;

// ---------------------------------- Agente 4 ---------------------------------
async function followUpStep(runId: string, worker: string, offline: boolean) {
  "use step";
  const ctx = await begin(runId, worker);
  if (!ctx) return;
  try {
    const db = createAdminClient();
    const supplierId = ctx.entityId!;
    const [{ data: sup }, { data: contacts }] = await Promise.all([
      db.from("pwa_erp_suppliers").select("name, origin").eq("id", supplierId).single(),
      db.from("pwa_erp_supplier_contacts").select("email, is_primary").eq("supplier_id", supplierId).eq("active", true)
        .order("is_primary", { ascending: false }).order("created_at").limit(1),
    ]);
    const contact = contacts?.[0]?.email;
    if (!contact) {
      await completeRun({ runId, worker, status: "failed", retryable: false, errorCode: "missing_contact",
        errorMessage: `${sup?.name ?? "El proveedor"} no tiene un contacto válido. Cargalo y volvé a generar el reclamo.` });
      return;
    }
    const snap = ctx.snapshot as { business_date: string; lines: FollowUpLine[] };
    const res = await draftFollowUp({
      supplierId, supplierName: sup?.name ?? "proveedor", contactEmail: contact, businessDate: snap.business_date, lines: snap.lines, useAi: !offline,
    });
    await event(runId, worker, "step_finished", "draft",
      `Reclamo preparado para ${snap.lines.length} renglón(es)${res.aiUsed ? " (apertura/cierre con IA)" : " (plantilla sin IA)"}`, { prompt_version: MAIL_PROMPT_VERSION });
    // La RPC revalida saldos justo antes de publicar: si hubo una recepción, queda superseded.
    const { data, error } = await db.rpc("pwa_erp_publish_mail_drafts", { p_run_id: runId, p_worker: worker, p_drafts: [res.draft] as unknown as Json });
    if (error) throw error;
    await completeOk(runId, worker, data as { status: string }, offline ? "offline" : "real");
  } catch (err) {
    return handle(runId, worker, "follow_up", err);
  }
}
followUpStep.maxRetries = 1;

// ---------------------------------- Agente 5 ---------------------------------
async function comparisonBuildStep(runId: string, worker: string): Promise<StepResult<{ comparisonId: string | null }>> {
  "use step";
  const ctx = await begin(runId, worker);
  if (!ctx) return { ok: false, stop: true, reason: "lease_lost" };
  try {
    const db = createAdminClient();
    const { data, error } = await db.rpc("pwa_erp_build_comparison", { p_run_id: runId, p_worker: worker });
    if (error) throw error;
    const r = data as { status: string; comparison_id?: string };
    return { ok: true, data: { comparisonId: r.status === "computed" ? r.comparison_id ?? null : null } };
  } catch (err) {
    return handle(runId, worker, "compute", err);
  }
}

async function comparisonCommentStep(runId: string, worker: string, comparisonId: string, offline: boolean) {
  "use step";
  const ctx = await begin(runId, worker);
  if (!ctx) return;
  const db = createAdminClient();
  try {
    const { data: rows } = await db.from("pwa_erp_comparison_lines")
      .select("outcome, reasons, comparable_total, coverage_pct, amount_sources, rfq_line:pwa_erp_rfq_lines(line_no, description), supplier:pwa_erp_suppliers(name)")
      .eq("comparison_id", comparisonId);
    const view: ComparisonRow[] = (rows ?? []).map((r) => {
      const x = r as unknown as { outcome: string; reasons: string[] | null; comparable_total: number | null; coverage_pct: number | null;
        amount_sources: { original_price?: string } | null; rfq_line: { line_no: number; description: string } | null; supplier: { name: string } | null };
      return {
        line_no: x.rfq_line?.line_no ?? 0, description: x.rfq_line?.description ?? "", supplier: x.supplier?.name ?? "",
        outcome: x.outcome, reasons: x.reasons ?? [], comparable_total: x.comparable_total == null ? null : String(x.comparable_total),
        coverage_pct: x.coverage_pct == null ? null : String(x.coverage_pct), original_price: x.amount_sources?.original_price ?? null,
      };
    }).sort((a, b) => a.line_no - b.line_no || a.supplier.localeCompare(b.supplier));
    let text: string;
    if (offline) {
      text = commentOffline(view);
    } else {
      try {
        text = (await commentWithAi(view)).text;
      } catch (err) {
        if (err instanceof MissingConfigError) {
          // La matriz numérica es válida sin IA; se informa explícitamente.
          text = `${commentOffline(view)}\n(IA no configurada: falta ANTHROPIC_API_KEY)`;
        } else throw err;
      }
    }
    const { error } = await db.rpc("pwa_erp_set_comparison_comment", { p_comparison_id: comparisonId, p_run_id: runId, p_worker: worker, p_comment: text });
    if (error) throw error;
    await event(runId, worker, "step_finished", "comment", "Comentario agregado (máx. 5 puntos)", { prompt_version: COMPARISON_PROMPT_VERSION });
    await completeRun({ runId, worker, status: "succeeded", resultRefs: { comparison_id: comparisonId },
      provider: offline ? "offline" : AI_PROVIDER, model: offline ? undefined : aiModel() });
  } catch (err) {
    return handle(runId, worker, "comment", err);
  }
}
comparisonCommentStep.maxRetries = 2;
