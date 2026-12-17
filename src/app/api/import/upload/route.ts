import { requireOwnerApi } from "@/lib/auth";
import { requireScenario } from "@/lib/erp/scenario";
import { describeDbError } from "@/lib/erp/errors";
import { sameOrigin } from "@/lib/http";
import { CHUNK, MAX_UPLOAD_BYTES, parseQuotesWorkbook } from "@/lib/erp/excel";

export const maxDuration = 120;

/**
 * Carga del Excel a STAGING (no crea ofertas). Mismo archivo = mismo lote:
 * reimportar no duplica filas. Solo en escenarios de origen «import».
 */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return Response.json({ error: "Origen no permitido" }, { status: 403 });
  const owner = await requireOwnerApi();
  if (owner instanceof Response) return owner;
  try {
    const scenario = await requireScenario(owner);
    if (scenario.origin !== "import") return Response.json({ error: "Elegí o creá un escenario de importación: la demo no recibe datos del Excel." }, { status: 409 });
    const len = Number(req.headers.get("content-length") ?? 0);
    if (len > MAX_UPLOAD_BYTES + 64 * 1024) return Response.json({ error: "Archivo demasiado grande (máx. 4 MB)." }, { status: 413 });
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return Response.json({ error: "Falta el archivo." }, { status: 400 });
    if (!/\.xlsx$/i.test(file.name)) return Response.json({ error: "Solo archivos .xlsx." }, { status: 415 });
    if (file.size > MAX_UPLOAD_BYTES) return Response.json({ error: "Archivo demasiado grande (máx. 4 MB)." }, { status: 413 });
    const parsed = await parseQuotesWorkbook(await file.arrayBuffer());
    const fileName = file.name.replace(/[^\w.\- ]+/g, "_").slice(0, 120);
    const { data: begin, error } = await owner.db.rpc("pwa_erp_import_begin_batch", {
      p_scenario_id: scenario.id, p_file_name: fileName, p_file_sha256: parsed.sha256, p_sheet_name: parsed.sheet,
      p_header: parsed.header, p_expected_rows: parsed.rows.length,
    });
    if (error) throw error;
    const b = begin as { batch_id: string; existing: boolean; status: string };
    let inserted = 0;
    let skipped = 0;
    if (b.status === "staging") {
      for (let i = 0; i < parsed.rows.length; i += CHUNK) {
        const { data, error: e } = await owner.db.rpc("pwa_erp_import_stage_rows", { p_batch_id: b.batch_id, p_rows: parsed.rows.slice(i, i + CHUNK) });
        if (e) throw e;
        const r = data as { inserted: number; skipped_existing: number };
        inserted += r.inserted;
        skipped += r.skipped_existing;
      }
      const { error: fe } = await owner.db.rpc("pwa_erp_import_finalize_batch", { p_batch_id: b.batch_id });
      if (fe) throw fe;
    }
    return Response.json({ batchId: b.batch_id, existing: b.existing, rows: parsed.rows.length, inserted, skipped, byCurrency: parsed.byCurrency });
  } catch (err) {
    const msg = err instanceof Error && !("code" in err) ? err.message : describeDbError(err).message;
    return Response.json({ error: msg }, { status: 400 });
  }
}
