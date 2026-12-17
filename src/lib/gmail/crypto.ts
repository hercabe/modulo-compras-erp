import "server-only";
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { env, MissingConfigError } from "@/lib/env";

// Cifrado del refresh token con AES-256-GCM. La clave vive en una variable de
// entorno del servidor (GMAIL_TOKEN_ENCRYPTION_KEY, 32 bytes base64); la base
// solo guarda el texto cifrado. Formato: v1 | iv(12) | tag(16) | ciphertext.

function key(): Buffer {
  const raw = env.tokenEncryptionKey();
  if (!raw) throw new MissingConfigError("GMAIL_TOKEN_ENCRYPTION_KEY", "clave de cifrado del token de Gmail (32 bytes en base64)");
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new Error("GMAIL_TOKEN_ENCRYPTION_KEY debe decodificar a 32 bytes (base64).");
  return k;
}

export function encryptToken(plain: string): { ciphertextB64: string; keyId: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const out = Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), ct]);
  return { ciphertextB64: out.toString("base64"), keyId: env.tokenEncryptionKeyId() };
}

export function decryptToken(ciphertextB64: string): string {
  const buf = Buffer.from(ciphertextB64, "base64");
  if (buf[0] !== 1 || buf.length < 1 + 12 + 16 + 1) throw new Error("Formato de token cifrado desconocido.");
  const iv = buf.subarray(1, 13);
  const tag = buf.subarray(13, 29);
  const decipher = createDecipheriv("aes-256-gcm", key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(buf.subarray(29)), decipher.final()]).toString("utf8");
}

// ---------------------------------------------------------------------------
// Firma HMAC para el estado OAuth (cookie httpOnly) — anti-CSRF.
// ---------------------------------------------------------------------------
function signingKey(): Buffer {
  const s = env.appSecret();
  if (!s || s.length < 32) throw new MissingConfigError("APP_SIGNING_SECRET", "secreto de firma de al menos 32 caracteres");
  return Buffer.from(s, "utf8");
}

export function sign(value: string): string {
  const mac = createHmac("sha256", signingKey()).update(value).digest("base64url");
  return `${value}.${mac}`;
}

export function verifySigned(signed: string | undefined | null): string | null {
  if (!signed) return null;
  const i = signed.lastIndexOf(".");
  if (i <= 0) return null;
  const value = signed.slice(0, i);
  const expected = Buffer.from(sign(value).slice(i + 1));
  const got = Buffer.from(signed.slice(i + 1));
  return expected.length === got.length && timingSafeEqual(expected, got) ? value : null;
}
