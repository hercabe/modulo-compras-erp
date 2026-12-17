"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { inputClass } from "@/components/ui";

/** Al elegir una requisición se muestran sus resultados; "Buscar proveedores" actúa sobre la elegida. */
export function RequisitionPicker({ current, options }: { current: string; options: Array<{ id: string; text: string }> }) {
  const [value, setValue] = useState(current);
  const [pending, startTransition] = useTransition();
  const router = useRouter();
  return (
    <label>
      <span className="block text-xs text-slate-600">Requisición{pending ? " · cargando…" : ""}</span>
      <select
        name="requisition_id" value={value} aria-busy={pending} className={`${inputClass} w-96`}
        onChange={(e) => {
          const id = e.target.value;
          setValue(id);
          startTransition(() => router.push(`/agentes/proveedores?req=${id}`));
        }}
      >
        {options.map((o) => <option key={o.id} value={o.id}>{o.text}</option>)}
      </select>
    </label>
  );
}
