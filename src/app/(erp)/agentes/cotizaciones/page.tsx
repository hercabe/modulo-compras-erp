import type { Metadata } from "next";
import Link from "next/link";
import { pageContext } from "@/lib/erp/context";
import { fmtDate, fmtDateTime, fmtQty, fmtSpecs } from "@/lib/format";
import { Badge, Card, Empty, ExtLink, Notice, PageHeader, Status, Table, Td, inputClass } from "@/components/ui";
import { ActionForm } from "@/components/action-form";
import { RunProgress } from "@/components/run-progress";
import { AutoRefresh } from "@/components/auto-refresh";
import { Dynamic } from "@/components/page-shell";
import { AgentChat } from "@/components/agent-chat";
import { MailDraftList } from "../mail-drafts";
import {
  cancelRfq, confirmSent, createRfqFromGroup, createRfqFromRequisition, markSentSimulated, reopenRfq, requestDrafts, syncInvitations,
} from "./actions";

export const metadata: Metadata = { title: "Agente 2 · Pedidos de cotización" };

function plusDaysLocal(iso: string, days: number) {
  const d = new Date(new Date(iso).getTime() + days * 86400000 - 3 * 3600000);
  return `${d.toISOString().slice(0, 10)}T12:00`;
}

async function Content({ searchParams }: { searchParams: Promise<{ rfq?: string; req?: string }> }) {
  const { db, scenario, businessNow } = await pageContext();
  const sp = await searchParams;
  const defDeadline = plusDaysLocal(businessNow, 7);
  const [{ data: ready }, { data: groups }, { data: rfqs }] = await Promise.all([
    db.from("pwa_erp_requisitions").select("id, number, destination").eq("scenario_id", scenario.id).eq("status", "ready_for_rfq").order("submitted_at"),
    db.from("pwa_erp_plan_groups").select("id, title, unit, plan:pwa_erp_purchase_plans!inner(number, status)").eq("scenario_id", scenario.id).eq("plan.status", "approved"),
    db.from("pwa_erp_rfqs").select("id, number, revision, subject, status, deadline_at, origin, version").eq("scenario_id", scenario.id).in("status", ["draft", "drafts_ready", "sent_simulated", "sent_confirmed"]).order("created_at", { ascending: false }).limit(100),
  ]);
  // Si se llega desde el Agente 1 con ?req=, se abre el RFQ de esa requisición (si ya existe)
  // o se deja preseleccionada en «Crear RFQ desde requisición lista».
  const { data: fromReq } = sp.req
    ? await db.from("pwa_erp_requisitions").select("id, number, status, requirements_version").eq("id", sp.req).eq("scenario_id", scenario.id).maybeSingle()
    : { data: null };
  const { data: reqRfq } = fromReq
    ? await db.from("pwa_erp_rfqs").select("id, number, status").eq("scenario_id", scenario.id)
        .eq("create_idempotency_key", `rfq:req:${fromReq.id}:v${fromReq.requirements_version}`).neq("status", "cancelled").maybeSingle()
    : { data: null };
  const reqIsReady = !!fromReq && (ready ?? []).some((r) => r.id === fromReq.id);
  const rfq = (rfqs ?? []).find((r) => r.id === sp.rfq)
    ?? (reqRfq ? (rfqs ?? []).find((r) => r.id === reqRfq.id) : undefined)
    ?? (rfqs ?? []).find((r) => r.status === "draft" || r.status === "drafts_ready") ?? null;

  return (
    <>
      {fromReq ? (
        reqRfq ? (
          <Notice tone="blue">
            {fromReq.number} ya tiene el {reqRfq.number} ({reqRfq.status}). Se muestra abajo: {reqRfq.status === "draft" ? "redactá los correos en borrador desde ahí." : "revisá su estado y los borradores."}
          </Notice>
        ) : reqIsReady ? (
          <Notice tone="green">{fromReq.number} está lista: completá el vencimiento y creá el RFQ. Después vas a poder redactar los correos en borrador.</Notice>
        ) : (
          <Notice tone="amber">
            {fromReq.number} todavía no tiene proveedor aprobado en todos sus renglones (estado: {fromReq.status}). Volvé al{" "}
            <Link className="underline" href={`/agentes/proveedores?req=${fromReq.id}`}>Agente 1</Link> para aprobar los que faltan.
          </Notice>
        )
      ) : null}
      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Crear RFQ desde requisición lista">
          {ready?.length ? (
            <ActionForm action={createRfqFromRequisition} submitLabel="Crear o reutilizar RFQ" variant="primary" className="grid gap-2 text-sm">
              <select name="requisition_id" defaultValue={reqIsReady ? fromReq!.id : undefined} className={inputClass}>{ready.map((r) => <option key={r.id} value={r.id}>{r.number} · {r.destination}</option>)}</select>
              <input name="subject" placeholder="Asunto (opcional)" className={inputClass} />
              <label className="text-xs text-slate-600">Vencimiento (hora de Buenos Aires)
                <input name="deadline" type="datetime-local" defaultValue={defDeadline} className={inputClass} required />
              </label>
              <textarea name="conditions" rows={2} placeholder="Condiciones (opcional): forma de pago, entrega, etc." className={inputClass} />
            </ActionForm>
          ) : <Empty>No hay requisiciones con todos sus renglones aprobados. Aprobá proveedores en el <Link className="underline" href="/agentes/proveedores">Agente 1</Link>.</Empty>}
        </Card>
        <Card title="Crear RFQ desde grupo de plan aprobado">
          {groups?.length ? (
            <ActionForm action={createRfqFromGroup} submitLabel="Convertir grupo en RFQ" className="grid gap-2 text-sm">
              <select name="group_id" className={inputClass}>
                {groups.map((g) => <option key={g.id} value={g.id}>{(g.plan as unknown as { number: string }).number} · {g.title}</option>)}
              </select>
              <label className="text-xs text-slate-600">Vencimiento (hora de Buenos Aires)
                <input name="deadline" type="datetime-local" defaultValue={defDeadline} className={inputClass} required />
              </label>
            </ActionForm>
          ) : <Empty>No hay grupos de planes aprobados. Ver <Link className="underline" href="/agentes/planificacion">Agente 3</Link>.</Empty>}
        </Card>
      </div>
      <Card title="RFQ abiertos">
        {rfqs?.length ? (
          <Table head={["Número", "Asunto", "Estado", "Vence", "Origen"]}>
            {rfqs.map((r) => (
              <tr key={r.id} className={r.id === rfq?.id ? "bg-sky-50" : ""}>
                <Td><Link className="font-medium text-sky-800 underline" href={`/agentes/cotizaciones?rfq=${r.id}`}>{r.number}</Link> <span className="text-xs text-slate-500">rev. {r.revision}</span></Td>
                <Td>{r.subject}</Td>
                <Td><Status kind="rfq" value={r.status} /></Td>
                <Td>{fmtDateTime(r.deadline_at)}</Td>
                <Td>{({ manual: "Manual", plan: "Plan", import: "Importación", seed: "Semilla" } as Record<string, string>)[r.origin] ?? r.origin}</Td>
              </tr>
            ))}
          </Table>
        ) : <Empty>No hay RFQ abiertos.</Empty>}
      </Card>
      {rfq ? <RfqDetail rfqId={rfq.id} /> : null}
    </>
  );
}

async function RfqDetail({ rfqId }: { rfqId: string }) {
  const { db } = await pageContext();
  const { data: rfq } = await db.from("pwa_erp_rfqs").select("*").eq("id", rfqId).single();
  if (!rfq) return null;
  const [{ data: lines }, { data: invs }, { data: drafts }, { data: runs }] = await Promise.all([
    db.from("pwa_erp_rfq_lines").select("*").eq("rfq_id", rfqId).order("line_no"),
    db.from("pwa_erp_rfq_invitations").select("id, supplier_id, contact_email, status, selection_origin, supplier:pwa_erp_suppliers(name, origin)").eq("rfq_id", rfqId),
    db.from("pwa_erp_mail_drafts").select("*").eq("rfq_id", rfqId).eq("kind", "rfq").order("created_at", { ascending: false }),
    db.from("pwa_erp_agent_runs").select("id").eq("agent", "rfq_drafting").eq("entity_id", rfqId).order("queued_at", { ascending: false }).limit(1),
  ]);
  const current = (drafts ?? []).filter((d) => d.status !== "stale");
  const stale = (drafts ?? []).filter((d) => d.status === "stale");
  const busy = current.some((d) => d.status === "creating" || d.status === "needs_reconciliation");
  const missingContact = (invs ?? []).filter((i) => i.status === "active" && !i.contact_email);
  return (
    <>
      <Card title={`${rfq.number} · ${rfq.subject}`} actions={<Status kind="rfq" value={rfq.status} />}>
        <p className="mb-3 text-xs text-slate-600">Vence {fmtDateTime(rfq.deadline_at)} (Buenos Aires) · revisión {rfq.revision}{rfq.conditions ? ` · Condiciones: ${rfq.conditions}` : ""}</p>
        <Table head={["#", "Descripción", "Especificaciones", "Cantidad", "Lugar", "Fecha requerida"]} dense>
          {(lines ?? []).map((l) => (
            <tr key={l.id}><Td>{l.line_no}</Td><Td>{l.description}</Td><Td>{fmtSpecs(l.specs)}</Td><Td>{fmtQty(l.quantity)} {l.unit}</Td><Td>{l.delivery_place}</Td><Td>{fmtDate(l.required_date)}</Td></tr>
          ))}
        </Table>
        <h3 className="mb-1 mt-4 text-xs font-semibold uppercase text-slate-600">Proveedores invitados</h3>
        <ul className="text-sm">
          {(invs ?? []).map((i) => {
            const s = i.supplier as unknown as { name: string; origin: string } | null;
            return <li key={i.id}>{s?.name} — {i.contact_email ?? <Badge tone="red">sin contacto: no se redacta</Badge>} {s ? <Status kind="origin" value={s.origin} /> : null}</li>;
          })}
        </ul>
        {missingContact.length ? (
          <Notice tone="amber">
            {missingContact.length} proveedor/es sin email: no se les redacta correo y no bloquean el RFQ. Para incluirlos, cargá el contacto en{" "}
            <Link className="underline" href="/agentes/proveedores">Agente 1 · Proveedores</Link> («Cargar contacto verificado») y volvé a redactar: el email se toma solo.
          </Notice>
        ) : null}
        <div className="mt-4 flex flex-wrap items-start gap-3 border-t border-slate-100 pt-3">
          {rfq.status === "draft" ? (
            <>
              <ActionForm action={syncInvitations} hidden={{ rfq_id: rfq.id }} submitLabel="Sumar proveedores aprobados" />
              <ActionForm action={requestDrafts} hidden={{ rfq_id: rfq.id, version: rfq.version }} submitLabel={current.length ? "Volver a redactar (nueva versión)" : "Redactar correos (Agente 2)"} variant="primary" />
              <ActionForm action={markSentSimulated} hidden={{ rfq_id: rfq.id, version: rfq.version }} submitLabel="Marcar envío simulado" confirm="Marca el RFQ como enviado en forma simulada (no envía correos). ¿Continuar?" />
            </>
          ) : null}
          {rfq.status === "drafts_ready" ? (
            <>
              <ActionForm action={confirmSent} hidden={{ rfq_id: rfq.id, version: rfq.version }} submitLabel="Confirmar envío manual" variant="primary" confirm="¿Confirmás que enviaste vos los correos desde Gmail?" />
              <ActionForm action={reopenRfq} hidden={{ rfq_id: rfq.id, version: rfq.version }} submitLabel="Reabrir" className="flex gap-2">
                <input name="reason" required placeholder="Motivo" className={`${inputClass} w-48`} />
              </ActionForm>
            </>
          ) : null}
          {["draft", "drafts_ready"].includes(rfq.status) ? (
            <ActionForm action={cancelRfq} hidden={{ rfq_id: rfq.id, version: rfq.version }} submitLabel="Cancelar RFQ" variant="danger" confirm="¿Cancelar el RFQ?" className="flex gap-2">
              <input name="reason" required placeholder="Motivo" className={`${inputClass} w-48`} />
            </ActionForm>
          ) : null}
          <ExtLink href="https://mail.google.com/mail/#drafts">Abrir borradores de Gmail</ExtLink>
        </div>
        <p className="mt-2 text-xs text-slate-500">Esta aplicación nunca envía correos: solo crea borradores en la cuenta del docente. No hay botón ni API de envío.</p>
      </Card>
      {runs?.[0] ? <Card title="Redacción"><RunProgress runId={runs[0].id} /></Card> : null}
      <Card title={`Correos (uno por proveedor) · ${current.length}`} actions={<AutoRefresh active={busy} />}>
        {current.length ? (
          <MailDraftList drafts={current} />
        ) : <Empty>Sin correos redactados. Usá «Redactar correos» con el RFQ en borrador.</Empty>}
        {stale.length ? <p className="mt-3 text-xs text-slate-500">{stale.length} borrador(es) anteriores quedaron desactualizados (no se borran de Gmail).</p> : null}
      </Card>
    </>
  );
}

export default function Page({ searchParams }: PageProps<"/agentes/cotizaciones">) {
  return (
    <>
      <PageHeader
        title="Agente 2 · Pedidos de cotización (RFQ)"
        subtitle="Después de aprobar proveedores: crear o reutilizar el RFQ, redactar un correo por proveedor (sin mezclar destinatarios), revisar y crear borradores en Gmail. Nunca se envía nada."
      />
      <AgentChat agent="cotizaciones" title="Chat · Agente 2" />
      <Dynamic>
        <Content searchParams={searchParams as Promise<{ rfq?: string; req?: string }>} />
      </Dynamic>
    </>
  );
}
