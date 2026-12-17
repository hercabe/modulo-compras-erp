"use server";

import { refresh } from "next/cache";
import { ownerAction, ok, invalid, str, num, int, type FormAction } from "@/lib/erp/action";

/** Adjudicación simple: por renglón, una oferta y cantidad. Decisión exclusiva del docente. */
export const award: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const rfqId = str(form, "rfq_id");
    const lineIds = form.getAll("rfq_line_id").map(String);
    const awards = [];
    for (const id of lineIds) {
      const ql = str(form, `pick_${id}`);
      if (!ql) continue;
      const q = num(form, `qty_${id}`);
      if (q === null || q <= 0) return invalid("Cantidad a adjudicar inválida.");
      awards.push({ quote_line_id: ql, quantity: q, committed_date: str(form, `date_${id}`) || null });
    }
    if (!awards.length) return invalid("Elegí al menos una oferta para adjudicar.");
    const { data, error } = await owner.db.rpc("pwa_erp_award", {
      p_rfq_id: rfqId, p_expected_version: int(form, "version"), p_awards: awards as never,
      p_comparison_id: str(form, "comparison_id") || undefined, p_note: str(form, "note") || undefined,
      p_idempotency_key: `award:${rfqId}:${str(form, "nonce")}`,
    });
    if (error) throw error;
    const r = data as { purchase_order_ids: string[]; replayed: boolean };
    refresh();
    return ok(r.replayed ? "Esta adjudicación ya se había registrado (no se duplicó)." : `Adjudicado: ${r.purchase_order_ids.length} orden(es) de compra.`, { href: `/erp/ordenes-compra?oc=${r.purchase_order_ids[0]}` });
  });

export const recordReceipt: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const date = str(form, "receipt_date");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return invalid("Fecha de recepción inválida.");
    const lines = form.getAll("po_line_id").map(String).map((id) => ({ po_line_id: id, quantity: num(form, `rq_${id}`) })).filter((l) => l.quantity !== null && l.quantity > 0);
    if (!lines.length) return invalid("Indicá cantidades recibidas.");
    const { data, error } = await owner.db.rpc("pwa_erp_record_receipt", {
      p_po_id: str(form, "po_id"), p_receipt_date: date, p_lines: lines as never,
      p_idempotency_key: `receipt:${str(form, "nonce")}`, p_notes: str(form, "notes") || undefined,
    });
    if (error) throw error;
    refresh();
    return ok(`Recepción ${data.number} registrada.`);
  });

export const voidReceipt: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const reason = str(form, "reason");
    if (reason.length < 5) return invalid("Indicá el motivo.");
    const { error } = await owner.db.rpc("pwa_erp_void_receipt", { p_receipt_id: str(form, "id"), p_expected_version: int(form, "version"), p_reason: reason });
    if (error) throw error;
    refresh();
    return ok("Recepción anulada (se conserva el registro).");
  });

export const cancelPoLine: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const reason = str(form, "reason");
    if (reason.length < 5) return invalid("Indicá el motivo.");
    const { error } = await owner.db.rpc("pwa_erp_cancel_po_line", { p_po_line_id: str(form, "id"), p_expected_version: int(form, "version"), p_reason: reason });
    if (error) throw error;
    refresh();
    return ok("Renglón cancelado (cierre corto si tenía recepciones).");
  });
