"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** Refresca la vista mientras haya operaciones en curso (p. ej. borradores creándose). Pausa con pestaña oculta. */
export function AutoRefresh({ active, everyMs = 3000 }: { active: boolean; everyMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => {
      if (!document.hidden) router.refresh();
    }, everyMs);
    return () => clearInterval(id);
  }, [active, everyMs, router]);
  return active ? <span className="text-xs text-slate-500">Actualizando estado…</span> : null;
}
