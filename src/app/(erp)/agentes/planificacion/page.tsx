import type { Metadata } from "next";
import { randomUUID } from "node:crypto";
import { pageContext } from "@/lib/erp/context";
import { fmtDate, fmtDateTime, fmtQty } from "@/lib/format";
import { Card, Empty, Notice, PageHeader, Status, Table, Td, inputClass } from "@/components/ui";
import { ActionForm } from "@/components/action-form";
import { RunProgress } from "@/components/run-progress";
import { Dynamic } from "@/components/page-shell";
import { AgentChat } from "@/components/agent-chat";
import { adjustGroupLine, approvePlan, rejectPlan, requestPlan } from "./actions";
import { createRfqFromGroup } from "../cotizaciones/actions";

export const metadata: Metadata = { title: "Agente 3 · Planificación" };

async function Content() {
  const { db, scenario, businessNow } = await pageContext();
  const [{ data: areas }, { data: requesters }, { data: runs }, { data: plans }] = await Promise.all([
    db.from("pwa_erp_areas").select("id, name").eq("scenario_id", scenario.id).order("name"),
    db.from("pwa_erp_requesters").select("id, full_name").eq("scenario_id", scenario.id).order("full_name"),
    db.from("pwa_erp_agent_runs").select("id").eq("scenario_id", scenario.id).eq("agent", "purchase_planning").order("queued_at", { ascending: false }).limit(1),
    db.from("pwa_erp_purchase_plans").select("*").eq("scenario_id", scenario.id).in("status", ["proposed", "approved"]).order("created_at", { ascending: false }).limit(10),
  ]);
  const planIds = (plans ?? []).map((p) => p.id);
  const { data: groups } = planIds.length ? await db.from("pwa_erp_plan_groups").select("*").in("plan_id", planIds).order("group_no") : { data: [] };
  const groupIds = (groups ?? []).map((g) => g.id);
  const { data: glines } = groupIds.length ? await db.from("pwa_erp_plan_group_lines").select("*").in("group_id", groupIds) : { data: [] };
  const rlIds = [...new Set((glines ?? []).map((l) => l.requisition_line_id))];
  const { data: avail } = rlIds.length ? await db.from("pwa_erp_v_requisition_line_availability").select("*").in("requisition_line_id", rlIds) : { data: [] };
  const { data: usedGroups } = groupIds.length ? await db.from("pwa_erp_rfqs").select("plan_group_id, number").in("plan_group_id", groupIds).neq("status", "cancelled") : { data: [] };
  const av = new Map((avail ?? []).map((a) => [a.requisition_line_id, a]));
  const rfqByGroup = new Map((usedGroups ?? []).map((r) => [r.plan_group_id, r.number]));
  const deadline = (() => { const d = new Date(new Date(businessNow).getTime() + 7 * 86400000 - 3 * 3600000); return `${d.toISOString().slice(0, 10)}T12:00`; })();

  return (
    <>
      <Card title="Filtros de necesidades">
        <ActionForm action={requestPlan} hidden={{ nonce: randomUUID() }} submitLabel="Proponer agrupación (Agente 3)" variant="primary" className="grid gap-3 text-sm md:grid-cols-4">
          <label className="text-xs text-slate-600">Áreas
            <select name="area_ids" multiple className={`${inputClass} h-24`}>{(areas ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
          </label>
          <label className="text-xs text-slate-600">Solicitantes
            <select name="requester_ids" multiple className={`${inputClass} h-24`}>{(requesters ?? []).map((r) => <option key={r.id} value={r.id}>{r.full_name}</option>)}</select>
          </label>
          <label className="text-xs text-slate-600">Requerido desde<input type="date" name="required_from" className={inputClass} /></label>
          <label className="text-xs text-slate-600">Requerido hasta<input type="date" name="required_to" className={inputClass} /></label>
        </ActionForm>
        <p className="mt-2 text-xs text-slate-500">La IA agrupa por rubro de compra: junta los artículos que suele vender un mismo proveedor (el rubro del catálogo es una pista; las descripciones libres las clasifica ella) para pedirlos en un solo RFQ. No mira proveedores aprobados. Reglas fijas: 2 o más necesidades por grupo, fechas dentro de 21 días, sin mezclar bienes y servicios ni postergar urgencias (la fecha del grupo es la más temprana). Beneficio cualitativo, sin ahorros inventados. Al convertir en RFQ, cada artículo es un renglón y se invita a los proveedores aprobados en el Agente 1 para alguna necesidad del grupo.</p>
      </Card>
      {runs?.[0] ? <Card title="Última propuesta"><RunProgress runId={runs[0].id} /></Card> : null}
      {(plans ?? []).length ? (plans ?? []).map((p) => (
        <Card key={p.id} title={<>Plan {p.number} <Status kind="plan" value={p.status} /></>}>
          {p.rationale ? <Notice tone="gray">{p.rationale}</Notice> : null}
          <p className="mb-3 text-xs text-slate-500">Datos al {fmtDateTime(p.data_cutoff_at)}{p.reservation_expires_at ? ` · reserva vence ${fmtDateTime(p.reservation_expires_at)}` : ""}</p>
          {(groups ?? []).filter((g) => g.plan_id === p.id).map((g) => {
            const gl = (glines ?? []).filter((l) => l.group_id === g.id);
            const earliest = gl.map((l) => av.get(l.requisition_line_id)?.required_date).filter(Boolean).sort()[0];
            return (
              <div key={g.id} className="mb-4 rounded border border-slate-200 p-3">
                <p className="text-sm font-medium">Grupo {g.group_no} · {g.title} <span className="text-xs text-slate-500">{g.unit ? `(${g.unit}) · ` : ""}fecha límite {fmtDate(earliest)}</span></p>
                <pre className="mt-1 whitespace-pre-wrap font-sans text-xs text-slate-700">{g.grouping_reason}</pre>
                <Table head={["Requisición", "Renglón", "Descripción", "Fecha req.", "Cantidad en grupo", "Disponible", ...(p.status === "proposed" ? ["Ajuste"] : [])]} dense>
                  {gl.map((l) => {
                    const a = av.get(l.requisition_line_id);
                    return (
                      <tr key={l.id}>
                        <Td>{a?.requisition_number}</Td><Td>{a?.line_no}</Td><Td className="max-w-sm">{a?.description}</Td><Td>{fmtDate(a?.required_date)}</Td>
                        <Td>{fmtQty(l.quantity)} {a?.unit}</Td><Td>{fmtQty(a?.available)}</Td>
                        {p.status === "proposed" ? (
                          <Td>
                            <ActionForm action={adjustGroupLine} hidden={{ id: l.id }} submitLabel="Ajustar" small className="flex gap-1">
                              <input name="quantity" type="number" step="any" min="0" defaultValue={String(l.quantity)} className={`${inputClass} w-24 py-1 text-xs`} aria-label="Cantidad (0 = quitar)" />
                            </ActionForm>
                          </Td>
                        ) : null}
                      </tr>
                    );
                  })}
                </Table>
                {p.status === "approved" ? (
                  rfqByGroup.has(g.id) ? <p className="mt-2 text-xs text-slate-600">Convertido en RFQ {rfqByGroup.get(g.id)}.</p> : (
                    <ActionForm action={createRfqFromGroup} hidden={{ group_id: g.id }} submitLabel="Convertir en RFQ" small className="mt-2 flex items-center gap-2 text-xs">
                      <label>Vence <input name="deadline" type="datetime-local" defaultValue={deadline} className={`${inputClass} py-1 text-xs`} /></label>
                    </ActionForm>
                  )
                ) : null}
              </div>
            );
          })}
          {p.status === "proposed" ? (
            <div className="flex flex-wrap gap-4 border-t border-slate-100 pt-3">
              <ActionForm action={approvePlan} hidden={{ plan_id: p.id, version: p.version }} submitLabel="Aprobar plan" variant="primary" className="flex gap-2">
                <input name="note" placeholder="Nota (opcional)" className={`${inputClass} w-56`} />
              </ActionForm>
              <ActionForm action={rejectPlan} hidden={{ plan_id: p.id, version: p.version }} submitLabel="Rechazar" variant="danger" className="flex gap-2">
                <input name="note" required placeholder="Motivo" className={`${inputClass} w-56`} />
              </ActionForm>
            </div>
          ) : null}
        </Card>
      )) : <Empty>No hay planes propuestos ni aprobados. Elegí filtros y pedí una propuesta.</Empty>}
    </>
  );
}

export default function Page() {
  return (
    <>
      <PageHeader title="Agente 3 · Planificación de compras" subtitle="Agrupa necesidades por rubro para cotizarlas juntas al mismo proveedor. El docente aprueba, rechaza o ajusta; aprobar reserva cantidades." />
      <AgentChat agent="planificacion" title="Chat · Agente 3" />
      <Dynamic><Content /></Dynamic>
    </>
  );
}
