import test from "node:test";
import assert from "node:assert/strict";
import { itemKey, prepareNeeds, proposePlanOffline, toPayload } from "../../src/lib/agents/planning.ts";

const CATS = [
  { id: "c-caj", code: "CAJ", name: "Cajas y cartonería", kind: "goods" },
  { id: "c-fil", code: "FIL", name: "Film y cintas de embalaje", kind: "goods" },
  { id: "c-srv", code: "SRV", name: "Servicios de mantenimiento", kind: "services" },
];
const ITEMS = { caja: "c-caj", caja2: "c-caj", film: "c-fil", srv: "c-srv" };
const L = (id, desc, unit, date, extra = {}) => ({
  requisition_line_id: id, requisition_id: extra.req ?? "R1", number: "REQ-1", line_no: 1, catalog_item_id: extra.item ?? null,
  description: desc, unit, specs: extra.specs ?? {}, required_date: date, requester_id: "u", area_id: "a", available: extra.qty ?? 10,
});
const EXTRA = { R1: { destination: "Planta 1", priority: "normal", requester: "A", area: "X" }, R2: { destination: "Planta 1", priority: "urgent", requester: "B", area: "Y" } };
const needsOf = (lines) => prepareNeeds(lines, EXTRA, ITEMS, CATS);
const G = (need_ids, extra = {}) => ({ rubro: "Embalaje", category_code: null, need_ids, title: "Embalaje", justification: "j", restrictions: "r", expected_benefit: "b", ...extra });

test("la IA puede juntar artículos distintos de un rubro de compra (unidades distintas)", () => {
  const needs = needsOf([
    L("a", "Caja corrugada 400x300x300", "un", "2026-12-20", { item: "caja" }),
    L("b", "Film stretch 500 mm 23 µm", "rollo", "2026-12-22", { item: "film", req: "R2" }),
  ]);
  const { payload, stats } = toPayload(needs, CATS, [G(["N1", "N2"])], "ok");
  assert.equal(stats.groups, 1);
  assert.equal(payload.groups[0].unit, null);
  assert.equal(payload.groups[0].category_id, null); // dos rubros de catálogo y la IA no eligió uno
  assert.match(payload.groups[0].grouping_reason, /Rubro: Embalaje · 2 artículo/);
});

test("reglas fijas: mínimo 2, sin repetir necesidades, ventana de fechas, sin mezclar bienes y servicios", () => {
  const needs = needsOf([
    L("a", "Caja", "un", "2026-12-20", { item: "caja" }),
    L("b", "Caja chica", "un", "2027-03-01", { item: "caja2" }),
    L("c", "Service compresor", "un", "2026-12-21", { item: "srv" }),
    L("d", "Film", "rollo", "2026-12-21", { item: "film" }),
  ]);
  const { payload, stats } = toPayload(needs, CATS, [
    G(["N1", "N2"]),            // N2 fuera de ventana → queda 1 → descartado
    G(["N1", "N3"]),            // bienes + servicios → descartado
    G(["N1", "N4", "N9"]),      // N9 inexistente se ignora
    G(["N1", "N4"]),            // ya usadas → descartado
  ], "ok");
  assert.equal(stats.groups, 1);
  assert.equal(stats.discarded, 3);
  assert.deepEqual(payload.groups[0].lines.map((l) => l.requisition_line_id), ["a", "d"]);
});

test("category_code válido se respeta; si no, rubro común del catálogo", () => {
  const needs = needsOf([L("a", "Caja", "un", null, { item: "caja" }), L("b", "Caja", "un", null, { item: "caja", req: "R2" })]);
  assert.equal(toPayload(needs, CATS, [G(["N1", "N2"], { category_code: "fil" })], "").payload.groups[0].category_id, "c-fil");
  assert.equal(toPayload(needs, CATS, [G(["N1", "N2"], { category_code: "XXX" })], "").payload.groups[0].category_id, "c-caj");
});

test("offline: agrupa por rubro del catálogo, rotulado sin IA, fecha límite = primera necesidad", () => {
  const needs = needsOf([
    L("a", "Caja grande", "un", "2026-12-28", { item: "caja" }),
    L("b", "Caja chica", "un", "2026-12-20", { item: "caja2", req: "R2" }),
    L("c", "Film", "rollo", "2026-12-20", { item: "film" }),
  ]);
  const { payload } = proposePlanOffline(needs, CATS);
  assert.match(payload.rationale, /Sin IA/);
  assert.equal(payload.groups.length, 1);
  assert.equal(payload.groups[0].category_id, "c-caj");
  assert.match(payload.groups[0].grouping_reason, /2026-12-20/);
  assert.match(payload.groups[0].grouping_reason, /urgentes/);
  assert.doesNotMatch(payload.groups[0].grouping_reason, /%/);
});

test("itemKey: mismo artículo = mismo código o descripción, specs, unidad y destino", () => {
  const base = { catalog_item_id: null, description: "Tornillo  hexagonal M8x30", specs: { a: 1, b: 2 }, unit: "un" };
  assert.equal(itemKey(base, "Planta 1"), itemKey({ ...base, description: "tornillo hexagonal m8x30", specs: { b: 2, a: 1 } }, "planta 1"));
  assert.notEqual(itemKey(base, "Planta 1"), itemKey({ ...base, unit: "kg" }, "Planta 1"));
  assert.notEqual(itemKey(base, "Planta 1"), itemKey(base, "Planta 2"));
});
