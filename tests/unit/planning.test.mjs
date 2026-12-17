import test from "node:test";
import assert from "node:assert/strict";
import { compatibleClusters, proposePlanOffline } from "../../src/lib/agents/planning.ts";

const L = (id, desc, unit, date, extra = {}) => ({
  requisition_line_id: id, requisition_id: extra.req ?? "R1", number: "REQ-1", line_no: 1, catalog_item_id: extra.item ?? null,
  description: desc, unit, specs: extra.specs ?? { material: "acero" }, required_date: date, requester_id: "u", area_id: "a", available: extra.qty ?? 10,
});
const extra = { R1: { destination: "Planta 1", priority: "normal", requester: "A", area: "X" }, R2: { destination: "Planta 1", priority: "urgent", requester: "B", area: "Y" }, R3: { destination: "Planta 2", priority: "normal", requester: "C", area: "Z" } };

test("no mezcla unidades, especificaciones ni destinos; respeta ventana de fechas", () => {
  const cl = compatibleClusters([
    L("a", "Tornillo hexagonal M8x30", "un", "2026-12-20"),
    L("b", "Tornillo  hexagonal m8x30", "un", "2026-12-28", { req: "R2" }),
    L("c", "Tornillo hexagonal M8x30", "kg", "2026-12-20"),
    L("d", "Tornillo hexagonal M8x30", "un", "2026-12-20", { specs: { material: "inox" } }),
    L("e", "Tornillo hexagonal M8x30", "un", "2026-12-20", { req: "R3" }),
    L("f", "Tornillo hexagonal M8x30", "un", "2027-03-01"),
  ], extra);
  const withAB = cl.find((c) => c.lines.some((l) => l.requisition_line_id === "a"));
  assert.deepEqual(withAB.lines.map((l) => l.requisition_line_id).sort(), ["a", "b"]);
  for (const c of cl) assert.equal(new Set(c.lines.map((l) => l.unit)).size, 1);
});

test("grupo offline: fecha límite = primera necesidad, rotulado sin IA y sin ahorros inventados", () => {
  const cl = compatibleClusters([L("a", "Tornillo hexagonal M8x30", "un", "2026-12-28"), L("b", "Tornillo hexagonal M8x30", "un", "2026-12-20", { req: "R2" })], extra);
  const { payload } = proposePlanOffline(cl);
  assert.match(payload.rationale, /Sin IA/);
  assert.equal(payload.groups.length, 1);
  assert.match(payload.groups[0].grouping_reason, /2026-12-20/);
  assert.match(payload.groups[0].grouping_reason, /urgentes/);
  assert.doesNotMatch(payload.groups[0].grouping_reason, /%/);
});
