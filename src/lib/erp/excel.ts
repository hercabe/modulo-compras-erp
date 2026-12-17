import "server-only";
import { createHash } from "node:crypto";
import ExcelJS from "exceljs";

// Lectura del Excel de cotizaciones en el servidor (mismo criterio que scripts/erp/import-cotizaciones.mjs).
// No se interpreta nada: se envía texto crudo; la base clasifica cada fila en staging.

export const EXPECTED_HEADER = [
  "Solicitud", "Fecha ingreso a Compras", "Artículo / servicio", "Rubro", "Proveedor",
  "Fecha cotización", "Moneda cotizada", "Precio en moneda cotizada", "Observación",
];
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // límite de cuerpo de las funciones de Vercel: 4,5 MB
export const MAX_ROWS = 20000;
export const CHUNK = 1000;

const pad = (n: number) => String(n).padStart(2, "0");

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  if (typeof v === "number") return String(v);
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("result" in o) return cellText(o.result);
    if ("richText" in o && Array.isArray(o.richText)) return (o.richText as Array<{ text: string }>).map((t) => t.text).join("");
    if ("text" in o) return String(o.text);
    if ("error" in o) return "";
  }
  return String(v);
}

export type ParsedSheet = { sha256: string; sheet: string; header: string[]; rows: Array<{ row_number: number; values: string[] }>; byCurrency: Record<string, number> };

export async function parseQuotesWorkbook(bytes: ArrayBuffer, sheet = "Cotizaciones"): Promise<ParsedSheet> {
  const sha256 = createHash("sha256").update(Buffer.from(bytes)).digest("hex");
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes);
  const ws = wb.getWorksheet(sheet);
  if (!ws) throw new Error(`El archivo no tiene la hoja «${sheet}». Hojas: ${wb.worksheets.map((w) => w.name).join(", ")}`);
  const header: string[] = [];
  for (let c = 1; c <= 9; c++) header.push(cellText(ws.getRow(1).getCell(c).value).trim());
  if (JSON.stringify(header) !== JSON.stringify(EXPECTED_HEADER)) {
    throw new Error(`Encabezado inesperado. Se esperan exactamente: ${EXPECTED_HEADER.join(" | ")}`);
  }
  if (ws.rowCount - 1 > MAX_ROWS) throw new Error(`Demasiadas filas (${ws.rowCount - 1}); máximo ${MAX_ROWS}.`);
  const rows: ParsedSheet["rows"] = [];
  const byCurrency: Record<string, number> = {};
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const values: string[] = [];
    for (let c = 1; c <= 9; c++) values.push(cellText(row.getCell(c).value));
    if (values.every((v) => v.trim() === "")) continue;
    rows.push({ row_number: r, values });
    const cur = values[6]?.trim() || "(vacía)";
    byCurrency[cur] = (byCurrency[cur] ?? 0) + 1;
  }
  return { sha256, sheet, header, rows, byCurrency };
}
