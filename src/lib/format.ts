// Formatos es-AR (servidor y cliente). Fechas de negocio en America/Argentina/Buenos_Aires.
import Decimal from "decimal.js";

export const TZ = "America/Argentina/Buenos_Aires";

/** "2026-03-02" (fecha documental) -> "02/03/2026" sin pasar por zona horaria. */
export function fmtDate(d: string | null | undefined): string {
  if (!d) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d);
  if (m && d.length <= 10) return `${m[3]}/${m[2]}/${m[1]}`;
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("es-AR", { timeZone: TZ, day: "2-digit", month: "2-digit", year: "numeric" }).format(date);
}

/** Instante -> "02/03/2026 10:00" en hora de Buenos Aires. */
export function fmtDateTime(d: string | null | undefined): string {
  if (!d) return "—";
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("es-AR", {
    timeZone: TZ, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date);
}

export function fmtARS(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === "") return "—";
  const d = new Decimal(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const [int, dec] = d.toFixed(2).split(".");
  const neg = int.startsWith("-");
  const digits = neg ? int.slice(1) : int;
  return `${neg ? "-" : ""}$ ${digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".")},${dec}`;
}

export function fmtQty(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === "") return "—";
  const d = new Decimal(v);
  const s = d.toDecimalPlaces(4).toString();
  const [int, dec] = s.split(".");
  return `${int.replace(/\B(?=(\d{3})+(?!\d))/g, ".")}${dec ? `,${dec}` : ""}`;
}

/** Especificaciones jsonb -> "clave: valor; clave: valor". */
export function fmtSpecs(specs: unknown): string {
  if (!specs || typeof specs !== "object") return "";
  return Object.entries(specs as Record<string, unknown>)
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join("; ");
}

/** Fecha de hoy en Buenos Aires como YYYY-MM-DD. */
export function todayBA(): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return parts;
}
