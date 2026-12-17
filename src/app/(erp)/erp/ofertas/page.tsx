import type { Metadata } from "next";
import Link from "next/link";
import { pageContext, type PageCtx } from "@/lib/erp/context";
import { fmtDate, fmtDateTime, fmtQty } from "@/lib/format";
import { UNITS } from "@/lib/erp/labels";
import { Badge, Card, Empty, Notice, PageHeader, Status, Table, Td, btnClass, inputClass } from "@/components/ui";
import { ActionForm } from "@/components/action-form";
import { Dynamic } from "@/components/page-shell";
import { UploadForm } from "./upload-form";
import { confirmDefaults, createImportMasters, createImportScenario, promoteRequisition, recordQuote, resolveRevision, setCategory } from "./actions";

export const metadata: Metadata = { title: "Ofertas" };

type SP = { tab?: string; rfq?: string; prov?: string; lote?: string; sol?: string; estado?: string; error?: string };

async function Manual({ ctx, sp }: { ctx: PageCtx; sp: SP }) {
  const { db, scenario, businessNow } = ctx;
  const { data: rfqs } = await db.from("pwa_erp_rfqs").select("id, number, subject, deadline_at, status").eq("scenario_id", scenario.id).in("status", ["sent_simulated", "sent_confirmed"]).order("deadline_at", { ascending: false });
  if (!rfqs?.length) return <Empty>No hay RFQ enviados (simulado o confirmado). Las ofertas se cargan sobre un RFQ enviado.</Empty>;
  const rfq = rfqs.find((r) => r.id === sp.rfq) ?? rfqs[0];
  const [{ data: invs }, { data: lines }, { data: quotes }] = await Promise.all([
    db.from("pwa_erp_rfq_invitations").select("supplier_id, supplier:pwa_erp_suppliers(name)").eq("rfq_id", rfq.id).eq("status", "active"),
    db.from("pwa_erp_rfq_lines").select("*").eq("rfq_id", rfq.id).order("line_no"),
    db.from("pwa_erp_supplier_quotes").select("supplier_id, revision, received_at, is_late").eq("rfq_id", rfq.id).eq("is_current", true),
  ]);
  const sups = (invs ?? []).map((i) => ({ id: i.supplier_id, name: (i.supplier as unknown as { name: string } | null)?.name ?? "?" }));
  const sup = sups.find((s) => s.id === sp.prov) ?? sups[0];
  const nowLocal = new Date(new Date(businessNow).getTime() - 3 * 3600000).toISOString().slice(0, 16);
  return (
    <>
      <Card>
        <form className="flex flex-wrap items-end gap-2 text-sm">
          <input type="hidden" name="tab" value="manual" />
          <label><span className="block text-xs text-slate-600">RFQ</span>
            <select name="rfq" defaultValue={rfq.id} className={`${inputClass} w-80`}>{rfqs.map((r) => <option key={r.id} value={r.id}>{r.number} · {r.subject}</option>)}</select>
          </label>
          <label><span className="block text-xs text-slate-600">Proveedor invitado</span>
            <select name="prov" defaultValue={sup?.id} className={`${inputClass} w-64`}>{sups.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
          </label>
          <button className={btnClass("secondary")} type="submit">Elegir</button>
        </form>
        <p className="mt-2 text-xs text-slate-600">Vence {fmtDateTime(rfq.deadline_at)}. Ofertas vigentes: {(quotes ?? []).map((q) => `${sups.find((s) => s.id === q.supplier_id)?.name} (rev. ${q.revision}${q.is_late ? ", tardía" : ""})`).join(" · ") || "ninguna"}</p>
      </Card>
      {sup ? (
        <Card title={`Oferta de ${sup.name}`}>
          <ActionForm action={recordQuote} hidden={{ rfq_id: rfq.id, supplier_id: sup.id }} submitLabel="Registrar oferta" variant="primary" className="space-y-3 text-sm">
            <div className="grid gap-2 md:grid-cols-4">
              <label className="text-xs text-slate-600">Recibida (hora de negocio)<input name="received_at" type="datetime-local" defaultValue={nowLocal} required className={inputClass} /></label>
              <label className="text-xs text-slate-600">Válida hasta<input name="valid_until" type="date" className={inputClass} /></label>
              <label className="text-xs text-slate-600">Condición de pago<input name="payment_terms" placeholder="Ej.: 30 días FF" className={inputClass} /></label>
              <label className="text-xs text-slate-600">Notas<input name="notes" className={inputClass} /></label>
            </div>
            <Table head={["#", "Renglón", "Estado", "Precio", "Base", "IVA", "Alíc. %", "Cant. ofrecida", "Unidad", "Desc. %", "Plazo (días)", "Alternativa"]} dense>
              {(lines ?? []).map((l) => {
                const n = l.line_no;
                return (
                  <tr key={l.id}>
                    <Td>{n}<input type="hidden" name="line_no" value={n} /></Td>
                    <Td className="max-w-56">{l.description}<span className="block text-slate-500">{fmtQty(l.quantity)} {l.unit}</span></Td>
                    <Td><select name={`ln_${n}_status`} defaultValue="quoted" className={`${inputClass} py-1 text-xs`}><option value="quoted">Cotizó</option><option value="not_quoted">No cotizó</option><option value="skip">Sin dato</option></select></Td>
                    <Td><input name={`ln_${n}_price`} inputMode="decimal" placeholder="0,00" className={`${inputClass} w-24 py-1 text-xs`} /></Td>
                    <Td><select name={`ln_${n}_price_basis`} defaultValue="unit" className={`${inputClass} py-1 text-xs`}><option value="unit">Unitario</option><option value="line_total">Total renglón</option><option value="unknown">Desconocida</option></select></Td>
                    <Td><select name={`ln_${n}_vat_treatment`} defaultValue="net" className={`${inputClass} py-1 text-xs`}><option value="net">Neto (+IVA)</option><option value="gross">IVA incluido</option><option value="exempt">Exento</option><option value="unknown">Desconocido</option></select></Td>
                    <Td><input name={`ln_${n}_vat_rate`} defaultValue="21" inputMode="decimal" className={`${inputClass} w-14 py-1 text-xs`} /></Td>
                    <Td><input name={`ln_${n}_offered_quantity`} defaultValue={String(l.quantity)} inputMode="decimal" className={`${inputClass} w-20 py-1 text-xs`} /></Td>
                    <Td><select name={`ln_${n}_unit`} defaultValue={l.unit} className={`${inputClass} py-1 text-xs`}>{UNITS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}{!UNITS.some(([v]) => v === l.unit) ? <option value={l.unit}>{l.unit}</option> : null}</select></Td>
                    <Td><input name={`ln_${n}_discount_pct`} inputMode="decimal" className={`${inputClass} w-14 py-1 text-xs`} /></Td>
                    <Td><input name={`ln_${n}_delivery_days`} inputMode="numeric" className={`${inputClass} w-14 py-1 text-xs`} /></Td>
                    <Td>
                      <label className="flex items-center gap-1"><input type="checkbox" name={`ln_${n}_is_alternative`} value="1" /> Sí</label>
                      <input name={`ln_${n}_alternative_description`} placeholder="Descripción alternativa" className={`${inputClass} mt-1 w-40 py-1 text-xs`} />
                    </Td>
                  </tr>
                );
              })}
            </Table>
            <div className="grid gap-2 md:grid-cols-4">
              <label className="text-xs text-slate-600">Flete (ARS)<input name="freight_amount" inputMode="decimal" className={inputClass} /></label>
              <label className="text-xs text-slate-600">IVA del flete<select name="freight_vat" defaultValue="net" className={inputClass}><option value="net">Neto</option><option value="gross">IVA incluido</option><option value="exempt">Exento</option><option value="unknown">Desconocido</option></select></label>
              <label className="text-xs text-slate-600">Alícuota flete %<input name="freight_vat_rate" defaultValue="21" className={inputClass} /></label>
              <label className="text-xs text-slate-600">Prorrateo<select name="freight_policy" defaultValue="by_line_value" className={inputClass}><option value="by_line_value">Por valor</option><option value="by_quantity">Por cantidad</option><option value="equal">Partes iguales</option><option value="none">No prorratear</option></select></label>
            </div>
            <p className="text-xs text-slate-500">Moneda: solo ARS. «No cotizó» no es precio cero. Volver a cargar la misma oferta no crea otra revisión.</p>
          </ActionForm>
        </Card>
      ) : <Empty>El RFQ no tiene proveedores invitados.</Empty>}
    </>
  );
}

async function Importar({ ctx, sp }: { ctx: PageCtx; sp: SP }) {
  const { db, scenario } = ctx;
  if (scenario.origin !== "import") {
    return (
      <Card title="Escenario de importación">
        {sp.error ? <Notice tone="red">{sp.error}</Notice> : null}
        <p className="mb-3 text-sm text-slate-700">El Excel histórico se importa en un escenario propio (origen «import»), separado de la demo: el reinicio de la demo nunca lo toca. Elegí uno existente en el selector superior o creá uno nuevo.</p>
        <form action={createImportScenario} className="flex flex-wrap items-end gap-2 text-sm">
          <label className="text-xs text-slate-600">Código<input name="code" required pattern="[A-Za-z0-9][A-Za-z0-9_\-]{1,39}" defaultValue="IMPORT-HIST" className={inputClass} /></label>
          <label className="text-xs text-slate-600">Nombre<input name="name" required minLength={3} defaultValue="Histórico de cotizaciones" className={`${inputClass} w-64`} /></label>
          <button className={btnClass("primary")} type="submit">Crear y usar</button>
        </form>
      </Card>
    );
  }
  const { data: batches } = await db.from("pwa_erp_import_batches").select("*").eq("scenario_id", scenario.id).order("created_at", { ascending: false });
  const batch = (batches ?? []).find((b) => b.id === sp.lote) ?? batches?.[0];
  const statuses = ["eligible", "excluded", "needs_mapping", "error", "imported"] as const;
  const counts = batch
    ? await Promise.all(statuses.map((s) => db.from("pwa_erp_import_rows").select("id", { count: "exact", head: true }).eq("batch_id", batch.id).eq("status", s).then((r) => r.count ?? 0)))
    : [];
  const filter = statuses.includes(sp.estado as (typeof statuses)[number]) ? sp.estado! : "needs_mapping";
  const [{ data: preview }, { data: catMap }, { data: areas }, { data: requesters }] = await Promise.all([
    batch ? db.from("pwa_erp_import_rows").select("id, row_number, requisition_code, item_code, rubro, supplier_code, quote_date, currency_original, price_original, status, reasons, version_group_key").eq("batch_id", batch.id).eq("status", filter).order("row_number").limit(60) : Promise.resolve({ data: [] }),
    db.from("pwa_erp_import_category_map").select("*").eq("scenario_id", scenario.id).order("rubro"),
    db.from("pwa_erp_areas").select("id, name").eq("scenario_id", scenario.id),
    db.from("pwa_erp_requesters").select("id, full_name").eq("scenario_id", scenario.id),
  ]);
  const pendingRubros = (catMap ?? []).filter((m) => m.kind === "ambiguous" || !m.confirmed_at);

  return (
    <>
      <Card title="Subir Excel (00_cotizaciones_consolidado.xlsx)">
        <UploadForm />
        <p className="mt-2 text-xs text-slate-500">Máx. 4 MB, hoja «Cotizaciones», 9 columnas exactas. Se procesa en el servidor en bloques de 1.000 filas. El mismo archivo (SHA-256) reutiliza el lote: no duplica. No se renombra USD como ARS: las filas en otra moneda quedan excluidas y se conservan.</p>
      </Card>
      {batch ? (
        <>
          <Card title={`Lote ${batch.file_name} · ${fmtDateTime(batch.created_at)}`} actions={<Badge tone={batch.status === "staged" ? "green" : "amber"}>{batch.status}</Badge>}>
            <div className="mb-3 flex flex-wrap gap-2 text-sm">
              {statuses.map((s, i) => (
                <Link key={s} href={`/erp/ofertas?tab=importar&lote=${batch.id}&estado=${s}`} className={`rounded border px-2 py-1 ${filter === s ? "border-slate-800" : "border-slate-200"}`}>
                  <Status kind="importRow" value={s} /> <b>{counts[i]}</b>
                </Link>
              ))}
              <span className="self-center text-xs text-slate-500">Total esperado {batch.expected_rows}</span>
            </div>
            {preview?.length ? (
              <Table head={["Fila", "Solicitud", "Artículo", "Rubro", "Proveedor", "Fecha cot.", "Moneda", "Precio original", "Motivos", ""]} dense>
                {preview.map((r) => (
                  <tr key={r.id}>
                    <Td>{r.row_number}</Td><Td>{r.requisition_code}</Td><Td>{r.item_code}</Td><Td>{r.rubro}</Td><Td>{r.supplier_code}</Td>
                    <Td>{fmtDate(r.quote_date)}</Td><Td>{r.currency_original}</Td><Td>{r.price_original}</Td>
                    <Td className="max-w-xs">{r.reasons.join(", ")}</Td>
                    <Td>{r.reasons.includes("posible_revision_misma_solicitud_articulo_proveedor") ? (
                      <ActionForm action={resolveRevision} hidden={{ row_id: r.id }} submitLabel="Conservar esta" small />
                    ) : null}</Td>
                  </tr>
                ))}
              </Table>
            ) : <p className="text-xs text-slate-500">Sin filas en este estado.</p>}
          </Card>
          <Card title="Rubros" actions={<ActionForm action={confirmDefaults} submitLabel="Confirmar rubros de bienes por defecto" small />}>
            {pendingRubros.length ? (
              <Table head={["Rubro", "Clasificación", "Fuente", "Decisión"]} dense>
                {pendingRubros.map((m) => (
                  <tr key={m.id}>
                    <Td>{m.rubro}</Td><Td>{({ goods: "Bienes", services: "Servicios", ambiguous: "Ambiguo" } as Record<string, string>)[m.kind]}{m.confirmed_at ? "" : " (sin confirmar)"}</Td><Td>{m.source}</Td>
                    <Td>
                      <ActionForm action={setCategory} hidden={{ rubro: m.rubro }} submitLabel="Aplicar" small className="flex gap-1">
                        <select name="kind" defaultValue={m.kind === "ambiguous" ? "goods" : m.kind} className={`${inputClass} py-1 text-xs`}><option value="goods">Bienes</option><option value="services">Servicios (excluir)</option></select>
                      </ActionForm>
                    </Td>
                  </tr>
                ))}
              </Table>
            ) : <p className="text-xs text-slate-500">Todos los rubros están clasificados y confirmados.</p>}
          </Card>
          {batch.status === "staged" ? <Promotion ctx={ctx} batchId={batch.id} sp={sp} hasMasters={!!areas?.length && !!requesters?.length} areas={areas ?? []} requesters={requesters ?? []} /> : null}
        </>
      ) : <Empty>Todavía no hay lotes en este escenario.</Empty>}
    </>
  );
}

async function Promotion({ ctx, batchId, sp, hasMasters, areas, requesters }: { ctx: PageCtx; batchId: string; sp: SP; hasMasters: boolean; areas: Array<{ id: string; name: string }>; requesters: Array<{ id: string; full_name: string }> }) {
  const { data: eligible } = await ctx.db.from("pwa_erp_import_rows").select("id, requisition_code, item_code, supplier_code, quote_date, intake_date, price_original").eq("batch_id", batchId).eq("status", "eligible").order("requisition_code").limit(3000);
  const byCode = new Map<string, NonNullable<typeof eligible>>();
  for (const r of eligible ?? []) byCode.set(r.requisition_code!, [...(byCode.get(r.requisition_code!) ?? []), r]);
  const code = sp.sol && byCode.has(sp.sol) ? sp.sol : null;
  const rows = code ? byCode.get(code)! : [];
  const items = [...new Set(rows.map((r) => r.item_code!))];
  const minIntake = rows.map((r) => r.intake_date).filter(Boolean).sort()[0];
  const maxQuote = rows.map((r) => r.quote_date).filter(Boolean).sort().at(-1);
  return (
    <Card title="Asistente de promoción (filas elegibles → RFQ simulado con ofertas importadas)">
      {!hasMasters ? (
        <div className="mb-3"><ActionForm action={createImportMasters} submitLabel="Crear área y solicitante genéricos (ficticios)" small /></div>
      ) : null}
      <form className="mb-3 flex flex-wrap items-end gap-2 text-sm">
        <input type="hidden" name="tab" value="importar" /><input type="hidden" name="lote" value={batchId} />
        <label className="text-xs text-slate-600">Solicitud del Excel
          <select name="sol" defaultValue={code ?? ""} className={`${inputClass} w-72`}>
            <option value="">— Elegir —</option>
            {[...byCode.entries()].slice(0, 300).map(([c, list]) => <option key={c} value={c}>{c} · {list.length} filas · {new Set(list.map((r) => r.supplier_code)).size} prov.</option>)}
          </select>
        </label>
        <button className={btnClass("secondary")} type="submit">Preparar</button>
      </form>
      {code && hasMasters ? (
        <ActionForm action={promoteRequisition} hidden={{ batch_id: batchId, requisition_code: code }} submitLabel="Promover" variant="primary" className="space-y-3 text-sm">
          {rows.map((r) => <input key={r.id} type="hidden" name="row" value={`${r.id}|${r.item_code}|${r.quote_date ?? ""}`} />)}
          <p className="text-xs text-slate-600">El Excel no trae descripción técnica, cantidad ni unidad: el docente las define. Proveedores: solo código histórico, sin datos inventados. Precio original sin conversión; base e IVA explícitos (o «desconocido»).</p>
          {items.map((it) => (
            <fieldset key={it} className="grid gap-2 rounded border border-slate-200 p-2 md:grid-cols-6">
              <input type="hidden" name="item_code" value={it} />
              <p className="text-xs font-medium md:col-span-6">Artículo {it} · {rows.filter((r) => r.item_code === it).map((r) => `${r.supplier_code}: ${r.price_original}`).join(" · ")}</p>
              <textarea name={`desc_${it}`} required minLength={15} rows={2} placeholder="Descripción técnica (mín. 15)" className={`${inputClass} md:col-span-4`} />
              <input name={`qty_${it}`} required inputMode="decimal" placeholder="Cantidad" className={inputClass} />
              <select name={`unit_${it}`} defaultValue="un" className={inputClass}>{UNITS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>
            </fieldset>
          ))}
          <div className="grid gap-2 md:grid-cols-4">
            <label className="text-xs text-slate-600">Base de precio<select name="price_basis" defaultValue="unknown" className={inputClass}><option value="unknown">Desconocida</option><option value="unit">Unitario</option><option value="line_total">Total renglón</option></select></label>
            <label className="text-xs text-slate-600">IVA<select name="vat_treatment" defaultValue="unknown" className={inputClass}><option value="unknown">Desconocido</option><option value="net">Neto</option><option value="gross">Incluido</option><option value="exempt">Exento</option></select></label>
            <label className="text-xs text-slate-600">Alícuota %<input name="vat_rate" defaultValue="21" className={inputClass} /></label>
            <label className="text-xs text-slate-600">Destino<input name="destination" defaultValue="Depósito central" className={inputClass} /></label>
            <label className="text-xs text-slate-600">Envío simulado<input name="sent_at" type="date" defaultValue={minIntake ?? ""} required className={inputClass} /></label>
            <label className="text-xs text-slate-600">Vencimiento<input name="deadline_at" type="date" defaultValue={maxQuote ?? ""} required className={inputClass} /></label>
            <label className="text-xs text-slate-600">Área<select name="area_id" className={inputClass}>{areas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
            <label className="text-xs text-slate-600">Solicitante<select name="requester_id" className={inputClass}>{requesters.map((r) => <option key={r.id} value={r.id}>{r.full_name}</option>)}</select></label>
          </div>
          <p className="text-xs text-slate-500">Recepción de cada oferta = fecha de cotización del Excel a las 10:00 (Buenos Aires). Promover dos veces la misma solicitud no duplica.</p>
        </ActionForm>
      ) : null}
    </Card>
  );
}

async function Content({ searchParams }: { searchParams: Promise<SP> }) {
  const ctx = await pageContext();
  const sp = await searchParams;
  const tab = sp.tab === "importar" ? "importar" : "manual";
  return (
    <>
      <div className="mb-4 flex gap-2 text-sm">
        <Link href="/erp/ofertas?tab=manual" className={btnClass(tab === "manual" ? "primary" : "secondary")}>Carga manual</Link>
        <Link href="/erp/ofertas?tab=importar" className={btnClass(tab === "importar" ? "primary" : "secondary")}>Importar Excel</Link>
      </div>
      {tab === "manual" ? <Manual ctx={ctx} sp={sp} /> : <Importar ctx={ctx} sp={sp} />}
    </>
  );
}

export default function Page({ searchParams }: PageProps<"/erp/ofertas">) {
  return (
    <>
      <PageHeader title="Ofertas de proveedores" subtitle="Carga manual por RFQ y proveedor, o importación del Excel histórico con staging y asistente de promoción." />
      <Dynamic><Content searchParams={searchParams as Promise<SP>} /></Dynamic>
    </>
  );
}
