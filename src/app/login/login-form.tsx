"use client";

import { useActionState } from "react";
import { signIn, type LoginState } from "./actions";
import { btnClass, inputClass } from "@/components/ui";

export function LoginForm() {
  const [state, action, pending] = useActionState<LoginState, FormData>(signIn, null);
  return (
    <form action={action} className="space-y-3">
      <label className="block text-sm">
        <span className="mb-1 block text-xs font-medium text-slate-700">Email</span>
        <input name="email" type="email" autoComplete="username" required className={inputClass} />
      </label>
      <label className="block text-sm">
        <span className="mb-1 block text-xs font-medium text-slate-700">Contraseña</span>
        <input name="password" type="password" autoComplete="current-password" required className={inputClass} />
      </label>
      {state?.error ? <p role="alert" className="text-sm text-rose-700">{state.error}</p> : null}
      <button type="submit" disabled={pending} className={`${btnClass("primary")} w-full`}>
        {pending ? "Ingresando…" : "Ingresar"}
      </button>
    </form>
  );
}
