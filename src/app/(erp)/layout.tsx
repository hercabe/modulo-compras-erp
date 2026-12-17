import { Suspense } from "react";
import Link from "next/link";
import { Nav, NavLinks } from "@/components/nav";
import { ErpHeader } from "./header";

export default function ErpLayout({ children }: LayoutProps<"/">) {
  return (
    <div className="flex min-h-screen">
      <aside className="w-56 shrink-0 bg-slate-900 px-3 py-4 text-slate-100 print:hidden">
        <Link href="/erp" className="mb-6 block px-2">
          <span className="block text-sm font-semibold">ERP Compras</span>
          <span className="block text-[11px] text-slate-400">Taller de compradores · ficticio</span>
        </Link>
        <Suspense fallback={<NavLinks path="" />}>
          <Nav />
        </Suspense>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 items-center justify-end border-b border-slate-200 bg-white px-5 py-2">
          <Suspense fallback={<span className="text-xs text-slate-400">Cargando sesión…</span>}>
            <ErpHeader />
          </Suspense>
        </header>
        <main className="min-w-0 flex-1 px-6 py-5">{children}</main>
      </div>
    </div>
  );
}
