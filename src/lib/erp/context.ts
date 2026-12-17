import "server-only";
import { redirect } from "next/navigation";
import { requireOwner, type Owner } from "@/lib/auth";
import { getActiveScenario, type Scenario } from "./scenario";
import { todayBA } from "@/lib/format";

export type PageCtx = { owner: Owner; db: Owner["db"]; scenario: Scenario; businessDate: string; businessNow: string };

/** Sesión del docente + escenario activo + reloj de negocio. Sin escenario → Configuración. */
export async function pageContext(): Promise<PageCtx> {
  const owner = await requireOwner();
  const { scenario } = await getActiveScenario(owner);
  if (!scenario) redirect("/configuracion?setup=1");
  const [{ data: d }, { data: n }] = await Promise.all([
    owner.db.rpc("pwa_erp_business_date", { p_scenario_id: scenario.id }),
    owner.db.rpc("pwa_erp_business_now", { p_scenario_id: scenario.id }),
  ]);
  return { owner, db: owner.db, scenario, businessDate: (d as string | null) ?? todayBA(), businessNow: (n as string | null) ?? new Date().toISOString() };
}
