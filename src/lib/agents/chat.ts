import "server-only";
import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { Owner } from "@/lib/auth";
import type { Scenario } from "@/lib/erp/scenario";
import { describeDbError } from "@/lib/erp/errors";
import { chatTurn } from "@/lib/ai/claude";
import { fmtDate, fmtDateTime } from "@/lib/format";
import type { AgentKey, ChatMessage, Proposal } from "./chat-types";

// Chat de los agentes: el docente da instrucciones en lenguaje natural.
// - Herramientas de CONSULTA: se ejecutan acá con la sesión del docente (RLS) y
//   el escenario activo. Solo lectura.
// - Herramientas «proponer_*»: NO escriben nada. Resuelven números y nombres a
//   ids/versiones y devuelven una propuesta que el docente confirma con un botón
//   (la misma Server Action de la página, que revalida todo).
// - Fuera del chat: crear en Gmail, adjudicar, cancelar, editar borradores.

type Db = Owner["db"];
type Ctx = { db: Db; scenario: Scenario; businessDate: string; businessNow: string; proposals: Proposal[] };

class ToolError extends Error {}

const MAX_TOOL_ROUNDS = 8;
const MAX_HISTORY = 20;

// ---------------------------------------------------------------- utilidades

const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/** "12", "req 12", "REQ-000012" → "REQ-000012". */
function docNumber(prefix: string, raw: string): string {
  const s = String(raw ?? "").trim().toUpperCase();
  const m = /(\d+)\s*$/.exec(s);
  return m ? `${prefix}-${m[1].padStart(6, "0")}` : s;
}

function pickByName<T extends { name: string }>(list: T[], wanted: string, what: string): T {
  const w = fold(wanted);
  if (!w) throw new ToolError(`Indicá el ${what}.`);
  const exact = list.filter((x) => fold(x.name) === w);
  if (exact.length === 1) return exact[0];
  const partial = list.filter((x) => fold(x.name).includes(w) || w.includes(fold(x.name)));
  if (partial.length === 1) return partial[0];
  if (!partial.length) throw new ToolError(`No encontré el ${what} «${wanted}». Opciones: ${list.map((x) => x.name).slice(0, 15).join(", ") || "ninguna"}.`);
  throw new ToolError(`«${wanted}» es ambiguo: ${partial.map((x) => x.name).join(", ")}. ¿Cuál?`);
}

const short = (s: string | null | undefined, n = 90) => (!s ? "" : s.length > n ? `${s.slice(0, n)}…` : s);

/** Fecha de negocio + días, a las 12:00 de Buenos Aires, en formato del formulario. */
function plusDaysLocal(iso: string, days: number) {
  const d = new Date(new Date(iso).getTime() + days * 86400000 - 3 * 3600000);
  return `${d.toISOString().slice(0, 10)}T12:00`;
}

async function findRequisition(ctx: Ctx, raw: string) {
  const number = docNumber("REQ", raw);
  const { data } = await ctx.db.from("pwa_erp_requisitions").select("*").eq("scenario_id", ctx.scenario.id).eq("number", number).maybeSingle();
  if (data) return data;
  const { data: like } = await ctx.db.from("pwa_erp_requisitions").select("*").eq("scenario_id", ctx.scenario.id).ilike("number", `%${String(raw).trim()}%`).limit(5);
  if (like?.length === 1) return like[0];
  if (like && like.length > 1) throw new ToolError(`Varias requisiciones coinciden: ${like.map((r) => r.number).join(", ")}.`);
  throw new ToolError(`No existe la requisición ${number} en el escenario activo.`);
}

async function findRfq(ctx: Ctx, raw: string) {
  const number = docNumber("RFQ", raw);
  const { data } = await ctx.db.from("pwa_erp_rfqs").select("*").eq("scenario_id", ctx.scenario.id).eq("number", number).maybeSingle();
  if (!data) throw new ToolError(`No existe el RFQ ${number} en el escenario activo.`);
  return data;
}

async function findPlan(ctx: Ctx, raw: string) {
  const number = docNumber("PLAN", raw);
  const { data } = await ctx.db.from("pwa_erp_purchase_plans").select("*").eq("scenario_id", ctx.scenario.id).eq("number", number).maybeSingle();
  if (!data) throw new ToolError(`No existe el plan ${number} en el escenario activo.`);
  return data;
}

async function suppliersByIds(ctx: Ctx, ids: string[]) {
  if (!ids.length) return new Map<string, { id: string; name: string; origin: string; website: string | null; address: string | null; locality: string | null; partido: string | null }>();
  const { data } = await ctx.db.from("pwa_erp_suppliers").select("id, name, origin, website, address, locality, partido").in("id", ids);
  return new Map((data ?? []).map((s) => [s.id, s]));
}

async function primaryContacts(ctx: Ctx, supplierIds: string[]) {
  if (!supplierIds.length) return new Map<string, string>();
  const { data } = await ctx.db.from("pwa_erp_supplier_contacts").select("supplier_id, email, is_primary").in("supplier_id", supplierIds).eq("active", true);
  const out = new Map<string, string>();
  for (const c of (data ?? []).sort((a, b) => Number(b.is_primary) - Number(a.is_primary))) if (!out.has(c.supplier_id)) out.set(c.supplier_id, c.email);
  return out;
}

const PENDING_REQ = ["submitted", "in_sourcing", "ready_for_rfq", "partially_ordered"];

// ---------------------------------------------------------------- herramientas

type ToolDef = { def: Anthropic.Tool; run: (ctx: Ctx, input: Record<string, unknown>) => Promise<unknown> };

const S = (description: string) => ({ type: "string" as const, description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object" as const, properties, required });

const TOOLS: ToolDef[] = [
  // ------------------------------------------------------------ consultas
  {
    def: {
      name: "listar_requisiciones",
      description: "Lista requisiciones del escenario activo con sus renglones. Por defecto solo las pendientes (enviadas, en búsqueda, listas para RFQ o parcialmente ordenadas).",
      input_schema: obj({
        estado: S("«pendientes» (por defecto), «todas», o un estado: draft, submitted, in_sourcing, ready_for_rfq, partially_ordered, ordered, closed, cancelled."),
        texto: S("Filtra por texto en la descripción de los renglones o el destino (opcional)."),
        requerida_hasta: S("Solo las que tienen algún renglón requerido hasta esta fecha YYYY-MM-DD (opcional)."),
      }),
    },
    run: async (ctx, i) => {
      const estado = String(i.estado ?? "pendientes");
      let q = ctx.db.from("pwa_erp_requisitions").select("id, number, status, destination, priority, submitted_at, requester_id, area_id").eq("scenario_id", ctx.scenario.id);
      if (estado === "pendientes") q = q.in("status", PENDING_REQ);
      else if (estado !== "todas") q = q.eq("status", estado);
      const { data: reqs, error } = await q.order("submitted_at", { ascending: false, nullsFirst: false }).limit(100);
      if (error) throw error;
      if (!reqs?.length) return { fecha_negocio: ctx.businessDate, requisiciones: [] };
      const ids = reqs.map((r) => r.id);
      const [{ data: lines }, { data: reqers }, { data: areas }] = await Promise.all([
        ctx.db.from("pwa_erp_requisition_lines").select("requisition_id, line_no, description, quantity, unit, required_date, status").in("requisition_id", ids).order("line_no"),
        ctx.db.from("pwa_erp_requesters").select("id, full_name").eq("scenario_id", ctx.scenario.id),
        ctx.db.from("pwa_erp_areas").select("id, name").eq("scenario_id", ctx.scenario.id),
      ]);
      const rn = new Map((reqers ?? []).map((r) => [r.id, r.full_name]));
      const an = new Map((areas ?? []).map((a) => [a.id, a.name]));
      const texto = i.texto ? fold(String(i.texto)) : "";
      const hasta = i.requerida_hasta ? String(i.requerida_hasta) : "";
      const out = reqs
        .map((r) => {
          const ls = (lines ?? []).filter((l) => l.requisition_id === r.id && l.status === "active");
          return {
            numero: r.number, estado: r.status, prioridad: r.priority, destino: r.destination,
            solicitante: rn.get(r.requester_id) ?? null, area: an.get(r.area_id) ?? null,
            enviada: r.submitted_at ? fmtDate(r.submitted_at) : null,
            requerida_mas_proxima: ls.map((l) => l.required_date).filter(Boolean).sort()[0] ?? null,
            renglones: ls.map((l) => `#${l.line_no} ${short(l.description, 70)} · ${l.quantity} ${l.unit}${l.required_date ? ` · req. ${fmtDate(l.required_date)}` : ""}`),
            _texto: fold(`${r.destination} ${ls.map((l) => l.description).join(" ")}`),
          };
        })
        .filter((r) => !texto || r._texto.includes(texto))
        .filter((r) => !hasta || (r.requerida_mas_proxima !== null && r.requerida_mas_proxima <= hasta))
        .map((r) => ({ ...r, _texto: undefined }));
      return { fecha_negocio: ctx.businessDate, total: out.length, requisiciones: out };
    },
  },
  {
    def: {
      name: "ver_requisicion",
      description: "Detalle de una requisición: renglones, especificaciones, disponibilidad (en RFQ, reservado, ordenado) y estado de la última búsqueda de proveedores.",
      input_schema: obj({ numero: S("Número de requisición, p. ej. «REQ-000012» o «12».") }, ["numero"]),
    },
    run: async (ctx, i) => {
      const r = await findRequisition(ctx, String(i.numero));
      const [{ data: lines }, { data: avail }, { data: runs }, { count }] = await Promise.all([
        ctx.db.from("pwa_erp_requisition_lines").select("id, line_no, description, quantity, unit, required_date, delivery_place, specs, status").eq("requisition_id", r.id).order("line_no"),
        ctx.db.from("pwa_erp_v_requisition_line_availability").select("requisition_line_id, available, in_rfq, reserved_by_plan, ordered").eq("requisition_id", r.id),
        ctx.db.from("pwa_erp_agent_runs").select("status, queued_at, finished_at, error_message").eq("agent", "sourcing").eq("entity_id", r.id).order("queued_at", { ascending: false }).limit(1),
        ctx.db.from("pwa_erp_sourcing_candidates").select("id", { count: "exact", head: true }).eq("requisition_id", r.id).eq("is_current", true),
      ]);
      const av = new Map((avail ?? []).map((a) => [a.requisition_line_id, a]));
      return {
        numero: r.number, estado: r.status, destino: r.destination, prioridad: r.priority, justificacion: r.justification,
        version_requisitos: r.requirements_version, enlace: `/erp/requisiciones/${r.id}`,
        renglones: (lines ?? []).map((l) => ({
          renglon: l.line_no, descripcion: l.description, cantidad: l.quantity, unidad: l.unit, requerida: l.required_date,
          lugar: l.delivery_place, especificaciones: l.specs, estado: l.status,
          disponible: av.get(l.id)?.available ?? null, en_rfq: av.get(l.id)?.in_rfq ?? null,
          reservado_plan: av.get(l.id)?.reserved_by_plan ?? null, ordenado: av.get(l.id)?.ordered ?? null,
        })),
        ultima_busqueda: runs?.[0] ? { estado: runs[0].status, encolada: fmtDateTime(runs[0].queued_at), error: runs[0].error_message } : null,
        proveedores_candidatos: count ?? 0,
      };
    },
  },
  {
    def: {
      name: "proveedores_de_requisicion",
      description: "Proveedores candidatos que encontró el Agente 1 para una requisición: ubicación/zona, compatibilidad técnica y estado de aprobación por renglón, contacto verificado, web y evidencia.",
      input_schema: obj({
        numero: S("Número de requisición."),
        renglon: { type: "integer", description: "Solo candidatos para este número de renglón (opcional)." },
      }, ["numero"]),
    },
    run: async (ctx, i) => {
      const r = await findRequisition(ctx, String(i.numero));
      const [{ data: rlines }, { data: cands }, { data: runs }] = await Promise.all([
        ctx.db.from("pwa_erp_requisition_lines").select("id, line_no, description").eq("requisition_id", r.id),
        ctx.db.from("pwa_erp_sourcing_candidates").select("*").eq("requisition_id", r.id).eq("is_current", true).order("created_at"),
        ctx.db.from("pwa_erp_agent_runs").select("status, error_message").eq("agent", "sourcing").eq("entity_id", r.id).order("queued_at", { ascending: false }).limit(1),
      ]);
      const lineNo = new Map((rlines ?? []).map((l) => [l.id, l.line_no]));
      const candIds = (cands ?? []).map((c) => c.id);
      const supIds = [...new Set((cands ?? []).map((c) => c.supplier_id))];
      const [{ data: clines }, { data: evs }, sups, contacts] = await Promise.all([
        candIds.length ? ctx.db.from("pwa_erp_sourcing_candidate_lines").select("*").in("candidate_id", candIds).is("invalidated_at", null) : Promise.resolve({ data: [] }),
        candIds.length ? ctx.db.from("pwa_erp_evidence").select("candidate_id, criterion, url, title, verified").in("candidate_id", candIds) : Promise.resolve({ data: [] }),
        suppliersByIds(ctx, supIds),
        primaryContacts(ctx, supIds),
      ]);
      const wanted = i.renglon ? Number(i.renglon) : null;
      const out = (cands ?? [])
        .map((c) => {
          const s = sups.get(c.supplier_id);
          const ls = (clines ?? []).filter((l) => l.candidate_id === c.id);
          return {
            proveedor: s?.name ?? "?", origen: s?.origin, estado: c.status,
            ubicacion: [s?.address, s?.locality, s?.partido].filter(Boolean).join(", ") || null,
            web: s?.website ?? null, contacto: contacts.get(c.supplier_id) ?? "SIN CONTACTO VERIFICADO",
            resumen: short(c.summary, 300),
            renglones: ls.map((l) => ({ renglon: lineNo.get(l.requisition_line_id), compatibilidad: l.technical_fit, zona: l.zone_status, aprobacion: l.approval_status, nota: short(l.notes, 160) })),
            evidencia: (evs ?? []).filter((e) => e.candidate_id === c.id).slice(0, 4).map((e) => `${e.criterion}: ${e.title || ""} ${e.url}${e.verified ? "" : " (no verificada)"}`),
          };
        })
        .filter((c) => wanted === null || c.renglones.some((l) => l.renglon === wanted));
      return {
        requisicion: r.number, estado_requisicion: r.status,
        renglones_requisicion: (rlines ?? []).sort((a, b) => a.line_no - b.line_no).map((l) => `#${l.line_no} ${short(l.description, 80)}`),
        ultima_busqueda: runs?.[0] ? { estado: runs[0].status, error: runs[0].error_message } : "sin búsquedas",
        candidatos: out, enlace: `/agentes/proveedores?req=${r.id}`,
      };
    },
  },
  {
    def: {
      name: "listar_rfqs",
      description: "Lista pedidos de cotización (RFQ) con estado, vencimiento, invitados y borradores de correo.",
      input_schema: obj({ estado: S("«abiertos» (por defecto: draft, drafts_ready, sent_simulated, sent_confirmed), «todos», o un estado puntual.") }),
    },
    run: async (ctx, i) => {
      const estado = String(i.estado ?? "abiertos");
      let q = ctx.db.from("pwa_erp_rfqs").select("id, number, subject, status, deadline_at, revision, origin").eq("scenario_id", ctx.scenario.id);
      if (estado === "abiertos") q = q.in("status", ["draft", "drafts_ready", "sent_simulated", "sent_confirmed"]);
      else if (estado !== "todos") q = q.eq("status", estado);
      const { data: rfqs, error } = await q.order("created_at", { ascending: false }).limit(50);
      if (error) throw error;
      const ids = (rfqs ?? []).map((r) => r.id);
      const [{ data: invs }, { data: drafts }] = ids.length
        ? await Promise.all([
            ctx.db.from("pwa_erp_rfq_invitations").select("rfq_id, contact_email").in("rfq_id", ids).eq("status", "active"),
            ctx.db.from("pwa_erp_mail_drafts").select("rfq_id, status").in("rfq_id", ids).eq("kind", "rfq").neq("status", "stale"),
          ])
        : [{ data: [] }, { data: [] }];
      return {
        ahora_negocio: fmtDateTime(ctx.businessNow),
        rfqs: (rfqs ?? []).map((r) => {
          const inv = (invs ?? []).filter((x) => x.rfq_id === r.id);
          const dr = (drafts ?? []).filter((x) => x.rfq_id === r.id);
          const byStatus = dr.reduce<Record<string, number>>((a, d) => ((a[d.status] = (a[d.status] ?? 0) + 1), a), {});
          return {
            numero: r.number, asunto: r.subject, estado: r.status, vence: fmtDateTime(r.deadline_at), vencido: r.deadline_at <= ctx.businessNow,
            revision: r.revision, invitados: inv.length, invitados_sin_email: inv.filter((x) => !x.contact_email).length, borradores: byStatus,
          };
        }),
      };
    },
  },
  {
    def: {
      name: "ver_rfq",
      description: "Detalle de un RFQ: renglones, proveedores invitados (con email), borradores de correo y ofertas recibidas.",
      input_schema: obj({ numero: S("Número de RFQ, p. ej. «RFQ-000003» o «3».") }, ["numero"]),
    },
    run: async (ctx, i) => {
      const r = await findRfq(ctx, String(i.numero));
      const [{ data: lines }, { data: invs }, { data: drafts }, { data: quotes }] = await Promise.all([
        ctx.db.from("pwa_erp_rfq_lines").select("line_no, description, quantity, unit, required_date, delivery_place").eq("rfq_id", r.id).order("line_no"),
        ctx.db.from("pwa_erp_rfq_invitations").select("supplier_id, contact_email, status, selection_origin").eq("rfq_id", r.id),
        ctx.db.from("pwa_erp_mail_drafts").select("number, supplier_id, status, subject, to_emails").eq("rfq_id", r.id).eq("kind", "rfq").neq("status", "stale"),
        ctx.db.from("pwa_erp_supplier_quotes").select("supplier_id, received_at, is_late, late_exception, payment_terms, valid_until").eq("rfq_id", r.id).eq("is_current", true),
      ]);
      const sups = await suppliersByIds(ctx, [...new Set((invs ?? []).map((x) => x.supplier_id))]);
      const nm = (id: string) => sups.get(id)?.name ?? "?";
      return {
        numero: r.number, asunto: r.subject, estado: r.status, revision: r.revision, vence: fmtDateTime(r.deadline_at), condiciones: r.conditions,
        enlace: `/agentes/cotizaciones?rfq=${r.id}`,
        renglones: (lines ?? []).map((l) => `#${l.line_no} ${short(l.description, 80)} · ${l.quantity} ${l.unit}${l.required_date ? ` · req. ${fmtDate(l.required_date)}` : ""}`),
        invitados: (invs ?? []).map((x) => ({ proveedor: nm(x.supplier_id), email: x.contact_email ?? "SIN EMAIL", estado: x.status })),
        borradores: (drafts ?? []).map((d) => ({ numero: d.number, proveedor: nm(d.supplier_id), estado: d.status, para: d.to_emails.join(", ") })),
        ofertas: (quotes ?? []).map((q) => ({ proveedor: nm(q.supplier_id), recibida: fmtDateTime(q.received_at), tardia: q.is_late, con_excepcion: q.late_exception, pago: q.payment_terms })),
      };
    },
  },
  {
    def: {
      name: "ver_comparativa",
      description: "Comparativa vigente de un RFQ (Agente 5): por renglón y proveedor, resultado, ranking, precio unitario neto y total comparable; ofertas tardías y comentario de la IA.",
      input_schema: obj({ rfq: S("Número de RFQ.") }, ["rfq"]),
    },
    run: async (ctx, i) => {
      const r = await findRfq(ctx, String(i.rfq));
      const [{ data: comp }, { data: lines }, { data: quotes }] = await Promise.all([
        ctx.db.from("pwa_erp_comparisons").select("id, status, ai_comment, algorithm_version, created_at, result").eq("rfq_id", r.id).eq("is_current", true).maybeSingle(),
        ctx.db.from("pwa_erp_rfq_lines").select("id, line_no, description, quantity, unit").eq("rfq_id", r.id).order("line_no"),
        ctx.db.from("pwa_erp_supplier_quotes").select("supplier_id, is_late, late_exception, received_at").eq("rfq_id", r.id).eq("is_current", true),
      ]);
      const due = r.deadline_at <= ctx.businessNow;
      if (!comp) return { rfq: r.number, estado: r.status, vence: fmtDateTime(r.deadline_at), vencido: due, comparativa: due ? "Aún no generada (se genera al vencer; revisá la página)." : "Se genera al vencer el RFQ." };
      const { data: cl } = await ctx.db.from("pwa_erp_comparison_lines").select("rfq_line_id, supplier_id, outcome, rank, unit_net_price, comparable_total, diff_vs_best_pct, coverage_pct, reasons").eq("comparison_id", comp.id);
      const sups = await suppliersByIds(ctx, [...new Set([...(cl ?? []).map((c) => c.supplier_id), ...(quotes ?? []).map((q) => q.supplier_id)])]);
      const nm = (id: string) => sups.get(id)?.name ?? "?";
      return {
        rfq: r.number, estado: r.status, vence: fmtDateTime(r.deadline_at), enlace: `/agentes/comparativas?rfq=${r.id}`,
        comentario_ia: comp.ai_comment, resumen: (comp.result as { summary?: unknown } | null)?.summary ?? null,
        renglones: (lines ?? []).map((l) => ({
          renglon: l.line_no, descripcion: short(l.description, 80), cantidad: `${l.quantity} ${l.unit}`,
          ofertas: (cl ?? []).filter((c) => c.rfq_line_id === l.id).sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99)).map((c) => ({
            proveedor: nm(c.supplier_id), resultado: c.outcome, ranking: c.rank, precio_unitario_neto: c.unit_net_price,
            total_comparable: c.comparable_total, dif_vs_mejor_pct: c.diff_vs_best_pct, cobertura_pct: c.coverage_pct, motivos: c.reasons,
          })),
        })),
        ofertas_tardias: (quotes ?? []).filter((q) => q.is_late).map((q) => ({ proveedor: nm(q.supplier_id), recibida: fmtDateTime(q.received_at), con_excepcion: q.late_exception })),
      };
    },
  },
  {
    def: {
      name: "listar_entregas_pendientes",
      description: "Renglones de órdenes de compra con saldo pendiente de entrega, agrupados por proveedor (con email de contacto). Por defecto solo los atrasados a la fecha de negocio.",
      input_schema: obj({
        proveedor: S("Nombre del proveedor (opcional)."),
        oc: S("Número de OC, p. ej. «OC-000004» (opcional)."),
        solo_atrasadas: { type: "boolean", description: "true por defecto; false para todas las pendientes." },
      }),
    },
    run: async (ctx, i) => {
      let q = ctx.db.from("pwa_erp_v_po_line_delivery").select("*").eq("scenario_id", ctx.scenario.id).gt("pending_quantity", 0).not("delivery_state", "in", "(cancelled,short_closed,complete)");
      if (i.solo_atrasadas !== false) q = q.eq("is_overdue", true);
      if (i.oc) q = q.eq("po_number", docNumber("OC", String(i.oc)));
      const { data: rows, error } = await q.order("committed_date", { ascending: true, nullsFirst: true }).limit(300);
      if (error) throw error;
      const sups = await suppliersByIds(ctx, [...new Set((rows ?? []).map((r) => r.supplier_id!))]);
      let list = rows ?? [];
      if (i.proveedor) {
        const s = pickByName([...sups.values()], String(i.proveedor), "proveedor (con entregas pendientes)");
        list = list.filter((r) => r.supplier_id === s.id);
      }
      const contacts = await primaryContacts(ctx, [...new Set(list.map((r) => r.supplier_id!))]);
      const by = new Map<string, typeof list>();
      for (const r of list) by.set(r.supplier_id!, [...(by.get(r.supplier_id!) ?? []), r]);
      return {
        fecha_negocio: ctx.businessDate,
        proveedores: [...by.entries()].map(([sid, ls]) => ({
          proveedor: sups.get(sid)?.name ?? "?", email: contacts.get(sid) ?? "SIN CONTACTO",
          renglones: ls.map((l) => ({ oc: l.po_number, renglon: l.line_no, descripcion: short(l.description, 70), pendiente: `${l.pending_quantity} de ${l.ordered_quantity} ${l.unit}`, comprometida: l.committed_date, estado: l.delivery_state, dias_atraso: l.days_overdue })),
        })),
      };
    },
  },
  {
    def: {
      name: "listar_planes",
      description: "Planes de compra (Agente 3) con sus grupos: qué necesidades se agrupan, cantidades y de qué requisiciones vienen.",
      input_schema: obj({ estado: S("«vigentes» (por defecto: proposed y approved), «todos», o proposed/approved/rejected/superseded.") }),
    },
    run: async (ctx, i) => {
      const estado = String(i.estado ?? "vigentes");
      let q = ctx.db.from("pwa_erp_purchase_plans").select("*").eq("scenario_id", ctx.scenario.id);
      if (estado === "vigentes") q = q.in("status", ["proposed", "approved"]);
      else if (estado !== "todos") q = q.eq("status", estado);
      const { data: plans } = await q.order("created_at", { ascending: false }).limit(10);
      const pids = (plans ?? []).map((p) => p.id);
      const { data: groups } = pids.length ? await ctx.db.from("pwa_erp_plan_groups").select("*").in("plan_id", pids).order("group_no") : { data: [] };
      const gids = (groups ?? []).map((g) => g.id);
      const { data: gl } = gids.length ? await ctx.db.from("pwa_erp_plan_group_lines").select("group_id, requisition_line_id, quantity").in("group_id", gids) : { data: [] };
      const rl = [...new Set((gl ?? []).map((l) => l.requisition_line_id))];
      const { data: av } = rl.length ? await ctx.db.from("pwa_erp_v_requisition_line_availability").select("requisition_line_id, requisition_number, line_no, description").in("requisition_line_id", rl) : { data: [] };
      const avm = new Map((av ?? []).map((a) => [a.requisition_line_id, a]));
      return {
        planes: (plans ?? []).map((p) => ({
          numero: p.number, estado: p.status, creado: fmtDateTime(p.created_at), fundamento: short(p.rationale, 400),
          grupos: (groups ?? []).filter((g) => g.plan_id === p.id).map((g) => ({
            grupo: g.group_no, titulo: g.title, motivo: short(g.grouping_reason, 200), unidad: g.unit,
            necesidades: (gl ?? []).filter((l) => l.group_id === g.id).map((l) => { const a = avm.get(l.requisition_line_id); return `${a?.requisition_number} #${a?.line_no} ${short(a?.description, 60)} · ${l.quantity}`; }),
          })),
        })),
      };
    },
  },
  {
    def: {
      name: "ultimas_ejecuciones",
      description: "Últimas ejecuciones de los agentes (estado, errores). Útil para saber si una búsqueda o redacción terminó o falló.",
      input_schema: obj({ agente: S("sourcing, rfq_drafting, purchase_planning, delivery_follow_up o comparison (opcional).") }),
    },
    run: async (ctx, i) => {
      let q = ctx.db.from("pwa_erp_agent_runs").select("agent, entity_type, status, queued_at, finished_at, error_message, dispatch_status").eq("scenario_id", ctx.scenario.id);
      if (i.agente) q = q.eq("agent", String(i.agente));
      const { data } = await q.order("queued_at", { ascending: false }).limit(10);
      return (data ?? []).map((r) => ({ agente: r.agent, sobre: r.entity_type, estado: r.status, encolada: fmtDateTime(r.queued_at), terminada: r.finished_at ? fmtDateTime(r.finished_at) : null, error: r.error_message, despacho: r.dispatch_status }));
    },
  },

  // ------------------------------------------------------------ propuestas (no escriben)
  {
    def: {
      name: "proponer_buscar_proveedores",
      description: "Prepara una BÚSQUEDA WEB de proveedores (Agente 1) para una requisición, en cualquier estado. Usala si piden buscar proveedores o si la requisición no tiene candidatos. El docente confirma; tarda 2 a 3 minutos.",
      input_schema: obj({ requisicion: S("Número de requisición.") }, ["requisicion"]),
    },
    run: async (ctx, i) => {
      const r = await findRequisition(ctx, String(i.requisicion));
      ctx.proposals.push({
        kind: "request_sourcing",
        title: `Buscar proveedores para ${r.number}`,
        detail: "El Agente 1 busca en la web proveedores de CABA y el conurbano. Tarda 2 a 3 minutos. No cambia los proveedores ya aprobados.",
        fields: { requisition_id: r.id },
      });
      return { propuesta: "lista para confirmar", enlace: `/agentes/proveedores?req=${r.id}` };
    },
  },
  {
    def: {
      name: "proponer_aprobar_proveedor",
      description: "Prepara la APROBACIÓN de un proveedor candidato para renglones de una requisición (Agente 1). No aprueba: el docente confirma con un botón.",
      input_schema: obj({
        requisicion: S("Número de requisición."),
        proveedor: S("Nombre del proveedor candidato."),
        renglones: { type: "array", items: { type: "integer" }, description: "Números de renglón a aprobar (opcional: todos los aprobables)." },
        nota: S("Nota opcional."),
      }, ["requisicion", "proveedor"]),
    },
    run: async (ctx, i) => {
      const r = await findRequisition(ctx, String(i.requisicion));
      if (!PENDING_REQ.includes(r.status)) throw new ToolError(`${r.number} está en estado ${r.status}: se pueden buscar y consultar proveedores, pero no aprobarlos.`);
      const { data: cands } = await ctx.db.from("pwa_erp_sourcing_candidates").select("id, supplier_id, version, status").eq("requisition_id", r.id).eq("is_current", true);
      const sups = await suppliersByIds(ctx, (cands ?? []).map((c) => c.supplier_id));
      const s = pickByName([...sups.values()], String(i.proveedor), "proveedor candidato");
      const c = (cands ?? []).find((x) => x.supplier_id === s.id)!;
      const [{ data: cl }, { data: rlines }] = await Promise.all([
        ctx.db.from("pwa_erp_sourcing_candidate_lines").select("requisition_line_id, technical_fit, zone_status, approval_status").eq("candidate_id", c.id).is("invalidated_at", null),
        ctx.db.from("pwa_erp_requisition_lines").select("id, line_no").eq("requisition_id", r.id),
      ]);
      const ln = new Map((rlines ?? []).map((l) => [l.id, l.line_no]));
      const approvable = (cl ?? []).filter((l) => l.approval_status === "pending" && l.technical_fit !== "noncompliant" && l.zone_status !== "out_of_scope");
      const wanted = Array.isArray(i.renglones) && i.renglones.length ? new Set((i.renglones as unknown[]).map(Number)) : null;
      const chosen = approvable.filter((l) => !wanted || wanted.has(ln.get(l.requisition_line_id) ?? -1));
      if (!chosen.length) throw new ToolError(`${s.name} no tiene renglones aprobables${wanted ? " entre los indicados" : ""} (ya decididos, fuera de zona o que no cumplen).`);
      const nos = chosen.map((l) => ln.get(l.requisition_line_id)).sort((a, b) => (a ?? 0) - (b ?? 0));
      ctx.proposals.push({
        kind: "approve_candidate",
        title: `Aprobar ${s.name} · ${r.number} (#${nos.join(", #")})`,
        detail: "Registra tu aprobación del proveedor para esos renglones. Si todos los renglones quedan con proveedor, la requisición pasa a «Lista para RFQ».",
        fields: { candidate_id: c.id, version: String(c.version), line_ids: chosen.map((l) => l.requisition_line_id), note: String(i.nota ?? "") },
      });
      return { propuesta: "lista para confirmar", proveedor: s.name, renglones: nos };
    },
  },
  {
    def: {
      name: "proponer_decision_proveedor",
      description: "Prepara RECHAZAR un proveedor candidato o marcarlo con «falta información» (Agente 1). El docente confirma.",
      input_schema: obj({
        requisicion: S("Número de requisición."),
        proveedor: S("Nombre del proveedor candidato."),
        decision: { type: "string", enum: ["rechazar", "falta_informacion"] },
        motivo: S("Motivo breve (obligatorio)."),
      }, ["requisicion", "proveedor", "decision", "motivo"]),
    },
    run: async (ctx, i) => {
      const r = await findRequisition(ctx, String(i.requisicion));
      const motivo = String(i.motivo ?? "").trim();
      if (motivo.length < 3) throw new ToolError("Falta el motivo: pedíselo al docente.");
      const { data: cands } = await ctx.db.from("pwa_erp_sourcing_candidates").select("id, supplier_id, version").eq("requisition_id", r.id).eq("is_current", true);
      const sups = await suppliersByIds(ctx, (cands ?? []).map((c) => c.supplier_id));
      const s = pickByName([...sups.values()], String(i.proveedor), "proveedor candidato");
      const c = (cands ?? []).find((x) => x.supplier_id === s.id)!;
      const rejected = i.decision === "rechazar";
      ctx.proposals.push({
        kind: "review_candidate",
        title: `${rejected ? "Rechazar" : "Marcar «falta información»"}: ${s.name} · ${r.number}`,
        detail: `Motivo: ${motivo}`,
        fields: { candidate_id: c.id, version: String(c.version), decision: rejected ? "rejected" : "needs_information", note: motivo },
      });
      return { propuesta: "lista para confirmar" };
    },
  },
  {
    def: {
      name: "proponer_crear_rfq",
      description: "Prepara crear (o reutilizar) el RFQ de una requisición con proveedores aprobados (Agente 2). El docente confirma.",
      input_schema: obj({
        requisicion: S("Número de requisición (idealmente en estado «ready_for_rfq»)."),
        vencimiento: S("Fecha y hora de vencimiento «YYYY-MM-DDTHH:mm» en hora de Buenos Aires (opcional: 7 días desde hoy a las 12:00)."),
        asunto: S("Asunto (opcional)."),
        condiciones: S("Condiciones comerciales (opcional)."),
      }, ["requisicion"]),
    },
    run: async (ctx, i) => {
      const r = await findRequisition(ctx, String(i.requisicion));
      if (!["ready_for_rfq", "partially_ordered", "in_sourcing", "submitted"].includes(r.status)) throw new ToolError(`La requisición ${r.number} está en estado ${r.status}: no se puede cotizar.`);
      const deadline = i.vencimiento ? String(i.vencimiento) : plusDaysLocal(ctx.businessNow, 7);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(deadline)) throw new ToolError("Vencimiento con formato inválido (usar YYYY-MM-DDTHH:mm).");
      ctx.proposals.push({
        kind: "create_rfq_from_requisition",
        title: `Crear RFQ de ${r.number} · vence ${deadline.replace("T", " ")}`,
        detail: `Invita a los proveedores aprobados con requisitos vigentes.${r.status !== "ready_for_rfq" ? " Atención: la requisición todavía no está «Lista para RFQ»; puede faltar aprobar proveedores." : ""}`,
        fields: { requisition_id: r.id, deadline, subject: String(i.asunto ?? ""), conditions: String(i.condiciones ?? "") },
      });
      return { propuesta: "lista para confirmar", vencimiento: deadline };
    },
  },
  {
    def: {
      name: "proponer_redactar_correos",
      description: "Prepara pedir al Agente 2 que redacte un correo por proveedor invitado de un RFQ (no crea nada en Gmail). El docente confirma.",
      input_schema: obj({ rfq: S("Número de RFQ.") }, ["rfq"]),
    },
    run: async (ctx, i) => {
      const r = await findRfq(ctx, String(i.rfq));
      if (r.status !== "draft" && r.status !== "drafts_ready") throw new ToolError(`El RFQ ${r.number} está en estado ${r.status}: para redactar debe estar en borrador (reabrilo desde la página).`);
      ctx.proposals.push({ kind: "request_drafts", title: `Redactar correos de ${r.number}`, detail: "El Agente 2 redacta un correo por proveedor. Después los revisás y los creás en Gmail desde la página.", fields: { rfq_id: r.id, version: String(r.version) } });
      return { propuesta: "lista para confirmar" };
    },
  },
  {
    def: {
      name: "proponer_actualizar_invitados",
      description: "Prepara sumar a un RFQ en borrador los proveedores aprobados después y los emails cargados después. El docente confirma.",
      input_schema: obj({ rfq: S("Número de RFQ.") }, ["rfq"]),
    },
    run: async (ctx, i) => {
      const r = await findRfq(ctx, String(i.rfq));
      ctx.proposals.push({ kind: "sync_invitations", title: `Actualizar invitados de ${r.number}`, detail: "Suma proveedores aprobados y emails verificados nuevos.", fields: { rfq_id: r.id } });
      return { propuesta: "lista para confirmar" };
    },
  },
  {
    def: {
      name: "proponer_envio_simulado",
      description: "Prepara marcar un RFQ como «envío simulado» (no envía correos; habilita la comparativa al vencer). El docente confirma.",
      input_schema: obj({ rfq: S("Número de RFQ.") }, ["rfq"]),
    },
    run: async (ctx, i) => {
      const r = await findRfq(ctx, String(i.rfq));
      ctx.proposals.push({ kind: "mark_sent_simulated", title: `Marcar ${r.number} como envío simulado`, detail: "No se envía ningún correo.", fields: { rfq_id: r.id, version: String(r.version) } });
      return { propuesta: "lista para confirmar" };
    },
  },
  {
    def: {
      name: "proponer_planificacion",
      description: "Prepara pedir al Agente 3 una propuesta de agrupación de necesidades disponibles, con filtros opcionales. El docente confirma.",
      input_schema: obj({
        areas: { type: "array", items: { type: "string" }, description: "Nombres de áreas (opcional)." },
        solicitantes: { type: "array", items: { type: "string" }, description: "Nombres de solicitantes (opcional)." },
        requerida_desde: S("YYYY-MM-DD (opcional)."),
        requerida_hasta: S("YYYY-MM-DD (opcional)."),
      }),
    },
    run: async (ctx, i) => {
      const [{ data: areas }, { data: reqers }] = await Promise.all([
        ctx.db.from("pwa_erp_areas").select("id, name").eq("scenario_id", ctx.scenario.id),
        ctx.db.from("pwa_erp_requesters").select("id, full_name").eq("scenario_id", ctx.scenario.id),
      ]);
      const a = (Array.isArray(i.areas) ? i.areas : []).map((n) => pickByName(areas ?? [], String(n), "área"));
      const s = (Array.isArray(i.solicitantes) ? i.solicitantes : []).map((n) => pickByName((reqers ?? []).map((x) => ({ id: x.id, name: x.full_name })), String(n), "solicitante"));
      const desde = String(i.requerida_desde ?? "");
      const hasta = String(i.requerida_hasta ?? "");
      const filtros = [a.length ? `áreas: ${a.map((x) => x.name).join(", ")}` : "", s.length ? `solicitantes: ${s.map((x) => x.name).join(", ")}` : "", desde ? `desde ${fmtDate(desde)}` : "", hasta ? `hasta ${fmtDate(hasta)}` : ""].filter(Boolean).join(" · ");
      ctx.proposals.push({
        kind: "request_plan",
        title: `Proponer agrupación (Agente 3)${filtros ? ` · ${filtros}` : ""}`,
        detail: "El agente propone grupos de compra; después los aprobás, ajustás o rechazás.",
        fields: { area_ids: a.map((x) => x.id), requester_ids: s.map((x) => x.id), required_from: desde, required_to: hasta, nonce: randomUUID() },
      });
      return { propuesta: "lista para confirmar", filtros: filtros || "sin filtros" };
    },
  },
  {
    def: {
      name: "proponer_decision_plan",
      description: "Prepara APROBAR (reserva cantidades) o RECHAZAR un plan de compra propuesto. El docente confirma.",
      input_schema: obj({
        plan: S("Número de plan, p. ej. «PLAN-000002»."),
        decision: { type: "string", enum: ["aprobar", "rechazar"] },
        nota: S("Nota (obligatoria para rechazar)."),
      }, ["plan", "decision"]),
    },
    run: async (ctx, i) => {
      const p = await findPlan(ctx, String(i.plan));
      if (p.status !== "proposed") throw new ToolError(`El plan ${p.number} está en estado ${p.status}: solo se decide un plan propuesto.`);
      const nota = String(i.nota ?? "").trim();
      if (i.decision === "rechazar") {
        if (nota.length < 3) throw new ToolError("Para rechazar hace falta un motivo: pedíselo al docente.");
        ctx.proposals.push({ kind: "reject_plan", title: `Rechazar ${p.number}`, detail: `Motivo: ${nota}`, fields: { plan_id: p.id, version: String(p.version), note: nota } });
      } else {
        ctx.proposals.push({ kind: "approve_plan", title: `Aprobar ${p.number}`, detail: "Reserva las cantidades (se revalidan al aprobar).", fields: { plan_id: p.id, version: String(p.version), note: nota } });
      }
      return { propuesta: "lista para confirmar" };
    },
  },
  {
    def: {
      name: "proponer_reclamo",
      description: "Prepara pedir al Agente 4 un correo de reclamo de entregas a UN proveedor, sobre sus renglones de OC pendientes. El docente confirma.",
      input_schema: obj({
        proveedor: S("Nombre del proveedor."),
        oc: S("Limitar a una OC (opcional)."),
        renglones: { type: "array", items: { type: "string" }, description: "Renglones puntuales como «OC-000004#2» (opcional)." },
        incluir_no_atrasadas: { type: "boolean", description: "Incluir también renglones pendientes no atrasados (por defecto false)." },
      }, ["proveedor"]),
    },
    run: async (ctx, i) => {
      let q = ctx.db.from("pwa_erp_v_po_line_delivery").select("*").eq("scenario_id", ctx.scenario.id).gt("pending_quantity", 0).not("delivery_state", "in", "(cancelled,short_closed,complete)");
      if (!i.incluir_no_atrasadas) q = q.eq("is_overdue", true);
      if (i.oc) q = q.eq("po_number", docNumber("OC", String(i.oc)));
      const { data: rows } = await q;
      const sups = await suppliersByIds(ctx, [...new Set((rows ?? []).map((r) => r.supplier_id!))]);
      const s = pickByName([...sups.values()], String(i.proveedor), "proveedor con entregas pendientes");
      let list = (rows ?? []).filter((r) => r.supplier_id === s.id);
      if (Array.isArray(i.renglones) && i.renglones.length) {
        const want = new Set((i.renglones as unknown[]).map((x) => { const [oc, n] = String(x).split("#"); return `${docNumber("OC", oc)}#${Number(n)}`; }));
        list = list.filter((r) => want.has(`${r.po_number}#${r.line_no}`));
      }
      if (!list.length) throw new ToolError(`No hay renglones ${i.incluir_no_atrasadas ? "pendientes" : "atrasados"} de ${s.name} con esos filtros.`);
      ctx.proposals.push({
        kind: "request_follow_up",
        title: `Reclamar a ${s.name} (${list.length} renglón/es)`,
        detail: list.map((l) => `${l.po_number} #${l.line_no} · pendiente ${l.pending_quantity} ${l.unit}`).join("; "),
        fields: { supplier_id: s.id, po_line_ids: list.map((l) => l.po_line_id!) },
      });
      return { propuesta: "lista para confirmar", renglones: list.length };
    },
  },
  {
    def: {
      name: "proponer_excepcion_tardia",
      description: "Prepara otorgar una excepción para considerar en la comparativa la oferta TARDÍA de un proveedor en un RFQ. El docente confirma.",
      input_schema: obj({ rfq: S("Número de RFQ."), proveedor: S("Nombre del proveedor."), motivo: S("Motivo (obligatorio).") }, ["rfq", "proveedor", "motivo"]),
    },
    run: async (ctx, i) => {
      const r = await findRfq(ctx, String(i.rfq));
      const motivo = String(i.motivo ?? "").trim();
      if (motivo.length < 5) throw new ToolError("Falta el motivo de la excepción: pedíselo al docente.");
      const { data: quotes } = await ctx.db.from("pwa_erp_supplier_quotes").select("id, supplier_id, version, is_late, late_exception").eq("rfq_id", r.id).eq("is_current", true).eq("is_late", true).eq("late_exception", false);
      const sups = await suppliersByIds(ctx, (quotes ?? []).map((q) => q.supplier_id));
      const s = pickByName([...sups.values()], String(i.proveedor), "proveedor con oferta tardía sin excepción");
      const qt = (quotes ?? []).find((q) => q.supplier_id === s.id)!;
      ctx.proposals.push({ kind: "grant_late_exception", title: `Excepción por oferta tardía: ${s.name} · ${r.number}`, detail: `Motivo: ${motivo}. Se recalcula la comparativa.`, fields: { quote_id: qt.id, version: String(qt.version), reason: motivo } });
      return { propuesta: "lista para confirmar" };
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.def.name, t]));

// ---------------------------------------------------------------- prompt

const FOCUS: Record<AgentKey, string> = {
  proveedores: "Estás en la página del Agente 1 · Búsqueda de proveedores: buscar proveedores en la web para cualquier requisición sin importar su estado, ver candidatos por renglón, aprobar o rechazar candidatos.",
  cotizaciones: "Estás en la página del Agente 2 · Pedidos de cotización (RFQ): crear el RFQ de una requisición lista, actualizar invitados, redactar un correo por proveedor, marcar envío simulado.",
  planificacion: "Estás en la página del Agente 3 · Planificación: agrupar necesidades disponibles por rubro de compra (artículos que suele vender un mismo proveedor) en planes de compra, aprobar o rechazar planes. La agrupación no depende de proveedores aprobados; al convertir un grupo en RFQ se invita a los aprobados en el Agente 1 para alguna necesidad del grupo.",
  entregas: "Estás en la página del Agente 4 · Seguimiento de entregas: renglones de OC con saldo pendiente o atrasados y reclamos por proveedor.",
  comparativas: "Estás en la página del Agente 5 · Comparativas: matriz por renglón y proveedor de RFQ vencidos, ofertas tardías y comentario de la IA.",
};

function systemPrompt(agent: AgentKey, ctx: Ctx): string {
  return [
    "Sos el asistente del módulo de Compras de un ERP didáctico. Te escribe el docente (único usuario).",
    FOCUS[agent],
    `Escenario activo: ${ctx.scenario.name ?? ctx.scenario.id}. Fecha de negocio («hoy» para el escenario): ${fmtDate(ctx.businessDate)}; ahora de negocio: ${fmtDateTime(ctx.businessNow)} (Buenos Aires).`,
    "",
    "Reglas:",
    "- Respondé en español rioplatense, breve y concreto. Texto plano: listas con «- », podés usar **negrita**; nada de tablas Markdown ni encabezados.",
    "- Usá SIEMPRE las herramientas para obtener datos; nunca inventes requisiciones, proveedores, emails, precios ni estados. Si una herramienta devuelve error, explicalo y pedí lo que falte.",
    "- Los números de documento tienen el formato REQ-000012, RFQ-000003, OC-000004, PLAN-000002; si el docente dice «la 12», interpretalo como el número de ese tipo según el contexto.",
    "- Podés usar herramientas de cualquier agente si la pregunta lo requiere, aunque la página sea otra.",
    "- Para cambiar algo usá las herramientas «proponer_*»: NO ejecutan nada, generan un botón de confirmación debajo de tu respuesta. Decile al docente que revise y confirme con ese botón. Nunca digas que algo ya se hizo.",
    "- Las aprobaciones son decisiones del docente: proponé solo lo que pidió explícitamente; si pide una recomendación, explicá los criterios (zona, compatibilidad, contacto verificado, evidencia) sin proponer la acción.",
    "- No podés: crear borradores en Gmail, enviar correos, adjudicar, cancelar, ni editar borradores. Para eso indicá el botón correspondiente en la página.",
    "- Cuando la herramienta devuelve «enlace», podés incluir la ruta (p. ej. /agentes/proveedores?req=…) para que el docente la abra.",
    "- Los proveedores de origen «fictional_demo» son ficticios de demo: aclaralo si aparecen.",
  ].join("\n");
}

// ---------------------------------------------------------------- bucle

export async function runAgentChat(args: { owner: Owner; scenario: Scenario; businessDate: string; businessNow: string; agent: AgentKey; history: ChatMessage[] }) {
  const ctx: Ctx = { db: args.owner.db, scenario: args.scenario, businessDate: args.businessDate, businessNow: args.businessNow, proposals: [] };
  const messages: Anthropic.MessageParam[] = args.history.slice(-MAX_HISTORY).map((m) => ({ role: m.role, content: m.content }));
  // La API exige que la conversación empiece por el usuario.
  while (messages.length && messages[0].role !== "user") messages.shift();
  const system = systemPrompt(args.agent, ctx);
  const tools = TOOLS.map((t) => t.def);
  const toolsUsed: string[] = [];

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const msg = await chatTurn({ system, messages, tools });
    if (msg.stop_reason !== "tool_use") {
      const reply = msg.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("\n").trim();
      return { reply: reply || "(sin respuesta)", proposals: ctx.proposals, toolsUsed };
    }
    messages.push({ role: "assistant", content: msg.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const block of msg.content) {
      if (block.type !== "tool_use") continue;
      toolsUsed.push(block.name);
      const tool = TOOL_MAP.get(block.name);
      try {
        if (!tool) throw new ToolError(`Herramienta desconocida: ${block.name}`);
        const out = await tool.run(ctx, (block.input ?? {}) as Record<string, unknown>);
        results.push({ type: "tool_result", tool_use_id: block.id, content: JSON.stringify(out).slice(0, 60_000) });
      } catch (err) {
        const message = err instanceof ToolError ? err.message : describeDbError(err).message;
        results.push({ type: "tool_result", tool_use_id: block.id, content: message, is_error: true });
      }
    }
    messages.push({ role: "user", content: results });
  }
  return { reply: "La consulta requirió demasiados pasos. Probá con una pregunta más acotada.", proposals: ctx.proposals, toolsUsed };
}
