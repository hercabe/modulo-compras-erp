// Importes monetarios sin floats de JS: decimal.js con redondeo HALF_UP
// (igual que round() de PostgreSQL para numeric: .5 se aleja de cero).
//
// La Data API devuelve numeric como número JSON. Para numeric(20,4) hasta
// 99.999.999.999,9999 (15 dígitos significativos) el valor llega exacto y
// String(n) lo reconstruye sin error. Para importes mayores o donde importe la
// exactitud, seleccionar la columna como texto: .select("price::text").
// Los cálculos de comparativa y adjudicación se hacen en SQL; aquí solo se
// formatea o se agregan valores para mostrar.
import Decimal from "decimal.js";

const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export type DecimalInput = string | number | Decimal;

export function dec(v: DecimalInput | null | undefined): Decimal | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("Importe no finito");
    return new D(String(v));
  }
  return new D(v);
}

/** Redondea a 2 decimales (salida monetaria). */
export function round2(v: DecimalInput): string {
  return new D(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

/** Suma exacta; devuelve null si algún término es desconocido (no se rellena con 0). */
export function sumOrNull(values: Array<DecimalInput | null | undefined>): Decimal | null {
  let acc = new D(0);
  for (const v of values) {
    const d = dec(v);
    if (d === null) return null;
    acc = acc.plus(d);
  }
  return acc;
}

const ars = new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Formato es-AR: "$ 1.234,56". Recibe el valor ya redondeado o lo redondea. */
export function formatARS(v: DecimalInput | null | undefined): string {
  const d = dec(v);
  if (d === null) return "—";
  // Intl recibe el string redondeado (no un float calculado).
  return ars.format(Number(round2(d)));
}
