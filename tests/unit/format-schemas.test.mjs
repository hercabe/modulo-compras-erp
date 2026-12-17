import test from "node:test";
import assert from "node:assert/strict";
import { fmtARS, fmtDate } from "../../src/lib/format.ts";
import { RequisitionSchema, parseSpecs } from "../../src/lib/erp/schemas.ts";
import { commentOffline } from "../../src/lib/agents/comparison.ts";

test("formatos es-AR: dd/mm/aaaa y ARS", () => {
  assert.equal(fmtDate("2026-12-05"), "05/12/2026");
  assert.match(fmtARS("1234.565"), /1\.234,57/);
});

test("requisición: validación compartida cliente/servidor", () => {
  const ok = { id: "6f1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f", requester_id: "6f1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f", area_id: "6f1c2b9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f",
    cost_center: "CC-1", destination: "Planta 1", priority: "normal",
    lines: [{ description: "Rodamiento rígido de bolas 6205", quantity: 2, unit: "un", required_date: "2026-12-30" }] };
  assert.ok(RequisitionSchema.safeParse(ok).success);
  assert.ok(!RequisitionSchema.safeParse({ ...ok, lines: [{ ...ok.lines[0], quantity: 0 }] }).success);
  assert.ok(!RequisitionSchema.safeParse({ ...ok, lines: [{ ...ok.lines[0], description: "corto" }] }).success);
  assert.ok(!RequisitionSchema.safeParse({ ...ok, lines: [] }).success);
  assert.deepEqual(parseSpecs("material: acero; norma: DIN 933"), { material: "acero", norma: "DIN 933" });
});

test("comentario offline: empate informado, no cotizado ≠ cero, sin ganador global", () => {
  const rows = [
    { line_no: 1, description: "Tuerca", supplier: "A", outcome: "tie_best", reasons: [], comparable_total: "100", coverage_pct: "100", original_price: null },
    { line_no: 1, description: "Tuerca", supplier: "B", outcome: "tie_best", reasons: [], comparable_total: "100", coverage_pct: "100", original_price: null },
    { line_no: 1, description: "Tuerca", supplier: "C", outcome: "not_quoted", reasons: [], comparable_total: null, coverage_pct: null, original_price: null },
  ];
  const t = commentOffline(rows);
  assert.match(t, /empate/);
  assert.match(t, /no cotizó: C/);
  assert.doesNotMatch(t, /mejor proveedor|adjudic/i);
  assert.ok(t.split("\n").filter((x) => x.trim()).length <= 6);
});
