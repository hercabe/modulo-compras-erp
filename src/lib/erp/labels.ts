// Etiquetas en español y tono visual por estado (sin lógica de negocio).

export type Tone = "gray" | "blue" | "green" | "amber" | "red" | "violet";

const L: Record<string, Record<string, [string, Tone]>> = {
  requisition: {
    draft: ["Borrador", "gray"], submitted: ["Enviada", "blue"], in_sourcing: ["En búsqueda", "violet"],
    ready_for_rfq: ["Lista para RFQ", "green"], partially_ordered: ["Parcialmente ordenada", "amber"],
    ordered: ["Ordenada", "green"], closed: ["Cerrada", "gray"], cancelled: ["Cancelada", "red"],
  },
  run: {
    queued: ["En cola", "blue"], running: ["Ejecutando", "violet"], waiting_review: ["Espera revisión", "amber"],
    succeeded: ["Completada", "green"], failed: ["Falló", "red"], cancelled: ["Cancelada", "gray"],
    superseded: ["Reemplazada", "gray"], needs_reconciliation: ["Requiere conciliación", "amber"],
  },
  agent: {
    sourcing: ["Búsqueda de proveedores", "blue"], purchase_planning: ["Planificación", "blue"],
    rfq_drafting: ["Redacción de RFQ", "blue"], comparison: ["Comparativa", "blue"],
    delivery_follow_up: ["Reclamo de entregas", "blue"],
  },
  rfq: {
    draft: ["Borrador", "gray"], drafts_ready: ["Borradores listos", "violet"],
    sent_simulated: ["Envío simulado", "blue"], sent_confirmed: ["Envío confirmado", "green"],
    closed: ["Cerrado", "gray"], cancelled: ["Cancelado", "red"],
  },
  mail: {
    prepared: ["Preparado (no está en Gmail)", "gray"], creating: ["Creando en Gmail…", "violet"],
    created: ["Creado en Gmail", "green"], failed: ["No creado", "red"],
    needs_reconciliation: ["Verificando en Gmail", "amber"], stale: ["Desactualizado", "gray"],
  },
  candidate: {
    pending_review: ["Pendiente de revisión", "amber"], approved: ["Aprobado", "green"],
    rejected: ["Rechazado", "red"], needs_information: ["Falta información", "amber"],
  },
  candidateLine: {
    pending: ["Pendiente", "amber"], approved: ["Aprobado", "green"], rejected: ["Rechazado", "red"],
    invalidated: ["Invalidado", "gray"],
  },
  fit: { compliant: ["Cumple", "green"], partial: ["Cumple parcialmente", "amber"], noncompliant: ["No cumple", "red"], unknown: ["Sin verificar", "gray"] },
  zone: { verified: ["Zona verificada", "green"], unverified: ["Zona a confirmar", "amber"], out_of_scope: ["Fuera de zona", "red"] },
  plan: {
    proposed: ["Propuesto", "amber"], approved: ["Aprobado", "green"], rejected: ["Rechazado", "red"], superseded: ["Retirado", "gray"],
  },
  po: {
    open: ["Abierta", "blue"], partially_received: ["Recepción parcial", "amber"], received: ["Recibida", "green"],
    closed: ["Cerrada", "gray"], cancelled: ["Cancelada", "red"],
  },
  delivery: {
    complete: ["Completa", "green"], partial: ["Parcial", "amber"], future: ["Futura", "blue"], overdue: ["Atrasada", "red"],
    missing_commitment_date: ["Sin fecha comprometida", "amber"], cancelled: ["Cancelada", "gray"], short_closed: ["Cierre corto", "gray"],
  },
  outcome: {
    best: ["Mejor", "green"], tie_best: ["Empate en mejor", "green"], comparable: ["Comparable", "blue"],
    partial_offer: ["Oferta parcial", "amber"], not_quoted: ["No cotizó", "gray"],
    insufficient_information: ["Información insuficiente", "amber"], late_excluded: ["Tardía (excluida)", "red"],
    technical_alternative: ["Alternativa técnica", "violet"],
  },
  importRow: {
    eligible: ["Elegible", "green"], excluded: ["Excluida", "gray"], needs_mapping: ["Requiere revisión", "amber"],
    error: ["Error", "red"], imported: ["Importada", "blue"],
  },
  priority: { low: ["Baja", "gray"], normal: ["Normal", "blue"], high: ["Alta", "amber"], urgent: ["Urgente", "red"] },
  origin: {
    verified_real: ["Empresa real verificada", "green"], fictional_demo: ["Ficticio de demo", "violet"],
    historical_code_only: ["Código histórico (sin datos)", "gray"],
  },
};

export function label(kind: keyof typeof L, value: string | null | undefined): { text: string; tone: Tone } {
  if (!value) return { text: "—", tone: "gray" };
  const hit = L[kind]?.[value];
  return hit ? { text: hit[0], tone: hit[1] } : { text: value, tone: "gray" };
}

export const TERMINAL_RUN = new Set(["waiting_review", "succeeded", "failed", "cancelled", "superseded"]);

export const UNITS: Array<[string, string]> = [
  ["un", "Unidad"], ["kg", "Kilogramo"], ["m", "Metro"], ["m2", "Metro cuadrado"], ["l", "Litro"],
  ["rollo", "Rollo"], ["caja", "Caja"], ["par", "Par"], ["juego", "Juego"], ["bolsa", "Bolsa"], ["pallet", "Pallet"],
];
