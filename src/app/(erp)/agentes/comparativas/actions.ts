"use server";

import { refresh } from "next/cache";
import { ownerAction, ok, invalid, str, int, type FormAction } from "@/lib/erp/action";
import { sweepDue } from "@/lib/runtime/sweep";

/** Excepción explícita del docente para considerar una oferta tardía. */
export const grantLateException: FormAction = async (_p, form) =>
  ownerAction(async ({ owner, scenario }) => {
    const reason = str(form, "reason");
    if (reason.length < 5) return invalid("Indicá el motivo de la excepción.");
    const { error } = await owner.db.rpc("pwa_erp_grant_late_exception", { p_quote_id: str(form, "quote_id"), p_expected_version: int(form, "version"), p_reason: reason });
    if (error) throw error;
    // Cambian los insumos: la huella cambia y se registra una nueva comparativa (idempotente).
    const s = await sweepDue(owner.db, scenario.id);
    refresh();
    return ok(`Excepción registrada. Comparativas nuevas: ${s.comparisonsCreated}.`);
  });
