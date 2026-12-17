"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { RequisitionSchema, issues, type RequisitionInput } from "@/lib/erp/schemas";
import type { ActionResult } from "@/lib/erp/errors";
import type { ActionData } from "@/lib/erp/action";
import { UNITS } from "@/lib/erp/labels";
import { ActionFeedback } from "@/components/action-form";
import { btnClass, Field, inputClass } from "@/components/ui";
import { saveDraft, submitRequisition } from "./actions";

type Requester = { id: string; full_name: string; area_id: string; cost_center: string | null };
type Area = { id: string; name: string; cost_center: string };
type Item = { id: string; code: string; description: string | null; unit: string | null; specs_text: string };
type Line = NonNullable<RequisitionInput["lines"]>[number] & { key: number };

const emptyLine = (key: number, date: string): Line => ({
  key, catalog_item_id: null, description: "", specs_text: "", quantity: 1, unit: "un", required_date: date, delivery_place: "",
});

function stripKey(l: Line): Omit<Line, "key"> {
  const copy: Partial<Line> = { ...l };
  delete copy.key;
  return copy as Omit<Line, "key">;
}

export function RequisitionForm(props: {
  id: string; requesters: Requester[]; areas: Area[]; items: Item[]; defaultDate: string;
  initial?: Omit<RequisitionInput, "id">;
}) {
  const { requesters, areas, items, defaultDate } = props;
  const first = requesters[0];
  const [head, setHead] = useState({
    requester_id: props.initial?.requester_id ?? first?.id ?? "",
    area_id: props.initial?.area_id ?? first?.area_id ?? areas[0]?.id ?? "",
    cost_center: props.initial?.cost_center ?? first?.cost_center ?? areas.find((a) => a.id === first?.area_id)?.cost_center ?? "",
    destination: props.initial?.destination ?? "",
    justification: props.initial?.justification ?? "",
    priority: (props.initial?.priority ?? "normal") as "low" | "normal" | "high" | "urgent",
  });
  const [lines, setLines] = useState<Line[]>(
    props.initial?.lines?.length ? props.initial.lines.map((l, i) => ({ ...l, key: i })) : [emptyLine(0, defaultDate)],
  );
  const [clientError, setClientError] = useState<string | null>(null);
  const [result, setResult] = useState<ActionResult<ActionData> | null>(null);
  const [pending, start] = useTransition();
  const [submitted, setSubmitted] = useState(false);
  const router = useRouter();

  function setLine(key: number, patch: Partial<Line>) {
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  }

  function pickItem(key: number, itemId: string) {
    const it = items.find((i) => i.id === itemId);
    if (!it) return setLine(key, { catalog_item_id: null });
    setLine(key, { catalog_item_id: it.id, description: it.description ?? "", unit: it.unit ?? "un", specs_text: it.specs_text });
  }

  function run(kind: "draft" | "submit") {
    const payload: RequisitionInput = { id: props.id, ...head, lines: lines.map(stripKey) };
    const parsed = RequisitionSchema.safeParse(payload);
    if (!parsed.success) {
      setClientError(issues(parsed.error));
      return;
    }
    setClientError(null);
    start(async () => {
      const r = kind === "draft" ? await saveDraft(payload) : await submitRequisition(payload);
      setResult(r);
      if (r.ok && kind === "submit") setSubmitted(true);
      if (r.ok && kind === "draft") window.history.replaceState(null, "", `/solicitar-compra?borrador=${props.id}`);
      if (r.ok && kind === "submit") router.prefetch(`/agentes/proveedores?req=${props.id}`);
    });
  }

  const locked = pending || submitted;

  return (
    <div className="space-y-5">
      <div className="grid gap-3 md:grid-cols-3">
        <Field label="Solicitante">
          <select className={inputClass} value={head.requester_id} disabled={locked}
            onChange={(e) => {
              const r = requesters.find((x) => x.id === e.target.value);
              const area = areas.find((a) => a.id === r?.area_id);
              setHead((h) => ({ ...h, requester_id: e.target.value, area_id: r?.area_id ?? h.area_id, cost_center: r?.cost_center ?? area?.cost_center ?? h.cost_center }));
            }}>
            {requesters.map((r) => <option key={r.id} value={r.id}>{r.full_name}</option>)}
          </select>
        </Field>
        <Field label="Área">
          <select className={inputClass} value={head.area_id} disabled={locked}
            onChange={(e) => setHead((h) => ({ ...h, area_id: e.target.value, cost_center: areas.find((a) => a.id === e.target.value)?.cost_center ?? h.cost_center }))}>
            {areas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </Field>
        <Field label="Centro de costo">
          <input className={inputClass} value={head.cost_center} disabled={locked} onChange={(e) => setHead((h) => ({ ...h, cost_center: e.target.value }))} />
        </Field>
        <Field label="Destino / lugar de entrega" className="md:col-span-2">
          <input className={inputClass} value={head.destination} disabled={locked} placeholder="Ej.: Planta 1 · Depósito de mantenimiento"
            onChange={(e) => setHead((h) => ({ ...h, destination: e.target.value }))} />
        </Field>
        <Field label="Prioridad">
          <select className={inputClass} value={head.priority} disabled={locked} onChange={(e) => setHead((h) => ({ ...h, priority: e.target.value as typeof h.priority }))}>
            <option value="low">Baja</option><option value="normal">Normal</option><option value="high">Alta</option><option value="urgent">Urgente</option>
          </select>
        </Field>
        <Field label="Justificación" className="md:col-span-3">
          <textarea className={inputClass} rows={2} value={head.justification} disabled={locked} onChange={(e) => setHead((h) => ({ ...h, justification: e.target.value }))} />
        </Field>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-semibold">Renglones</h3>
        <div className="space-y-3">
          {lines.map((l, idx) => (
            <fieldset key={l.key} className="rounded border border-slate-200 p-3" disabled={locked}>
              <legend className="px-1 text-xs font-medium text-slate-600">Renglón {idx + 1}</legend>
              <div className="grid gap-2 md:grid-cols-6">
                <Field label="Artículo (opcional)" className="md:col-span-2">
                  <select className={inputClass} value={l.catalog_item_id ?? ""} onChange={(e) => pickItem(l.key, e.target.value)}>
                    <option value="">— Sin código —</option>
                    {items.map((i) => <option key={i.id} value={i.id}>{i.code} · {(i.description ?? "").slice(0, 50)}</option>)}
                  </select>
                </Field>
                <Field label="Cantidad">
                  <input className={inputClass} type="number" min="0" step="any" value={String(l.quantity ?? "")} onChange={(e) => setLine(l.key, { quantity: e.target.value === "" ? ("" as unknown as number) : Number(e.target.value) })} />
                </Field>
                <Field label="Unidad">
                  <select className={inputClass} value={l.unit} onChange={(e) => setLine(l.key, { unit: e.target.value })}>
                    {UNITS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
                    {!UNITS.some(([v]) => v === l.unit) ? <option value={l.unit}>{l.unit}</option> : null}
                  </select>
                </Field>
                <Field label="Fecha requerida">
                  <input className={inputClass} type="date" value={l.required_date} onChange={(e) => setLine(l.key, { required_date: e.target.value })} />
                </Field>
                <div className="flex items-end">
                  <button type="button" className={btnClass("ghost", true)} disabled={lines.length === 1}
                    onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>Quitar</button>
                </div>
                <Field label="Descripción técnica (mín. 15 caracteres)" className="md:col-span-3">
                  <textarea className={inputClass} rows={2} value={l.description} onChange={(e) => setLine(l.key, { description: e.target.value })} />
                </Field>
                <Field label="Especificaciones (clave: valor; …)" className="md:col-span-3" hint="Ej.: material: acero inoxidable 304; norma: DIN 933">
                  <textarea className={inputClass} rows={2} value={l.specs_text ?? ""} onChange={(e) => setLine(l.key, { specs_text: e.target.value })} />
                </Field>
              </div>
            </fieldset>
          ))}
        </div>
        <button type="button" className={`${btnClass("secondary", true)} mt-2`} disabled={locked || lines.length >= 50}
          onClick={() => setLines((ls) => [...ls, emptyLine(Math.max(...ls.map((x) => x.key)) + 1, defaultDate)])}>
          + Agregar renglón
        </button>
      </div>

      {clientError ? <p role="alert" className="rounded bg-rose-50 px-2 py-1 text-sm text-rose-800 ring-1 ring-rose-200">{clientError}</p> : null}
      <div className="flex flex-wrap gap-2 border-t border-slate-100 pt-4">
        <button type="button" className={btnClass("secondary")} disabled={locked} onClick={() => run("draft")}>
          {pending ? "Guardando…" : "Guardar borrador"}
        </button>
        <button type="button" className={btnClass("primary")} disabled={locked} onClick={() => run("submit")}>
          {pending ? "Enviando…" : "Enviar requisición"}
        </button>
        <span className="self-center text-xs text-slate-500">El borrador no inicia agentes. Enviar inicia la búsqueda de proveedores.</span>
      </div>
      {result ? <ActionFeedback state={result} /> : null}
    </div>
  );
}
