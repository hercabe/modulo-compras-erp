// Verificación determinista de lo que devuelve un agente de búsqueda.
// Sin dependencias de servidor: se usa en el trabajador y en pruebas unitarias.
// Regla central: una afirmación solo cuenta como verificada si su evidencia
// aparece en una página efectivamente LEÍDA durante la ejecución (web_fetch).
// Un resultado de buscador sin lectura no prueba compatibilidad ni ubicación.

export type Territory = { CABA: string[]; GBA: Record<string, string[]> };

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
  let u: URL;
  try {
    u = new URL(raw.trim());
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
// Territorio: CABA + 24 partidos del GBA (configurable en pwa_erp_settings.territory)
// ---------------------------------------------------------------------------
export type ZoneMatch = { jurisdiction: "CABA" | "GBA"; partido: string | null; matched: string } | null;

export function matchTerritory(territory: Territory, ...texts: Array<string | null | undefined>): ZoneMatch {
  const hay = norm(texts.filter(Boolean).join(" | "));
  if (!hay) return null;
  const hasWord = (w: string) => {
    const n = norm(w);
    return n.length > 2 && new RegExp(`(^|[^a-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(hay);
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
  return null;
}

export const DEFAULT_TERRITORY: Territory = {
  CABA: ["CABA", "Ciudad Autónoma de Buenos Aires", "Ciudad de Buenos Aires", "Capital Federal"],
  GBA: {
    "Almirante Brown": [], Avellaneda: [], Berazategui: [], "Esteban Echeverría": [], Ezeiza: [],
    "Florencio Varela": [], "General San Martín": [], Hurlingham: [], "Ituzaingó": [], "José C. Paz": [],
    "La Matanza": [], "Lanús": [], "Lomas de Zamora": [], "Malvinas Argentinas": [], Merlo: [], Moreno: [],
    "Morón": [], Quilmes: [], "San Fernando": [], "San Isidro": [], "San Miguel": [], Tigre: [],
    "Tres de Febrero": [], "Vicente López": [],
  },
};

export function parseTerritory(raw: unknown): Territory {
  const t = raw as Partial<Territory> | null;
  if (!t || !Array.isArray(t.CABA) || typeof t.GBA !== "object" || t.GBA === null) return DEFAULT_TERRITORY;
  const gba: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(t.GBA)) gba[k] = Array.isArray(v) ? v.map(String) : [];
  return { CABA: t.CABA.map(String), GBA: gba };
}
