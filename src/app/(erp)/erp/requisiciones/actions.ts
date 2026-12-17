"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { ownerAction, ok, invalid, str, num, int, type FormAction } from "@/lib/erp/action";
import { parseSpecs } from "@/lib/erp/schemas";
import { dispatchRun } from "@/lib/runtime/dispatch";

/** Revisión de un renglón ya enviado: nueva versión de requisitos, invalida aprobaciones y búsquedas. */
export const reviseLine: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const reason = str(form, "reason");
    if (reason.length < 5) return invalid("Indicá el motivo de la revisión (mín. 5 caracteres).");
    const changes: Record<string, unknown> = {};
    const description = str(form, "description");
    if (description) {
      if (description.length < 15) return invalid("La descripción técnica necesita al menos 15 caracteres.");
      changes.description = description;
    }
    const qty = num(form, "quantity");
    if (qty !== null) {
      if (qty <= 0) return invalid("La cantidad debe ser positiva.");
      changes.quantity = qty;
    }
    const unit = str(form, "unit");
    if (unit) changes.unit = unit;
    const date = str(form, "required_date");
    if (date) changes.required_date = date;
    if (form.has("specs_text")) changes.specs = parseSpecs(str(form, "specs_text"));
    const { data, error } = await owner.db.rpc("pwa_erp_revise_requisition_line", {
      p_line_id: str(form, "line_id"), p_expected_version: int(form, "version"), p_changes: changes as never, p_reason: reason,
    });
    if (error) throw error;
    const res = data as { material_change: boolean; run_id?: string | null; approvals_invalidated?: number };
    if (res.run_id) await dispatchRun(res.run_id, owner.db);
    refresh();
    return ok(
      res.material_change
        ? `Revisión registrada. Aprobaciones invalidadas: ${res.approvals_invalidated ?? 0}. ${res.run_id ? "Se inició una nueva búsqueda." : ""}`
        : "Sin cambios materiales: no se invalidó nada.",
      { runId: res.run_id ?? undefined },
    );
  });

export const cancelRequisition: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const reason = str(form, "reason");
    if (reason.length < 5) return invalid("Indicá el motivo (mín. 5 caracteres).");
    const { error } = await owner.db.rpc("pwa_erp_cancel_requisition", {
      p_requisition_id: str(form, "id"), p_expected_version: int(form, "version"), p_reason: reason,
    });
    if (error) throw error;
    refresh();
    return ok("Requisición cancelada; se liberaron sus reservas.");
  });

export const deleteDraft: FormAction = async (_p, form) => {
  const res = await ownerAction(async ({ owner }) => {
    const { error } = await owner.db.from("pwa_erp_requisitions").delete().eq("id", str(form, "id")).eq("status", "draft");
    if (error) throw error;
    return ok("Borrador eliminado.");
  });
  if (res.ok) redirect("/erp/requisiciones");
  return res;
};
