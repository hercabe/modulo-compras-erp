"use client";

import { Fragment, useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import Link from "next/link";
import type { ActionResult } from "@/lib/erp/errors";
import type { ActionData, FormAction } from "@/lib/erp/action";
import type { AgentKey, ChatMessage, ChatResponse, Proposal, ProposalKind } from "@/lib/agents/chat-types";
import { approveCandidate, requestSourcing, reviewCandidate } from "@/app/(erp)/agentes/proveedores/actions";
import { createRfqFromRequisition, markSentSimulated, requestDrafts, syncInvitations } from "@/app/(erp)/agentes/cotizaciones/actions";
import { approvePlan, rejectPlan, requestPlan } from "@/app/(erp)/agentes/planificacion/actions";
import { requestFollowUp } from "@/app/(erp)/agentes/entregas/actions";
import { grantLateException } from "@/app/(erp)/agentes/comparativas/actions";
import { ActionFeedback } from "./action-form";
import { btnClass, inputClass } from "./ui";

// Cada propuesta del chat se confirma con la MISMA Server Action del botón de la página.
const ACTIONS: Record<ProposalKind, FormAction> = {
  request_sourcing: requestSourcing,
  approve_candidate: approveCandidate,
  review_candidate: reviewCandidate,
  create_rfq_from_requisition: createRfqFromRequisition,
  sync_invitations: syncInvitations,
  request_drafts: requestDrafts,
  mark_sent_simulated: markSentSimulated,
  request_plan: requestPlan,
  approve_plan: approvePlan,
  reject_plan: rejectPlan,
  request_follow_up: requestFollowUp,
  grant_late_exception: grantLateException,
};

const SUGGESTIONS: Record<AgentKey, string[]> = {
  proveedores: [
    "Listame las requisiciones pendientes al día de hoy",
    "Para la REQ 1, dame los proveedores que puedan proveer ese producto",
    "¿Qué proveedores de la REQ 1 no tienen contacto verificado?",
  ],
  cotizaciones: [
    "¿Qué requisiciones están listas para RFQ?",
    "Mostrame el estado de los RFQ abiertos",
    "Creá el RFQ de la REQ 1 con vencimiento en 5 días",
  ],
  planificacion: [
    "¿Qué necesidades disponibles hay para agrupar?",
    "Proponé una agrupación de lo que se requiere este mes",
    "Mostrame los planes propuestos",
  ],
  entregas: [
    "¿Qué entregas están atrasadas hoy?",
    "¿Qué le debe cada proveedor?",
    "Prepará el reclamo de entregas atrasadas al proveedor con más atraso",
  ],
  comparativas: [
    "¿Qué RFQ ya vencieron y tienen comparativa?",
    "Resumime la comparativa del RFQ 1: ¿quién es mejor por renglón?",
    "¿Hay ofertas tardías?",
  ],
};

type UiMessage = ChatMessage & { proposals?: Proposal[]; tools?: string[]; error?: boolean };

/** Texto del modelo: **negrita**, URLs y rutas internas (/agentes/…, /erp/…) como enlaces. */
function RichText({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|(https?:\/\/[^\s)]+)|((?:^|(?<=[\s(]))\/(?:agentes|erp|solicitar-compra|configuracion)[^\s),.;]*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    if (m[1]) parts.push(<strong key={k++}>{m[1]}</strong>);
    else if (m[2]) parts.push(<a key={k++} href={m[2]} target="_blank" rel="noopener noreferrer" className="text-sky-800 underline break-all">{m[2]}</a>);
    else if (m[3]) parts.push(<Link key={k++} href={m[3]} className="text-sky-800 underline break-all">{m[3]}</Link>);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts.map((p, i) => <Fragment key={i}>{p}</Fragment>)}</>;
}

function ProposalCard({ p }: { p: Proposal }) {
  const [state, setState] = useState<ActionResult<ActionData> | null>(null);
  const [pending, start] = useTransition();
  const done = state?.ok === true;
  const run = () =>
    start(async () => {
      const fd = new FormData();
      for (const [k, v] of Object.entries(p.fields)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
      setState(await ACTIONS[p.kind](null, fd));
    });
  return (
    <div className="rounded border border-amber-200 bg-amber-50/60 p-2 text-xs">
      <p className="font-medium text-slate-800">{p.title}</p>
      <p className="mt-0.5 text-slate-600">{p.detail}</p>
      <div className="mt-2 flex items-center gap-2">
        <button type="button" onClick={run} disabled={pending || done} className={btnClass("primary", true)} aria-busy={pending}>
          {pending ? "Procesando…" : done ? "Confirmado" : "Confirmar"}
        </button>
        {!done ? <span className="text-slate-500">Nada se ejecuta hasta que confirmes.</span> : null}
      </div>
      {state ? <ActionFeedback state={state} /> : null}
    </div>
  );
}

/**
 * Chat del agente: el docente pide en lenguaje natural lo mismo que haría con
 * los botones de la página. Las consultas se responden con datos del ERP; las
 * acciones vuelven como propuestas que se confirman con un botón.
 */
export function AgentChat({ agent, title }: { agent: AgentKey; title?: string }) {
  const storageKey = `erp-chat:${agent}`;
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  // La conversación sobrevive a la navegación dentro de la pestaña.
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved) setMessages(JSON.parse(saved) as UiMessage[]);
    } catch { /* sin almacenamiento: chat en memoria */ }
  }, [storageKey]);
  useEffect(() => {
    try { sessionStorage.setItem(storageKey, JSON.stringify(messages.slice(-40))); } catch { /* ignorar */ }
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, storageKey]);

  async function send(text: string) {
    const content = text.trim();
    if (!content || busy) return;
    const next: UiMessage[] = [...messages, { role: "user", content }];
    setMessages(next);
    setInput("");
    setBusy(true);
    try {
      const res = await fetch("/api/agentes/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent, messages: next.filter((m) => !m.error).map(({ role, content }) => ({ role, content })) }),
      });
      const data = (await res.json().catch(() => ({ ok: false, error: `Error ${res.status}` }))) as ChatResponse;
      setMessages((m) => [
        ...m,
        data.ok
          ? { role: "assistant", content: data.reply, proposals: data.proposals, tools: data.toolsUsed }
          : { role: "assistant", content: data.error, error: true },
      ]);
    } catch (e) {
      setMessages((m) => [...m, { role: "assistant", content: `No se pudo conectar: ${(e as Error).message}`, error: true }]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mb-5 rounded-md border border-sky-200 bg-white">
      <header className="flex items-center justify-between gap-2 border-b border-sky-100 bg-sky-50/50 px-4 py-2">
        <h2 className="text-sm font-semibold text-slate-800">{title ?? "Chat con el agente"}</h2>
        {messages.length ? (
          <button type="button" className="text-xs text-slate-500 underline" onClick={() => setMessages([])} disabled={busy}>Nueva conversación</button>
        ) : null}
      </header>
      <div className="p-4">
        {messages.length ? (
          <div ref={listRef} className="mb-3 max-h-[28rem] space-y-3 overflow-y-auto pr-1" aria-live="polite">
            {messages.map((m, i) => (
              <div key={i} className={m.role === "user" ? "flex justify-end" : ""}>
                <div className={`max-w-[85%] whitespace-pre-wrap rounded-md px-3 py-2 text-sm ${m.role === "user" ? "bg-sky-700 text-white" : m.error ? "bg-rose-50 text-rose-800 ring-1 ring-rose-200" : "bg-slate-50 text-slate-800 ring-1 ring-slate-200"}`}>
                  {m.role === "assistant" && !m.error ? <RichText text={m.content} /> : m.content}
                  {m.tools?.length ? <p className="mt-1 text-[11px] text-slate-400">Consultó: {[...new Set(m.tools)].join(", ")}</p> : null}
                </div>
                {m.proposals?.length ? <div className="mt-2 max-w-[85%] space-y-2">{m.proposals.map((p, j) => <ProposalCard key={j} p={p} />)}</div> : null}
              </div>
            ))}
            {busy ? <p className="text-xs text-slate-500">El agente está consultando el ERP…</p> : null}
          </div>
        ) : (
          <div className="mb-3 flex flex-wrap gap-2">
            {SUGGESTIONS[agent].map((s) => (
              <button key={s} type="button" onClick={() => send(s)} className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs text-slate-700 hover:bg-slate-100">{s}</button>
            ))}
          </div>
        )}
        <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); void send(input); }}>
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(input); } }}
            rows={2}
            maxLength={4000}
            placeholder="Escribí una instrucción… (Enter envía, Shift+Enter nueva línea)"
            className={`${inputClass} flex-1 resize-y`}
            disabled={busy}
          />
          <button type="submit" className={btnClass("primary")} disabled={busy || !input.trim()} aria-busy={busy}>{busy ? "…" : "Enviar"}</button>
        </form>
        <p className="mt-1 text-[11px] text-slate-500">Consulta datos del escenario activo. Las acciones se proponen y solo se ejecutan cuando las confirmás. No crea borradores en Gmail, no adjudica ni cancela.</p>
      </div>
    </section>
  );
}
