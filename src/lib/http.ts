import "server-only";

/**
 * Defensa CSRF para Route Handlers con efectos: exige que Origin (o, en su
 * defecto, Referer) coincida con el host de la solicitud. Las Server Functions
 * de Next ya comparan Origin y Host por su cuenta.
 */
export function sameOrigin(req: Request): boolean {
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  const origin = req.headers.get("origin") ?? req.headers.get("referer");
  if (!host || !origin) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
