import "server-only";
import { start } from "workflow/api";
import { agentRunWorkflow } from "@/workflows/agent-run";
import { gmailDraftWorkflow, gmailReconcileWorkflow } from "@/workflows/gmail-drafts";
import { createAdminClient } from "@/lib/supabase/admin";
import { env } from "@/lib/env";
import type { UserClient } from "@/lib/supabase/server";

// Despacho al runtime durable (outbox). La ejecución ya quedó registrada
// transaccionalmente por la RPC de dominio; acá solo se encola el workflow.
// Si el despacho falla, la fila queda "pending/failed" y el barrido la retoma:
// crear la fila NO equivale a ejecutar el agente, y nada se pierde en silencio.

export type DispatchResult = { runId: string; dispatched: boolean; error?: string };

export async function dispatchRun(runId: string, db?: UserClient): Promise<DispatchResult> {
  // Con la sesión del docente alcanza para registrar el despacho (RPC valida dueño);
  // el trabajador usa la clave secreta.
  const writer = db ?? (env.hasSupabaseSecretKey() ? createAdminClient() : null);
  if (!env.hasSupabaseSecretKey()) {
    const msg = "Falta SUPABASE_SECRET_KEY: el trabajador de agentes no puede ejecutar. La tarea queda en cola.";
    if (writer) await writer.rpc("pwa_erp_mark_run_dispatch_failed", { p_run_id: runId, p_error: msg });
    return { runId, dispatched: false, error: msg };
  }
  try {
    const run = await start(agentRunWorkflow, [runId]);
    await writer!.rpc("pwa_erp_mark_run_dispatched", { p_run_id: runId, p_runtime_run_id: run.runId });
    return { runId, dispatched: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await writer?.rpc("pwa_erp_mark_run_dispatch_failed", { p_run_id: runId, p_error: msg });
    return { runId, dispatched: false, error: msg };
  }
}

/** Barrido de recuperación: (re)despacha ejecuciones pendientes del escenario. */
export async function sweepScenario(scenarioId: string, db: UserClient | ReturnType<typeof createAdminClient>) {
  const { data, error } = await db.rpc("pwa_erp_runs_needing_dispatch", { p_scenario_id: scenarioId });
  if (error) throw error;
  const results: DispatchResult[] = [];
  for (const r of data ?? []) results.push(await dispatchRun(r.id, db as UserClient));
  // Borradores colgados en "creating" (p. ej. se cayó el despacho): pasan a reconciliación.
  await db.rpc("pwa_erp_flag_stuck_gmail_drafts", { p_scenario_id: scenarioId, p_older_than_seconds: 300 });
  return results;
}

export async function dispatchGmailDraft(draftId: string, marker: string, payload: { to: string[]; cc: string[]; subject: string; body: string }) {
  const run = await start(gmailDraftWorkflow, [draftId, marker, payload]);
  return run.runId;
}

export async function dispatchGmailReconcile(draftId: string, marker: string) {
  const run = await start(gmailReconcileWorkflow, [draftId, marker]);
  return run.runId;
}
