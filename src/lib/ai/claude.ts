import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import { env, MissingConfigError } from "@/lib/env";

// Adaptador server-only del proveedor de IA (Anthropic / Claude).
// - Credencial y modelo por variables de servidor (ANTHROPIC_API_KEY, ERP_AI_MODEL).
// - Búsqueda web y lectura de páginas las ejecuta el proveedor (herramientas de
//   servidor web_search/web_fetch): este servidor nunca abre URLs propuestas por
//   el modelo, así que no hay acceso posible a redes internas.
// - El modelo NO recibe herramientas de SQL, credenciales, comandos ni envío.

export const AI_PROVIDER = "anthropic";

export class AiNotConfiguredError extends MissingConfigError {
  constructor() {
    super("ANTHROPIC_API_KEY", "clave del proveedor de IA; sin ella no hay búsqueda real ni redacción con IA");
  }
}

export function aiConfigured(): boolean {
  return Boolean(env.anthropicApiKey());
}

let client: Anthropic | null = null;
function claude(): Anthropic {
  const apiKey = env.anthropicApiKey();
  if (!apiKey) throw new AiNotConfiguredError();
  // Clave explícita: en el servidor no se usan perfiles locales de credenciales.
  client ??= new Anthropic({ apiKey, maxRetries: 2 });
  return client;
}

export function aiModel(): string {
  return env.aiModel();
}

export type ResearchLimits = { maxSearches: number; maxFetches: number; timeoutMs: number };

/** Herramientas web del proveedor, con límites por ejecución. */
export function webTools(limits: ResearchLimits): Anthropic.ToolUnion[] {
  return [
    {
      type: "web_search_20260318",
      name: "web_search",
      max_uses: limits.maxSearches,
      user_location: {
        type: "approximate",
        city: "Buenos Aires",
        region: "Buenos Aires",
        country: "AR",
        timezone: "America/Argentina/Buenos_Aires",
      },
    },
    {
      type: "web_fetch_20260318",
      name: "web_fetch",
      max_uses: limits.maxFetches,
      max_content_tokens: 5000, // contacto/sucursales y fichas de producto: alcanza y permite leer más proveedores
    },
  ];
}

export type ResearchTurn = {
  /** Contenido de la respuesta del asistente (para reanudar pause_turn). */
  content: Anthropic.ContentBlock[];
  stopReason: Anthropic.Message["stop_reason"];
  containerId: string | null;
  usage: { input: number; output: number; searches: number };
};

/**
 * Un turno de investigación con herramientas web. El llamador reanuda
 * mientras stop_reason sea "pause_turn" (cada turno es un paso durable).
 */
export async function researchTurn(args: {
  system: string;
  messages: Anthropic.MessageParam[];
  limits: ResearchLimits;
  containerId?: string | null;
}): Promise<ResearchTurn> {
  const stream = claude().messages.stream(
    {
      model: aiModel(),
      max_tokens: 16000,
      system: [{ type: "text", text: args.system, cache_control: { type: "ephemeral" } }],
      thinking: { type: "adaptive" },
      output_config: { effort: env.aiEffort() },
      tools: webTools(args.limits),
      messages: args.messages,
      ...(args.containerId ? { container: args.containerId } : {}),
    },
    { timeout: args.limits.timeoutMs },
  );
  const msg = await stream.finalMessage();
  if (msg.stop_reason === "refusal") {
    throw new AiRefusalError(msg.stop_details?.category ?? null);
  }
  const searches = msg.usage.server_tool_use?.web_search_requests ?? 0;
  return {
    content: msg.content,
    stopReason: msg.stop_reason,
    containerId: msg.container?.id ?? args.containerId ?? null,
    usage: { input: msg.usage.input_tokens, output: msg.usage.output_tokens, searches },
  };
}

/**
 * Un turno del chat de los agentes con herramientas propias (definidas y
 * ejecutadas por este servidor con la sesión del docente). El llamador
 * ejecuta las herramientas y repite mientras stop_reason sea "tool_use".
 */
export async function chatTurn(args: {
  system: string;
  messages: Anthropic.MessageParam[];
  tools: Anthropic.Tool[];
  timeoutMs?: number;
}): Promise<Anthropic.Message> {
  const msg = await claude().messages.create(
    {
      model: aiModel(),
      max_tokens: 8000,
      system: [{ type: "text", text: args.system, cache_control: { type: "ephemeral" } }],
      thinking: { type: "adaptive" },
      // Chat: respuestas ágiles; el trabajo pesado lo hacen los agentes durables.
      output_config: { effort: "low" },
      tools: args.tools,
      messages: args.messages,
    },
    { timeout: args.timeoutMs ?? 90_000 },
  );
  if (msg.stop_reason === "refusal") throw new AiRefusalError(msg.stop_details?.category ?? null);
  return msg;
}

export class AiRefusalError extends Error {
  readonly category: string | null;
  constructor(category: string | null) {
    super(`El modelo declinó la solicitud${category ? ` (${category})` : ""}.`);
    this.category = category;
    this.name = "AiRefusalError";
  }
}

/** Salida estructurada validada con Zod (sin herramientas). */
export async function structured<S extends z.ZodType>(args: {
  system: string;
  prompt: string;
  schema: S;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<{ data: z.infer<S>; usage: { input: number; output: number } }> {
  const res = await claude().messages.parse(
    {
      model: aiModel(),
      max_tokens: args.maxTokens ?? 16000,
      system: args.system,
      output_config: { effort: env.aiEffort(), format: zodOutputFormat(args.schema) },
      messages: [{ role: "user", content: args.prompt }],
    },
    { timeout: args.timeoutMs ?? 120_000 },
  );
  if (res.stop_reason === "refusal") throw new AiRefusalError(res.stop_details?.category ?? null);
  if (res.stop_reason === "max_tokens") throw new Error("La respuesta del modelo quedó truncada (max_tokens).");
  const parsed = res.parsed_output;
  if (parsed == null) throw new Error("El modelo no devolvió JSON válido para el esquema.");
  // Doble validación: el esquema también se aplica localmente.
  const data = args.schema.parse(parsed);
  return { data, usage: { input: res.usage.input_tokens, output: res.usage.output_tokens } };
}

/** Clasifica errores para decidir si un reintento tiene sentido. */
export function isRetryableAiError(err: unknown): boolean {
  if (err instanceof AiNotConfiguredError || err instanceof AiRefusalError) return false;
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return false;
  if (err instanceof Anthropic.BadRequestError || err instanceof Anthropic.NotFoundError) return false;
  if (err instanceof Anthropic.RateLimitError) return true;
  if (err instanceof Anthropic.APIConnectionError) return true;
  if (err instanceof Anthropic.APIError) return (err.status ?? 500) >= 500;
  return false;
}
