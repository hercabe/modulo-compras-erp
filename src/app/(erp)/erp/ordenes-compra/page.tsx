import type { Metadata } from "next";
import Link from "next/link";
import { randomUUID } from "node:crypto";
import { pageContext, type PageCtx } from "@/lib/erp/context";
import { fmtARS, fmtDate, fmtQty } from "@/lib/format";
import { Card, Empty, PageHeader, Status, Table, Td, btnClass, inputClass } from "@/components/ui";
import { ActionForm } from "@/components/action-form";
import { Dynamic } from "@/components/page-shell";
import { award, cancelPoLine, recordReceipt, voidReceipt } from "./actions";

export const metadata: Metadata = { title: "Órdenes de compra" };

type SP = { rfq?: string; oc?: string };

async function Award({ ctx, rfqId }: { ctx: PageCtx; rfqId: string }) {
  const { db } = ctx;
  const { data: rfq } = await db.from("pwa_erp_rfqs").select("id, number, subject, version, status").eq("id", rfqId).maybeSingle();
  if (!rfq || !["sent_simulated", "sent_confirmed"].includes(rfq.status)) return <Card title="Adjudicación"><p className="text-sm text-slate-600">El RFQ no está disponible para adjudicar ({rfq?.status ?? "inexistente"}).</p></Card>;
  const [{ data: lines }, { data: quotes }, { data: comp }] = await Promise.all([
    db.from("pwa_erp_rfq_lines").select("id, line_no, description, quantity, unit").eq("rfq_id", rfqId).order("line_no"),
    db.from("pwa_erp_supplier_quotes").select("id, supplier_id, is_late, late_exception, supplier:pwa_erp_suppliers(name)").eq("rfq_id", rfqId).eq("is_current", true),
    db.from("pwa_erp_comparisons").select("id").eq("rfq_id", rfqId).eq("is_current", true).maybeSingle(),
  ]);
  const qIds = (quotes ?? []).map((q) => q.id);
  const [{ data: qlines }, { data: clines }] = await Promise.all([
    qIds.length ? db.from("pwa_erp_quote_lines").select("*").in("quote_id", qIds).eq("line_status", "quoted") : Promise.resolve({ data: [] }),
    comp ? db.from("pwa_erp_comparison_lines").select("rfq_line_id, supplier_id, outcome, comparable_total").eq("comparison_id", comp.id) : Promise.resolve({ data: [] }),
  ]);
  const qById = new Map((quotes ?? []).map((q) => [q.id, q]));
  return (
    <Card title={`Adjudicar ${rfq.number} · ${rfq.subject}`}>
      <ActionForm action={award} hidden={{ rfq_id: rfq.id, version: rfq.version, comparison_id: comp?.id, nonce: randomUUID() }} submitLabel="Adjudicar y generar OC" variant="primary"
        confirm="La adjudicación crea órdenes de compra y cierra el RFQ. ¿Continuar?" className="space-y-3 text-sm">
        {(lines ?? []).map((l) => {
          const opts = (qlines ?? []).filter((q) => q.rfq_line_id === l.id);
          return (
            <fieldset key={l.id} className="rounded border border-slate-200 p-2">
              <input type="hidden" name="rfq_line_id" value={l.id} />
              <legend className="px-1 text-xs font-medium">#{l.line_no} {l.description} · {fmtQty(l.quantity)} {l.unit}</legend>
              <div className="space-y-1 text-xs">
                <label className="flex items-center gap-2"><input type="radio" name={`pick_${l.id}`} value="" defaultChecked /> No adjudicar este renglón</label>
                {opts.map((q) => {
                  const quote = qById.get(q.quote_id);
                  const c = (clines ?? []).find((x) => x.rfq_line_id === l.id && x.supplier_id === quote?.supplier_id);
                  const blocked = quote?.is_late && !quote.late_exception;
                  return (
                    <label key={q.id} className={`flex flex-wrap items-center gap-2 ${blocked ? "opacity-50" : ""}`}>
                      <input type="radio" name={`pick_${l.id}`} value={q.id} disabled={!!blocked} />
                      {(quote?.supplier as unknown as { name: string } | null)?.name} · precio {q.price} ({q.price_basis}, IVA {q.vat_treatment}) · ofrece {fmtQty(q.offered_quantity)} {q.unit ?? ""}
                      {c ? <><Status kind="outcome" value={c.outcome} /> {c.comparable_total !== null ? fmtARS(c.comparable_total) : ""}</> : null}
                      {q.is_alternative ? <span className="text-violet-700">Alternativa: {q.alternative_description}</span> : null}
                      {blocked ? <span className="text-rose-700">tardía sin excepción</span> : null}
                    </label>
                  );
                })}
                {!opts.length ? <p className="text-slate-500">Nadie cotizó este renglón.</p> : null}
                <div className="flex gap-2 pt-1">
                  <label>Cantidad <input name={`qty_${l.id}`} defaultValue={String(l.quantity)} inputMode="decimal" className={`${inputClass} w-24 py-1 text-xs`} /></label>
                  <label>Fecha comprometida <input name={`date_${l.id}`} type="date" className={`${inputClass} py-1 text-xs`} /></label>
                </div>
              </div>
            </fieldset>
          );
        })}
        <input name="note" placeholder="Fundamento de la adjudicación (opcional)" className={inputClass} />
        <p className="text-xs text-slate-500">La base vuelve a validar oferta vigente, información suficiente, tardías y cantidades. Lo no adjudicado se libera.</p>
      </ActionForm>
    </Card>
  );
}

async function PoDetail({ ctx, poId }: { ctx: PageCtx; poId: string }) {
  const { db, businessDate } = ctx;
  const { data: po } = await db.from("pwa_erp_purchase_orders").select("*, supplier:pwa_erp_suppliers(name)").eq("id", poId).maybeSingle();
  if (!po) return null;
  const [{ data: lines }, { data: receipts }, { data: polines }] = await Promise.all([
    db.from("pwa_erp_v_po_line_delivery").select("*").eq("po_id", poId).order("line_no"),
    db.from("pwa_erp_receipts").select("*, lines:pwa_erp_receipt_lines(po_line_id, quantity)").eq("po_id", poId).order("receipt_date", { ascending: false }),
    db.from("pwa_erp_purchase_order_lines").select("id, version, status").eq("po_id", poId),
  ]);
  const ver = new Map((polines ?? []).map((l) => [l.id, l]));
  const open = (lines ?? []).filter((l) => Number(l.pending_quantity) > 0 && !["cancelled", "short_closed"].includes(l.delivery_state ?? ""));
  return (
    <Card title={`${po.number} · ${(po.supplier as unknown as { name: string } | null)?.name}`} actions={<Status kind="po" value={po.status} />}>
      <p className="mb-2 text-xs text-slate-600">Fecha {fmtDate(po.order_date)} · origen {po.origin} · moneda {po.currency}{po.award_note ? ` · ${po.award_note}` : ""}</p>
      <Table head={["#", "Descripción", "Precio neto unit.", "Ordenado", "Recibido", "Pendiente", "Comprometida", "Estado", ""]} dense>
        {(lines ?? []).map((l) => {
          const v = ver.get(l.po_line_id!);
          return (
            <tr key={l.po_line_id}>
              <Td>{l.line_no}</Td><Td className="max-w-sm">{l.description}</Td><Td>{fmtARS(l.unit_price)}</Td>
              <Td>{fmtQty(l.ordered_quantity)} {l.unit}</Td><Td>{fmtQty(l.received_quantity)}</Td><Td className="font-medium">{fmtQty(l.pending_quantity)}</Td>
              <Td>{fmtDate(l.committed_date)}</Td><Td><Status kind="delivery" value={l.delivery_state} /></Td>
              <Td>{v && v.status !== "cancelled" && Number(l.pending_quantity) > 0 ? (
                <details><summary className="cursor-pointer text-xs underline">Cancelar</summary>
                  <ActionForm action={cancelPoLine} hidden={{ id: v.id, version: v.version }} submitLabel="Confirmar" small variant="danger" className="mt-1 flex gap-1">
                    <input name="reason" required placeholder="Motivo" className={`${inputClass} w-32 py-1 text-xs`} />
                  </ActionForm>
                </details>
              ) : null}</Td>
            </tr>
          );
        })}
      </Table>
      {open.length ? (
        <div className="mt-4 border-t border-slate-100 pt-3">
          <h3 className="mb-2 text-xs font-semibold uppercase text-slate-600">Registrar recepción (parcial o total)</h3>
          <ActionForm action={recordReceipt} hidden={{ po_id: po.id, nonce: randomUUID() }} submitLabel="Registrar recepción" variant="primary" className="space-y-2 text-sm">
            <div className="flex flex-wrap gap-3">
              {open.map((l) => (
                <label key={l.po_line_id} className="text-xs">
                  <input type="hidden" name="po_line_id" value={l.po_line_id!} />
                  #{l.line_no} (pend. {fmtQty(l.pending_quantity)}) <input name={`rq_${l.po_line_id}`} inputMode="decimal" placeholder="0" className={`${inputClass} w-24 py-1 text-xs`} />
                </label>
              ))}
            </div>
            <div className="flex gap-2">
              <input name="receipt_date" type="date" defaultValue={businessDate} required className={`${inputClass} w-44`} />
              <input name="notes" placeholder="Remito / notas" className={inputClass} />
            </div>
            <p className="text-xs text-slate-500">La base rechaza sobre-recepciones. Reintentar el mismo formulario no duplica.</p>
          </ActionForm>
        </div>
      ) : null}
      <h3 className="mb-1 mt-4 text-xs font-semibold uppercase text-slate-600">Recepciones</h3>
      {receipts?.length ? (
        <Table head={["Número", "Fecha", "Estado", "Renglones", ""]} dense>
          {receipts.map((r) => (
            <tr key={r.id}>
              <Td>{r.number}</Td><Td>{fmtDate(r.receipt_date)}</Td><Td>{r.status === "valid" ? "Válida" : `Anulada: ${r.void_reason ?? ""}`}</Td>
              <Td>{(r.lines as unknown as Array<{ quantity: number }>).map((x) => fmtQty(x.quantity)).join(" · ")}</Td>
              <Td>{r.status === "valid" ? (
                <ActionForm action={voidReceipt} hidden={{ id: r.id, version: r.version }} submitLabel="Anular" small variant="danger" className="flex gap-1">
                  <input name="reason" required placeholder="Motivo" className={`${inputClass} w-32 py-1 text-xs`} />
                </ActionForm>
              ) : null}</Td>
            </tr>
          ))}
        </Table>
      ) : <p className="text-xs text-slate-500">Sin recepciones.</p>}
    </Card>
  );
}

async function Content({ searchParams }: { searchParams: Promise<SP> }) {
  const ctx = await pageContext();
  const sp = await searchParams;
  const { db, scenario } = ctx;
  const [{ data: awardable }, { data: pos }] = await Promise.all([
    db.from("pwa_erp_rfqs").select("id, number, subject").eq("scenario_id", scenario.id).in("status", ["sent_simulated", "sent_confirmed"]).order("deadline_at"),
    db.from("pwa_erp_purchase_orders").select("id, number, status, order_date, origin, supplier:pwa_erp_suppliers(name)").eq("scenario_id", scenario.id).order("created_at", { ascending: false }).limit(100),
  ]);
  return (
    <>
      <Card title="Adjudicación">
        {awardable?.length ? (
          <form className="flex flex-wrap items-end gap-2 text-sm">
            <select name="rfq" defaultValue={sp.rfq ?? ""} className={`${inputClass} w-96`}>
              <option value="">— Elegir RFQ enviado —</option>
              {awardable.map((r) => <option key={r.id} value={r.id}>{r.number} · {r.subject}</option>)}
            </select>
            <button className={btnClass("secondary")} type="submit">Preparar adjudicación</button>
            <Link className="self-center text-xs underline" href="/agentes/comparativas">Ver comparativas</Link>
          </form>
        ) : <p className="text-sm text-slate-600">No hay RFQ enviados pendientes de adjudicar.</p>}
      </Card>
      {sp.rfq ? <Award ctx={ctx} rfqId={sp.rfq} /> : null}
      <Card title="Órdenes de compra">
        {pos?.length ? (
          <Table head={["Número", "Proveedor", "Estado", "Fecha", "Origen"]}>
            {pos.map((p) => (
              <tr key={p.id} className={p.id === sp.oc ? "bg-sky-50" : ""}>
                <Td><Link className="font-medium text-sky-800 underline" href={`/erp/ordenes-compra?oc=${p.id}`}>{p.number}</Link></Td>
                <Td>{(p.supplier as unknown as { name: string } | null)?.name}</Td>
                <Td><Status kind="po" value={p.status} /></Td><Td>{fmtDate(p.order_date)}</Td><Td>{p.origin}</Td>
              </tr>
            ))}
          </Table>
        ) : <Empty>No hay órdenes de compra.</Empty>}
      </Card>
      {sp.oc ? <PoDetail ctx={ctx} poId={sp.oc} /> : null}
    </>
  );
}

export default function Page({ searchParams }: PageProps<"/erp/ordenes-compra">) {
  return (
    <>
      <PageHeader title="Órdenes de compra" subtitle="Adjudicación simple por renglón, recepciones parciales y su anulación." />
      <Dynamic><Content searchParams={searchParams as Promise<SP>} /></Dynamic>
    </>
  );
}
