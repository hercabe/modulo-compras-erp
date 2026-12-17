import type { Metadata } from "next";
import { requireOwner } from "@/lib/auth";
import { getActiveScenario } from "@/lib/erp/scenario";
import { env } from "@/lib/env";
import { aiConfigured } from "@/lib/ai/claude";
import { gmailConfigured, GMAIL_SCOPES } from "@/lib/gmail/client";
import { parseTerritory } from "@/lib/ai/evidence";
import { fmtDate, fmtDateTime, todayBA } from "@/lib/format";
import { Badge, Card, Notice, PageHeader, Table, Td, btnClass, inputClass } from "@/components/ui";
import { ActionForm } from "@/components/action-form";
import { Dynamic } from "@/components/page-shell";
import { disconnectGmail, resetDemo, saveSourcingSettings, seedDemo, setClock } from "./actions";

export const metadata: Metadata = { title: "Configuración" };

function Row({ name, ok, detail }: { name: string; ok: boolean | "warn"; detail: string }) {
  return (
    <tr>
      <Td className="font-medium">{name}</Td>
      <Td>{ok === true ? <Badge tone="green">OK</Badge> : ok === "warn" ? <Badge tone="amber">Atención</Badge> : <Badge tone="red">Falta</Badge>}</Td>
      <Td className="text-xs text-slate-700">{detail}</Td>
    </tr>
  );
}

async function Content({ searchParams }: { searchParams: Promise<{ gmail?: string; gmail_error?: string; setup?: string }> }) {
  const owner = await requireOwner();
  const sp = await searchParams;
  const { scenario, all } = await getActiveScenario(owner);
  const [{ data: settings }, { data: gmail }, { data: now }] = await Promise.all([
    owner.db.from("pwa_erp_settings").select("*").maybeSingle(),
    owner.db.rpc("pwa_erp_gmail_status"),
    scenario ? owner.db.rpc("pwa_erp_business_now", { p_scenario_id: scenario.id }) : Promise.resolve({ data: null }),
  ]);
  const g = (gmail ?? {}) as { connected?: boolean; google_account_email?: string; scopes?: string[]; updated_at?: string };
  const gcfg = gmailConfigured();
  const aiMode = env.aiMode();
  const nowLocal = now ? new Date(new Date(now as string).getTime() - 3 * 3600000).toISOString().slice(0, 16) : "";

  return (
    <>
      {sp.setup ? <Notice tone="amber" title="Sin escenario activo">Cargá la demo para empezar.</Notice> : null}
      {sp.gmail === "ok" ? <Notice tone="green">Gmail conectado. El token quedó cifrado en el servidor.</Notice> : null}
      {sp.gmail_error ? <Notice tone="red">{sp.gmail_error}</Notice> : null}
      <Card title="Estado de integraciones">
        <Table head={["Integración", "Estado", "Detalle"]}>
          <Row name="Supabase (sesión)" ok detail="URL y clave publicable presentes." />
          <Row name="Trabajador de agentes" ok={env.hasSupabaseSecretKey()} detail={env.hasSupabaseSecretKey() ? "SUPABASE_SECRET_KEY presente (solo servidor)." : "Falta SUPABASE_SECRET_KEY: las tareas quedan en cola y no se ejecutan."} />
          <Row name="Runtime durable" ok detail="Vercel Workflow (local: .workflow-data). Recuperación: barrido al entrar a /erp y botón «Revisar vencidos»; cron opcional con CRON_SECRET." />
          <Row name="IA" ok={aiMode === "offline" ? "warn" : aiConfigured()} detail={aiMode === "offline" ? "Modo demo explícito (ERP_AI_MODE=offline): fixtures etiquetados, sin búsqueda real." : aiConfigured() ? `Proveedor anthropic · modelo ${env.aiModel()} · esfuerzo ${env.aiEffort()}` : "Falta ANTHROPIC_API_KEY: los agentes fallan con error explicado (no se usan fixtures en silencio)."} />
          <Row name="Gmail (OAuth)" ok={gcfg.ok} detail={gcfg.ok ? `Redirect: ${env.googleRedirectUri()}` : `Falta: ${gcfg.missing.join(", ")}`} />
          <Row name="Cron de recuperación" ok={env.cronSecret() ? true : "warn"} detail={env.cronSecret() ? "CRON_SECRET presente (/api/cron/sweep)." : "Sin cron: la recuperación ocurre al entrar al tablero (ver README)."} />
        </Table>
      </Card>
      <Card title="Cuenta de Gmail (solo borradores)">
        {g.connected ? (
          <div className="space-y-2 text-sm">
            <p>Conectada: <b>{g.google_account_email}</b> · permisos {g.scopes?.join(", ")} · desde {fmtDateTime(g.updated_at)}</p>
            <div className="flex flex-wrap gap-2">
              <a className={btnClass("secondary")} href="/api/gmail/connect">Reconectar</a>
              <ActionForm action={disconnectGmail} submitLabel="Desconectar" variant="danger" confirm="Se revoca el acceso y se borra la credencial. ¿Continuar?" />
            </div>
          </div>
        ) : (
          <div className="space-y-2 text-sm">
            <p>No conectada.</p>
            {gcfg.ok ? <a className={btnClass("primary")} href="/api/gmail/connect">Conectar Gmail</a> : <p className="text-xs text-slate-600">Completá las variables de entorno indicadas arriba (ver README → Google Cloud).</p>}
          </div>
        )}
        <p className="mt-3 text-xs text-slate-500">Permiso solicitado: {GMAIL_SCOPES[2]} (permite crear borradores; técnicamente también permitiría enviar, pero esta app no tiene ninguna función de envío). Nunca se llama a Gmail al cargar páginas, en el seed ni en el build. El reinicio no borra borradores reales.</p>
      </Card>
      <Card title="Escenarios">
        <Table head={["Código", "Nombre", "Origen", "Reloj", "Referencia"]} dense>
          {all.map((s) => (
            <tr key={s.id} className={s.id === scenario?.id ? "bg-sky-50" : ""}>
              <Td>{s.code}</Td><Td>{s.name}</Td><Td>{s.origin}</Td><Td>{s.clock_mode}</Td><Td>{fmtDate(s.reference_date)}</Td>
            </tr>
          ))}
        </Table>
        <div className="mt-3">
          <ActionForm action={seedDemo} submitLabel="Cargar / seleccionar demo DEMO-COMPRAS" className="flex flex-wrap items-center gap-2 text-sm">
            <label className="text-xs text-slate-600">Fecha de la demo <input type="date" name="demo_date" defaultValue={todayBA()} className={inputClass} /></label>
          </ActionForm>
        </div>
      </Card>
      {scenario ? (
        <Card title={`Reloj de negocio · ${scenario.code}`}>
          <p className="mb-2 text-sm">Ahora (negocio): <b>{fmtDateTime(now as string | null)}</b> · modo {scenario.clock_mode}</p>
          <ActionForm action={setClock} hidden={{ version: scenario.version }} submitLabel="Aplicar" className="flex flex-wrap items-end gap-2 text-sm">
            <label className="text-xs text-slate-600">Modo
              <select name="mode" defaultValue={scenario.clock_mode} className={inputClass}><option value="frozen">Congelado</option><option value="offset">Desplazado (avanza)</option><option value="real">Real</option></select>
            </label>
            <label className="text-xs text-slate-600">Fecha y hora de negocio <input type="datetime-local" name="business_at" defaultValue={nowLocal} className={inputClass} /></label>
          </ActionForm>
        </Card>
      ) : null}
      {settings ? (
        <Card title="Búsqueda de proveedores: zona y límites">
          <ActionForm action={saveSourcingSettings} submitLabel="Guardar" className="grid gap-2 text-sm md:grid-cols-3">
            <label className="text-xs text-slate-600">Máx. candidatos (1–20)<input name="max_candidates" type="number" min={1} max={20} defaultValue={settings.sourcing_max_candidates} className={inputClass} /></label>
            <label className="text-xs text-slate-600">Máx. búsquedas web por ejecución<input name="max_searches" type="number" min={1} max={30} defaultValue={settings.sourcing_max_searches} className={inputClass} /></label>
            <label className="text-xs text-slate-600">Máx. páginas leídas por ejecución<input name="max_fetches" type="number" min={0} max={40} defaultValue={settings.sourcing_max_fetches} className={inputClass} /></label>
            <label className="text-xs text-slate-600 md:col-span-3">Zona de búsqueda
              <input name="zone" required maxLength={200} defaultValue={parseTerritory(settings.territory).zone} placeholder="Buenos Aires" className={inputClass} />
              <span className="mt-1 block text-slate-500">Texto libre que recibe la IA (p. ej. &quot;Buenos Aires&quot;, &quot;zona norte del GBA&quot;, &quot;Tigre y alrededores&quot;). La ubicación se marca como verificada cuando el domicilio leído cae en CABA o en el conurbano/AMBA; el resto aparece en la sección secundaria.</span>
            </label>
          </ActionForm>
          <p className="mt-2 text-xs text-slate-500">Límites de ejecución: {settings.max_concurrent_runs} simultáneas · {settings.max_runs_per_hour} por hora · {settings.max_run_attempts} intentos · lease {settings.run_lease_seconds} s.</p>
        </Card>
      ) : null}
      {scenario?.origin === "demo" ? (
        <Card title="Reiniciar datos ficticios">
          <p className="mb-2 text-sm text-slate-700">Borra y vuelve a sembrar <b>solo</b> el escenario semilla {scenario.code}. Cancela antes las ejecuciones en curso. No toca Gmail, ni escenarios importados ni manuales.</p>
          <ActionForm action={resetDemo} submitLabel="Reiniciar escenario" variant="danger" confirm="Esta acción borra los datos del escenario semilla. ¿Continuar?" className="flex flex-wrap items-end gap-2 text-sm">
            <label className="text-xs text-slate-600">Escribí {scenario.code}<input name="confirm" required className={inputClass} autoComplete="off" /></label>
            <label className="text-xs text-slate-600">Nueva fecha de demo<input type="date" name="demo_date" defaultValue={todayBA()} className={inputClass} /></label>
          </ActionForm>
        </Card>
      ) : null}
    </>
  );
}

export default function Page({ searchParams }: PageProps<"/configuracion">) {
  return (
    <>
      <PageHeader title="Configuración" subtitle="Integraciones, escenario, reloj de demo, zona y reinicio de datos ficticios." />
      <Dynamic><Content searchParams={searchParams as Promise<{ gmail?: string; gmail_error?: string; setup?: string }>} /></Dynamic>
    </>
  );
}
