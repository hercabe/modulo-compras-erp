import test from "node:test";
import assert from "node:assert/strict";
import { draftRfqEmails, draftFollowUp } from "../../src/lib/agents/mail.ts";
import { buildRawMessage, safeHeaderValue, HeaderInjectionError } from "../../src/lib/gmail/mime.ts";

const decode = (raw) => Buffer.from(raw, "base64url").toString("utf8");

test("RFQ: un correo por proveedor, sin mezclar destinatarios; sin contacto no se redacta", async () => {
  const { drafts, skipped } = await draftRfqEmails({
    rfq_id: "x", number: "RFQ-000001", revision: 1, subject: "Tornillería", conditions: null, deadline_at: "2026-12-20T18:00:00-03:00",
    lines: [{ line_no: 1, description: "Tornillo M8", specs: {}, quantity: 100, unit: "un", delivery_place: "Planta", required_date: "2026-12-30" }],
    invitations: [
      { invitation_id: "i1", supplier_id: "s1", supplier_name: "Uno (ficticio)", contact_email: "ventas@example.com", line_nos: [1] },
      { invitation_id: "i2", supplier_id: "s2", supplier_name: "Dos (ficticio)", contact_email: "compras@example.net", line_nos: [1] },
      { invitation_id: "i3", supplier_id: "s3", supplier_name: "Tres", contact_email: null, line_nos: [1] },
    ],
  }, false);
  assert.equal(drafts.length, 2);
  assert.deepEqual(drafts.map((d) => d.to_emails), [["ventas@example.com"], ["compras@example.net"]]);
  assert.ok(drafts.every((d) => d.subject.includes("RFQ-000001")));
  assert.equal(skipped.length, 1);
});

test("Reclamo: OC de 100 con 40 recibidas reclama 60; futuras se piden como confirmación", async () => {
  const { draft } = await draftFollowUp({
    supplierId: "s1", supplierName: "Uno (ficticio)", contactEmail: "ventas@example.com", businessDate: "2026-12-16", useAi: false,
    lines: [
      { po_line_id: "p1", po_number: "OC-000001", line_no: 1, description: "Filtro de aire", unit: "un", ordered: 100, received: 40, pending: 60, committed_date: "2026-12-01", days_overdue: 11 },
      { po_line_id: "p2", po_number: "OC-000001", line_no: 2, description: "Filtro de aceite", unit: "un", ordered: 5, received: 0, pending: 5, committed_date: "2026-12-30" },
    ],
  });
  assert.match(draft.body, /pendiente 60 un/);
  assert.doesNotMatch(draft.body, /pendiente 100/);
  assert.match(draft.body, /Entregas a confirmar/);
  assert.match(draft.body, /fecha de entrega actualizada/);
});

test("MIME: UTF-8 preservado, marcador en cabecera y cuerpo, sin inyección de cabeceras", () => {
  const marker = "123e4567-e89b-12d3-a456-426614174000";
  const { raw } = buildRawMessage({ to: ["ventas@example.com"], subject: "Cotización año 2027 — ñandú", body: "Línea con acentos: áéíóú ñ", marker });
  const msg = decode(raw);
  assert.match(msg, /Subject: =\?UTF-8\?B\?/);
  assert.match(msg, new RegExp(`X-PWA-ERP-Draft: ${marker}`));
  const body = Buffer.from(msg.split("\r\n\r\n")[1].replace(/\r\n/g, ""), "base64").toString("utf8");
  assert.match(body, /áéíóú ñ/);
  assert.match(body, new RegExp(`PWAERP-${marker}`));
  assert.throws(() => safeHeaderValue("x\r\nBcc: espia@example.com"), HeaderInjectionError);
  assert.throws(() => buildRawMessage({ to: ["a@example.com\r\nBcc: b@example.com"], subject: "s", body: "b", marker }));
  assert.throws(() => buildRawMessage({ to: [], subject: "s", body: "b", marker }));
});
