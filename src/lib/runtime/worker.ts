import "server-only";
import type { Json } from "@/lib/erp/database.types";
import type { AgentName, AgentRun } from "@/lib/erp/contracts";
import { createAdminClient } from "@/lib/supabase/admin";

// Operaciones del trabajador servidor sobre agent_runs. Todas pasan por RPC
// que validan lease, escenario del docente y vigencia del snapshot.

export type ClaimOutcome =
  | { claimed: true; run: AgentRun; resumed: boolean }
  | { claimed: false; reason: string; retryLater: boolean };

const RETRY_LATER = new Set(["busy", "concurrency_limit", "hourly_limit"]);

export async function claimRun(runId: string, worker: string, leaseSeconds?: number): Promise<ClaimOutcome> {
  const db = createAdminClient();
  const { data, error } = await db.rpc("pwa_erp_claim_agent_run_by_id", {
    p_run_id: runId,
    p_worker: worker,
    ...(leaseSeconds ? { p_lease_seconds: leaseSeconds } : {}),
  });
  if (error) throw error;
  const r = data as { claimed: boolean; reason: string; run?: AgentRun };
  if (r.claimed && r.run) return { claimed: true, run: r.run, resumed: r.reason === "resumed" };
  return { claimed: false, reason: r.reason, retryLater: RETRY_LATER.has(r.reason) };
}

/** Extiende el lease; falla (40001) si la ejecución fue cancelada, reasignada o venció. */
export async function heartbeat(runId: string, worker: string, leaseSeconds?: number): Promise<AgentRun> {
  const db = createAdminClient();
  const { data, error } = await db.rpc("pwa_erp_heartbeat_agent_run", {
    p_run_id: runId,
    p_worker: worker,
    ...(leaseSeconds ? { p_lease_seconds: leaseSeconds } : {}),
  });
  if (error) throw error;
  return data as AgentRun;
}

export async function runStatus(runId: string): Promise<{ exists: boolean; status?: string; stale?: boolean | null }> {
  const db = createAdminClient();
  const { data, error } = await db.rpc("pwa_erp_run_status", { p_run_id: runId });
  if (error) throw error;
  return data as { exists: boolean; status?: string; stale?: boolean | null };
}

/** Evento visible en el detalle de la ejecución: pasos y decisiones breves, nunca razonamiento privado. */
export async function event(
  runId: string,
  worker: string,
  type: "step_started" | "step_finished" | "note" | "tool_call" | "warning",
  step: string,
  message?: string,
  data?: Record<string, unknown>,
  durationMs?: number,
): Promise<void> {
  const db = createAdminClient();
  const { error } = await db.rpc("pwa_erp_add_run_event", {
    p_run_id: runId,
    p_worker: worker,
    p_event_type: type,
    p_step: step.slice(0, 80),
    ...(message ? { p_message: message.slice(0, 2000) } : {}),
    ...(data ? { p_data: data as Json } : {}),
    ...(durationMs != null ? { p_duration_ms: Math.round(durationMs) } : {}),
  });
  if (error) throw error;
}

export async function completeRun(args: {
  runId: string;
  worker: string;
  status: "succeeded" | "waiting_review" | "failed";
  resultRefs?: Record<string, unknown>;
  provider?: string;
  model?: string;
  errorCode?: string;
  errorMessage?: string;
  retryable?: boolean;
}): Promise<AgentRun> {
  const db = createAdminClient();
  const { data, error } = await db.rpc("pwa_erp_complete_agent_run", {
    p_run_id: args.runId,
    p_worker: args.worker,
    p_status: args.status,
    ...(args.resultRefs ? { p_result_refs: args.resultRefs as Json } : {}),
    ...(args.provider ? { p_provider: args.provider } : {}),
    ...(args.model ? { p_model: args.model } : {}),
    ...(args.errorCode ? { p_error_code: args.errorCode } : {}),
    ...(args.errorMessage ? { p_error_message: args.errorMessage.slice(0, 1000) } : {}),
    ...(args.retryable != null ? { p_retryable: args.retryable } : {}),
  });
  if (error) throw error;
  return data as AgentRun;
}

/** Errores de "la ejecución ya no es tuya / no está en curso": se detiene sin reintentar. */
export function isLostLease(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e?.code === "40001" || e?.code === "P0002" || /inexistente|no está en curso|lease/i.test(e?.message ?? "");
}

export function workerId(runtimeRunId: string): string {
  return `wf:${runtimeRunId.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 70)}`;
}

export type RunContext = {
  runId: string;
  worker: string;
  agent: AgentName;
  scenarioId: string;
  entityId: string | null;
  snapshot: Record<string, unknown>;
  businessNow: string;
};

export function contextOf(run: AgentRun, worker: string): RunContext {
  return {
    runId: run.id,
    worker,
    agent: run.agent as AgentName,
    scenarioId: run.scenario_id,
    entityId: run.entity_id,
    snapshot: (run.input_snapshot ?? {}) as Record<string, unknown>,
    businessNow: run.business_now,
  };
}
