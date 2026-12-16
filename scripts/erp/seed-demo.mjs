#!/usr/bin/env node
// Crea (o reinicia) el escenario semilla didáctico. Idempotente.
//
//   node scripts/erp/seed-demo.mjs                         -> crea DEMO-COMPRAS con fecha de demo = hoy (Buenos Aires)
//   node scripts/erp/seed-demo.mjs --date=2026-03-02        -> fecha de demo explícita
//   node scripts/erp/seed-demo.mjs --reset --date=...       -> reinicia SOLO ese escenario semilla
//   node scripts/erp/seed-demo.mjs --code=DEMO-B            -> otro escenario semilla independiente
//   ... --pg-url=postgres://...                             -> Postgres directo (local)
//
// No llama a búsquedas, IA ni Gmail. No borra Gmail ni escenarios importados.
import { parseArgs, loadEnvLocal, connect } from "./lib.mjs";

async function main() {
  const args = parseArgs();
  loadEnvLocal();
  const db = await connect(args);
  try {
    const r = await db.rpc("pwa_erp_seed_demo_scenario", {
      p_demo_date: args.date ?? null,
      p_code: args.code ?? "DEMO-COMPRAS",
      p_reset: Boolean(args.reset),
    });
    console.log(JSON.stringify(r, null, 2));
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
