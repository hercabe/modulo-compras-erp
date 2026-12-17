import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
function files(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (f === "node_modules" || f.startsWith(".")) continue;
    if (statSync(p).isDirectory()) files(p, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(f)) out.push(p);
  }
  return out;
}
const SRC = files(path.join(ROOT, "src"));
const code = (f) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

test("no existe código de envío de correo (solo borradores)", () => {
  for (const f of SRC) {
    const c = code(f);
    assert.doesNotMatch(c, /\/(messages|drafts)\/send/i, f);
    assert.doesNotMatch(c, /\b(messages|drafts)\.send\s*\(/i, f);
    assert.doesNotMatch(c, /auth\/gmail\.send|mail\.google\.com\/(?!mail)/, f);
  }
});

test("los únicos endpoints de Gmail usados son de borradores", () => {
  const withGmail = SRC.filter((f) => code(f).includes("gmail.googleapis.com"));
  assert.deepEqual(withGmail.map((f) => path.relative(ROOT, f)), [path.join("src", "lib", "gmail", "client.ts")]);
  const c = code(withGmail[0]);
  assert.match(c, /const API = "https:\/\/gmail\.googleapis\.com\/gmail\/v1\/users\/me";/);
  const uses = [...c.matchAll(/\$\{API\}([^`?]*)/g)].map((m) => m[1]);
  assert.ok(uses.length >= 3);
  for (const u of uses) assert.match(u, /^\/drafts(\/|$)/, u);
});

test("ningún secreto usa NEXT_PUBLIC_", () => {
  const allowed = new Set(["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"]);
  for (const f of SRC) {
    for (const m of readFileSync(f, "utf8").matchAll(/NEXT_PUBLIC_[A-Z0-9_]+/g)) assert.ok(allowed.has(m[0]), `${m[0]} en ${f}`);
  }
});

test("componentes cliente no importan módulos de servidor", () => {
  for (const f of SRC) {
    const c = readFileSync(f, "utf8");
    if (!/^["']use client["']/.test(c.trimStart())) continue;
    assert.doesNotMatch(c, /@\/lib\/(env|auth|supabase\/admin|gmail\/(client|crypto)|runtime|ai\/claude)/, f);
  }
});
