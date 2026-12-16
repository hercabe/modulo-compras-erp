// Utilidades compartidas por los scripts de administración del módulo de Compras.
// Dos destinos posibles:
//   * Supabase (Data API) con la clave SECRETA (solo servidor / terminal del docente):
//       NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SECRET_KEY
//   * Postgres directo (desarrollo local o conexión de administración):
//       --pg-url=postgres://...   o   PWA_ERP_PG_URL
// La clave secreta nunca se imprime ni se envía a herramientas de IA.
import fs from "node:fs";
import path from "node:path";

export function parseArgs(argv = process.argv.slice(2)) {
  const out = { _: [] };
  for (const a of argv) {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    if (m) out[m[1]] = m[2] ?? true;
    else out._.push(a);
  }
  return out;
}

// Carga .env.local sin sobrescribir variables ya definidas ni imprimir valores.
export function loadEnvLocal(root = process.cwd()) {
  const file = path.join(root, ".env.local");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    const [, k, raw] = m;
    if (process.env[k] === undefined) process.env[k] = raw.replace(/^['"]|['"]$/g, "");
  }
}

export async function connect(args) {
  const pgUrl = args["pg-url"] ?? process.env.PWA_ERP_PG_URL;
  if (pgUrl) {
    const { default: pg } = await import("pg");
    const client = new pg.Client({ connectionString: pgUrl });
    await client.connect();
    return {
      kind: "postgres",
      async rpc(fn, params) {
        const names = Object.keys(params);
        const sql = `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) as r`;
        const values = names.map((n) => {
          const v = params[n];
          return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
        });
        const res = await client.query(sql, values);
        return res.rows[0].r;
      },
      async scenarioIdByCode(code) {
        const r = await client.query("select id from public.pwa_erp_scenarios where code = $1", [code]);
        return r.rows[0]?.id ?? null;
      },
      close: () => client.end(),
    };
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) {
    throw new Error(
      "Faltan NEXT_PUBLIC_SUPABASE_URL y/o SUPABASE_SECRET_KEY (clave secreta, solo servidor). " +
        "Alternativa local: --pg-url=postgres://...",
    );
  }
  if (key.startsWith("sb_publishable_")) {
    throw new Error("SUPABASE_SECRET_KEY contiene una clave publicable: se requiere la clave secreta (sb_secret_...).");
  }
  const { createClient } = await import("@supabase/supabase-js");
  const sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return {
    kind: "supabase",
    async rpc(fn, params) {
      const { data, error } = await sb.rpc(fn, params);
      if (error) throw new Error(`${fn}: ${error.message} (${error.code ?? "sin código"})`);
      return data;
    },
    async scenarioIdByCode(code) {
      const { data, error } = await sb.from("pwa_erp_scenarios").select("id").eq("code", code).maybeSingle();
      if (error) throw new Error(error.message);
      return data?.id ?? null;
    },
    close: async () => {},
  };
}
