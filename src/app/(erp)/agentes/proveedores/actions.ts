"use server";

import { refresh } from "next/cache";
import { ownerAction, ok, invalid, str, int, type FormAction } from "@/lib/erp/action";
import { safePublicUrl } from "@/lib/ai/evidence";
import { validEmail } from "@/lib/gmail/mime";
import { dispatchRun } from "@/lib/runtime/dispatch";

/** Inicia (o repite) la búsqueda de cualquier requisición, sea cual sea su estado. Si hay una en curso, se reutiliza. */
export const requestSourcing: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const { data, error } = await owner.db.rpc("pwa_erp_request_sourcing", { p_requisition_id: str(form, "requisition_id") });
    if (error) throw error;
    const res = data as { run_id: string; created: boolean; number: string };
    // Si el despacho falla, la ejecución queda en cola y su progreso muestra el motivo.
    if (res.created) await dispatchRun(res.run_id, owner.db);
    refresh();
    return ok(res.created ? `Búsqueda de proveedores de ${res.number} iniciada. Los resultados aparecen solos, en 2 a 3 minutos.` : `${res.number} ya tiene una búsqueda en curso.`);
  });

/** Aprobación humana por proveedor y renglón (el agente nunca aprueba). */
export const approveCandidate: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const lineIds = form.getAll("line_ids").map(String).filter(Boolean);
    if (!lineIds.length) return invalid("Marcá al menos un renglón para aprobar.");
    const { data, error } = await owner.db.rpc("pwa_erp_approve_sourcing", {
      p_candidate_id: str(form, "candidate_id"), p_expected_version: int(form, "version"),
      p_requisition_line_ids: lineIds, p_note: str(form, "note") || undefined,
    });
    if (error) throw error;
    const res = data as { requisition_status: string; lines_without_supplier: number };
    refresh();
    return ok(
      res.lines_without_supplier
        ? `Aprobado. Quedan ${res.lines_without_supplier} renglón(es) sin proveedor aprobado.`
        : "Aprobado. Todos los renglones tienen proveedor: la requisición está lista para RFQ.",
      { href: "/agentes/cotizaciones" },
    );
  });

export const reviewCandidate: FormAction = async (_p, form) =>
  ownerAction(async ({ owner }) => {
    const decision = str(form, "decision");
    if (decision !== "rejected" && decision !== "needs_information") return invalid("Decisión inválida.");
    const note = str(form, "note");
    if (note.length < 3) return invalid("Indicá un motivo breve.");
    const { error } = await owner.db.rpc("pwa_erp_review_sourcing_candidate", {
      p_candidate_id: str(form, "candidate_id"), p_expected_version: int(form, "version"), p_decision: decision, p_note: note,
    });
    if (error) throw error;
    refresh();
    return ok(decision === "rejected" ? "Candidato rechazado." : "Marcado como «falta información».");
  });

/** Contacto verificado manualmente por el docente (nunca deducido del dominio). */
export const addContact: FormAction = async (_p, form) =>
  ownerAction(async ({ owner, scenario }) => {
    const email = str(form, "email").toLowerCase();
    if (!validEmail(email)) return invalid("Email inválido.");
    const url = safePublicUrl(str(form, "source_url"));
    if (!url) return invalid("Indicá la URL pública (http/https) donde verificaste el contacto.");
    const supplierId = str(form, "supplier_id");
    const { data: existingPrimary } = await owner.db.from("pwa_erp_supplier_contacts").select("id").eq("supplier_id", supplierId).eq("is_primary", true).eq("active", true).maybeSingle();
    const { error } = await owner.db.from("pwa_erp_supplier_contacts").insert({
      scenario_id: scenario.id, supplier_id: supplierId, email, full_name: str(form, "full_name") || null,
      role: str(form, "role") || null, phone: str(form, "phone") || null, source: "manual", source_url: url, is_primary: !existingPrimary,
    });
    if (error) throw error;
    refresh();
    return ok("Contacto registrado como verificado por el docente.");
  });
