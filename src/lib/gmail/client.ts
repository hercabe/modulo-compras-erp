import "server-only";
import { env, MissingConfigError } from "@/lib/env";
import { createAdminClient } from "@/lib/supabase/admin";
import { decryptToken, encryptToken } from "./crypto";
import { buildRawMessage, type DraftMessage } from "./mime";

// Cliente mínimo de Gmail API vía fetch.
// Alcance: https://www.googleapis.com/auth/gmail.compose — el mínimo que permite
// crear y leer borradores. Ese alcance TAMBIÉN permitiría enviar: la prohibición
// la impone esta implementación, que no contiene llamadas a messages.send ni
// drafts.send (verificado por test). No se pide lectura de la bandeja.

export const GMAIL_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/gmail.compose"] as const;
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REQUEST_TIMEOUT_MS = 20_000;

export function gmailConfigured(): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!env.googleClientId()) missing.push("GOOGLE_OAUTH_CLIENT_ID");
  if (!env.googleClientSecret()) missing.push("GOOGLE_OAUTH_CLIENT_SECRET");
  if (!env.tokenEncryptionKey()) missing.push("GMAIL_TOKEN_ENCRYPTION_KEY");
  if (!env.appSecret()) missing.push("APP_SIGNING_SECRET");
  if (!env.hasSupabaseSecretKey()) missing.push("SUPABASE_SECRET_KEY");
  return { ok: missing.length === 0, missing };
}

function clientCreds() {
  const id = env.googleClientId();
  const secret = env.googleClientSecret();
  if (!id || !secret) throw new MissingConfigError("GOOGLE_OAUTH_CLIENT_ID/SECRET", "credenciales OAuth de Google");
  return { id, secret };
}

export function authorizationUrl(state: string, codeChallenge: string): string {
  const { id } = clientCreds();
  const p = new URLSearchParams({
    client_id: id,
    redirect_uri: env.googleRedirectUri(),
    response_type: "code",
    scope: GMAIL_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "false",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

async function fetchJson(url: string, init: RequestInit): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), cache: "no-store" });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, json };
}

export async function exchangeCode(code: string, codeVerifier: string) {
  const { id, secret } = clientCreds();
  const { status, json } = await fetchJson(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code, client_id: id, client_secret: secret, redirect_uri: env.googleRedirectUri(),
      grant_type: "authorization_code", code_verifier: codeVerifier,
    }),
  });
  if (status !== 200) throw new Error(`Google rechazó el código OAuth (${status}: ${String(json.error ?? "")}).`);
  return json as { access_token: string; refresh_token?: string; scope: string; id_token?: string };
}

/** Email de la cuenta, leído del id_token recibido directamente de Google por TLS. */
export function emailFromIdToken(idToken: string | undefined): string | null {
  if (!idToken) return null;
  try {
    const payload = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
    return typeof payload.email === "string" && payload.email_verified !== false ? payload.email : null;
  } catch {
    return null;
  }
}

export async function saveCredentials(email: string, refreshToken: string, scopes: string[]) {
  const enc = encryptToken(refreshToken);
  const db = createAdminClient();
  const { error } = await db.rpc("pwa_erp_gmail_save_credentials", {
    p_google_email: email, p_token_ciphertext_b64: enc.ciphertextB64, p_key_id: enc.keyId,
    p_scopes: scopes.filter((s) => (GMAIL_SCOPES as readonly string[]).includes(s)),
  });
  if (error) throw error;
}

export async function deleteCredentials(): Promise<void> {
  const db = createAdminClient();
  const { data } = await db.rpc("pwa_erp_gmail_get_credentials");
  const cred = data as { token_ciphertext_b64: string } | null;
  if (cred) {
    try {
      const token = decryptToken(cred.token_ciphertext_b64);
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, {
        method: "POST", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      // Revocar es best-effort; el token se borra igual.
    }
  }
  const { error } = await db.rpc("pwa_erp_gmail_delete_credentials");
  if (error) throw error;
}

export class GmailNotConnectedError extends Error {
  constructor() {
    super("Gmail no está conectado. Conectalo desde Configuración.");
  }
}

async function accessToken(): Promise<string> {
  const db = createAdminClient();
  const { data, error } = await db.rpc("pwa_erp_gmail_get_credentials");
  if (error) throw error;
  const cred = data as { token_ciphertext_b64: string } | null;
  if (!cred) throw new GmailNotConnectedError();
  const { id, secret } = clientCreds();
  const { status, json } = await fetchJson(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: id, client_secret: secret, refresh_token: decryptToken(cred.token_ciphertext_b64), grant_type: "refresh_token",
    }),
  });
  if (status !== 200 || typeof json.access_token !== "string") {
    throw new GmailAuthError(`No se pudo renovar el acceso a Gmail (${status}: ${String(json.error ?? "")}). Reconectá Gmail.`);
  }
  return json.access_token;
}

export class GmailAuthError extends Error {}

export type CreateOutcome =
  | { outcome: "created"; draftId: string; messageId: string | null; threadId: string | null }
  | { outcome: "not_created"; error: string }
  | { outcome: "uncertain"; error: string };

/**
 * Crea un borrador. Gmail no garantiza idempotencia del POST: el llamador NUNCA
 * reintenta a ciegas. Errores 4xx = no creado; timeout/5xx/red = incierto
 * (se reconcilia buscando el marcador antes de cualquier reintento).
 */
export async function createDraft(m: DraftMessage): Promise<CreateOutcome> {
  let token: string;
  try {
    token = await accessToken();
  } catch (e) {
    return { outcome: "not_created", error: (e as Error).message };
  }
  const { raw } = buildRawMessage(m);
  try {
    const { status, json } = await fetchJson(`${API}/drafts`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ message: { raw } }),
    });
    if (status === 200 || status === 201) {
      const msg = (json.message ?? {}) as { id?: string; threadId?: string };
      if (typeof json.id !== "string") return { outcome: "uncertain", error: "Respuesta de Gmail sin id de borrador" };
      return { outcome: "created", draftId: json.id, messageId: msg.id ?? null, threadId: msg.threadId ?? null };
    }
    const errMsg = `Gmail respondió ${status}: ${String((json.error as { message?: string } | undefined)?.message ?? "")}`.slice(0, 300);
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) return { outcome: "not_created", error: errMsg };
    return { outcome: "uncertain", error: errMsg };
  } catch (e) {
    return { outcome: "uncertain", error: `Sin respuesta confirmada de Gmail: ${(e as Error).name}` };
  }
}

/** Busca un borrador por marcador (búsqueda de Gmail + verificación de cabecera). */
export async function findDraftByMarker(marker: string): Promise<{ draftId: string; messageId: string | null; threadId: string | null } | null> {
  const token = await accessToken();
  const q = new URLSearchParams({ q: `"PWAERP-${marker}"`, maxResults: "10" });
  const list = await fetchJson(`${API}/drafts?${q}`, { headers: { authorization: `Bearer ${token}` } });
  if (list.status !== 200) throw new Error(`No se pudo consultar borradores (${list.status}).`);
  const drafts = (list.json.drafts ?? []) as Array<{ id: string; message?: { id?: string; threadId?: string } }>;
  for (const d of drafts) {
    const p = new URLSearchParams({ format: "metadata", metadataHeaders: "X-PWA-ERP-Draft" });
    const got = await fetchJson(`${API}/drafts/${encodeURIComponent(d.id)}?${p}`, { headers: { authorization: `Bearer ${token}` } });
    const headers = ((got.json.message as { payload?: { headers?: Array<{ name: string; value: string }> } })?.payload?.headers) ?? [];
    if (headers.some((h) => h.name.toLowerCase() === "x-pwa-erp-draft" && h.value.trim() === marker)) {
      return { draftId: d.id, messageId: d.message?.id ?? null, threadId: d.message?.threadId ?? null };
    }
  }
  return null;
}
