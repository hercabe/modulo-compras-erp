import type { Metadata } from "next";
import Link from "next/link";
import { pageContext } from "@/lib/erp/context";
import { fmtDate } from "@/lib/format";
import type { Tables } from "@/lib/erp/database.types";
import { Badge, Card, Empty, ExtLink, FixtureTag, LinkButton, Notice, PageHeader, Status, Table, Td, inputClass } from "@/components/ui";
import { ActionForm } from "@/components/action-form";
import { RunProgress } from "@/components/run-progress";
import { Dynamic } from "@/components/page-shell";
import { AgentChat } from "@/components/agent-chat";
import { label } from "@/lib/erp/labels";
import { addContact, approveCandidate, requestSourcing, reviewCandidate } from "./actions";
import { RequisitionPicker } from "./requisition-picker";

export const metadata: Metadata = { title: "Agente 1 · Proveedores" };

type Cand = Tables<"pwa_erp_sourcing_candidates">;
type CLine = Tables<"pwa_erp_sourcing_candidate_lines">;
type Ev = Tables<"pwa_erp_evidence">;
type Sup = Tables<"pwa_erp_suppliers">;
type Contact = Tables<"pwa_erp_supplier_contacts">;
type RLine = Tables<"pwa_erp_requisition_lines">;

const CRITERION: Record<string, string> = { existence: "Existencia", zone: "Ubicación", technical: "Producto", contact: "Contacto", commercial: "Comercial", other: "Otro" };

/** Estados en los que aprobar un proveedor tiene efecto (habilita el RFQ). Buscar se puede siempre. */
const APPROVABLE_STATUS = ["submitted", "in_sourcing", "ready_for_rfq", "partially_ordered"];

function CandidateRows({ c, sup, lines, ev, contacts, rlines, canApprove }: { canApprove: boolean; c: Cand; sup: Sup; lines: CLine[]; ev: Ev[]; contacts: Contact[]; rlines: Map<string, RLine> }) {
  const isFixture = sup.origin === "fictional_demo" || (c.summary ?? "").startsWith("[FIXTURE");
  const primary = contacts.find((x) => x.is_primary && x.active) ?? contacts.find((x) => x.active);
  const zone = lines.some((l) => l.zone_status === "verified") ? "verified" : lines.some((l) => l.zone_status === "out_of_scope") ? "out_of_scope" : "unverified";
  const approvable = lines.filter((l) => l.approval_status === "pending" && l.technical_fit !== "noncompliant" && l.zone_status !== "out_of_scope");
  const techEv = ev.filter((e) => e.criterion === "technical");
  return (
    <>
      <tr className="align-top">
        <Td className="min-w-40">
          <p className="font-medium">{sup.name}</p>
          <div className="mt-1 flex flex-wrap gap-1">
            <Status kind="origin" value={sup.origin} />
            {isFixture ? <FixtureTag /> : null}
            <Status kind="candidate" value={c.status} />
          </div>
        </Td>
        <Td className="min-w-40 text-xs">
          {[sup.address, sup.locality, sup.partido].filter(Boolean).join(", ") || "Sin dirección publicada"}
          {zone === "unverified" && sup.address ? <span className="block text-slate-500">(informada por la búsqueda, a confirmar)</span> : null}
          <span className="block">{sup.jurisdiction !== "unknown" ? sup.jurisdiction : ""}</span>
          <span className="mt-1 block"><Status kind="zone" value={zone} /></span>
        </Td>
        <Td className="text-xs">
          {lines.map((l) => {
            const rl = rlines.get(l.requisition_line_id);
            return <p key={l.id}>#{rl?.line_no} {rl?.description.slice(0, 40)}{(rl?.description.length ?? 0) > 40 ? "…" : ""}</p>;
          })}
        </Td>
        <Td className="text-xs">
          {lines.map((l) => (
            <div key={l.id} className="mb-1">
              <span className="mr-1 text-slate-500">#{rlines.get(l.requisition_line_id)?.line_no}</span>
              <Status kind="fit" value={l.technical_fit} /> <Status kind="candidateLine" value={l.approval_status} />
              {l.notes ? <span className="block text-slate-600">{l.notes}</span> : null}
            </div>
          ))}
        </Td>
        <Td className="max-w-48 break-words text-xs">
          {sup.website ? <ExtLink href={sup.website}>{sup.website_domain ?? sup.website}</ExtLink> : <span className="text-slate-500">Sin sitio</span>}
          {techEv.map((e) => <p key={e.id}><ExtLink href={e.url}>{e.title || "Página de producto"}</ExtLink></p>)}
        </Td>
        <Td className="min-w-44 text-xs">
          {primary ? (
            <>
              <p className="font-medium">{primary.email}</p>
              {primary.full_name ? <p>{primary.full_name}{primary.role ? ` · ${primary.role}` : ""}</p> : null}
              {primary.source_url ? <p><ExtLink href={primary.source_url}>Fuente</ExtLink> · {primary.source === "manual" ? "verificado por el docente" : primary.source === "seed" ? "dato ficticio" : "verificado en la fuente"}</p> : null}
            </>
          ) : (
            <>
              <Badge tone="red">Sin contacto verificado</Badge>
              <p className="mt-1 text-slate-600">Bloquea la creación de borradores. No se deduce un email del dominio.</p>
              {sup.origin === "verified_real" ? (
                <details className="mt-1">
                  <summary className="cursor-pointer text-sky-800 underline">Cargar contacto verificado</summary>
                  <ActionForm action={addContact} hidden={{ supplier_id: sup.id }} submitLabel="Guardar contacto" small className="mt-1 grid gap-1">
                    <input name="email" type="email" required placeholder="email publicado" className={inputClass} />
                    <input name="source_url" type="url" required placeholder="URL donde figura" className={inputClass} />
                    <input name="full_name" placeholder="Nombre (opcional)" className={inputClass} />
                  </ActionForm>
                </details>
              ) : null}
            </>
          )}
        </Td>
        <Td className="min-w-64 max-w-md text-xs">
          {c.summary ? <p className="mb-1">{c.summary}</p> : null}
          <ul className="space-y-0.5">
            {ev.slice(0, 6).map((e) => (
              <li key={e.id}>
                <span className="text-slate-500">{CRITERION[e.criterion] ?? e.criterion}:</span> <ExtLink href={e.url}>{e.title || e.url}</ExtLink>{" "}
                <span className="text-slate-500">({fmtDate(e.retrieved_at)})</span> {e.verified ? null : <Badge tone="amber">no verificada</Badge>}
              </li>
            ))}
            {!ev.length ? <li className="text-slate-500">Sin fuentes registradas.</li> : null}
          </ul>
        </Td>
      </tr>
      {c.status !== "rejected" ? (
        <tr className="bg-slate-50/60">
          <Td colSpan={7}>
            <div className="flex flex-wrap items-start gap-6">
              {!canApprove ? (
                <span className="text-xs text-slate-600">Solo consulta: por el estado de la requisición, no se aprueban proveedores.</span>
              ) : approvable.length ? (
                <ActionForm action={approveCandidate} hidden={{ candidate_id: c.id, version: c.version }} submitLabel="Aprobar renglones marcados" variant="primary" small className="flex flex-wrap items-center gap-2 text-xs">
                  {approvable.map((l) => (
                    <label key={l.id} className="flex items-center gap-1">
                      <input type="checkbox" name="line_ids" value={l.requisition_line_id} defaultChecked /> #{rlines.get(l.requisition_line_id)?.line_no}
                    </label>
                  ))}
                  <input name="note" placeholder="Nota (opcional)" className={`${inputClass} w-48 py-1 text-xs`} />
                </ActionForm>
              ) : (
                <span className="text-xs text-slate-600">
                  {lines.every((l) => l.approval_status === "approved") ? "Todos sus renglones están aprobados." : "Sin renglones aprobables (fuera de zona, no cumple o ya decididos)."}
                </span>
              )}
              <ActionForm action={reviewCandidate} hidden={{ candidate_id: c.id, version: c.version }} submitLabel="Registrar decisión" small className="flex flex-wrap items-center gap-2 text-xs">
                <select name="decision" className={`${inputClass} w-40 py-1 text-xs`} defaultValue="needs_information">
                  <option value="needs_information">Falta información</option>
                  <option value="rejected">Rechazar</option>
                </select>
                <input name="note" required placeholder="Motivo" className={`${inputClass} w-48 py-1 text-xs`} />
              </ActionForm>
            </div>
          </Td>
        </tr>
      ) : null}
    </>
  );
}

async function Content({ searchParams }: { searchParams: Promise<{ req?: string }> }) {
  const { db, scenario } = await pageContext();
  const sp = await searchParams;
  const { data: reqs } = await db
    .from("pwa_erp_requisitions")
    .select("id, number, status, destination, requirements_version")
    .eq("scenario_id", scenario.id)
    .order("submitted_at", { ascending: false, nullsFirst: false })
    .limit(500);
  if (!reqs?.length) {
    return <Empty action={<LinkButton href="/solicitar-compra" variant="primary">Nueva requisición</LinkButton>}>No hay requisiciones. Al enviar una se inicia la búsqueda automáticamente.</Empty>;
  }
  const req = reqs.find((r) => r.id === sp.req) ?? reqs[0];
  const [{ data: rlines }, { data: runs }, { data: cands }] = await Promise.all([
    db.from("pwa_erp_requisition_lines").select("*").eq("requisition_id", req.id).order("line_no"),
    db.from("pwa_erp_agent_runs").select("id, status, entity_version, queued_at").eq("agent", "sourcing").eq("entity_id", req.id).order("queued_at", { ascending: false }).limit(1),
    db.from("pwa_erp_sourcing_candidates").select("*").eq("requisition_id", req.id).eq("is_current", true).order("created_at"),
  ]);
  const candIds = (cands ?? []).map((c) => c.id);
  const supIds = [...new Set((cands ?? []).map((c) => c.supplier_id))];
  const [{ data: clines }, { data: evs }, { data: sups }, { data: contacts }] = await Promise.all([
    candIds.length ? db.from("pwa_erp_sourcing_candidate_lines").select("*").in("candidate_id", candIds) : Promise.resolve({ data: [] as CLine[] }),
    candIds.length ? db.from("pwa_erp_evidence").select("*").in("candidate_id", candIds).order("criterion") : Promise.resolve({ data: [] as Ev[] }),
    supIds.length ? db.from("pwa_erp_suppliers").select("*").in("id", supIds) : Promise.resolve({ data: [] as Sup[] }),
    supIds.length ? db.from("pwa_erp_supplier_contacts").select("*").in("supplier_id", supIds).eq("active", true) : Promise.resolve({ data: [] as Contact[] }),
  ]);
  const rmap = new Map((rlines ?? []).map((l) => [l.id, l]));
  const supMap = new Map((sups ?? []).map((s) => [s.id, s]));
  const group = (c: Cand) => (clines ?? []).filter((l) => l.candidate_id === c.id && !l.invalidated_at);
  // Todos en una lista; primero los de zona verificada, luego sin verificar. Fuera de zona, aparte.
  const zoneRank = (c: Cand) => { const g = group(c); return g.some((l) => l.zone_status === "verified") ? 0 : g.some((l) => l.zone_status === "out_of_scope") ? 2 : 1; };
  const primary = (cands ?? []).filter((c) => zoneRank(c) < 2).sort((a, b) => zoneRank(a) - zoneRank(b));
  const secondary = (cands ?? []).filter((c) => zoneRank(c) === 2);
  const run = runs?.[0];
  const activeLines = (rlines ?? []).filter((l) => l.status === "active");
  const approvedLineIds = new Set((clines ?? []).filter((l) => !l.invalidated_at && l.approval_status === "approved").map((l) => l.requisition_line_id));
  const approvedCount = activeLines.filter((l) => approvedLineIds.has(l.id)).length;
  const rfqHref = `/agentes/cotizaciones?req=${req.id}`;
  const readyForRfq = req.status === "ready_for_rfq" || (activeLines.length > 0 && approvedCount === activeLines.length);
  const searching = run?.status === "queued" || run?.status === "running";
  const canApprove = APPROVABLE_STATUS.includes(req.status);
  const head =["Empresa", "Ubicación", "Ítems", "Compatibilidad", "Web y producto", "Contacto verificado", "Criterios y evidencia"];
  const rows = (list: Cand[]) =>
    list.map((c) => {
      const sup = supMap.get(c.supplier_id);
      if (!sup) return null;
      return <CandidateRows key={c.id} c={c} sup={sup} lines={group(c)} ev={(evs ?? []).filter((e) => e.candidate_id === c.id)} contacts={(contacts ?? []).filter((x) => x.supplier_id === sup.id)} rlines={rmap} canApprove={canApprove} />;
    });

  return (
    <>
      <Card>
        <ActionForm
          key={req.id} action={requestSourcing} variant="primary" className="flex flex-wrap items-end gap-2 text-sm"
          submitLabel="Buscar proveedores" pendingLabel="Iniciando búsqueda…"
        >
          <RequisitionPicker
            current={req.id}
            options={reqs.map((r) => ({ id: r.id, text: `${r.number} · ${r.destination} (${label("requisition", r.status).text})` }))}
          />
        </ActionForm>
        <div className="mt-2 flex flex-wrap gap-4 text-xs">
          <Link className="underline" href={`/erp/requisiciones/${req.id}`}>Detalle de la requisición</Link>
          <Link className="underline" href={rfqHref}>Ir al RFQ (Agente 2) →</Link>
        </div>
        <p className="mt-3 text-xs text-slate-600">
          Renglones: {(rlines ?? []).filter((l) => l.status === "active").map((l) => `#${l.line_no} ${l.description.slice(0, 40)}`).join(" · ")}
        </p>
      </Card>
      {run ? (
        <Card title={`Última búsqueda (requisitos v${run.entity_version ?? "?"})`}>
          <RunProgress key={run.id} runId={run.id} />
        </Card>
      ) : (
        <Notice tone="amber">Esta requisición todavía no tiene búsquedas. Iniciala con «Buscar proveedores».</Notice>
      )}
      <Card title={`Proveedores encontrados · ${primary.length}`}>
        <p className="mb-2 text-xs text-slate-600">Primero los que tienen la dirección leída en su web; después los que tienen datos a confirmar. Revisá la web antes de aprobar.</p>
        {primary.length ? <Table head={head} dense>{rows(primary)}</Table> : <Empty>{searching ? "Buscando… los proveedores aparecen acá al terminar." : run?.status === "waiting_review" || run?.status === "succeeded" ? "La última búsqueda no dejó proveedores para mostrar. Tocá «Buscar proveedores» para repetirla." : "Sin candidatos todavía."}</Empty>}
      </Card>
      {secondary.length ? (
        <Card title={`Fuera de zona · ${secondary.length}`}>
          <p className="mb-2 text-xs text-slate-600">Su dirección está fuera de CABA / conurbano: no se pueden aprobar.</p>
          <Table head={head} dense>{rows(secondary)}</Table>
        </Card>
      ) : null}
      <Card title="Siguiente paso · Pedido de cotización">
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <p className="text-slate-700">
            {!canApprove
              ? `${req.number} está en estado «${label("requisition", req.status).text}»: la búsqueda es solo de consulta y no habilita un RFQ nuevo.`
              : readyForRfq
              ? `Renglones con proveedor aprobado: ${approvedCount} de ${activeLines.length}. Ya podés crear el RFQ de ${req.number} y redactar los correos en borrador.`
              : `Renglones con proveedor aprobado: ${approvedCount} de ${activeLines.length}. Para crear el RFQ todos los renglones necesitan al menos un proveedor aprobado.`}
          </p>
          <LinkButton href={rfqHref} variant={readyForRfq ? "primary" : "secondary"}>
            Continuar con el RFQ y los borradores (Agente 2) →
          </LinkButton>
        </div>
      </Card>
    </>
  );
}

export default function Page({ searchParams }: PageProps<"/agentes/proveedores">) {
  return (
    <>
      <PageHeader
        title="Agente 1 · Búsqueda de proveedores"
        subtitle="Empresas reales de CABA y el conurbano encontradas en la web. Los datos no leídos en la web del proveedor se marcan como a confirmar. El agente propone; el docente aprueba por proveedor y renglón."
      />
      <AgentChat agent="proveedores" title="Chat · Agente 1" />
      <Dynamic>
        <Content searchParams={searchParams as Promise<{ req?: string }>} />
      </Dynamic>
    </>
  );
}
