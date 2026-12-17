"use server";

import { cookies } from "next/headers";
import { refresh } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import { requireOwner } from "@/lib/auth";
import { ownerAction, ok, invalid, str, int, type FormAction, type ActionData } from "@/lib/erp/action";
import { fail, type ActionResult } from "@/lib/erp/errors";
import { SCENARIO_COOKIE } from "@/lib/erp/scenario";
import { deleteCredentials } from "@/lib/gmail/client";
import { env } from "@/lib/env";
import type { Json } from "@/lib/erp/database.types";

/** Carga (o reutiliza) el escenario semilla. No toca Gmail ni escenarios importados. */
export const seedDemo: FormAction = async (_p, form) => {
  try {
    const owner = await requireOwner();
    const date = str(form, "demo_date") || undefined;
    const { data, error } = await owner.db.rpc("pwa_erp_seed_demo_scenario", { p_demo_date: date, p_code: "DEMO-COMPRAS", p_reset: false });
    if (error) throw error;
    const r = data as { scenario_id: string; existing: boolean };
    (await cookies()).set(SCENARIO_COOKIE, r.scenario_id, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/" });
    refresh();
    return ok(r.existing ? "La demo ya existía: se seleccionó." : "Demo cargada y seleccionada.");
  } catch (e) {
    unstable_rethrow(e);
    return fail(e);
  }
};

/** Reinicio SOLO de datos del escenario semilla (con confirmación). Cancela antes las ejecuciones en curso. */
export const resetDemo: FormAction = async (_p, form) =>
  ownerAction(async ({ owner, scenario }) => {
    if (scenario.origin !== "demo") return invalid("Solo se reinician escenarios semilla.");
    if (str(form, "confirm") !== scenario.code) return invalid(`Escribí exactamente ${scenario.code} para confirmar.`);
    const { data: active } = await owner.db.from("pwa_erp_agent_runs").select("id").eq("scenario_id", scenario.id).in("status", ["queued", "running"]);
    for (const r of active ?? []) await owner.db.rpc("pwa_erp_cancel_agent_run", { p_run_id: r.id, p_reason: "Reinicio del escenario semilla" });
    const { data, error } = await owner.db.rpc("pwa_erp_reset_seed_scenario", { p_scenario_id: scenario.id, p_demo_date: str(form, "demo_date") || undefined });
    if (error) throw error;
    const left = (data as { gmail_drafts_left_untouched?: number } | null)?.gmail_drafts_left_untouched ?? 0;
    refresh();
    return ok(`Escenario reiniciado. Ejecuciones canceladas: ${active?.length ?? 0}. Borradores ya creados en Gmail que NO se tocaron: ${left}.`);
  });

export const setClock: FormAction = async (_p, form) =>
  ownerAction(async ({ owner, scenario }) => {
    const mode = str(form, "mode");
    const at = str(form, "business_at");
    const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(at) ? `${at}:00-03:00` : undefined;
    if (mode !== "real" && !iso) return invalid("Indicá fecha y hora de negocio.");
    const { error } = await owner.db.rpc("pwa_erp_set_scenario_clock", { p_scenario_id: scenario.id, p_mode: mode, p_business_at: iso, p_expected_version: int(form, "version") });
    if (error) throw error;
    refresh();
    return ok("Reloj de negocio actualizado (no cambia el reloj del sistema).");
  });

export const saveSourcingSettings: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const zone = str(form, "zone").trim().replace(/\s+/g, " ");
    if (!zone || zone.length > 200) return invalid("Indicá la zona de búsqueda (hasta 200 caracteres), p. ej. \"Buenos Aires\".");
    // Conserva los alias extra que hubiera guardados; solo cambia el texto de la zona.
    const { data: current } = await owner.db.from("pwa_erp_settings").select("territory").maybeSingle();
    const prev = (current?.territory ?? {}) as { CABA?: Json; GBA?: Json };
    const territory: Json = {
      zone,
      CABA: Array.isArray(prev.CABA) ? prev.CABA : [],
      GBA: prev.GBA && typeof prev.GBA === "object" && !Array.isArray(prev.GBA) ? prev.GBA : {},
    };
    const { error, count } = await owner.db.from("pwa_erp_settings").update({
      sourcing_max_candidates: int(form, "max_candidates"), sourcing_max_searches: int(form, "max_searches"),
      sourcing_max_fetches: int(form, "max_fetches"), territory,
    }, { count: "exact" }).eq("id", true);
    if (error) throw error;
    if (!count) return invalid("No se pudo guardar (sin permiso).");
    refresh();
    return ok("Parámetros de búsqueda guardados.");
  });

export const disconnectGmail: FormAction = async (): Promise<ActionResult<ActionData>> =>
  ownerAction(async () => {
    if (!env.hasSupabaseSecretKey()) return invalid("Falta SUPABASE_SECRET_KEY en el servidor.");
    await deleteCredentials();
    refresh();
    return ok("Gmail desconectado: se revocó el token y se borró la credencial cifrada. Los borradores ya creados quedan en Gmail.");
  });
