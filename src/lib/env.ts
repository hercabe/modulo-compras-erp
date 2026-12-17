import "server-only";

// Lectura centralizada de variables de entorno del servidor.
// Ninguna de estas variables lleva prefijo NEXT_PUBLIC_: nunca llegan al navegador.

function opt(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() !== "" ? v.trim() : undefined;
}

export class MissingConfigError extends Error {
  readonly variable: string;
  constructor(variable: string, what: string) {
    super(`Falta configurar ${variable} (${what}).`);
    this.variable = variable;
    this.name = "MissingConfigError";
  }
}

function req(name: string, what: string): string {
  const v = opt(name);
  if (!v) throw new MissingConfigError(name, what);
  return v;
}

export const env = {
  supabaseUrl: () => req("NEXT_PUBLIC_SUPABASE_URL", "URL del proyecto Supabase"),
  supabasePublishableKey: () => req("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "clave publicable de Supabase"),
  /** Solo servidor: trabajador de agentes y OAuth. Nunca al cliente ni al modelo. */
  supabaseSecretKey: () => req("SUPABASE_SECRET_KEY", "clave secreta de Supabase, solo servidor"),
  hasSupabaseSecretKey: () => Boolean(opt("SUPABASE_SECRET_KEY")),

  /** URL pública de la app (local o Vercel), para redirects OAuth. */
  appUrl: (): string => {
    const explicit = opt("APP_BASE_URL");
    if (explicit) return explicit.replace(/\/$/, "");
    const vercel = opt("VERCEL_PROJECT_PRODUCTION_URL") ?? opt("VERCEL_URL");
    if (vercel) return `https://${vercel}`;
    return "http://localhost:3000";
  },

  // IA
  aiMode: (): "real" | "offline" => (opt("ERP_AI_MODE") === "offline" ? "offline" : "real"),
  anthropicApiKey: () => opt("ANTHROPIC_API_KEY"),
  aiModel: () => opt("ERP_AI_MODEL") ?? "claude-opus-5-5",
  aiEffort: (): "low" | "medium" | "high" => {
    const v = opt("ERP_AI_EFFORT");
    return v === "low" || v === "high" ? v : "medium";
  },

  // Gmail OAuth
  googleClientId: () => opt("GOOGLE_OAUTH_CLIENT_ID"),
  googleClientSecret: () => opt("GOOGLE_OAUTH_CLIENT_SECRET"),
  googleRedirectUri: () => opt("GOOGLE_OAUTH_REDIRECT_URI") ?? `${env.appUrl()}/api/gmail/callback`,
  /** 32 bytes en base64 para AES-256-GCM. */
  tokenEncryptionKey: () => opt("GMAIL_TOKEN_ENCRYPTION_KEY"),
  tokenEncryptionKeyId: () => opt("GMAIL_TOKEN_ENCRYPTION_KEY_ID") ?? "k1",

  /** Firma de cookies de estado OAuth y secreto del cron de recuperación. */
  appSecret: () => opt("APP_SIGNING_SECRET"),
  cronSecret: () => opt("CRON_SECRET"),
};
