#!/usr/bin/env node
// Genera src/lib/erp/database.types.ts introspectando el esquema REAL que producen
// las migraciones (aplicadas en un PostgreSQL 17 embebido; no toca Supabase).
// El formato es compatible con createClient<Database>() de @supabase/supabase-js.
//
//   npm run db:types
//
// Cuando el proyecto remoto esté enlazado, la alternativa oficial es:
//   npx supabase gen types typescript --project-id <ref> --schema public > src/lib/erp/database.types.ts
// (ambas salidas deben coincidir en tablas, vistas y funciones pwa_erp_*).
import fs from "node:fs";
import path from "node:path";
import { startDatabase, repoRoot } from "../../tests/db/harness.mjs";

const OUT = path.join(repoRoot, "src", "lib", "erp", "database.types.ts");

const scalar = (udt) => {
  switch (udt) {
    case "uuid": case "text": case "varchar": case "bpchar": case "date": case "timestamptz": case "timestamp":
    case "time": case "interval": case "bytea": case "name":
      return "string";
    case "int2": case "int4": case "int8": case "numeric": case "float4": case "float8":
      return "number";
    case "bool":
      return "boolean";
    case "json": case "jsonb":
      return "Json";
    case "void":
      return "undefined";
    default:
      return "unknown";
  }
};
const tsType = (udt) => (udt.startsWith("_") ? `${scalar(udt.slice(1))}[]` : scalar(udt));

async function main() {
  const db = await startDatabase();
  try {
    const q = async (sql) => (await db.pool.query(sql)).rows;
    const cols = await q(`
      select c.table_name, c.column_name, c.udt_name, c.is_nullable = 'YES' as nullable,
             (c.column_default is not null or c.is_identity = 'YES') as has_default,
             c.is_identity = 'YES' and c.identity_generation = 'ALWAYS' as always_identity,
             t.table_type
        from information_schema.columns c
        join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
       where c.table_schema = 'public' and c.table_name like 'pwa\\_erp\\_%'
       order by c.table_name, c.ordinal_position`);
    const fns = await q(`
      select p.proname, p.pronargdefaults,
             coalesce(p.proargnames, array[]::text[]) as argnames,
             coalesce(p.proargmodes::text[], '{}') as argmodes,
             (select array_agg(t.typname::text order by o.n) from unnest(coalesce(p.proallargtypes, p.proargtypes::oid[])) with ordinality o(oid, n)
                join pg_type t on t.oid = o.oid) as argtypes,
             rt.typname::text as rettype, rt.typtype as rettyptype, p.proretset,
             (select relname from pg_class where oid = rt.typrelid) as retrel
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        join pg_type rt on rt.oid = p.prorettype
       where n.nspname = 'public' and p.proname like 'pwa\\_erp\\_%'
       order by p.proname`);

    const tables = new Map();
    const views = new Map();
    for (const c of cols) {
      const target = c.table_type === "VIEW" ? views : tables;
      if (!target.has(c.table_name)) target.set(c.table_name, []);
      target.get(c.table_name).push(c);
    }

    const L = [];
    L.push("// ARCHIVO GENERADO por scripts/erp/gen-types.mjs a partir de supabase/migrations.");
    L.push("// No editar a mano: ejecutar `npm run db:types`.");
    L.push("// numeric -> number (como la Data API). Para importes usar src/lib/erp/money.ts (decimal.js).");
    L.push("export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];");
    L.push("");
    L.push("export type Database = {");
    L.push("  public: {");
    L.push("    Tables: {");
    for (const [name, cs] of tables) {
      L.push(`      ${name}: {`);
      L.push("        Row: {");
      for (const c of cs) L.push(`          ${c.column_name}: ${tsType(c.udt_name)}${c.nullable ? " | null" : ""};`);
      L.push("        };");
      L.push("        Insert: {");
      for (const c of cs) {
        if (c.always_identity) { L.push(`          ${c.column_name}?: never;`); continue; }
        const opt = c.nullable || c.has_default ? "?" : "";
        L.push(`          ${c.column_name}${opt}: ${tsType(c.udt_name)}${c.nullable ? " | null" : ""};`);
      }
      L.push("        };");
      L.push("        Update: {");
      for (const c of cs) {
        if (c.always_identity) { L.push(`          ${c.column_name}?: never;`); continue; }
        L.push(`          ${c.column_name}?: ${tsType(c.udt_name)}${c.nullable ? " | null" : ""};`);
      }
      L.push("        };");
      L.push("        Relationships: [];");
      L.push("      };");
    }
    L.push("    };");
    L.push("    Views: {");
    for (const [name, cs] of views) {
      L.push(`      ${name}: {`);
      L.push("        Row: {");
      for (const c of cs) L.push(`          ${c.column_name}: ${tsType(c.udt_name)} | null;`);
      L.push("        };");
      L.push("        Relationships: [];");
      L.push("      };");
    }
    L.push("    };");
    L.push("    Functions: {");
    const byName = new Map();
    for (const f of fns) {
      if (!byName.has(f.proname)) byName.set(f.proname, []);
      byName.get(f.proname).push(f);
    }
    for (const [name, list] of byName) {
      const variants = list.map((f) => {
        const modes = f.argmodes.length ? f.argmodes : f.argtypes?.map(() => "i") ?? [];
        const ins = [];
        const outs = [];
        (f.argtypes ?? []).forEach((t, i) => {
          const m = modes[i] ?? "i";
          if (m === "i" || m === "b") ins.push({ n: f.argnames[i], t });
          if (m === "o" || m === "t" || m === "b") outs.push({ n: f.argnames[i], t });
        });
        const firstOptional = ins.length - f.pronargdefaults;
        const args = ins.map((a, i) => `${a.n}${i >= firstOptional ? "?" : ""}: ${tsType(a.t)}`).join("; ");
        let ret;
        if (outs.length) ret = `{ ${outs.map((o) => `${o.n}: ${tsType(o.t)} | null`).join("; ")} }[]`;
        else if (f.retrel) ret = `Database["public"]["Tables"]["${f.retrel}"]["Row"]${f.proretset ? "[]" : ""}`;
        else ret = `${tsType(f.rettype)}${f.proretset ? "[]" : ""}`;
        return `{ Args: ${args ? `{ ${args} }` : "Record<PropertyKey, never>"}; Returns: ${ret} }`;
      });
      L.push(`      ${name}: ${variants.join(" | ")};`);
    }
    L.push("    };");
    L.push("    Enums: Record<string, never>;");
    L.push("    CompositeTypes: Record<string, never>;");
    L.push("  };");
    L.push("};");
    L.push("");
    L.push('export type Tables<T extends keyof Database["public"]["Tables"]> = Database["public"]["Tables"][T]["Row"];');
    L.push('export type TablesInsert<T extends keyof Database["public"]["Tables"]> = Database["public"]["Tables"][T]["Insert"];');
    L.push('export type TablesUpdate<T extends keyof Database["public"]["Tables"]> = Database["public"]["Tables"][T]["Update"];');
    L.push('export type Views<T extends keyof Database["public"]["Views"]> = Database["public"]["Views"][T]["Row"];');
    L.push("");
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, L.join("\n"));
    console.log(`Escrito ${path.relative(repoRoot, OUT)}: ${tables.size} tablas, ${views.size} vistas, ${byName.size} funciones`);
  } finally {
    await db.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
