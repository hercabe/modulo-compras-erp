import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { requireOwnerApi } from "@/lib/auth";
import { authorizationUrl, gmailConfigured } from "@/lib/gmail/client";
import { sign } from "@/lib/gmail/crypto";

const OAUTH_COOKIE = "erp_gmail_oauth";

/** Inicia OAuth (PKCE + state firmado ligado al usuario y con vencimiento). Solo el docente. */
export async function GET(req: Request) {
  const owner = await requireOwnerApi();
  if (owner instanceof Response) return owner;
  const cfg = gmailConfigured();
  if (!cfg.ok) return NextResponse.redirect(new URL(`/configuracion?gmail_error=${encodeURIComponent(`Falta configurar: ${cfg.missing.join(", ")}`)}`, req.url));
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const payload = Buffer.from(JSON.stringify({ state, verifier, uid: owner.userId, exp: Date.now() + 10 * 60_000 })).toString("base64url");
  const res = NextResponse.redirect(authorizationUrl(state, challenge));
  res.cookies.set(OAUTH_COOKIE, sign(payload), { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/gmail", maxAge: 600 });
  return res;
}
