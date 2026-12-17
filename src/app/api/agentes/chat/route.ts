import { requireOwnerApi } from "@/lib/auth";
import { getActiveScenario } from "@/lib/erp/scenario";
import { sameOrigin } from "@/lib/http";
import { env } from "@/lib/env";
import { todayBA } from "@/lib/format";
import { AiNotConfiguredError, AiRefusalError, aiConfigured } from "@/lib/ai/claude";
import { runAgentChat } from "@/lib/agents/chat";
import { AGENT_KEYS, type ChatRequest, type ChatResponse } from "@/lib/agents/chat-types";

export const maxDuration = 120;

const json = (body: ChatResponse, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/**
 * Chat de los agentes. Solo consulta datos y PROPONE acciones: cualquier
 * cambio lo ejecuta después el docente con la Server Action de la página.
 */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return json({ ok: false, error: "Origen no permitido" }, 403);
  const owner = await requireOwnerApi();
  if (owner instanceof Response) return owner;

  if (env.aiMode() === "offline") return json({ ok: false, error: "El chat necesita IA real: el servidor está en modo demo (ERP_AI_MODE=offline)." }, 503);
  if (!aiConfigured()) return json({ ok: false, error: new AiNotConfiguredError().message }, 503);

  const body = (await req.json().catch(() => null)) as Partial<ChatRequest> | null;
  const agent = body?.agent;
  if (!agent || !AGENT_KEYS.includes(agent)) return json({ ok: false, error: "Agente inválido" }, 400);
  const history = (Array.isArray(body?.messages) ? body.messages : [])
    .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!history.length || history[history.length - 1].role !== "user") return json({ ok: false, error: "Falta el mensaje" }, 400);

  const { scenario } = await getActiveScenario(owner);
  if (!scenario) return json({ ok: false, error: "No hay escenario activo. Cargá la demo desde Configuración." }, 409);
  const [{ data: d }, { data: n }] = await Promise.all([
    owner.db.rpc("pwa_erp_business_date", { p_scenario_id: scenario.id }),
    owner.db.rpc("pwa_erp_business_now", { p_scenario_id: scenario.id }),
  ]);

  try {
    const res = await runAgentChat({
      owner, scenario, agent, history,
      businessDate: (d as string | null) ?? todayBA(),
      businessNow: (n as string | null) ?? new Date().toISOString(),
    });
    return json({ ok: true, ...res });
  } catch (err) {
    const msg = err instanceof AiRefusalError ? err.message : `No se pudo responder: ${(err as Error)?.message?.slice(0, 200) ?? "error inesperado"}`;
    console.error("[agent-chat]", err);
    return json({ ok: false, error: msg }, 502);
  }
}
