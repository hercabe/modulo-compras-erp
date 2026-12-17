import { z } from "zod";

// Validación compartida cliente/servidor. El servidor siempre vuelve a validar
// y la base además tiene CHECK y triggers: la UI no es la última defensa.

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Fecha inválida (dd/mm/aaaa)");

export const RequisitionLineSchema = z.object({
  catalog_item_id: uuid.nullable().optional(),
  description: z.string().trim().min(15, "La descripción técnica necesita al menos 15 caracteres").max(2000),
  specs_text: z.string().trim().max(2000).optional().default(""),
  quantity: z.coerce.number({ message: "Cantidad inválida" }).positive("La cantidad debe ser positiva").max(1e9),
  unit: z.string().regex(/^[a-z0-9_]{1,20}$/, "Unidad inválida"),
  required_date: isoDate,
  delivery_place: z.string().trim().max(200).optional().default(""),
});

export const RequisitionSchema = z.object({
  id: uuid,
  requester_id: uuid,
  area_id: uuid,
  cost_center: z.string().trim().min(1, "Centro de costo obligatorio").max(40),
  destination: z.string().trim().min(3, "Indicá el destino").max(200),
  justification: z.string().trim().max(2000).optional().default(""),
  priority: z.enum(["low", "normal", "high", "urgent"]),
  lines: z.array(RequisitionLineSchema).min(1, "Agregá al menos un renglón").max(50),
});

export type RequisitionInput = z.input<typeof RequisitionSchema>;
export type RequisitionData = z.output<typeof RequisitionSchema>;

/** "diámetro: 12 mm; material: acero" → { diámetro: "12 mm", material: "acero" } */
export function parseSpecs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of text.split(/[;\n]/)) {
    const [k, ...rest] = part.split(":");
    const key = k?.trim();
    const value = rest.join(":").trim();
    if (key && value) out[key.slice(0, 60)] = value.slice(0, 200);
    else if (key && !value) out[`nota ${Object.keys(out).length + 1}`] = key.slice(0, 200);
  }
  return out;
}

export function specsToText(specs: unknown): string {
  if (!specs || typeof specs !== "object") return "";
  return Object.entries(specs as Record<string, unknown>)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join("; ");
}

export function issues(err: z.ZodError): string {
  return err.issues
    .slice(0, 6)
    .map((i) => {
      const path = i.path.filter((p) => typeof p !== "symbol");
      const where = path[0] === "lines" && typeof path[1] === "number" ? `Renglón ${path[1] + 1}: ` : "";
      return where + i.message;
    })
    .join(" · ");
}
