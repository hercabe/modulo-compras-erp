"use server";

import { refresh } from "next/cache";
import { ownerAction, ok, invalid, type ActionData } from "@/lib/erp/action";
import { RequisitionSchema, issues, parseSpecs } from "@/lib/erp/schemas";
import type { ActionResult } from "@/lib/erp/errors";
import { dispatchRun } from "@/lib/runtime/dispatch";
import type { Owner } from "@/lib/auth";
import type { Scenario } from "@/lib/erp/scenario";

type Saved = { id: string; number: string; version: number };

/**
 * Guarda el borrador (crear o actualizar). El id lo genera el servidor al
 * renderizar el formulario: un doble envío reutiliza la misma requisición.
 * Guardar un borrador NUNCA dispara agentes.
 */
async function saveDraftCore(owner: Owner, scenario: Scenario, raw: unknown): Promise<Saved> {
  const parsed = RequisitionSchema.safeParse(raw);
  if (!parsed.success) throw Object.assign(new Error(issues(parsed.error)), { code: "validation" });
  const r = parsed.data;
  const db = owner.db;
  const header = {
    requester_id: r.requester_id, area_id: r.area_id, cost_center: r.cost_center, destination: r.destination,
    justification: r.justification || null, priority: r.priority,
  };
  const { data: existing } = await db.from("pwa_erp_requisitions").select("id, status, scenario_id").eq("id", r.id).maybeSingle();
  if (existing && existing.scenario_id !== scenario.id) throw new Error("La requisición pertenece a otro escenario.");
  if (existing && existing.status !== "draft") {
    throw Object.assign(new Error("La requisición ya fue enviada: los cambios se hacen como revisión de renglón."), { code: "P0001" });
  }
  if (!existing) {
    const { error } = await db.from("pwa_erp_requisitions").insert({
      // `number` lo asigna el trigger (contador bloqueado); el valor enviado se ignora.
      id: r.id, scenario_id: scenario.id, number: "(asignado por la base)", ...header,
    });
    if (error && error.code !== "23505") throw error;
  } else {
    const { error } = await db.from("pwa_erp_requisitions").update(header).eq("id", r.id).eq("status", "draft");
    if (error) throw error;
  }
  // Renglones del borrador: se reemplazan completos (solo permitido en borrador).
  const { error: delErr } = await db.from("pwa_erp_requisition_lines").delete().eq("requisition_id", r.id);
  if (delErr) throw delErr;
  const { error: insErr } = await db.from("pwa_erp_requisition_lines").insert(
    r.lines.map((l, i) => ({
      scenario_id: scenario.id, requisition_id: r.id, line_no: i + 1, catalog_item_id: l.catalog_item_id ?? null,
      description: l.description, quantity: l.quantity, unit: l.unit, required_date: l.required_date,
      delivery_place: l.delivery_place || r.destination, specs: parseSpecs(l.specs_text ?? ""),
    })),
  );
  if (insErr) throw insErr;
  const { data: saved, error } = await db.from("pwa_erp_requisitions").select("id, number, version").eq("id", r.id).single();
  if (error) throw error;
  return saved;
}

export async function saveDraft(raw: unknown): Promise<ActionResult<ActionData>> {
  return ownerAction(async ({ owner, scenario }) => {
    const s = await saveDraftCore(owner, scenario, raw);
    // Sin refresh(): el formulario conserva su estado y la URL pasa a ?borrador=<id>.
    return ok(`Borrador ${s.number} guardado. No se inició ningún agente.`, { id: s.id, href: `/erp/requisiciones/${s.id}` });
  });
}

/** Enviar: guarda, llama a la RPC transaccional (idempotente) e inicia la búsqueda. */
export async function submitRequisition(raw: unknown): Promise<ActionResult<ActionData>> {
  return ownerAction(async ({ owner, scenario }) => {
    const s = await saveDraftCore(owner, scenario, raw);
    const { data, error } = await owner.db.rpc("pwa_erp_submit_requisition", {
      p_requisition_id: s.id, p_expected_version: s.version, p_idempotency_key: `submit:${s.id}`,
    });
    if (error) throw error;
    const res = data as { number: string; run_id: string | null; replayed: boolean };
    if (res.run_id && !res.replayed) await dispatchRun(res.run_id, owner.db);
    return ok(
      `Requisición ${res.number} enviada. ${res.replayed ? "(ya estaba enviada: no se duplicó)" : "Se inició la búsqueda de proveedores."}`,
      { id: s.id, runId: res.run_id ?? undefined, href: `/agentes/proveedores?req=${s.id}` },
    );
  });
}

/** Envío de un borrador ya guardado (desde el detalle). */
export async function submitSaved(_prev: unknown, form: FormData): Promise<ActionResult<ActionData>> {
  return ownerAction(async ({ owner }) => {
    const id = String(form.get("id") ?? "");
    const version = Number(form.get("version"));
    if (!id || !Number.isFinite(version)) return invalid("Datos incompletos");
    const { data, error } = await owner.db.rpc("pwa_erp_submit_requisition", {
      p_requisition_id: id, p_expected_version: version, p_idempotency_key: `submit:${id}`,
    });
    if (error) throw error;
    const res = data as { number: string; run_id: string | null; replayed: boolean };
    if (res.run_id && !res.replayed) await dispatchRun(res.run_id, owner.db);
    refresh();
    return ok(`Requisición ${res.number} enviada.`, { runId: res.run_id ?? undefined, href: `/agentes/proveedores?req=${id}` });
  });
}
