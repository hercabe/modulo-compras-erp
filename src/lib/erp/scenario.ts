import "server-only";
import { cookies } from "next/headers";
import type { Owner } from "@/lib/auth";
import type { Tables } from "./database.types";

export const SCENARIO_COOKIE = "erp_scenario";
export type Scenario = Tables<"pwa_erp_scenarios">;

/**
 * Escenario activo. La cookie solo guarda una preferencia: el escenario se
 * vuelve a leer con la sesión del docente (RLS), así que una cookie ajena
 * o manipulada no da acceso a nada.
 */
export async function getActiveScenario(owner: Owner): Promise<{ scenario: Scenario | null; all: Scenario[] }> {
  const { data } = await owner.db
    .from("pwa_erp_scenarios")
    .select("*")
    .order("origin", { ascending: true })
    .order("created_at", { ascending: true });
  const all = (data ?? []).filter((s) => s.status === "active");
  const wanted = (await cookies()).get(SCENARIO_COOKIE)?.value;
  const scenario = all.find((s) => s.id === wanted) ?? all.find((s) => s.origin === "demo") ?? all[0] ?? null;
  return { scenario, all };
}

export async function requireScenario(owner: Owner): Promise<Scenario> {
  const { scenario } = await getActiveScenario(owner);
  if (!scenario) throw new Error("No hay escenarios activos. Cargá la demo desde Configuración.");
  return scenario;
}
