// Traducción de errores de Postgres/PostgREST a mensajes operativos en español.
// Los mensajes de las RPC ya vienen en español; solo se agrega contexto por código.

export type ActionResult<T = undefined> =
  | { ok: true; data: T; message?: string }
  | { ok: false; error: string; code?: string };

type PgLike = { code?: string; message?: string; details?: string | null; hint?: string | null };

const BY_CODE: Record<string, string> = {
  "40001": "Otro cambio se aplicó antes (versión desactualizada). Recargá la página y volvé a intentar.",
  "42501": "Sin permiso para esta operación.",
  "23505": "Ya existe un registro con esos datos.",
  "23514": "La operación viola una regla de integridad (cantidades, estados o datos obligatorios).",
  "23503": "Referencia inválida o de otro escenario.",
  "22023": "Datos inválidos.",
  P0002: "El registro no existe o fue eliminado.",
};

export function describeDbError(err: unknown): { message: string; code?: string } {
  const e = (err ?? {}) as PgLike;
  const code = e.code;
  const raw = (e.message ?? "").trim();
  // Mensajes propios de las RPC (P0001 / 40001 / 23514 con texto de negocio): se muestran tal cual.
  if (raw && /[áéíóúñ]|^[A-ZÁÉÍÓÚ][a-záéíóúñ]/.test(raw) && !/^(new row|duplicate key|violates)/i.test(raw)) {
    return { message: raw.slice(0, 400), code };
  }
  if (code && BY_CODE[code]) return { message: BY_CODE[code], code };
  return { message: raw ? raw.slice(0, 300) : "Error inesperado.", code };
}

export function fail(err: unknown): { ok: false; error: string; code?: string } {
  const d = describeDbError(err);
  return { ok: false, error: d.message, code: d.code };
}
