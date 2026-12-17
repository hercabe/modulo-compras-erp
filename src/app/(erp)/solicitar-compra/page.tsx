import type { Metadata } from "next";
import { randomUUID } from "node:crypto";
import { pageContext } from "@/lib/erp/context";
import { specsToText, type RequisitionInput } from "@/lib/erp/schemas";
import { Card, Empty, LinkButton, Notice, PageHeader } from "@/components/ui";
import { Dynamic } from "@/components/page-shell";
import { RequisitionForm } from "./requisition-form";

export const metadata: Metadata = { title: "Solicitar compra" };

function addDays(date: string, days: number) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function Content({ searchParams }: { searchParams: Promise<{ borrador?: string }> }) {
  const { db, scenario, businessDate } = await pageContext();
  const { borrador } = await searchParams;
  const [{ data: requesters }, { data: areas }, { data: items }] = await Promise.all([
    db.from("pwa_erp_requesters").select("id, full_name, area_id, cost_center").eq("scenario_id", scenario.id).eq("active", true).order("full_name"),
    db.from("pwa_erp_areas").select("id, name, cost_center").eq("scenario_id", scenario.id).eq("active", true).order("name"),
    db.from("pwa_erp_catalog_items").select("id, code, description, unit, specs").eq("scenario_id", scenario.id).eq("status", "active").order("code").limit(500),
  ]);
  if (!requesters?.length || !areas?.length) {
    return <Empty action={<LinkButton href="/configuracion">Ir a Configuración</LinkButton>}>El escenario no tiene solicitantes ni áreas. Cargá la demo desde Configuración.</Empty>;
  }

  let initial: Omit<RequisitionInput, "id"> | undefined;
  let id: string = randomUUID();
  if (borrador) {
    const { data: req } = await db.from("pwa_erp_requisitions").select("*").eq("id", borrador).eq("scenario_id", scenario.id).eq("status", "draft").maybeSingle();
    if (req) {
      const { data: lines } = await db.from("pwa_erp_requisition_lines").select("*").eq("requisition_id", req.id).order("line_no");
      id = req.id;
      initial = {
        requester_id: req.requester_id, area_id: req.area_id, cost_center: req.cost_center, destination: req.destination,
        justification: req.justification ?? "", priority: req.priority as "normal",
        lines: (lines ?? []).map((l) => ({
          catalog_item_id: l.catalog_item_id, description: l.description, specs_text: specsToText(l.specs), quantity: Number(l.quantity),
          unit: l.unit, required_date: l.required_date ?? businessDate, delivery_place: l.delivery_place ?? "",
        })),
      };
    }
  }

  return (
    <Card title={initial ? "Editar borrador" : "Nueva requisición"}>
      <RequisitionForm
        key={id}
        id={id}
        requesters={requesters}
        areas={areas}
        items={(items ?? []).map((i) => ({ id: i.id, code: i.code, description: i.description, unit: i.unit, specs_text: specsToText(i.specs) }))}
        defaultDate={addDays(businessDate, 14)}
        initial={initial}
      />
    </Card>
  );
}

export default function Page({ searchParams }: PageProps<"/solicitar-compra">) {
  return (
    <>
      <PageHeader
        title="Solicitar compra"
        subtitle="Vista del solicitante simulado (opera el docente). Bienes físicos, moneda ARS."
      />
      <Notice tone="gray">Los solicitantes y áreas son ficticios. Este formulario está protegido por el ingreso del docente.</Notice>
      <Dynamic>
        <Content searchParams={searchParams as Promise<{ borrador?: string }>} />
      </Dynamic>
    </>
  );
}
