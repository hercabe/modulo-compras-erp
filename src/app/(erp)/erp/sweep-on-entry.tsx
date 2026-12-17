"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { btnClass } from "@/components/ui";

type Summary = { comparisonsCreated: number; comparisonsExisting: number; redispatched: number; dispatchErrors: string[]; error?: string };

/** Dispara UNA vez por visita el POST idempotente de vencidos; también como botón. */
export function SweepOnEntry({ auto = true }: { auto?: boolean }) {
  const [state, setState] = useState<{ busy: boolean; result: Summary | null }>({ busy: false, result: null });
  const done = useRef(false);
  const router = useRouter();

  async function run() {
    setState((s) => ({ ...s, busy: true }));
    try {
      const res = await fetch("/api/erp/sweep", { method: "POST" });
      const data = (await res.json()) as Summary;
      setState({ busy: false, result: res.ok ? data : { ...data, error: data.error ?? `Error ${res.status}` } });
      if (res.ok && (data.comparisonsCreated || data.redispatched)) router.refresh();
    } catch (e) {
      setState({ busy: false, result: { comparisonsCreated: 0, comparisonsExisting: 0, redispatched: 0, dispatchErrors: [], error: (e as Error).message } });
    }
  }

  useEffect(() => {
    if (!auto || done.current) return;
    done.current = true;
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const r = state.result;
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs">
      <button className={btnClass("secondary", true)} onClick={() => void run()} disabled={state.busy}>
        {state.busy ? "Revisando…" : "Revisar vencidos"}
      </button>
      {r?.error ? <span className="text-rose-700">{r.error}</span> : null}
      {r && !r.error ? (
        <span className="text-slate-600">
          Comparativas nuevas: <b>{r.comparisonsCreated}</b> · ya registradas: {r.comparisonsExisting} · tareas (re)iniciadas: {r.redispatched}
          {r.dispatchErrors.length ? <span className="text-amber-800"> · {r.dispatchErrors.join(" · ")}</span> : null}
        </span>
      ) : null}
    </div>
  );
}
