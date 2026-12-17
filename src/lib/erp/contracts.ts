// Contrato de dominio del módulo de Compras (capa de datos -> prompt 2).
// Los estados replican los CHECK de las migraciones; database.types.ts los
// tipa como string porque son CHECK y no enums de Postgres.
import type { Json, Tables } from "./database.types";

export type RequisitionStatus =
  | "draft" | "submitted" | "in_sourcing" | "ready_for_rfq"
  | "partially_ordered" | "ordered" | "closed" | "cancelled";

export type PurchasePlanStatus = "proposed" | "approved" | "rejected" | "superseded";

export type SourcingCandidateStatus = "pending_review" | "approved" | "rejected" | "needs_information";
export type TechnicalFit = "compliant" | "partial" | "noncompliant" | "unknown";
export type ZoneStatus = "verified" | "unverified" | "out_of_scope";

export type RfqStatus = "draft" | "drafts_ready" | "sent_simulated" | "sent_confirmed" | "closed" | "cancelled";

export type PriceBasis = "unit" | "line_total" | "unknown";
export type VatTreatment = "net" | "gross" | "exempt" | "unknown";

export type ComparisonOutcome =
  | "best" | "tie_best" | "comparable" | "partial_offer" | "not_quoted"
  | "insufficient_information" | "late_excluded" | "technical_alternative";

export type DeliveryState =
  | "complete" | "partial" | "future" | "overdue" | "missing_commitment_date" | "cancelled" | "short_closed";

export type SupplierOrigin = "historical_code_only" | "fictional_demo" | "verified_real";

export type MailDraftStatus = "prepared" | "creating" | "created" | "failed" | "needs_reconciliation" | "stale";

export type ImportRowStatus = "eligible" | "excluded" | "needs_mapping" | "error" | "imported";

// ---------------------------------------------------------------------------
// agent_runs: contrato del trabajador servidor
// ---------------------------------------------------------------------------
export type AgentName = "sourcing" | "purchase_planning" | "rfq_drafting" | "comparison" | "delivery_follow_up";

export type AgentRunStatus =
  | "queued" | "running" | "waiting_review" | "succeeded" | "failed"
  | "cancelled" | "superseded" | "needs_reconciliation";

export type AgentRun = Tables<"pwa_erp_agent_runs">;

/** Qué RPC publica el resultado de cada agente (todas validan lease y snapshot). */
export const AGENT_PUBLISH_RPC = {
  sourcing: "pwa_erp_publish_sourcing_results",
  purchase_planning: "pwa_erp_publish_purchase_plan",
  rfq_drafting: "pwa_erp_publish_mail_drafts",
  comparison: "pwa_erp_build_comparison", // + pwa_erp_set_comparison_comment para el comentario IA
  delivery_follow_up: "pwa_erp_publish_mail_drafts",
} as const satisfies Record<AgentName, string>;

/** Payload de pwa_erp_publish_sourcing_results. Evidencia breve y verificable; sin razonamiento privado. */
export type SourcingResultsPayload = {
  candidates: Array<{
    supplier_id?: string;
    supplier?: {
      name: string;
      origin: "verified_real" | "fictional_demo";
      website?: string | null;
      address?: string | null;
      locality?: string | null;
      partido?: string | null;
      jurisdiction?: "CABA" | "GBA" | "other" | "unknown";
      tax_id?: string | null;
    };
    contacts?: Array<{ full_name?: string; role?: string; email: string; phone?: string; source_url: string }>;
    summary?: string;
    criteria?: Array<{ criterion: string; assessment: "ok" | "not_ok" | "unknown"; note?: string }>;
    lines: Array<{ requisition_line_id: string; technical_fit: TechnicalFit; zone_status: ZoneStatus; notes?: string }>;
    evidence?: Array<{
      criterion: "existence" | "zone" | "technical" | "contact" | "commercial" | "other";
      url: string;
      title?: string;
      excerpt?: string; // <= 600 caracteres
      retrieved_at: string; // ISO
      verified: boolean;
      requisition_line_id?: string;
    }>;
  }>;
};

/** Payload de pwa_erp_publish_purchase_plan. Proponer no reserva cantidades. */
export type PurchasePlanPayload = {
  rationale: string;
  groups: Array<{
    title: string;
    grouping_reason: string;
    category_id?: string | null;
    /** Unidad común si todas las necesidades la comparten; null en grupos de rubro con artículos de distinta unidad. */
    unit?: string | null;
    lines: Array<{ requisition_line_id: string; quantity: number | string }>;
  }>;
};

/** Payload de pwa_erp_publish_mail_drafts (RFQ o reclamo). Nunca se envía: solo borradores. */
export type MailDraftsPayload = Array<{
  supplier_id: string;
  to_emails: string[];
  cc_emails?: string[];
  subject: string;
  body: string;
}>;

/** Respuesta de pwa_erp_begin_gmail_draft: lo que el servidor debe crear en Gmail. */
export type BeginGmailDraftResult =
  | { status: "stale" }
  | {
      status: "creating";
      reconciliation_marker: string; // incluir como cabecera X-PWA-ERP-Draft para reconciliar
      to: string[];
      cc: string[];
      subject: string;
      body: string;
      revision: number;
    };

export type PublishResult = { status: "superseded" } | ({ status: string } & Record<string, Json>);
