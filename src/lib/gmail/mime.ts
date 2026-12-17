// Construcción de mensajes RFC 5322 para Gmail drafts.create.
// Sin dependencias de servidor (probado en tests unitarios).

export class HeaderInjectionError extends Error {}

/** Rechaza CR/LF y caracteres de control en valores de cabecera (inyección de cabeceras). */
export function safeHeaderValue(v: string): string {
  if (/[\r\n\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) {
    throw new HeaderInjectionError("Valor de cabecera inválido (contiene saltos de línea o caracteres de control).");
  }
  return v.trim();
}

const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function validEmail(e: string): boolean {
  return EMAIL.test(e) && e.length <= 254;
}

/** RFC 2047 encoded-word (UTF-8, base64) en trozos para cabeceras con acentos. */
export function encodeHeaderWord(v: string): string {
  const s = safeHeaderValue(v);
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words: string[] = [];
  let chunk = "";
  for (const ch of s) {
    if (Buffer.byteLength(chunk + ch, "utf8") > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join("\r\n ");
}

function addressList(list: string[]): string {
  return list.map((e) => {
    const v = safeHeaderValue(e).toLowerCase();
    if (!validEmail(v)) throw new HeaderInjectionError(`Email inválido: ${v}`);
    return v;
  }).join(", ");
}

function wrapBase64(b64: string): string {
  return b64.replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

export type DraftMessage = {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  /** Marcador único de reconciliación (uuid). */
  marker: string;
  messageIdDomain?: string;
};

/** Devuelve el mensaje en base64url, listo para { message: { raw } }. */
export function buildRawMessage(m: DraftMessage): { raw: string; messageId: string } {
  if (!m.to.length) throw new HeaderInjectionError("El borrador no tiene destinatarios.");
  const marker = safeHeaderValue(m.marker);
  if (!/^[0-9a-f-]{36}$/i.test(marker)) throw new HeaderInjectionError("Marcador inválido.");
  const messageId = `<pwa-erp-${marker}@${m.messageIdDomain ?? "pwa-erp.invalid"}>`;
  const headers = [
    `To: ${addressList(m.to)}`,
    ...(m.cc?.length ? [`Cc: ${addressList(m.cc)}`] : []),
    `Subject: ${encodeHeaderWord(m.subject)}`,
    `Message-ID: ${messageId}`,
    `X-PWA-ERP-Draft: ${marker}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];
  // El marcador también va al pie del cuerpo: permite encontrarlo con la búsqueda de Gmail.
  const body = `${m.body.replace(/\r?\n/g, "\r\n")}\r\n\r\n--\r\nRef. interna: PWAERP-${marker}\r\n`;
  const msg = `${headers.join("\r\n")}\r\n\r\n${wrapBase64(Buffer.from(body, "utf8").toString("base64"))}\r\n`;
  return { raw: Buffer.from(msg, "utf8").toString("base64url"), messageId };
}
