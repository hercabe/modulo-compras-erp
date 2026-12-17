import { Suspense, type ReactNode } from "react";

/** Contenido autenticado por request: se transmite dentro de Suspense (Cache Components). */
export function Dynamic({ children }: { children: ReactNode }) {
  return <Suspense fallback={<div className="animate-pulse text-sm text-slate-500">Cargando…</div>}>{children}</Suspense>;
}
