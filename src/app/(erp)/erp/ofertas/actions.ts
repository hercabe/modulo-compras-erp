"use server";

import { cookies } from "next/headers";
import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { ownerAction, ok, invalid, str, num, type FormAction } from "@/lib/erp/action";
import { requireOwner } from "@/lib/auth";
import { SCENARIO_COOKIE } from "@/lib/erp/scenario";
import { fail } from "@/lib/erp/errors";

const baIso = (v: string, time = "10:00") => {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return `${v}:00-03:00`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return `${v}T${time}:00-03:00`;
  return null;
};
const oneOf = <T extends string>(v: string, allowed: readonly T[], def: T): T => ((allowed as readonly string[]).includes(v) ? (v as T) : def);

/** Carga manual de una oferta (nueva revisión; la anterior se conserva). */
export const recordQuote: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const rfqId = str(form, "rfq_id");
    const receivedAt = baIso(str(form, "received_at"));
    if (!receivedAt) return invalid("La fecha y hora de recepción (de negocio) es obligatoria.");
    const lineNos = form.getAll("line_no").map((x) => Number(x)).filter(Number.isFinite);
    const lines = [];
    for (const n of lineNos) {
      const f = (k: string) => `ln_${n}_${k}`;
      const status = oneOf(str(form, f("status")), ["quoted", "not_quoted", "skip"] as const, "skip");
      if (status === "skip") continue;
      if (status === "not_quoted") {
        lines.push({ rfq_line_no: n, line_status: "not_quoted" });
        continue;
      }
      const price = num(form, f("price"));
      if (price === null || price < 0) return invalid(`Renglón ${n}: precio inválido.`);
      const vatTreatment = oneOf(str(form, f("vat_treatment")), ["net", "gross", "exempt", "unknown"] as const, "unknown");
      lines.push({
        rfq_line_no: n, line_status: "quoted", price,
        offered_quantity: num(form, f("offered_quantity")),
        unit: str(form, f("unit")) || null,
        price_basis: oneOf(str(form, f("price_basis")), ["unit", "line_total", "unknown"] as const, "unknown"),
        vat_treatment: vatTreatment,
        vat_rate: vatTreatment === "net" || vatTreatment === "gross" ? num(form, f("vat_rate")) : null,
        discount_pct: num(form, f("discount_pct")),
        delivery_days: num(form, f("delivery_days")),
        is_alternative: str(form, f("is_alternative")) === "1",
        alternative_description: str(form, f("alternative_description")) || null,
        observations: str(form, f("observations")) || null,
      });
    }
    if (!lines.length) return invalid("Indicá al menos un renglón cotizado o «no cotizó».");
    const charges = [];
    const freight = num(form, "freight_amount");
    if (freight !== null && freight > 0) {
      charges.push({
        charge_type: "freight", description: "Flete", amount: freight,
        vat_treatment: oneOf(str(form, "freight_vat"), ["net", "gross", "exempt", "unknown"] as const, "unknown"),
        vat_rate: num(form, "freight_vat_rate"),
        allocation_policy: oneOf(str(form, "freight_policy"), ["none", "by_line_value", "by_quantity", "equal"] as const, "by_line_value"),
      });
    }
    const { data, error } = await owner.db.rpc("pwa_erp_record_quote", {
      p_rfq_id: rfqId, p_supplier_id: str(form, "supplier_id"),
      p_payload: {
        origin: "manual", received_at: receivedAt, valid_until: str(form, "valid_until") || null,
        payment_terms: str(form, "payment_terms") || null, notes: str(form, "notes") || null, lines, charges,
      } as never,
    });
    if (error) throw error;
    refresh();
    return ok(`Oferta registrada (revisión ${data.revision}${data.is_late ? ", TARDÍA: se excluye salvo excepción" : ""}).`, { href: `/agentes/comparativas?rfq=${rfqId}` });
  });

/** Escenario separado para datos importados (la demo nunca recibe el Excel). */
export async function createImportScenario(form: FormData) {
  const owner = await requireOwner();
  const code = str(form, "code").toUpperCase();
  const name = str(form, "name");
  const { data, error } = await owner.db.from("pwa_erp_scenarios").insert({ code, name, origin: "import", description: "Datos importados del Excel histórico" } as never).select("id").single();
  if (error) redirect(`/erp/ofertas?tab=importar&error=${encodeURIComponent(fail(error).error)}`);
  (await cookies()).set(SCENARIO_COOKIE, data!.id, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/" });
  redirect("/erp/ofertas?tab=importar");
}

/** Área y solicitante genéricos (ficticios) para recibir las requisiciones importadas. */
export const createImportMasters: FormAction = async () =>
  ownerAction(async ({ owner, scenario }) => {
    if (scenario.origin !== "import") return invalid("Solo para escenarios de importación.");
    const { data: area, error } = await owner.db.from("pwa_erp_areas").insert({ scenario_id: scenario.id, code: "IMP", name: "Compras (importación)", cost_center: "CC-IMP" }).select("id").single();
    if (error) throw error;
    const { error: e2 } = await owner.db.from("pwa_erp_requesters").insert({ scenario_id: scenario.id, code: "IMP-SOL", full_name: "Solicitante de importación (ficticio)", area_id: area.id });
    if (e2) throw e2;
    refresh();
    return ok("Área y solicitante genéricos creados.");
  });

export const setCategory: FormAction = async (_p, form) =>
  ownerAction(async ({ owner, scenario }) => {
    const kind = oneOf(str(form, "kind"), ["goods", "services", "ambiguous"] as const, "ambiguous");
    const { data, error } = await owner.db.rpc("pwa_erp_import_set_category", { p_scenario_id: scenario.id, p_rubro: str(form, "rubro"), p_kind: kind });
    if (error) throw error;
    refresh();
    return ok(`Rubro clasificado. Filas reclasificadas: ${(data as { rows_reclassified: number }).rows_reclassified}.`);
  });

export const confirmDefaults: FormAction = async () =>
  ownerAction(async ({ owner, scenario }) => {
    const { data, error } = await owner.db.rpc("pwa_erp_import_confirm_default_categories", { p_scenario_id: scenario.id });
    if (error) throw error;
    const r = data as { rubros_confirmed: number; rows_reclassified: number };
    refresh();
    return ok(`Rubros de bienes confirmados: ${r.rubros_confirmed}. Filas reclasificadas: ${r.rows_reclassified}.`);
  });

export const resolveRevision: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const { error } = await owner.db.rpc("pwa_erp_import_resolve_revision", { p_keep_row_id: str(form, "row_id"), p_note: str(form, "note") || undefined });
    if (error) throw error;
    refresh();
    return ok("Revisión elegida; las otras filas del grupo quedan excluidas (se conservan).");
  });

/** Asistente de promoción: una Solicitud del Excel → requisición + RFQ simulado + ofertas «import». */
export const promoteRequisition: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const batchId = str(form, "batch_id");
    const reqCode = str(form, "requisition_code");
    const items = form.getAll("item_code").map(String);
    const deadline = baIso(str(form, "deadline_at"), "18:00");
    const sent = baIso(str(form, "sent_at"), "09:00");
    if (!deadline || !sent) return invalid("Indicá envío y vencimiento del RFQ simulado.");
    const lines = [];
    for (const [i, code] of items.entries()) {
      const desc = str(form, `desc_${code}`);
      const qty = num(form, `qty_${code}`);
      const unit = str(form, `unit_${code}`);
      if (desc.length < 15) return invalid(`Artículo ${code}: la descripción técnica necesita al menos 15 caracteres (el Excel no la trae).`);
      if (qty === null || qty <= 0) return invalid(`Artículo ${code}: cantidad inválida.`);
      lines.push({ line_no: i + 1, requisition_code: reqCode, item_code: code, description: desc, quantity: qty, unit });
    }
    const basis = oneOf(str(form, "price_basis"), ["unit", "line_total", "unknown"] as const, "unknown");
    const vat = oneOf(str(form, "vat_treatment"), ["net", "gross", "exempt", "unknown"] as const, "unknown");
    const vatRate = num(form, "vat_rate");
    const rows = form.getAll("row").map(String).map((s) => {
      const [rowId, itemCode, quoteDate] = s.split("|");
      return {
        row_id: rowId, rfq_line_no: items.indexOf(itemCode) + 1, received_at: baIso(quoteDate) ?? sent,
        price_basis: basis, vat_treatment: vat, vat_rate: vat === "net" || vat === "gross" ? vatRate : null,
      };
    });
    if (!rows.length) return invalid("No hay filas elegibles para esta solicitud.");
    const { data, error } = await owner.db.rpc("pwa_erp_import_promote_rfq", {
      p_batch_id: batchId, p_idempotency_key: `promote:${batchId}:${reqCode}`,
      p_payload: {
        subject: `RFQ histórico ${reqCode} (importado)`, deadline_at: deadline, sent_at: sent,
        requisition_defaults: { requester_id: str(form, "requester_id"), area_id: str(form, "area_id"), destination: str(form, "destination") || "Depósito central" },
        lines, rows,
      } as never,
    });
    if (error) throw error;
    const r = data as { rfq_id: string; replayed: boolean };
    refresh();
    return ok(r.replayed ? "Esta solicitud ya había sido promovida: no se duplicó." : "Promovida: requisición, RFQ con envío simulado y ofertas importadas.", { href: `/agentes/comparativas?rfq=${r.rfq_id}` });
  });
