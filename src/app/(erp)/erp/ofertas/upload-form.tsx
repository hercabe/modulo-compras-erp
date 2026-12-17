"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { btnClass, inputClass } from "@/components/ui";

type Res = { batchId?: string; existing?: boolean; rows?: number; inserted?: number; skipped?: number; byCurrency?: Record<string, number>; error?: string };

export function UploadForm() {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Res | null>(null);
  const router = useRouter();
  return (
    <form
      className="flex flex-wrap items-center gap-2 text-sm"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const fd = new FormData(e.currentTarget);
        const f = fd.get("file");
        if (!(f instanceof File) || !f.name) return setRes({ error: "Elegí un archivo .xlsx" });
        if (f.size > 4 * 1024 * 1024) return setRes({ error: "Archivo demasiado grande (máx. 4 MB)." });
        setBusy(true);
        setRes(null);
        try {
          const r = await fetch("/api/import/upload", { method: "POST", body: fd });
          const data = (await r.json()) as Res;
          setRes(r.ok ? data : { error: data.error ?? `Error ${r.status}` });
          if (r.ok) router.push(`/erp/ofertas?tab=importar&lote=${data.batchId}`);
        } catch (err) {
          setRes({ error: (err as Error).message });
        } finally {
          setBusy(false);
        }
      }}
    >
      <input type="file" name="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className={`${inputClass} w-80`} required />
      <button className={btnClass("primary")} disabled={busy}>{busy ? "Procesando archivo…" : "Subir a staging"}</button>
      {res?.error ? <p role="alert" className="w-full text-xs text-rose-700">{res.error}</p> : null}
      {res && !res.error ? (
        <p role="status" className="w-full text-xs text-emerald-800">
          {res.existing ? "Archivo ya importado antes: se reutilizó el mismo lote (sin duplicar). " : ""}
          Filas leídas {res.rows} · nuevas {res.inserted} · ya existentes {res.skipped} · por moneda {Object.entries(res.byCurrency ?? {}).map(([k, v]) => `${k} ${v}`).join(", ")}
        </p>
      ) : null}
    </form>
  );
}
