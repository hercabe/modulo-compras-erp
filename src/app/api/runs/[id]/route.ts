import { requireOwnerApi } from "@/lib/auth";
import { dispatchRun } from "@/lib/runtime/dispatch";
import { describeDbError } from "@/lib/erp/errors";
import { sameOrigin } from "@/lib/http";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Estado de una ejecución para el polling de la UI (sesión del docente, RLS). Sin efectos. */
export async function GET(_req: Request, ctx: RouteContext<"/api/runs/[id]">) {
  const owner = await requireOwnerApi();
  if (owner instanceof Response) return owner;
  const { id } = await ctx.params;
  if (!UUID.test(id)) return Response.json({ error: "Id inválido" }, { status: 400 });
  const { data: run } = await owner.db
    .from("pwa_erp_agent_runs")
    .select("id, agent, status, attempts, max_attempts, error_code, error_message, dispatch_status, dispatch_error, queued_at, started_at, finished_at, provider, model, result_refs")
    .eq("id", id)
    .maybeSingle();
  if (!run) return Response.json({ error: "No encontrada" }, { status: 404 });
  const { data: events } = await owner.db
    .from("pwa_erp_agent_run_events")
    .select("id, event_type, step, message, duration_ms, occurred_at")
    .eq("run_id", id)
    .order("id", { ascending: false })
    .limit(30);
  return Response.json({ ...run, events: (events ?? []).reverse() }, { headers: { "cache-control": "no-store" } });
}

/** Comandos explícitos del docente: reintentar el despacho, reintentar o cancelar. */
export async function POST(req: Request, ctx: RouteContext<"/api/runs/[id]">) {
  if (!sameOrigin(req)) return Response.json({ error: "Origen no permitido" }, { status: 403 });
  const owner = await requireOwnerApi();
  if (owner instanceof Response) return owner;
  const { id } = await ctx.params;
  if (!UUID.test(id)) return Response.json({ error: "Id inválido" }, { status: 400 });
  const body = (await req.json().catch(() => ({}))) as { cmd?: string };
  try {
    if (body.cmd === "cancel") {
      const { error } = await owner.db.rpc("pwa_erp_cancel_agent_run", { p_run_id: id, p_reason: "Cancelada por el docente" });
      if (error) throw error;
      return Response.json({ ok: true });
    }
    if (body.cmd === "retry") {
      const { error } = await owner.db.rpc("pwa_erp_retry_agent_run", { p_run_id: id });
      if (error) throw error;
      const d = await dispatchRun(id, owner.db);
      return Response.json({ ok: true, dispatched: d.dispatched, error: d.error });
    }
    if (body.cmd === "dispatch") {
      const d = await dispatchRun(id, owner.db);
      return d.dispatched ? Response.json({ ok: true }) : Response.json({ error: d.error }, { status: 503 });
    }
    return Response.json({ error: "Comando inválido" }, { status: 400 });
  } catch (err) {
    return Response.json({ error: describeDbError(err).message }, { status: 409 });
  }
}
