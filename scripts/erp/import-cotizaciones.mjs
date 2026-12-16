#!/usr/bin/env node
// Importa el Excel de cotizaciones a STAGING (pwa_erp_import_batches / _rows).
//
//   node scripts/erp/import-cotizaciones.mjs --file=/ruta/00_cotizaciones_consolidado.xlsx --scenario=IMPORT-HIST
//   node scripts/erp/import-cotizaciones.mjs --file=... --dry-run          (solo analiza, no escribe)
//   node scripts/erp/import-cotizaciones.mjs --file=... --scenario=... --pg-url=postgres://...   (Postgres directo)
//
// * El archivo NO se copia al repositorio ni se sube a Git.
// * Se calcula SHA-256 del archivo: reimportar el mismo archivo devuelve el lote existente.
// * Se envían TODAS las filas tal como están (texto); la clasificación (moneda, rubro,
//   duplicados, revisiones) la hace la base. No se convierten monedas.
// * El escenario debe existir y pertenecer al docente (la RPC lo valida).
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import ExcelJS from "exceljs";
import { parseArgs, loadEnvLocal, connect } from "./lib.mjs";

const EXPECTED_HEADER = [
  "Solicitud", "Fecha ingreso a Compras", "Artículo / servicio", "Rubro", "Proveedor",
  "Fecha cotización", "Moneda cotizada", "Precio en moneda cotizada", "Observación",
];
const CHUNK = 1000;

function pad(n) {
  return String(n).padStart(2, "0");
}

// Convierte una celda a texto sin perder información:
//   fechas -> YYYY-MM-DD (las fechas de Excel no tienen zona; ExcelJS las entrega en UTC)
//   números -> representación decimal de JS (sin exponente para el rango del archivo)
function cellText(v) {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(v);
  if (typeof v === "object") {
    if ("result" in v) return cellText(v.result);
    if ("richText" in v) return v.richText.map((t) => t.text).join("");
    if ("text" in v) return String(v.text);
  }
  return String(v);
}

async function readWorkbook(file, sheetName) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.getWorksheet(sheetName);
  if (!ws) throw new Error(`No existe la hoja "${sheetName}". Hojas: ${wb.worksheets.map((w) => w.name).join(", ")}`);
  const header = [];
  for (let c = 1; c <= 9; c++) header.push(cellText(ws.getRow(1).getCell(c).value).trim());
  const rows = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const values = [];
    for (let c = 1; c <= 9; c++) values.push(cellText(row.getCell(c).value));
    if (values.every((v) => v.trim() === "")) continue; // fila vacía al final de la hoja
    rows.push({ row_number: r, values });
  }
  return { header, rows };
}

async function main() {
  const args = parseArgs();
  loadEnvLocal();
  if (!args.file) throw new Error("Falta --file=/ruta/al/archivo.xlsx");
  const file = path.resolve(String(args.file));
  const sheet = args.sheet ?? "Cotizaciones";
  const bytes = fs.readFileSync(file);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const { header, rows } = await readWorkbook(file, sheet);

  if (JSON.stringify(header) !== JSON.stringify(EXPECTED_HEADER)) {
    throw new Error(`Encabezado inesperado:\n  ${JSON.stringify(header)}\nSe esperaba:\n  ${JSON.stringify(EXPECTED_HEADER)}`);
  }
  const byCurrency = {};
  for (const r of rows) byCurrency[r.values[6] || "(vacía)"] = (byCurrency[r.values[6] || "(vacía)"] ?? 0) + 1;
  console.log(`Archivo: ${path.basename(file)}  hoja: ${sheet}  sha256: ${sha256}`);
  console.log(`Filas de datos: ${rows.length}  por moneda: ${JSON.stringify(byCurrency)}`);
  if (args["dry-run"]) {
    console.log("Dry run: no se escribió nada.");
    return;
  }
  if (!args.scenario) throw new Error("Falta --scenario=CODIGO_O_UUID del escenario destino");

  const db = await connect(args);
  try {
    const scenarioId = /^[0-9a-f-]{36}$/i.test(args.scenario) ? args.scenario : await db.scenarioIdByCode(args.scenario);
    if (!scenarioId) throw new Error(`Escenario ${args.scenario} inexistente (crearlo antes; origen 'import').`);
    const begin = await db.rpc("pwa_erp_import_begin_batch", {
      p_scenario_id: scenarioId, p_file_name: path.basename(file), p_file_sha256: sha256,
      p_sheet_name: sheet, p_header: header, p_expected_rows: rows.length,
    });
    console.log(`Lote ${begin.batch_id} (${begin.existing ? "existente" : "nuevo"}, estado ${begin.status})`);
    if (begin.status === "staging") {
      let inserted = 0;
      for (let i = 0; i < rows.length; i += CHUNK) {
        const part = rows.slice(i, i + CHUNK);
        const r = await db.rpc("pwa_erp_import_stage_rows", { p_batch_id: begin.batch_id, p_rows: part });
        inserted += r.inserted;
        process.stdout.write(`  staging ${Math.min(i + CHUNK, rows.length)}/${rows.length}\r`);
      }
      console.log(`\nFilas nuevas en staging: ${inserted}`);
    }
    const fin = await db.rpc("pwa_erp_import_finalize_batch", { p_batch_id: begin.batch_id });
    console.log("Resumen:", JSON.stringify(fin.stats, null, 2));
    console.log(
      "Siguiente paso (docente, en la app o SQL): confirmar rubros con pwa_erp_import_confirm_default_categories " +
        "y resolver 'Limpieza' (ambiguo) con pwa_erp_import_set_category.",
    );
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
