"use server";

import { refresh } from "next/cache";
import { ownerAction, ok, invalid, str, type FormAction } from "@/lib/erp/action";
import { dispatchRun } from "@/lib/runtime/dispatch";

/**
 * Reclamo por proveedor sobre los renglones elegidos. Misma selección + mismo
 * snapshot + misma fecha de negocio → mismo borrador (idempotente).
 * "Nueva revisión" es una acción explícita.
 */
export const requestFollowUp: FormAction = async (_p, form) =>
  ownerAction(async ({ owner, scenario }) => {
    const ids = form.getAll("po_line_ids").map(String).filter(Boolean);
    if (!ids.length) return invalid("Seleccioná al menos un renglón.");
    const { data, error } = await owner.db.rpc("pwa_erp_request_follow_up_selection", {
      p_scenario_id: scenario.id, p_supplier_id: str(form, "supplier_id"), p_po_line_ids: ids,
      p_new_revision: str(form, "new_revision") === "1",
    });
    if (error) throw error;
    const res = data as { run_id: string; created: boolean; lines: number };
    if (res.created) await dispatchRun(res.run_id, owner.db);
    refresh();
    return ok(
      res.created ? `Redacción del reclamo iniciada (${res.lines} renglón/es). El saldo se revalida antes de generar.` : "Ya existe un reclamo para esta misma selección y fecha: se reutiliza.",
      { runId: res.run_id },
    );
  });
