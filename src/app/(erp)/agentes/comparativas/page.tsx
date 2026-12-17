import type { Metadata } from "next";
import Link from "next/link";
import { pageContext } from "@/lib/erp/context";
import { fmtARS, fmtDate, fmtDateTime, fmtQty } from "@/lib/format";
import { Badge, Card, Empty, LinkButton, Notice, PageHeader, Status, Table, Td, inputClass } from "@/components/ui";
import { ActionForm } from "@/components/action-form";
import { RunProgress } from "@/components/run-progress";
import { Dynamic } from "@/components/page-shell";
import { AgentChat } from "@/components/agent-chat";
import { SweepOnEntry } from "../../erp/sweep-on-entry";
import { grantLateException } from "./actions";

export const metadata: Metadata = { title: "Agente 5 · Comparativas" };

async function Content({ searchParams }: { searchParams: Promise<{ rfq?: string }> }) {
  const { db, scenario, businessNow } = await pageContext();
  const sp = await searchParams;
  const { data: rfqs } = await db.from("pwa_erp_rfqs").select("id, number, subject, status, deadline_at, revision").eq("scenario_id", scenario.id)
    .in("status", ["sent_simulated", "sent_confirmed", "closed"]).order("deadline_at", { ascending: false }).limit(100);
  if (!rfqs?.length) return <Empty>No hay RFQ enviados. Las comparativas se generan cuando vence un RFQ con envío simulado o confirmado.</Empty>;
  const rfq = rfqs.find((r) => r.id === sp.rfq) ?? rfqs.find((r) => r.deadline_at <= businessNow && r.status !== "closed") ?? rfqs[0];
  const [{ data: lines }, { data: invs }, { data: comp }, { data: quotes }, { data: runs }] = await Promise.all([
    db.from("pwa_erp_rfq_lines").select("id, line_no, description, quantity, unit").eq("rfq_id", rfq.id).order("line_no"),
    db.from("pwa_erp_rfq_invitations").select("supplier_id, supplier:pwa_erp_suppliers(name, origin)").eq("rfq_id", rfq.id).eq("status", "active"),
    db.from("pwa_erp_comparisons").select("*").eq("rfq_id", rfq.id).eq("is_current", true).maybeSingle(),
    db.from("pwa_erp_supplier_quotes").select("id, supplier_id, revision, received_at, is_late, late_exception, late_exception_reason, version, origin, payment_terms, valid_until").eq("rfq_id", rfq.id).eq("is_current", true),
    db.from("pwa_erp_agent_runs").select("id").eq("agent", "comparison").eq("entity_id", rfq.id).order("queued_at", { ascending: false }).limit(1),
  ]);
  const { data: clines } = comp ? await db.from("pwa_erp_comparison_lines").select("*").eq("comparison_id", comp.id) : { data: [] };
  const sups = (invs ?? []).map((i) => ({ id: i.supplier_id, name: (i.supplier as unknown as { name: string } | null)?.name ?? "?" }));
  const cell = (lineId: string, supId: string) => (clines ?? []).find((c) => c.rfq_line_id === lineId && c.supplier_id === supId);
  const due = rfq.deadline_at <= businessNow;
  const summary = (comp?.result as { summary?: Record<string, unknown> } | null)?.summary;

  return (
    <>
      <Card>
        <form className="flex flex-wrap items-end gap-2 text-sm">
          <label><span className="block text-xs text-slate-600">RFQ</span>
            <select name="rfq" defaultValue={rfq.id} className={`${inputClass} w-96`}>
              {rfqs.map((r) => <option key={r.id} value={r.id}>{r.number} · {r.subject} · vence {fmtDate(r.deadline_at)}</option>)}
            </select>
          </label>
          <button className="rounded border border-slate-300 bg-white px-3 py-1.5" type="submit">Ver</button>
        </form>
      </Card>
      {!due ? <Notice tone="blue">Este RFQ vence el {fmtDateTime(rfq.deadline_at)}: la comparativa se genera al vencer (hora de negocio del escenario).</Notice> : null}
      {runs?.[0] ? <Card title="Cálculo y comentario"><RunProgress runId={runs[0].id} /></Card> : null}
      <Card title={`Matriz por ítem y proveedor${comp ? ` · ${comp.algorithm_version}` : ""}`}
        actions={comp ? <LinkButton href={`/erp/ordenes-compra?rfq=${rfq.id}`}>Adjudicar (decisión del docente)</LinkButton> : null}>
        {comp ? (
          <>
            <p className="mb-2 text-xs text-slate-500">Corte de datos {fmtDateTime(comp.data_cutoff_at)} · neto sin IVA + costos comunes prorrateados. «No cotizó» no es cero. Las alternativas técnicas y las ofertas tardías sin excepción se muestran aparte del ranking.</p>
            <Table head={["Renglón", ...sups.map((s) => s.name)]}>
              {(lines ?? []).map((l) => (
                <tr key={l.id}>
                  <Td className="min-w-48"><b>#{l.line_no}</b> {l.description}<span className="block text-xs text-slate-500">{fmtQty(l.quantity)} {l.unit}</span></Td>
                  {sups.map((s) => {
                    const c = cell(l.id, s.id);
                    if (!c) return <Td key={s.id}><span className="text-xs text-slate-400">—</span></Td>;
                    return (
                      <Td key={s.id} className="min-w-40 text-xs">
                        <Status kind="outcome" value={c.outcome} />{c.rank ? <span className="ml-1 text-slate-500">#{c.rank}</span> : null}
                        {c.comparable_total !== null ? <p className="mt-1 font-medium">{fmtARS(c.comparable_total)}</p> : null}
                        {c.unit_net_price !== null ? <p className="text-slate-600">Unit. neto {fmtARS(c.unit_net_price)}{c.normalized_quantity !== null ? ` × ${fmtQty(c.normalized_quantity)}` : ""}</p> : null}
                        {c.allocated_charges ? <p className="text-slate-600">Costos prorrateados {fmtARS(c.allocated_charges)}</p> : null}
                        {c.diff_vs_best_pct ? <p className="text-slate-600">+{Number(c.diff_vs_best_pct).toFixed(1)} % vs. mejor</p> : null}
                        {c.coverage_pct !== null && Number(c.coverage_pct) < 100 ? <p className="text-amber-800">Cubre {Number(c.coverage_pct).toFixed(0)} %</p> : null}
                        {c.reasons?.length ? <p className="text-slate-500">{c.reasons.join(" · ")}</p> : null}
                      </Td>
                    );
                  })}
                </tr>
              ))}
            </Table>
            {summary ? <p className="mt-2 text-xs text-slate-600">Ofertas consideradas: {String(summary.quotes_considered ?? summary.quotes ?? "—")}</p> : null}
            <div className="mt-4 rounded border border-slate-200 bg-slate-50 p-3 text-sm">
              <p className="mb-1 text-xs font-semibold uppercase text-slate-600">Observaciones (máx. 5 puntos; no declara ganador global ni adjudica)</p>
              {comp.ai_comment ? <pre className="whitespace-pre-wrap font-sans text-sm">{comp.ai_comment}</pre> : <p className="text-xs text-slate-500">Comentario pendiente.</p>}
            </div>
          </>
        ) : <Empty>{due ? "Sin comparativa vigente todavía. Usá «Revisar vencidos» para registrarla." : "El RFQ aún no venció."}</Empty>}
      </Card>
      <Card title={`Ofertas vigentes · ${quotes?.length ?? 0} de ${sups.length} invitados`}>
        {quotes?.length ? (
          <Table head={["Proveedor", "Recibida", "Revisión", "Origen", "Pago", "Validez", "Tardía"]}>
            {quotes.map((q) => (
              <tr key={q.id}>
                <Td>{sups.find((s) => s.id === q.supplier_id)?.name}</Td>
                <Td>{fmtDateTime(q.received_at)}</Td>
                <Td>{q.revision}</Td>
                <Td>{q.origin}</Td>
                <Td>{q.payment_terms}</Td>
                <Td>{fmtDate(q.valid_until)}</Td>
                <Td>
                  {q.is_late ? (q.late_exception ? <Badge tone="amber" title={q.late_exception_reason ?? ""}>Tardía con excepción</Badge> : (
                    <>
                      <Badge tone="red">Tardía (excluida)</Badge>
                      <ActionForm action={grantLateException} hidden={{ quote_id: q.id, version: q.version }} submitLabel="Registrar excepción" small className="mt-1 flex gap-1">
                        <input name="reason" required placeholder="Motivo" className={`${inputClass} w-40 py-1 text-xs`} />
                      </ActionForm>
                    </>
                  )) : "No"}
                </Td>
              </tr>
            ))}
          </Table>
        ) : <Empty>Ninguna oferta registrada: la comparativa igual se genera (todos «no cotizó»). Cargá ofertas en <Link className="underline" href="/erp/ofertas">Ofertas</Link>.</Empty>}
      </Card>
    </>
  );
}

export default function Page({ searchParams }: PageProps<"/agentes/comparativas">) {
  return (
    <>
      <PageHeader title="Agente 5 · Comparativas" subtitle="Cálculo determinístico por ítem y proveedor al vencer el RFQ (funciona con 0 o 1 respuestas). La IA solo comenta; adjudicar es una decisión del docente."
        actions={<SweepOnEntry auto={false} />} />
      <AgentChat agent="comparativas" title="Chat · Agente 5" />
      <Dynamic><Content searchParams={searchParams as Promise<{ rfq?: string }>} /></Dynamic>
    </>
  );
}
