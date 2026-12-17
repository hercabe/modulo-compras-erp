"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { btnClass } from "./ui";

type RunEvent = { id: number; event_type: string; step: string | null; message: string | null; duration_ms: number | null; occurred_at: string };
type RunView = {
  id: string; agent: string; status: string; attempts: number; max_attempts: number;
  error_code: string | null; error_message: string | null; dispatch_status: string; dispatch_error: string | null;
  queued_at: string; started_at: string | null; finished_at: string | null; provider: string | null; model: string | null;
  events: RunEvent[];
};

const TERMINAL = new Set(["waiting_review", "succeeded", "failed", "cancelled", "superseded"]);
const STATUS: Record<string, string> = {
  queued: "En cola", running: "Ejecutando", waiting_review: "Listo para revisar", succeeded: "Completada",
  failed: "Falló", cancelled: "Cancelada", superseded: "Reemplazada por una versión más nueva",
  needs_reconciliation: "Requiere conciliación",
};
const AGENT: Record<string, string> = {
  sourcing: "Búsqueda de proveedores", purchase_planning: "Planificación", rfq_drafting: "Redacción de RFQ",
  comparison: "Comparativa", delivery_follow_up: "Reclamo de entregas",
};

function hhmm(iso: string) {
  return new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(iso));
}

/**
 * Progreso de una ejecución. Consulta /api/runs/[id] (sesión del docente) cada
 * pocos segundos, se pausa con la pestaña oculta y se detiene en estado final.
 * El trabajo NO depende de esta pestaña: corre en el runtime durable.
 */
export function RunProgress({ runId, initial }: { runId: string; initial?: RunView }) {
  const [run, setRun] = useState<RunView | null>(initial ?? null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const router = useRouter();
  const wasTerminal = useRef(initial ? TERMINAL.has(initial.status) : false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const ctrl = new AbortController();

    async function tick() {
      timer = null;
      if (stopped) return;
      if (document.hidden) return; // se reanuda en visibilitychange
      try {
        const res = await fetch(`/api/runs/${runId}`, { cache: "no-store", signal: ctrl.signal });
        if (!res.ok) throw new Error(res.status === 401 ? "Sesión vencida" : `Error ${res.status}`);
        const data = (await res.json()) as RunView;
        setRun(data);
        setErr(null);
        if (TERMINAL.has(data.status)) {
          if (!wasTerminal.current) router.refresh();
          wasTerminal.current = true;
          return;
        }
      } catch (e) {
        if ((e as Error).name === "AbortError") return;
        setErr((e as Error).message);
      }
      if (!stopped) timer = setTimeout(tick, 2500);
    }
    function onVis() {
      if (!document.hidden && !timer && !wasTerminal.current) void tick();
    }
    document.addEventListener("visibilitychange", onVis);
    void tick();
    return () => {
      stopped = true;
      ctrl.abort();
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [runId, router]);

  async function command(cmd: "dispatch" | "retry" | "cancel") {
    setBusy(true);
    try {
      const res = await fetch(`/api/runs/${runId}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cmd }) });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) setErr(data.error ?? `Error ${res.status}`);
      else {
        wasTerminal.current = false;
        setErr(null);
        router.refresh();
        const r = await fetch(`/api/runs/${runId}`, { cache: "no-store" });
        if (r.ok) setRun((await r.json()) as RunView);
      }
    } finally {
      setBusy(false);
    }
  }

  if (!run) return <p className="text-xs text-slate-500">Consultando ejecución…{err ? ` (${err})` : ""}</p>;
  const steps = run.events.filter((e) => e.event_type !== "heartbeat").slice(-8);
  const failedDispatch = run.status === "queued" && (run.dispatch_status === "failed" || run.dispatch_status === "pending");

  return (
    <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs" aria-live="polite">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-slate-800">
          {AGENT[run.agent] ?? run.agent} · <span className={run.status === "failed" ? "text-rose-700" : ""}>{STATUS[run.status] ?? run.status}</span>
          {!TERMINAL.has(run.status) ? <span className="ml-1 inline-block animate-pulse">●</span> : null}
        </p>
        <span className="text-slate-500">Intento {run.attempts}/{run.max_attempts}{run.model ? ` · ${run.model}` : ""}</span>
      </div>
      {steps.length ? (
        <ol className="mt-2 space-y-0.5 text-slate-700">
          {steps.map((e) => (
            <li key={e.id}>
              <span className="text-slate-500">{hhmm(e.occurred_at)}</span> {e.message ?? e.step ?? e.event_type}
              {e.duration_ms ? <span className="text-slate-500"> ({(e.duration_ms / 1000).toFixed(1)} s)</span> : null}
            </li>
          ))}
        </ol>
      ) : null}
      {run.agent === "sourcing" && run.status === "running" ? (
        <p className="mt-2 text-slate-600">La búsqueda en la web tarda entre 2 y 3 minutos (más si encuentra pocos y sigue buscando). Los proveedores aparecen solos al terminar; podés cerrar esta pestaña.</p>
      ) : null}
      {run.status === "queued" && run.dispatch_status === "dispatched" ? (
        <p className="mt-2 text-slate-600">En espera de turno: si hay otras ejecuciones en curso, arranca sola cuando terminen.</p>
      ) : null}
      {failedDispatch && run.dispatch_error ? (
        <p className="mt-2 text-amber-800">No se pudo iniciar en el runtime: {run.dispatch_error}</p>
      ) : null}
      {run.status === "failed" && run.error_message ? <p className="mt-2 text-rose-700">{run.error_message}</p> : null}
      {err ? <p className="mt-2 text-rose-700">{err}</p> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        {failedDispatch ? (
          <button className={btnClass("secondary", true)} disabled={busy} onClick={() => command("dispatch")}>Reintentar inicio</button>
        ) : null}
        {run.status === "failed" ? (
          <button className={btnClass("secondary", true)} disabled={busy} onClick={() => command("retry")}>Reintentar</button>
        ) : null}
        {run.status === "queued" || run.status === "running" ? (
          <button className={btnClass("ghost", true)} disabled={busy} onClick={() => { if (window.confirm("¿Cancelar esta ejecución?")) void command("cancel"); }}>Cancelar</button>
        ) : null}
      </div>
    </div>
  );
}
