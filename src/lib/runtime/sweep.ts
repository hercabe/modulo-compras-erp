import "server-only";
import { dispatchRun, sweepScenario, type DispatchResult } from "./dispatch";
import type { UserClient } from "@/lib/supabase/server";

export type SweepSummary = { comparisonsCreated: number; comparisonsExisting: number; redispatched: number; dispatchErrors: string[] };

/**
 * Operación idempotente "revisar vencidos": crea (si faltan) las tareas de
 * comparativa de RFQ vencidos y (re)despacha ejecuciones pendientes o colgadas.
 * Dos llamadas simultáneas no duplican: la base deduplica por clave y el
 * runtime toma cada ejecución con un único trabajador.
 */
export async function sweepDue(db: UserClient, scenarioId: string): Promise<SweepSummary> {
  const { data, error } = await db.rpc("pwa_erp_ensure_due_comparisons", { p_scenario_id: scenarioId });
  if (error) throw error;
  const rows = data ?? [];
  const results: DispatchResult[] = [];
  for (const r of rows) if (r.created && r.run_id) results.push(await dispatchRun(r.run_id, db));
  results.push(...(await sweepScenario(scenarioId, db)));
  return {
    comparisonsCreated: rows.filter((r) => r.created).length,
    comparisonsExisting: rows.filter((r) => !r.created).length,
    redispatched: results.filter((r) => r.dispatched).length,
    dispatchErrors: [...new Set(results.filter((r) => !r.dispatched && r.error).map((r) => r.error!))],
  };
}
