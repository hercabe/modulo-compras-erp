import type { Tables } from "@/lib/erp/database.types";
import { fmtDateTime } from "@/lib/format";
import { Status, inputClass } from "@/components/ui";
import { ActionForm } from "@/components/action-form";
import { createInGmail, editDraft, reconcileDraft } from "./cotizaciones/actions";

/** Vista previa editable de borradores y su estado en Gmail (compartida por RFQ y reclamos). */
export function MailDraftList({ drafts }: { drafts: Array<Tables<"pwa_erp_mail_drafts">> }) {
  return (
    <div className="space-y-4">
            {drafts.map((d) => (
              <div key={d.id} className="rounded border border-slate-200 p-3">
                <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{d.number}</span>
                  <Status kind="mail" value={d.status} />
                  <span className="text-xs text-slate-500">rev. {d.revision}{d.origin === "template" ? " · plantilla sin IA" : ""}</span>
                  {d.status === "created" ? <span className="text-xs text-slate-600">ID Gmail {d.gmail_draft_id} · {fmtDateTime(d.created_in_gmail_at)}</span> : null}
                </div>
                {d.last_error ? <p className="mb-2 text-xs text-rose-700">{d.last_error}</p> : null}
                {d.status === "prepared" || d.status === "failed" ? (
                  <>
                    <ActionForm action={editDraft} hidden={{ id: d.id, version: d.version }} submitLabel="Guardar cambios" small className="grid gap-1.5 text-sm">
                      <input name="to" defaultValue={d.to_emails.join(", ")} className={inputClass} aria-label="Para" />
                      <input name="cc" defaultValue={d.cc_emails.join(", ")} placeholder="CC" className={inputClass} aria-label="CC" />
                      <input name="subject" defaultValue={d.subject} className={inputClass} aria-label="Asunto" />
                      <textarea name="body" defaultValue={d.body} rows={12} className={`${inputClass} font-mono text-xs`} aria-label="Cuerpo" />
                    </ActionForm>
                    <div className="mt-2">
                      <ActionForm action={createInGmail} hidden={{ id: d.id, revision: d.revision }} submitLabel="Crear borrador en Gmail" variant="primary" pendingLabel="Iniciando…" />
                    </div>
                  </>
                ) : (
                  <details>
                    <summary className="cursor-pointer text-xs text-sky-800 underline">Ver contenido</summary>
                    <p className="mt-1 text-xs">Para: {d.to_emails.join(", ")} {d.cc_emails.length ? `· CC: ${d.cc_emails.join(", ")}` : ""}</p>
                    <p className="text-xs font-medium">{d.subject}</p>
                    <pre className="mt-1 whitespace-pre-wrap rounded bg-slate-50 p-2 text-xs">{d.body}</pre>
                    {d.status === "created" ? <p className="mt-1 text-xs text-slate-500">Si lo editás en Gmail, la app no lo sobrescribe.</p> : null}
                  </details>
                )}
                {d.status === "needs_reconciliation" ? (
                  <div className="mt-2"><ActionForm action={reconcileDraft} hidden={{ id: d.id }} submitLabel="Verificar en Gmail" small /></div>
                ) : null}
              </div>
            ))}
          </div>
  );
}
