"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const SECTIONS: Array<{ title: string; subtitle?: string; items: Array<[string, string]> }> = [
  {
    title: "Info de ERP / Planillas / Tablas / Emails",
    subtitle: "(a través de un Agente customizado se puede obtener info de diversas fuentes)",
    items: [["/erp", "Tablero"], ["/erp/requisiciones", "Requisiciones"], ["/erp/ofertas", "Ofertas"], ["/erp/ordenes-compra", "Órdenes de compra"]],
  },
  { title: "Solicitante (simulado)", items: [["/solicitar-compra", "Solicitar compra"]] },
  {
    title: "Agentes de compra",
    items: [
      ["/agentes/proveedores", "1 · Proveedores"],
      ["/agentes/cotizaciones", "2 · Pedidos de cotización"],
      ["/agentes/planificacion", "3 · Planificación"],
      ["/agentes/entregas", "4 · Seguimiento de entregas"],
      ["/agentes/comparativas", "5 · Comparativas"],
    ],
  },
  { title: "Sistema", items: [["/configuracion", "Configuración"]] },
];

export function Nav() {
  return <NavLinks path={usePathname()} />;
}

/** Sin hook: se usa también como fallback estático mientras se resuelve la ruta. */
export function NavLinks({ path }: { path: string }) {
  return (
    <nav aria-label="Menú principal" className="space-y-5 text-sm">
      {SECTIONS.map((s) => (
        <div key={s.title}>
          <p className="mb-1 px-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">{s.title}</p>
          {s.subtitle && <p className="mb-1.5 px-2 text-[11px] leading-snug text-slate-500">{s.subtitle}</p>}
          <ul className="space-y-0.5">
            {s.items.map(([href, text]) => {
              const active = href === "/erp" ? path === "/erp" : path === href || path.startsWith(href + "/");
              return (
                <li key={href}>
                  <Link
                    href={href}
                    aria-current={active ? "page" : undefined}
                    className={`block rounded px-2 py-1.5 ${active ? "bg-slate-700 text-white" : "text-slate-300 hover:bg-slate-800 hover:text-white"}`}
                  >
                    {text}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}
