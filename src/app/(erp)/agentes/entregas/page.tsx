import type { Metadata } from "next";
import Link from "next/link";
import { pageContext } from "@/lib/erp/context";
import { fmtDate, fmtQty } from "@/lib/format";
import { Badge, Card, Empty, PageHeader, Status, Table, Td, btnClass, inputClass } from "@/components/ui";
import { ActionForm } from "@/components/action-form";
import { RunProgress } from "@/components/run-progress";
import { AutoRefresh } from "@/components/auto-refresh";
import { Dynamic } from "@/components/page-shell";
import { AgentChat } from "@/components/agent-chat";
import { MailDraftList } from "../mail-drafts";
import { requestFollowUp } from "./actions";

export const metadata: Metadata = { title: "Agente 4 · Seguimiento de entregas" };

type SP = { proveedor?: string; desde?: string; hasta?: string; modo?: string };

async function Content({ searchParams }: { searchParams: Promise<SP> }) {
  const { db, scenario, businessDate } = await pageContext();
  const sp = await searchParams;
  const onlyOverdue = sp.modo !== "todas";
  let q = db.from("pwa_erp_v_po_line_delivery").select("*").eq("scenario_id", scenario.id).gt("pending_quantity", 0).not("delivery_state", "in", "(cancelled,short_closed,complete)");
  if (onlyOverdue) q = q.eq("is_overdue", true);
  if (sp.proveedor) q = q.eq("supplier_id", sp.proveedor);
  if (sp.desde) q = q.gte("committed_date", sp.desde);
  if (sp.hasta) q = q.lte("committed_date", sp.hasta);
  const [{ data: rows }, { data: suppliers }, { data: drafts }, { data: runs }] = await Promise.all([
    q.order("committed_date", { ascending: true, nullsFirst: true }).limit(500),
    db.from("pwa_erp_suppliers").select("id, name, origin").eq("scenario_id", scenario.id).neq("origin", "historical_code_only").order("name"),
    db.from("pwa_erp_mail_drafts").select("*").eq("scenario_id", scenario.id).eq("kind", "follow_up").neq("status", "stale").order("created_at", { ascending: false }).limit(20),
    db.from("pwa_erp_agent_runs").select("id").eq("scenario_id", scenario.id).eq("agent", "delivery_follow_up").order("queued_at", { ascending: false }).limit(1),
  ]);
  const supIds = [...new Set((rows ?? []).map((r) => r.supplier_id!))];
  const { data: contacts } = supIds.length ? await db.from("pwa_erp_supplier_contacts").select("supplier_id, email, is_primary").in("supplier_id", supIds).eq("active", true) : { data: [] };
  const supName = new Map((suppliers ?? []).map((s) => [s.id, s.name]));
  const contactOf = (id: string) => (contacts ?? []).find((c) => c.supplier_id === id && c.is_primary) ?? (contacts ?? []).find((c) => c.supplier_id === id);
  const bySupplier = new Map<string, NonNullable<typeof rows>>();
  for (const r of rows ?? []) bySupplier.set(r.supplier_id!, [...(bySupplier.get(r.supplier_id!) ?? []), r]);
  const busy = (drafts ?? []).some((d) => d.status === "creating" || d.status === "needs_reconciliation");

  return (
    <>
      <Card>
        <form className="flex flex-wrap items-end gap-2 text-sm">
          <label><span className="block text-xs text-slate-600">Proveedor</span>
            <select name="proveedor" defaultValue={sp.proveedor ?? ""} className={inputClass}><option value="">Todos</option>{(suppliers ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
          </label>
          <label><span className="block text-xs text-slate-600">Comprometida desde</span><input type="date" name="desde" defaultValue={sp.desde ?? ""} className={inputClass} /></label>
          <label><span className="block text-xs text-slate-600">hasta</span><input type="date" name="hasta" defaultValue={sp.hasta ?? ""} className={inputClass} /></label>
          <label><span className="block text-xs text-slate-600">Mostrar</span>
            <select name="modo" defaultValue={onlyOverdue ? "atrasadas" : "todas"} className={inputClass}><option value="atrasadas">Solo atrasadas</option><option value="todas">Todas las pendientes</option></select>
          </label>
          <button className={btnClass("secondary")} type="submit">Filtrar</button>
          <Link className={btnClass("ghost")} href="/agentes/entregas">Limpiar</Link>
        </form>
        <p className="mt-2 text-xs text-slate-500">Fecha de negocio {fmtDate(businessDate)}. Pendiente = ordenado − recibido válido: un parcial reclama solo el saldo. Las fechas se comparan por día de negocio.</p>
      </Card>
      {bySupplier.size ? [...bySupplier.entries()].map(([sid, list]) => {
        const c = contactOf(sid);
        return (
          <Card key={sid} title={<>{supName.get(sid) ?? "Proveedor"} <span className="text-xs font-normal text-slate-500">{c ? `· ${c.email}` : ""}</span></>}>
            <ActionForm action={requestFollowUp} hidden={{ supplier_id: sid }} submitLabel="Generar borrador de reclamo" variant="primary" disabled={!c}
              disabledReason="Sin contacto verificado: no se puede generar el correo" className="space-y-2">
              <Table head={["", "OC", "#", "Descripción", "Ordenado", "Recibido", "Pendiente", "Comprometida", "Estado", "Días de atraso"]} dense>
                {list.map((r) => (
                  <tr key={r.po_line_id}>
                    <Td><input type="checkbox" name="po_line_ids" value={r.po_line_id!} defaultChecked={r.is_overdue ?? false} aria-label={`Seleccionar renglón ${r.line_no}`} /></Td>
                    <Td>{r.po_number}</Td><Td>{r.line_no}</Td><Td className="max-w-sm">{r.description}</Td>
                    <Td>{fmtQty(r.ordered_quantity)} {r.unit}</Td><Td>{fmtQty(r.received_quantity)}</Td><Td className="font-medium">{fmtQty(r.pending_quantity)}</Td>
                    <Td>{r.committed_date ? fmtDate(r.committed_date) : <Badge tone="amber">Sin fecha comprometida</Badge>}</Td>
                    <Td><Status kind="delivery" value={r.delivery_state} /></Td>
                    <Td>{r.is_overdue ? r.days_overdue : ""}</Td>
                  </tr>
                ))}
              </Table>
              <label className="flex items-center gap-1 text-xs text-slate-600"><input type="checkbox" name="new_revision" value="1" /> Crear una nueva revisión aunque ya exista un reclamo idéntico</label>
              {!c ? <p className="text-xs text-rose-700">Sin contacto verificado: no se puede generar el correo.</p> : null}
            </ActionForm>
          </Card>
        );
      }) : <Empty>{onlyOverdue ? "No hay renglones atrasados con esos filtros." : "No hay renglones pendientes con esos filtros."}</Empty>}
      {runs?.[0] ? <Card title="Última redacción de reclamo"><RunProgress runId={runs[0].id} /></Card> : null}
      <Card title="Borradores de reclamo" actions={<AutoRefresh active={busy} />}>
        {drafts?.length ? <MailDraftList drafts={drafts} /> : <Empty>Todavía no hay reclamos redactados.</Empty>}
      </Card>
    </>
  );
}

export default function Page({ searchParams }: PageProps<"/agentes/entregas">) {
  return (
    <>
      <PageHeader title="Agente 4 · Seguimiento de entregas" subtitle="Reclama solo el saldo pendiente de cada renglón de OC. Las líneas futuras se incluyen como pedido de confirmación. Un correo por proveedor." />
      <AgentChat agent="entregas" title="Chat · Agente 4" />
      <Dynamic><Content searchParams={searchParams as Promise<SP>} /></Dynamic>
    </>
  );
}
