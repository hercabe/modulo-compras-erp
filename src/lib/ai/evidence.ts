// Verificación determinista de lo que devuelve un agente de búsqueda.
// Sin dependencias de servidor: se usa en el trabajador y en pruebas unitarias.
// Regla central: una afirmación solo cuenta como verificada si su evidencia
// aparece en una página efectivamente LEÍDA durante la ejecución (web_fetch).
// Un resultado de buscador sin lectura no prueba compatibilidad ni ubicación.

export type FetchedPage = { url: string; retrievedAt: string | null; title: string | null; text: string };
export type SearchHit = { url: string; title: string };
export type ResearchCorpus = { fetched: FetchedPage[]; searched: SearchHit[] };

/** Bloques de contenido (formato API) -> páginas leídas y resultados de búsqueda. */
export function collectCorpus(blocks: unknown[]): ResearchCorpus {
  const fetched: FetchedPage[] = [];
  const searched: SearchHit[] = [];
  for (const b of blocks as Array<Record<string, unknown>>) {
    if (b?.type === "web_fetch_tool_result") {
      const c = b.content as Record<string, unknown> | undefined;
      if (c?.type !== "web_fetch_result") continue;
      const doc = c.content as { source?: { type?: string; data?: string }; title?: string | null } | undefined;
      const text = doc?.source?.type === "text" ? String(doc.source.data ?? "") : "";
      fetched.push({
        url: String(c.url),
        retrievedAt: (c.retrieved_at as string | null) ?? null,
        title: doc?.title ?? null,
        text,
      });
    } else if (b?.type === "web_search_tool_result" && Array.isArray(b.content)) {
      for (const r of b.content as Array<Record<string, unknown>>) {
        if (r?.type === "web_search_result") searched.push({ url: String(r.url), title: String(r.title ?? "") });
      }
    }
  }
  return { fetched, searched };
}

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------
const PRIVATE_HOST =
  /^(localhost|.*\.local|.*\.internal|.*\.localhost|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|\[?::1\]?|\[?f[cd][0-9a-f]{2}:.*)$/i;

/** Solo http(s) público con nombre de dominio (sin IPs, localhost ni redes privadas). */
export function safePublicUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let text = raw.trim();
  // "www.empresa.com.ar/contacto" (sin esquema) es una web válida: se asume https.
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(text)) text = `https://${text}`;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (PRIVATE_HOST.test(host) || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":") || !host.includes(".")) {
    return null;
  }
  u.hash = "";
  return u.toString();
}

/** Primera web pública dentro de un texto libre: "Web: empresa.com.ar (Quilmes)", "[sitio](https://…)". */
export function websiteIn(raw: string | null | undefined): string | null {
  const direct = safePublicUrl(raw);
  if (direct || !raw) return direct;
  const found = raw.match(/https?:\/\/[^\s<>()[\]"',;]+|(?<![@\w.-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>()[\]"',;]*)?/gi) ?? [];
  for (const f of found) {
    const url = safePublicUrl(f.replace(/[.:]+$/, ""));
    if (url) return url;
  }
  return null;
}

export function domainOf(url: string | null | undefined): string | null {
  const safe = safePublicUrl(url ?? null);
  if (!safe) return null;
  return new URL(safe).hostname.toLowerCase().replace(/^www\./, "");
}

function canonical(url: string): string {
  const safe = safePublicUrl(url);
  if (!safe) return "";
  const u = new URL(safe);
  return `${u.hostname.toLowerCase().replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${u.search}`;
}

export function findFetched(corpus: ResearchCorpus, url: string): FetchedPage | null {
  const key = canonical(url);
  if (!key) return null;
  return corpus.fetched.find((p) => canonical(p.url) === key) ?? null;
}

// ---------------------------------------------------------------------------
// Texto
// ---------------------------------------------------------------------------
export function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[“”«»"']/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** ¿El extracto aparece (normalizado) en la página leída? */
export function excerptFound(page: FetchedPage, excerpt: string | null | undefined): boolean {
  if (!excerpt) return false;
  const e = norm(excerpt).replace(/\.\.\.|…/g, " ").trim();
  if (e.length < 12) return false;
  const text = norm(page.text);
  // Admite extractos con elipsis: cada tramo de >= 12 caracteres debe estar.
  const parts = e.split(/\s{2,}/).map((p) => p.trim()).filter((p) => p.length >= 12);
  return (parts.length ? parts : [e]).every((p) => text.includes(p));
}

/** Un email solo es "verificado" si figura literalmente en una página leída. */
export function emailFoundIn(corpus: ResearchCorpus, email: string, sourceUrl?: string | null): FetchedPage | null {
  const e = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return null;
  const pages = sourceUrl ? [findFetched(corpus, sourceUrl)].filter(Boolean) as FetchedPage[] : corpus.fetched;
  return pages.find((p) => p.text.toLowerCase().includes(e)) ?? null;
}

// ---------------------------------------------------------------------------
// Territorio. El docente indica una zona genérica en texto ("Buenos Aires"), que
// se le pasa a la IA tal cual. La verificación determinista del domicilio usa un
// nomenclador interno de CABA + conurbano/AMBA (partidos, localidades, barrios y
// códigos postales), porque la aprobación de candidatos exige jurisdicción CABA o
// GBA (pwa_erp_settings.allowed_jurisdictions).
// ---------------------------------------------------------------------------
export type Territory = { zone: string; CABA: string[]; GBA: Record<string, string[]> };
export type ZoneMatch = { jurisdiction: "CABA" | "GBA"; partido: string | null; matched: string } | null;

export const DEFAULT_ZONE = "Buenos Aires";

/** Código postal de CABA: CPA "C1405ABC" o el viejo de 4 dígitos 1000–1499 ("(1414)", "CP 1405"). */
const CABA_POSTAL = /(^|[^a-z0-9])(c ?1[0-4]\d\d ?[a-z]{3}|\(1[0-4]\d\d\)|(cp|c\.p\.|codigo postal):? ?1[0-4]\d\d)([^a-z0-9]|$)/;

const STREET_BEFORE = /(^|[^a-z])(av|avda|avenida|calle|pje|pasaje|bv|bvar|boulevard|diagonal|ruta|camino|dr|gral|ing|pres|tte|cnel)\.? ?$/;
// Seguido de altura ("San Martín 1200") es una calle; "Luján de Cuyo" es Mendoza.
const NOT_AMBA_AFTER = /^ ?(\d|de cuyo)/;

export function matchTerritory(territory: Territory, ...texts: Array<string | null | undefined>): ZoneMatch {
  const hay = norm(texts.filter(Boolean).join(" | "));
  if (!hay) return null;
  // Coincidencia como palabra, salvo que sea nombre de calle ("Av. Dr. Muñiz 677", "calle Pilar").
  const hasWord = (w: string) => {
    const n = norm(w);
    if (n.length <= 2) return false;
    const re = new RegExp(`(^|[^a-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[^a-z0-9]|$)`, "g");
    for (const m of hay.matchAll(re)) {
      const before = hay.slice(Math.max(0, m.index - 30), m.index + m[1].length);
      const after = hay.slice(m.index + m[0].length, m.index + m[0].length + 12);
      if (STREET_BEFORE.test(before) || NOT_AMBA_AFTER.test(after)) continue;
      return true;
    }
    return false;
  };
  // Partidos y localidades primero (más específicos que "Buenos Aires").
  for (const [partido, aliases] of Object.entries(territory.GBA)) {
    for (const name of [partido, ...aliases]) {
      if (hasWord(name)) return { jurisdiction: "GBA", partido, matched: name };
    }
  }
  for (const alias of territory.CABA) {
    if (hasWord(alias)) return { jurisdiction: "CABA", partido: null, matched: alias };
  }
  const cp = CABA_POSTAL.exec(hay);
  if (cp) return { jurisdiction: "CABA", partido: null, matched: cp[2] };
  return null;
}

// Barrios de CABA que no suelen ser nombres de calle en el resto del país.
const CABA_BARRIOS = [
  "Palermo", "Caballito", "Villa Crespo", "Almagro", "Balvanera", "San Telmo", "Barracas", "La Boca",
  "Parque Patricios", "Nueva Pompeya", "Mataderos", "Villa Lugano", "Villa Soldati", "Parque Chacabuco",
  "Villa Devoto", "Villa del Parque", "Villa Urquiza", "Núñez", "Colegiales", "Chacarita", "La Paternal",
  "Agronomía", "Villa Pueyrredón", "Villa Ortúzar", "Monte Castro", "Villa Luro", "Villa Real",
  "Villa Santa Rita", "Coghlan", "Recoleta", "Puerto Madero", "Microcentro", "Parque Avellaneda",
  "Villa Riachuelo", "Floresta", "Monserrat",
];

export const DEFAULT_TERRITORY: Territory = {
  zone: DEFAULT_ZONE,
  CABA: ["CABA", "C.A.B.A.", "Ciudad Autónoma de Buenos Aires", "Ciudad de Buenos Aires", "Capital Federal", ...CABA_BARRIOS],
  GBA: {
    // 24 partidos del GBA
    "Almirante Brown": ["Adrogué", "Burzaco", "Longchamps", "Rafael Calzada", "Claypole", "José Mármol", "Glew"],
    Avellaneda: ["Sarandí", "Wilde", "Dock Sud", "Gerli", "Villa Domínico"],
    Berazategui: ["Hudson", "Ranelagh", "Plátanos"],
    "Esteban Echeverría": ["Monte Grande", "Luis Guillón", "9 de Abril", "El Jagüel"],
    Ezeiza: ["Tristán Suárez", "Carlos Spegazzini", "La Unión"],
    "Florencio Varela": ["Bosques", "Zeballos", "Villa Vatteone"],
    "General San Martín": ["San Martín", "Villa Ballester", "José León Suárez", "Billinghurst", "Villa Lynch"],
    Hurlingham: ["William C. Morris", "Villa Tesei"],
    "Ituzaingó": ["Villa Udaondo"],
    "José C. Paz": [],
    "La Matanza": ["San Justo", "Ramos Mejía", "Lomas del Mirador", "Isidro Casanova", "González Catán", "Laferrere", "Tapiales", "Villa Madero", "Ciudad Evita", "Virrey del Pino"],
    "Lanús": ["Remedios de Escalada", "Valentín Alsina", "Monte Chingolo"],
    "Lomas de Zamora": ["Banfield", "Temperley", "Turdera", "Llavallol", "Ingeniero Budge", "Villa Fiorito"],
    "Malvinas Argentinas": ["Grand Bourg", "Los Polvorines", "Tortuguitas", "Pablo Nogués"],
    Merlo: ["Parque San Martín", "San Antonio de Padua", "Pontevedra"],
    Moreno: ["Paso del Rey", "Francisco Álvarez", "La Reja", "Trujui"],
    "Morón": ["Haedo", "Castelar", "El Palomar", "Villa Sarmiento"],
    Quilmes: ["Bernal", "Ezpeleta", "San Francisco Solano", "Don Bosco"],
    "San Fernando": ["Virreyes"],
    "San Isidro": ["Martínez", "Acassuso", "Beccar", "Boulogne", "Villa Adelina"],
    "San Miguel": ["Bella Vista", "Muñiz"],
    Tigre: ["General Pacheco", "Gral. Pacheco", "Pacheco", "Don Torcuato", "El Talar", "Benavídez", "Troncos del Talar", "Rincón de Milberg"],
    "Tres de Febrero": ["Caseros", "Ciudadela", "Santos Lugares", "Sáenz Peña", "Martín Coronado", "Pablo Podestá", "Loma Hermosa", "Villa Bosch"],
    "Vicente López": ["Olivos", "Munro", "Villa Martelli", "La Lucila", "Carapachay"],
    // Resto de la Región Metropolitana (AMBA ampliado)
    "La Plata": ["City Bell", "Gonnet", "Tolosa", "Villa Elisa", "Los Hornos"],
    Berisso: [], Ensenada: [],
    Escobar: ["Belén de Escobar", "Garín", "Ingeniero Maschwitz", "Maquinista Savio"],
    Pilar: ["Del Viso", "Presidente Derqui", "Villa Rosa", "Manzanares"],
    "Presidente Perón": ["Guernica"],
    "San Vicente": ["Alejandro Korn"],
    "Cañuelas": [], "Marcos Paz": [], "General Rodríguez": [],
    "Exaltación de la Cruz": ["Capilla del Señor"],
    Campana: [], "Zárate": [], "Luján": ["Open Door", "Jáuregui"],
  },
};

/**
 * Lee la configuración guardada. Formatos aceptados:
 * - nuevo: {"zone": "Buenos Aires", "CABA": [...], "GBA": {...}} (CABA/GBA opcionales, se suman al nomenclador interno)
 * - viejo: {"CABA": [...], "GBA": {...}} sin "zone".
 */
export function parseTerritory(raw: unknown): Territory {
  const t = (raw && typeof raw === "object" ? raw : {}) as { zone?: unknown; CABA?: unknown; GBA?: unknown };
  const zone = typeof t.zone === "string" && t.zone.trim() ? t.zone.trim().slice(0, 200) : DEFAULT_ZONE;
  const caba = new Set(DEFAULT_TERRITORY.CABA);
  if (Array.isArray(t.CABA)) for (const a of t.CABA) caba.add(String(a));
  const gba: Record<string, string[]> = Object.fromEntries(Object.entries(DEFAULT_TERRITORY.GBA).map(([k, v]) => [k, [...v]]));
  if (t.GBA && typeof t.GBA === "object") {
    for (const [k, v] of Object.entries(t.GBA as Record<string, unknown>)) {
      const extra = Array.isArray(v) ? v.map(String) : [];
      gba[k] = [...new Set([...(gba[k] ?? []), ...extra])];
    }
  }
  return { zone, CABA: [...caba], GBA: gba };
}
