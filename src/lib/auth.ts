import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { createClient, type UserClient } from "@/lib/supabase/server";

// Capa de acceso: una única persona (el docente) puede operar.
// El dueño se define por procedimiento administrativo en pwa_erp_settings;
// registrarse en Supabase Auth no otorga acceso (RLS devuelve 0 filas).

export type Owner = { userId: string; email: string | null; db: UserClient };

export type AccessResult =
  | { ok: true; owner: Owner }
  | { ok: false; reason: "anonymous" | "not_owner" | "not_configured" };

export const checkAccess = cache(async (): Promise<AccessResult> => {
  const db = await createClient();
  const { data, error } = await db.auth.getUser();
  if (error || !data.user) return { ok: false, reason: "anonymous" };
  const { data: settings, error: sErr } = await db
    .from("pwa_erp_settings")
    .select("owner_user_id")
    .maybeSingle();
  if (sErr) return { ok: false, reason: "not_configured" };
  if (!settings || settings.owner_user_id !== data.user.id) return { ok: false, reason: "not_owner" };
  return { ok: true, owner: { userId: data.user.id, email: data.user.email ?? null, db } };
});

/** Para páginas y Server Functions: redirige si no es el docente. */
export async function requireOwner(): Promise<Owner> {
  const access = await checkAccess();
  if (!access.ok) redirect(access.reason === "anonymous" ? "/login" : `/login?error=${access.reason}`);
  return access.owner;
}

/** Para Route Handlers: devuelve una Response de error en lugar de redirigir. */
export async function requireOwnerApi(): Promise<Owner | Response> {
  const access = await checkAccess();
  if (!access.ok) {
    const status = access.reason === "anonymous" ? 401 : 403;
    return Response.json({ error: status === 401 ? "No autenticado" : "Sin permiso" }, { status });
  }
  return access.owner;
}
