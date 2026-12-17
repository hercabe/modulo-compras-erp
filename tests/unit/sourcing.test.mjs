import test from "node:test";
import assert from "node:assert/strict";
import { verifyCandidates, offlineCandidates } from "../../src/lib/agents/sourcing.ts";
import { DEFAULT_TERRITORY } from "../../src/lib/ai/evidence.ts";

const snap = {
  requisition_id: "r1", destination: "Planta",
  lines: [{ id: "L1", line_no: 1, description: "Rodamiento rígido de bolas 6205-2RS", quantity: 10, unit: "un", specs: {}, required_date: null, delivery_place: null, status: "active" }],
};
const page = (url, text) => ({ url, retrievedAt: "2026-12-01T10:00:00Z", title: "Pág.", text });
const corpus = {
  searched: [],
  fetched: [
    page("https://rodamientos-sur.com.ar/contacto", "Rodamientos Sur SRL. Av. Mitre 1234, Avellaneda, Buenos Aires. ventas@rodamientos-sur.com.ar"),
    page("https://rodamientos-sur.com.ar/6205", "Rodamiento 6205-2RS sellado, stock permanente."),
  ],
};
const base = {
  company_name: "Rodamientos Sur SRL", website: "https://rodamientos-sur.com.ar", address: "Av. Mitre 1234", locality: "Avellaneda",
  partido: "Avellaneda", jurisdiction: "GBA",
  existence_evidence: { url: "https://rodamientos-sur.com.ar/contacto", excerpt: "Rodamientos Sur SRL. Av. Mitre 1234" },
  zone_evidence: { url: "https://rodamientos-sur.com.ar/contacto", excerpt: "Av. Mitre 1234, Avellaneda, Buenos Aires" },
  lines: [{ line_no: 1, technical_fit: "compliant", evidence: { url: "https://rodamientos-sur.com.ar/6205", excerpt: "Rodamiento 6205-2RS sellado" }, note: "" }],
  contact_email: "ventas@rodamientos-sur.com.ar", contact_phone: null, contact_source_url: "https://rodamientos-sur.com.ar/contacto",
  summary: "Distribuidor de rodamientos en Avellaneda.",
};
const run = (candidates, max = 5) => verifyCandidates({ snap, candidates, corpus, territory: DEFAULT_TERRITORY, existingByDomain: new Map(), maxCandidates: max });

test("candidato con evidencia leída: zona, técnico y contacto verificados con fuentes", () => {
  const { payload, stats } = run([base]);
  const c = payload.candidates[0];
  assert.equal(c.lines[0].zone_status, "verified");
  assert.equal(c.lines[0].technical_fit, "compliant");
  assert.equal(c.contacts[0].email, "ventas@rodamientos-sur.com.ar");
  assert.ok(c.evidence.every((e) => e.url.startsWith("https://") && e.retrieved_at));
  assert.equal(stats.zoneVerified, 1);
});

test("sin página leída no hay verificación: técnico pasa a 'unknown' y zona a 'unverified'", () => {
  const c = { ...base, zone_evidence: { url: "https://rodamientos-sur.com.ar/otra", excerpt: "Av. Mitre 1234, Avellaneda" },
    lines: [{ ...base.lines[0], evidence: { url: "https://rodamientos-sur.com.ar/otra", excerpt: "x".repeat(20) } }] };
  const out = run([c]).payload.candidates[0];
  assert.equal(out.lines[0].zone_status, "unverified");
  assert.equal(out.lines[0].technical_fit, "unknown");
});

test("email no publicado en una página leída => sin contacto (no se infiere del dominio)", () => {
  const out = run([{ ...base, contact_email: "compras@rodamientos-sur.com.ar" }]).payload.candidates[0];
  assert.equal(out.contacts.length, 0);
});

test("dedupe por dominio y tope de candidatos", () => {
  const dup = { ...base, company_name: "Otra razón social", website: "https://www.rodamientos-sur.com.ar/home" };
  assert.equal(run([base, dup]).payload.candidates.length, 1);
  const other = { ...base, website: "https://otro.com.ar" };
  assert.equal(run([base, other], 1).payload.candidates.length, 1);
});

test("modo offline: solo ficticios existentes, rotulados como fixture, sin URLs", () => {
  const p = offlineCandidates(snap, [{ id: "S1", name: "Proveedor Uno (ficticio)" }]);
  assert.match(p.candidates[0].summary, /^\[FIXTURE DE DEMO/);
  assert.equal(p.candidates[0].evidence.length, 0);
  assert.equal(p.candidates[0].supplier, undefined, "no crea empresas");
});

test("dirección informada sin página leída: se conserva como 'a confirmar'; fuera de zona solo si es claro", () => {
  const informed = { ...base, website: "https://electro-bernal.com.ar", zone_evidence: null, address: "Av. Los Quilmes 1500", locality: "Bernal", partido: null, jurisdiction: "GBA" };
  const far = { ...base, website: "https://ferre-cba.com.ar", zone_evidence: null, address: "Av. Colón 900", locality: "Córdoba", partido: null, jurisdiction: "other" };
  const { payload } = run([informed, far]);
  const [a, b] = payload.candidates;
  assert.equal(a.lines[0].zone_status, "unverified");
  assert.equal(a.supplier.address, "Av. Los Quilmes 1500");
  assert.equal(a.supplier.partido, "Quilmes");
  assert.match(a.criteria[0].note, /a confirmar/);
  assert.equal(b.lines[0].zone_status, "out_of_scope");
  assert.equal(b.supplier.jurisdiction, "other");
});
