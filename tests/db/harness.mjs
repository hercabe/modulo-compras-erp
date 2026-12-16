// Harness de pruebas de la capa de datos: levanta un PostgreSQL 17 embebido
// (paquete embedded-postgres, solo devDependency), aplica el stub de Supabase y
// TODAS las migraciones de supabase/migrations en orden, y expone helpers para
// actuar como anon / authenticated (dueño u otro usuario) / service_role.
//
// No toca el proyecto Supabase remoto.
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, "..", "..");
export const migrationsDir = path.join(repoRoot, "supabase", "migrations");

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

export function listMigrations() {
  return fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d{14}_.+\.sql$/.test(f))
    .sort();
}

export async function startDatabase({ log = false } = {}) {
  const port = await freePort();
  const base = process.env.PWA_ERP_TEST_PGDATA ?? os.tmpdir();
  const dataDir = fs.mkdtempSync(path.join(base, "pwa-erp-pg-"));
  const server = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: "postgres",
    password: "postgres",
    port,
    persistent: false,
    onLog: log ? console.log : () => {},
    onError: log ? console.error : () => {},
  });
  await server.initialise();
  await server.start();
  await server.createDatabase("erp_test");

  const pool = new pg.Pool({
    host: "127.0.0.1",
    port,
    user: "postgres",
    password: "postgres",
    database: "erp_test",
    max: 12,
  });

  const admin = await pool.connect();
  try {
    await admin.query(fs.readFileSync(path.join(here, "supabase-stub.sql"), "utf8"));
    for (const file of listMigrations()) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      try {
        await admin.query(sql);
      } catch (err) {
        err.message = `[${file}] ${err.message}`;
        throw err;
      }
    }
  } finally {
    admin.release();
  }

  async function stop() {
    await pool.end();
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  return { pool, port, stop };
}

// Ejecuta fn dentro de una transacción con el rol y claims indicados, como lo
// haría PostgREST. role: 'anon' | 'authenticated' | 'service_role' | 'admin'.
export async function asRole(pool, { role, sub = null }, fn) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    if (role !== "admin") {
      const claims = JSON.stringify(sub ? { sub, role } : { role });
      await client.query("select set_config('request.jwt.claims', $1, true)", [claims]);
      await client.query(`set local role ${role}`);
    }
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Cliente con sesión abierta (para pruebas de concurrencia con transacciones
// que se solapan). Devuelve { client, begin, commit, rollback, release }.
export async function openSession(pool, { role, sub = null }) {
  const client = await pool.connect();
  return {
    client,
    async begin() {
      await client.query("begin");
      if (role !== "admin") {
        const claims = JSON.stringify(sub ? { sub, role } : { role });
        await client.query("select set_config('request.jwt.claims', $1, true)", [claims]);
        await client.query(`set local role ${role}`);
      }
    },
    commit: () => client.query("commit"),
    rollback: () => client.query("rollback"),
    release: () => client.release(),
  };
}
