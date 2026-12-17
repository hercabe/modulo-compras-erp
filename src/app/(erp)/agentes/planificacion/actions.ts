"use server";

import { refresh } from "next/cache";
import { ownerAction, ok, invalid, str, num, int, type FormAction } from "@/lib/erp/action";
import { dispatchRun } from "@/lib/runtime/dispatch";

export const requestPlan: FormAction = async (_p, form) =>
  ownerAction(async ({ owner, scenario }) => {
    const filters: Record<string, unknown> = {};
    const areas = form.getAll("area_ids").map(String).filter(Boolean);
    const reqs = form.getAll("requester_ids").map(String).filter(Boolean);
    if (areas.length) filters.area_ids = areas;
    if (reqs.length) filters.requester_ids = reqs;
    const from = str(form, "required_from");
    const to = str(form, "required_to");
    if (from) filters.required_from = from;
    if (to) filters.required_to = to;
    if (from && to && from > to) return invalid("El rango de fechas está invertido.");
    const { data, error } = await owner.db.rpc("pwa_erp_request_purchase_plan", {
      p_scenario_id: scenario.id, p_filters: filters as never, p_idempotency_key: str(form, "nonce"),
    });
    if (error) throw error;
    const res = data as { run_id: string; created: boolean; lines: number };
    if (res.created) await dispatchRun(res.run_id, owner.db);
    refresh();
    return ok(`Planificación iniciada con ${res.lines} necesidad(es) disponibles.`, { runId: res.run_id });
  });

export const approvePlan: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const { error } = await owner.db.rpc("pwa_erp_approve_purchase_plan", {
      p_plan_id: str(form, "plan_id"), p_expected_version: int(form, "version"), p_note: str(form, "note") || undefined,
    });
    if (error) throw error;
    refresh();
    return ok("Plan aprobado: se reservaron las cantidades (revalidadas en la misma transacción).");
  });

export const rejectPlan: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const note = str(form, "note");
    if (note.length < 3) return invalid("Indicá el motivo del rechazo.");
    const { error } = await owner.db.rpc("pwa_erp_reject_purchase_plan", { p_plan_id: str(form, "plan_id"), p_expected_version: int(form, "version"), p_note: note });
    if (error) throw error;
    refresh();
    return ok("Plan rechazado.");
  });

/** Ajuste del docente antes de aprobar: cantidad de una necesidad en un grupo (0 = quitar). */
export const adjustGroupLine: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const id = str(form, "id");
    const q = num(form, "quantity");
    if (q === null || q < 0) return invalid("Cantidad inválida.");
    const { data: gl } = await owner.db.from("pwa_erp_plan_group_lines").select("id, group_id, requisition_line_id").eq("id", id).maybeSingle();
    if (!gl) return invalid("Renglón de grupo inexistente.");
    if (q === 0) {
      const { error } = await owner.db.from("pwa_erp_plan_group_lines").delete().eq("id", id);
      if (error) throw error;
    } else {
      const { data: a } = await owner.db.from("pwa_erp_v_requisition_line_availability").select("available").eq("requisition_line_id", gl.requisition_line_id).maybeSingle();
      if (a && Number(a.available) < q) return invalid(`Supera lo disponible (${a.available}).`);
      const { error } = await owner.db.from("pwa_erp_plan_group_lines").update({ quantity: q }).eq("id", id);
      if (error) throw error;
    }
    refresh();
    return ok("Grupo ajustado. La aprobación vuelve a validar todo.");
  });
