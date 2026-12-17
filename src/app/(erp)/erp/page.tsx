import type { Metadata } from "next";
import Link from "next/link";
import { pageContext } from "@/lib/erp/context";
import { fmtDate, fmtDateTime } from "@/lib/format";
import { Card, Empty, PageHeader, Stat, Status, Table, Td } from "@/components/ui";
import { Dynamic } from "@/components/page-shell";
import { SweepOnEntry } from "./sweep-on-entry";

export const metadata: Metadata = { title: "Tablero" };

const AGENT_PAGE: Record<string, string> = {
  sourcing: "/agentes/proveedores", purchase_planning: "/agentes/planificacion", rfq_drafting: "/agentes/cotizaciones",
  comparison: "/agentes/comparativas", delivery_follow_up: "/agentes/entregas",
};

async function Dashboard() {
  const { db, scenario, businessDate, businessNow } = await pageContext();
  const sid = scenario.id;
  const count = (q: PromiseLike<{ count: number | null }>) => q.then((r) => r.count ?? 0);
  const [reqDraft, reqOpen, candPending, rfqDrafts, rfqDue, overdue, runsActive, runsFailed, runs] = await Promise.all([
    count(db.from("pwa_erp_requisitions").select("id", { count: "exact", head: true }).eq("scenario_id", sid).eq("status", "draft")),
    count(db.from("pwa_erp_requisitions").select("id", { count: "exact", head: true }).eq("scenario_id", sid).in("status", ["submitted", "in_sourcing", "ready_for_rfq"])),
    count(db.from("pwa_erp_sourcing_candidates").select("id", { count: "exact", head: true }).eq("scenario_id", sid).eq("is_current", true).eq("status", "pending_review")),
    count(db.from("pwa_erp_rfqs").select("id", { count: "exact", head: true }).eq("scenario_id", sid).in("status", ["draft", "drafts_ready"])),
    count(db.from("pwa_erp_rfqs").select("id", { count: "exact", head: true }).eq("scenario_id", sid).in("status", ["sent_simulated", "sent_confirmed"]).lte("deadline_at", businessNow)),
    count(db.from("pwa_erp_v_po_line_delivery").select("po_line_id", { count: "exact", head: true }).eq("scenario_id", sid).eq("is_overdue", true)),
    count(db.from("pwa_erp_agent_runs").select("id", { count: "exact", head: true }).eq("scenario_id", sid).in("status", ["queued", "running"])),
    count(db.from("pwa_erp_agent_runs").select("id", { count: "exact", head: true }).eq("scenario_id", sid).in("status", ["failed", "needs_reconciliation"])),
    db.from("pwa_erp_agent_runs").select("id, agent, status, trigger_kind, queued_at, finished_at, error_message, dispatch_status").eq("scenario_id", sid).order("queued_at", { ascending: false }).limit(12),
  ]);

  return (
    <>
      <PageHeader
        title="Tablero de Compras"
        subtitle={<>Escenario <b>{scenario.code}</b> · fecha de negocio {fmtDate(businessDate)}. Al entrar se revisan automáticamente los pedidos de cotización vencidos (operación idempotente).</>}
        actions={<SweepOnEntry />}
      />
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Requisiciones en borrador" value={reqDraft} href="/erp/requisiciones?estado=draft" />
        <Stat label="Requisiciones abiertas" value={reqOpen} href="/erp/requisiciones" />
        <Stat label="Candidatos por revisar" value={candPending} href="/agentes/proveedores" tone={candPending ? "amber" : undefined} />
        <Stat label="RFQ en preparación" value={rfqDrafts} href="/agentes/cotizaciones" />
        <Stat label="RFQ vencidos (para comparar)" value={rfqDue} href="/agentes/comparativas" tone={rfqDue ? "amber" : undefined} />
        <Stat label="Renglones de OC atrasados" value={overdue} href="/agentes/entregas" tone={overdue ? "red" : undefined} />
        <Stat label="Agentes en curso" value={runsActive} />
        <Stat label="Ejecuciones con error" value={runsFailed} tone={runsFailed ? "red" : undefined} />
      </div>
      <Card title="Últimas ejecuciones de agentes">
        {runs.data?.length ? (
          <Table head={["Agente", "Estado", "Origen", "Encolada", "Fin", "Detalle"]}>
            {runs.data.map((r) => (
              <tr key={r.id}>
                <Td><Link className="underline" href={AGENT_PAGE[r.agent] ?? "/erp"}><Status kind="agent" value={r.agent} /></Link></Td>
                <Td>
                  <Status kind="run" value={r.status} />
                  {r.status === "queued" && r.dispatch_status !== "dispatched" ? <span className="ml-1 text-xs text-amber-700">(sin iniciar)</span> : null}
                </Td>
                <Td>{r.trigger_kind === "automatic" ? "Automática" : "Manual"}</Td>
                <Td>{fmtDateTime(r.queued_at)}</Td>
                <Td>{fmtDateTime(r.finished_at)}</Td>
                <Td className="max-w-md text-xs text-rose-700">{r.error_message}</Td>
              </tr>
            ))}
          </Table>
        ) : (
          <Empty action={<Link className="underline" href="/solicitar-compra">Crear una requisición</Link>}>
            Todavía no hay ejecuciones. Al enviar una requisición se inicia la búsqueda de proveedores.
          </Empty>
        )}
      </Card>
    </>
  );
}

export default function Page() {
  return (
    <Dynamic>
      <Dashboard />
    </Dynamic>
  );
}
