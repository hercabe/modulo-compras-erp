import { Suspense } from "react";
import type { Metadata } from "next";
import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: { absolute: "PWA: Tablero de Agentes de Compra" } };

const REASONS: Record<string, string> = {
  not_owner: "Esta cuenta no es la del docente configurado. El acceso es exclusivo del propietario del módulo.",
  not_configured: "El módulo no tiene propietario configurado. Ver README → «Alta del docente».",
};

async function Reason({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  const text = error ? REASONS[error] : null;
  return text ? <p className="mb-4 rounded bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200">{text}</p> : null;
}

export default function LoginPage({ searchParams }: PageProps<"/login">) {
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div className="w-full max-w-sm rounded-md border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="text-lg font-semibold">ERP Compras · Taller</h1>
        <p className="mb-5 mt-1 text-sm text-slate-600">Acceso exclusivo del docente.</p>
        <Suspense fallback={null}>
          <Reason searchParams={searchParams as Promise<{ error?: string }>} />
        </Suspense>
        <LoginForm />
      </div>
    </main>
  );
}
