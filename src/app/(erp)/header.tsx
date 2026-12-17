import { requireOwner } from "@/lib/auth";
import { getActiveScenario } from "@/lib/erp/scenario";
import { env } from "@/lib/env";
import { aiConfigured } from "@/lib/ai/claude";
import { fmtDateTime } from "@/lib/format";
import { Badge, inputClass } from "@/components/ui";
import { selectScenario } from "./scenario-actions";
import { ScenarioSelect } from "./scenario-select";

export async function ErpHeader() {
  const owner = await requireOwner();
  const { scenario, all } = await getActiveScenario(owner);
  const [{ data: now }, { data: gmail }] = await Promise.all([
    scenario ? owner.db.rpc("pwa_erp_business_now", { p_scenario_id: scenario.id }) : Promise.resolve({ data: null }),
    owner.db.rpc("pwa_erp_gmail_status"),
  ]);
  const g = (gmail ?? {}) as { connected?: boolean };
  const aiMode = env.aiMode();
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs">
      {all.length ? (
        <form action={selectScenario} className="flex items-center gap-1.5">
          <span className="text-slate-500">Escenario</span>
          <ScenarioSelect className={`${inputClass} w-56 py-1 text-xs`} value={scenario?.id ?? ""} options={all.map((s) => [s.id, `${s.code} · ${s.name}`])} />
        </form>
      ) : (
        <Badge tone="amber">Sin escenarios</Badge>
      )}
      {scenario ? (
        <span className="text-slate-600" title="Hora de negocio del escenario (Buenos Aires)">
          Reloj {scenario.clock_mode === "frozen" ? "congelado" : scenario.clock_mode === "offset" ? "desplazado" : "real"}: <b>{fmtDateTime(now as string | null)}</b>
        </span>
      ) : null}
      {aiMode === "offline" ? (
        <Badge tone="violet" title="ERP_AI_MODE=offline: resultados de fixtures etiquetados, sin IA ni búsqueda real">IA: modo demo (fixtures)</Badge>
      ) : aiConfigured() ? (
        <Badge tone="green" title={`Proveedor anthropic · ${env.aiModel()}`}>IA real</Badge>
      ) : (
        <Badge tone="red" title="Falta ANTHROPIC_API_KEY">IA sin configurar</Badge>
      )}
      <Badge tone={g.connected ? "green" : "gray"}>{g.connected ? "Gmail conectado" : "Gmail no conectado"}</Badge>
      <span className="text-slate-500">{owner.email}</span>
      <form action="/auth/signout" method="post">
        <button className="text-slate-600 underline hover:text-slate-900" type="submit">Salir</button>
      </form>
    </div>
  );
}
