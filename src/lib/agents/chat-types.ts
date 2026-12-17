// Tipos compartidos (servidor y navegador) del chat de los agentes.

export type AgentKey = "proveedores" | "cotizaciones" | "planificacion" | "entregas" | "comparativas";

export const AGENT_KEYS: AgentKey[] = ["proveedores", "cotizaciones", "planificacion", "entregas", "comparativas"];

/**
 * Acción que el chat PROPONE. No se ejecuta sola: el docente la confirma con un
 * botón que llama a la misma Server Action que el botón de la página (que vuelve
 * a validar sesión, versiones y reglas de negocio).
 */
export type ProposalKind =
  | "request_sourcing"
  | "approve_candidate"
  | "review_candidate"
  | "create_rfq_from_requisition"
  | "sync_invitations"
  | "request_drafts"
  | "mark_sent_simulated"
  | "request_plan"
  | "approve_plan"
  | "reject_plan"
  | "request_follow_up"
  | "grant_late_exception";

export type Proposal = {
  kind: ProposalKind;
  /** Título del botón, p. ej. «Aprobar ACME para REQ-000012 (#1, #2)». */
  title: string;
  /** Qué va a pasar, en una o dos frases. */
  detail: string;
  /** Campos del formulario de la Server Action (multi-valor como arreglo). */
  fields: Record<string, string | string[]>;
};

export type ChatMessage = { role: "user" | "assistant"; content: string };

export type ChatRequest = { agent: AgentKey; messages: ChatMessage[] };

export type ChatResponse =
  | { ok: true; reply: string; proposals: Proposal[]; toolsUsed: string[] }
  | { ok: false; error: string };
