import type { Metadata } from "next";
import Link from "next/link";
import { pageContext } from "@/lib/erp/context";
import { fmtDate } from "@/lib/format";
import { Card, Empty, LinkButton, PageHeader, Status, Table, Td, btnClass, inputClass } from "@/components/ui";
import { Dynamic } from "@/components/page-shell";

export const metadata: Metadata = { title: "Requisiciones" };

type SP = { estado?: string; prioridad?: string; q?: string };

async function List({ searchParams }: { searchParams: Promise<SP> }) {
  const { db, scenario } = await pageContext();
  const sp = await searchParams;
  let q = db
    .from("pwa_erp_requisitions")
    .select("id, number, external_code, status, priority, destination, cost_center, submitted_at, created_at, requester:pwa_erp_requesters(full_name), area:pwa_erp_areas(name), lines:pwa_erp_requisition_lines(count)")
    .eq("scenario_id", scenario.id)
    .order("created_at", { ascending: false })
    .limit(200);
  if (sp.estado) q = q.eq("status", sp.estado);
  if (sp.prioridad) q = q.eq("priority", sp.prioridad);
  if (sp.q) q = q.or(`number.ilike.%${sp.q.replace(/[%,()]/g, "")}%,destination.ilike.%${sp.q.replace(/[%,()]/g, "")}%`);
  const { data, error } = await q;
  return (
    <>
      <Card>
        <form className="flex flex-wrap items-end gap-2 text-sm">
          <label>
            <span className="block text-xs text-slate-600">Estado</span>
            <select name="estado" defaultValue={sp.estado ?? ""} className={inputClass}>
              <option value="">Todos</option>
              {["draft", "submitted", "in_sourcing", "ready_for_rfq", "partially_ordered", "ordered", "closed", "cancelled"].map((s) => (
                <option key={s} value={s}>{({ draft: "Borrador", submitted: "Enviada", in_sourcing: "En búsqueda", ready_for_rfq: "Lista para RFQ", partially_ordered: "Parcialmente ordenada", ordered: "Ordenada", closed: "Cerrada", cancelled: "Cancelada" } as Record<string, string>)[s]}</option>
              ))}
            </select>
          </label>
          <label>
            <span className="block text-xs text-slate-600">Prioridad</span>
            <select name="prioridad" defaultValue={sp.prioridad ?? ""} className={inputClass}>
              <option value="">Todas</option><option value="urgent">Urgente</option><option value="high">Alta</option><option value="normal">Normal</option><option value="low">Baja</option>
            </select>
          </label>
          <label>
            <span className="block text-xs text-slate-600">Número o destino</span>
            <input name="q" defaultValue={sp.q ?? ""} className={inputClass} />
          </label>
          <button className={btnClass("secondary")} type="submit">Filtrar</button>
          <Link className={btnClass("ghost")} href="/erp/requisiciones">Limpiar</Link>
        </form>
      </Card>
      <Card title={`Requisiciones (${data?.length ?? 0})`}>
        {error ? <p className="text-sm text-rose-700">{error.message}</p> : null}
        {data?.length ? (
          <Table head={["Número", "Estado", "Prioridad", "Solicitante", "Área / CC", "Destino", "Renglones", "Enviada"]}>
            {data.map((r) => (
              <tr key={r.id} className="hover:bg-slate-50">
                <Td><Link className="font-medium text-sky-800 underline" href={`/erp/requisiciones/${r.id}`}>{r.number}</Link>{r.external_code ? <span className="block text-xs text-slate-500">Ext. {r.external_code}</span> : null}</Td>
                <Td><Status kind="requisition" value={r.status} /></Td>
                <Td><Status kind="priority" value={r.priority} /></Td>
                <Td>{(r.requester as { full_name?: string } | null)?.full_name}</Td>
                <Td>{(r.area as { name?: string } | null)?.name}<span className="block text-xs text-slate-500">{r.cost_center}</span></Td>
                <Td className="max-w-xs">{r.destination}</Td>
                <Td>{(r.lines as unknown as Array<{ count: number }>)?.[0]?.count ?? 0}</Td>
                <Td>{fmtDate(r.submitted_at)}</Td>
              </tr>
            ))}
          </Table>
        ) : (
          <Empty action={<LinkButton href="/solicitar-compra" variant="primary">Nueva requisición</LinkButton>}>No hay requisiciones con esos filtros.</Empty>
        )}
      </Card>
    </>
  );
}

export default function Page({ searchParams }: PageProps<"/erp/requisiciones">) {
  return (
    <>
      <PageHeader title="Requisiciones" subtitle="Bandeja de pedidos internos con sus renglones y estado." actions={<LinkButton href="/solicitar-compra" variant="primary">Nueva requisición</LinkButton>} />
      <Dynamic>
        <List searchParams={searchParams as Promise<SP>} />
      </Dynamic>
    </>
  );
}
