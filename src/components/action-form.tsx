"use client";

import { useActionState, type ReactNode } from "react";
import Link from "next/link";
import type { ActionResult } from "@/lib/erp/errors";
import type { ActionData } from "@/lib/erp/action";
import { btnClass } from "./ui";
import { RunProgress } from "./run-progress";

type Props = {
  action: (prev: ActionResult<ActionData> | null, form: FormData) => Promise<ActionResult<ActionData>>;
  children?: ReactNode;
  submitLabel: string;
  pendingLabel?: string;
  variant?: "primary" | "secondary" | "danger" | "ghost";
  small?: boolean;
  confirm?: string;
  hidden?: Record<string, string | number | null | undefined>;
  className?: string;
  inline?: boolean;
  disabled?: boolean;
  disabledReason?: string;
};

/**
 * Formulario de acción del docente. Evita doble envío (botón deshabilitado
 * mientras la Server Function está en curso; el servidor además es idempotente),
 * muestra cargando/éxito/error y, si la acción encola un agente, su progreso.
 */
export function ActionForm({
  action, children, submitLabel, pendingLabel, variant = "secondary", small, confirm, hidden, className = "",
  inline, disabled, disabledReason,
}: Props) {
  const [state, formAction, pending] = useActionState(action, null);
  return (
    <div className={inline ? "inline-block" : ""}>
      <form
        action={formAction}
        className={className}
        onSubmit={(e) => {
          if (confirm && !window.confirm(confirm)) e.preventDefault();
        }}
      >
        {hidden
          ? Object.entries(hidden).map(([k, v]) => (v === null || v === undefined ? null : <input key={k} type="hidden" name={k} value={String(v)} />))
          : null}
        {children}
        <button type="submit" disabled={pending || disabled} title={disabled ? disabledReason : undefined} className={btnClass(variant, small)} aria-busy={pending}>
          {pending ? (pendingLabel ?? "Procesando…") : submitLabel}
        </button>
      </form>
      {state ? <ActionFeedback state={state} /> : null}
    </div>
  );
}

export function ActionFeedback({ state }: { state: ActionResult<ActionData> }) {
  if (!state.ok) {
    return (
      <p role="alert" className="mt-2 rounded bg-rose-50 px-2 py-1 text-xs text-rose-800 ring-1 ring-rose-200">
        {state.error}
      </p>
    );
  }
  return (
    <div className="mt-2 space-y-2">
      {state.message ? (
        <p role="status" className="rounded bg-emerald-50 px-2 py-1 text-xs text-emerald-800 ring-1 ring-emerald-200">
          {state.message}
          {state.data?.href ? (
            <>
              {" "}
              <Link className="font-medium underline" href={state.data.href}>Ver detalle</Link>
            </>
          ) : null}
        </p>
      ) : null}
      {state.data?.runId ? <RunProgress runId={state.data.runId} /> : null}
    </div>
  );
}
