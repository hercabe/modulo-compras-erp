import test from "node:test";
import assert from "node:assert/strict";
import { safePublicUrl, collectCorpus, excerptFound, emailFoundIn, matchTerritory, parseTerritory, DEFAULT_TERRITORY, domainOf } from "../../src/lib/ai/evidence.ts";

test("safePublicUrl: solo http(s) público con dominio (SSRF)", () => {
  assert.equal(safePublicUrl("https://www.ejemplo.com.ar/productos#x"), "https://www.ejemplo.com.ar/productos");
  for (const bad of [
    "javascript:alert(1)", "file:///etc/passwd", "ftp://x.com", "http://localhost:3000", "http://127.0.0.1/",
    "http://10.0.0.5/", "http://192.168.1.1", "http://169.254.169.254/latest/meta-data", "http://[::1]/",
    "https://user:pass@ejemplo.com", "http://intranet/", "http://servicio.internal/", "http://8.8.8.8/",
  ]) assert.equal(safePublicUrl(bad), null, bad);
  assert.equal(domainOf("https://www.Ejemplo.com.ar/a"), "ejemplo.com.ar");
});

test("collectCorpus distingue páginas LEÍDAS de resultados de búsqueda", () => {
  const corpus = collectCorpus([
    { type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://a.com.ar", title: "A" }] },
    { type: "web_fetch_tool_result", content: { type: "web_fetch_result", url: "https://b.com.ar/contacto", retrieved_at: "2026-12-01T10:00:00Z", content: { source: { type: "text", data: "Av. Mitre 1234, Avellaneda. ventas@b.com.ar" }, title: "Contacto" } } },
  ]);
  assert.equal(corpus.searched.length, 1);
  assert.equal(corpus.fetched.length, 1);
  assert.ok(excerptFound(corpus.fetched[0], "Av. Mitre 1234, Avellaneda"));
  assert.ok(!excerptFound(corpus.fetched[0], "Av. Siempre Viva 742, Springfield"));
  assert.ok(emailFoundIn(corpus, "ventas@b.com.ar"));
  assert.equal(emailFoundIn(corpus, "info@b.com.ar"), null, "nunca se deduce un email del dominio");
});

test("matchTerritory: CABA y partidos del GBA; 'Buenos Aires' solo no alcanza", () => {
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Av. Mitre 1234, Avellaneda")?.partido, "Avellaneda");
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Palermo, CABA")?.jurisdiction, "CABA");
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Ruta 9 km 50, Rosario, Santa Fe"), null);
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Provincia de Buenos Aires"), null);
});

test("matchTerritory: AMBA ampliado, barrios y códigos postales de CABA", () => {
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Ruta 197 2500, General Pacheco")?.partido, "Tigre");
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Panamericana km 50, Pilar, Buenos Aires")?.partido, "Pilar");
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Calle 7 nro 1200, La Plata")?.partido, "La Plata");
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Av. Warnes 1500, Villa Crespo")?.jurisdiction, "CABA");
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Av. Corrientes 4500 (C1195AAN) Buenos Aires")?.jurisdiction, "CABA");
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Av. Rivadavia 7000 (1406) Buenos Aires")?.jurisdiction, "CABA");
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Bv. Oroño 300, CP 2000, Rosario"), null);
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Av. Libertad 500, Mendoza"), null, "nombres de calle comunes no cuentan");
});

test("parseTerritory: zona genérica, formato viejo y alias extra", () => {
  assert.equal(parseTerritory(null).zone, "Buenos Aires");
  assert.equal(parseTerritory({ zone: "  Zona norte  " }).zone, "Zona norte");
  const old = parseTerritory({ CABA: ["Capital"], GBA: { Tigre: ["Nordelta"], Luján: [] } });
  assert.equal(old.zone, "Buenos Aires");
  assert.equal(matchTerritory(old, "Nordelta, Buenos Aires")?.partido, "Tigre");
  assert.equal(matchTerritory(old, "Luján, Buenos Aires")?.partido, "Luján");
  assert.equal(matchTerritory(old, "Avellaneda")?.partido, "Avellaneda", "el nomenclador interno siempre se incluye");
});

test("matchTerritory: nombres de calle no cuentan como localidad", () => {
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Av Dr.Muñiz 677, Luján")?.partido, "Luján");
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Av Dr.Muñiz 677, Mercedes"), null);
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Av. San Martín 500, San Martín")?.partido, "General San Martín");
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "Ruta 197 2500, Gral. Pacheco")?.partido, "Tigre");
  assert.equal(matchTerritory(DEFAULT_TERRITORY, "San Martín 1200, Luján de Cuyo, Mendoza"), null);
});
