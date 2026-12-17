import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { pageContext } from "@/lib/erp/context";
import { fmtDate, fmtDateTime, fmtQty, fmtSpecs } from "@/lib/format";
import { specsToText } from "@/lib/erp/schemas";
import { UNITS } from "@/lib/erp/labels";
import { Card, LinkButton, Notice, PageHeader, Status, Table, Td, inputClass } from "@/components/ui";
import { ActionForm } from "@/components/action-form";
import { RunProgress } from "@/components/run-progress";
import { Dynamic } from "@/components/page-shell";
import { cancelRequisition, deleteDraft, reviseLine } from "../actions";
import { submitSaved } from "../../../solicitar-compra/actions";

export const metadata: Metadata = { title: "Requisición" };

async function Detail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { db, scenario } = await pageContext();
  const { data: req } = await db.from("pwa_erp_requisitions").select("*").eq("id", id).eq("scenario_id", scenario.id).maybeSingle();
  if (!req) notFound();
  const [{ data: lines }, { data: avail }, { data: requester }, { data: area }, { data: runs }, { data: audit }] = await Promise.all([
    db.from("pwa_erp_requisition_lines").select("*").eq("requisition_id", id).order("line_no"),
    db.from("pwa_erp_v_requisition_line_availability").select("*").eq("requisition_id", id),
    db.from("pwa_erp_requesters").select("full_name").eq("id", req.requester_id).maybeSingle(),
    db.from("pwa_erp_areas").select("name").eq("id", req.area_id).maybeSingle(),
    db.from("pwa_erp_agent_runs").select("id, status, entity_version, queued_at").eq("entity_id", id).eq("agent", "sourcing").order("queued_at", { ascending: false }).limit(5),
    db.from("pwa_erp_audit_events").select("id, occurred_at, action, from_status, to_status, changes").eq("entity_id", id).order("occurred_at", { ascending: false }).limit(10),
  ]);
  const av = new Map((avail ?? []).map((a) => [a.requisition_line_id, a]));
  const isDraft = req.status === "draft";
  const revisable = ["submitted", "in_sourcing", "ready_for_rfq"].includes(req.status);
  const lastRun = runs?.[0];

  return (
    <>
      <PageHeader
        title={`Requisición ${req.number}`}
        subtitle={<>Solicitante: {requester?.full_name} · Área: {area?.name} · CC {req.cost_center} · Destino: {req.destination}</>}
        actions={
          <>
            <Status kind="requisition" value={req.status} />
            <Status kind="priority" value={req.priority} />
            {!isDraft ? <LinkButton href={`/agentes/proveedores?req=${req.id}`}>Ver proveedores</LinkButton> : null}
          </>
        }
      />
      {req.justification ? <Notice tone="gray" title="Justificación">{req.justification}</Notice> : null}
      {isDraft ? (
        <Card title="Borrador" actions={<LinkButton href={`/solicitar-compra?borrador=${req.id}`}>Editar</LinkButton>}>
          <div className="flex flex-wrap items-start gap-4">
            <ActionForm action={submitSaved} hidden={{ id: req.id, version: req.version }} submitLabel="Enviar requisición" variant="primary" pendingLabel="Enviando…" />
            <ActionForm action={deleteDraft} hidden={{ id: req.id }} submitLabel="Eliminar borrador" variant="danger" confirm="¿Eliminar este borrador? No afecta otros documentos." />
          </div>
          <p className="mt-2 text-xs text-slate-500">Un borrador no inicia agentes. Al enviarlo se inicia automáticamente la búsqueda de proveedores.</p>
        </Card>
      ) : null}
      {lastRun ? (
        <Card title={`Búsqueda de proveedores (requisitos v${lastRun.entity_version ?? "?"})`}>
          <RunProgress runId={lastRun.id} />
        </Card>
      ) : null}
      <Card title={`Renglones · requisitos v${req.requirements_version}`}>
        <Table head={["#", "Descripción técnica", "Especificaciones", "Cantidad", "Fecha req.", "Estado", "Disponible", "En RFQ", "Ordenado", ...(revisable ? ["Revisión"] : [])]}>
          {(lines ?? []).map((l) => {
            const a = av.get(l.id);
            return (
              <tr key={l.id}>
                <Td>{l.line_no}</Td>
                <Td className="max-w-sm">{l.description}<span className="block text-xs text-slate-500">v{l.requirements_version}</span></Td>
                <Td className="max-w-xs text-xs">{fmtSpecs(l.specs)}</Td>
                <Td className="whitespace-nowrap">{fmtQty(l.quantity)} {l.unit}</Td>
                <Td>{fmtDate(l.required_date)}</Td>
                <Td>{l.status === "active" ? "Activo" : "Cancelado"}</Td>
                <Td>{fmtQty(a?.available)}</Td>
                <Td>{fmtQty(a?.in_rfq)}</Td>
                <Td>{fmtQty(a?.ordered)}</Td>
                {revisable ? (
                  <Td>
                    <details>
                      <summary className="cursor-pointer text-xs text-sky-800 underline">Revisar</summary>
                      <ActionForm action={reviseLine} hidden={{ line_id: l.id, version: l.version }} submitLabel="Registrar revisión" small
                        confirm="Un cambio material invalida aprobaciones y búsquedas de este renglón. ¿Continuar?" className="mt-2 grid w-80 gap-1.5">
                        <textarea name="description" defaultValue={l.description} rows={2} className={inputClass} aria-label="Descripción" />
                        <input name="specs_text" defaultValue={specsToText(l.specs)} className={inputClass} aria-label="Especificaciones" />
                        <div className="flex gap-1.5">
                          <input name="quantity" type="number" step="any" min="0" defaultValue={String(l.quantity)} className={inputClass} aria-label="Cantidad" />
                          <select name="unit" defaultValue={l.unit} className={inputClass} aria-label="Unidad">
                            {UNITS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
                            {!UNITS.some(([v]) => v === l.unit) ? <option value={l.unit}>{l.unit}</option> : null}
                          </select>
                        </div>
                        <input name="required_date" type="date" defaultValue={l.required_date ?? ""} className={inputClass} aria-label="Fecha requerida" />
                        <input name="reason" placeholder="Motivo de la revisión" required className={inputClass} />
                      </ActionForm>
                    </details>
                  </Td>
                ) : null}
              </tr>
            );
          })}
        </Table>
      </Card>
      {revisable ? (
        <Card title="Cancelar requisición">
          <ActionForm action={cancelRequisition} hidden={{ id: req.id, version: req.version }} submitLabel="Cancelar requisición" variant="danger"
            confirm="¿Cancelar la requisición? Se liberan sus reservas." className="flex flex-wrap items-center gap-2">
            <input name="reason" placeholder="Motivo" required className={`${inputClass} w-80`} />
          </ActionForm>
        </Card>
      ) : null}
      <Card title="Historial">
        {audit?.length ? (
          <ul className="space-y-1 text-xs text-slate-700">
            {audit.map((e) => (
              <li key={e.id}>{fmtDateTime(e.occurred_at)} · {e.action}{e.from_status ? ` (${e.from_status} → ${e.to_status})` : ""}</li>
            ))}
          </ul>
        ) : <p className="text-xs text-slate-500">Sin eventos.</p>}
        <p className="mt-2 text-xs"><Link className="underline" href="/erp/requisiciones">← Volver a la bandeja</Link></p>
      </Card>
    </>
  );
}

export default function Page({ params }: PageProps<"/erp/requisiciones/[id]">) {
  return (
    <Dynamic>
      <Detail params={params} />
    </Dynamic>
  );
}
