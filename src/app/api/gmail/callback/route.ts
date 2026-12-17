import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { requireOwnerApi } from "@/lib/auth";
import { emailFromIdToken, exchangeCode, GMAIL_SCOPES, saveCredentials } from "@/lib/gmail/client";
import { verifySigned } from "@/lib/gmail/crypto";

const OAUTH_COOKIE = "erp_gmail_oauth";

function back(req: Request, params: Record<string, string>) {
  const res = NextResponse.redirect(new URL(`/configuracion?${new URLSearchParams(params)}`, req.url));
  res.cookies.set(OAUTH_COOKIE, "", { path: "/api/gmail", maxAge: 0 });
  return res;
}

/** Callback OAuth: valida state/CSRF, sesión del docente y PKCE; guarda el refresh token cifrado. */
export async function GET(req: Request) {
  const owner = await requireOwnerApi();
  if (owner instanceof Response) return owner;
  const url = new URL(req.url);
  if (url.searchParams.get("error")) return back(req, { gmail_error: "Autorización cancelada o rechazada en Google." });
  const raw = verifySigned((await cookies()).get(OAUTH_COOKIE)?.value);
  if (!raw) return back(req, { gmail_error: "Estado OAuth inválido o vencido. Volvé a conectar." });
  let st: { state: string; verifier: string; uid: string; exp: number };
  try {
    st = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return back(req, { gmail_error: "Estado OAuth ilegible." });
  }
  const got = Buffer.from(url.searchParams.get("state") ?? "");
  const want = Buffer.from(st.state);
  if (got.length !== want.length || !timingSafeEqual(got, want) || st.uid !== owner.userId || st.exp < Date.now()) {
    return back(req, { gmail_error: "El estado OAuth no coincide (posible CSRF) o venció." });
  }
  const code = url.searchParams.get("code");
  if (!code) return back(req, { gmail_error: "Google no devolvió código." });
  try {
    const tok = await exchangeCode(code, st.verifier);
    const scopes = (tok.scope ?? "").split(/\s+/).filter(Boolean);
    if (!scopes.includes(GMAIL_SCOPES[2])) return back(req, { gmail_error: "No se otorgó el permiso gmail.compose." });
    if (!tok.refresh_token) return back(req, { gmail_error: "Google no entregó refresh token. Quitá el acceso de la app en tu cuenta de Google y reconectá." });
    const email = emailFromIdToken(tok.id_token);
    if (!email) return back(req, { gmail_error: "No se pudo leer el email de la cuenta." });
    await saveCredentials(email, tok.refresh_token, scopes);
    return back(req, { gmail: "ok" });
  } catch (e) {
    return back(req, { gmail_error: (e as Error).message.slice(0, 200) });
  }
}
