import "server-only";
import { unstable_rethrow } from "next/navigation";
import { requireOwner, type Owner } from "@/lib/auth";
import { requireScenario, type Scenario } from "./scenario";
import { fail, type ActionResult } from "./errors";

export type ActionData = { runId?: string; href?: string; id?: string } | undefined;
export type FormAction = (prev: ActionResult<ActionData> | null, form: FormData) => Promise<ActionResult<ActionData>>;

/**
 * Envoltorio común de Server Functions: verifica la sesión del docente
 * (cada acción es un endpoint público y se re-verifica acá, no en la UI),
 * resuelve el escenario activo con RLS y traduce errores.
 */
export async function ownerAction<T extends ActionData>(
  fn: (ctx: { owner: Owner; scenario: Scenario }) => Promise<ActionResult<T>>,
): Promise<ActionResult<T>> {
  try {
    const owner = await requireOwner();
    const scenario = await requireScenario(owner);
    return await fn({ owner, scenario });
  } catch (err) {
    unstable_rethrow(err);
    return fail(err);
  }
}

export function str(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === "string" ? v.trim() : "";
}

export function num(form: FormData, key: string): number | null {
  const s = str(form, key).replace(/\./g, "").replace(",", ".");
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function int(form: FormData, key: string): number {
  const n = Number.parseInt(str(form, key), 10);
  return Number.isFinite(n) ? n : 0;
}

export function ok<T extends ActionData>(message: string, data?: T): ActionResult<T> {
  return { ok: true, data: data as T, message };
}

export function invalid(message: string): ActionResult<never> {
  return { ok: false, error: message, code: "validation" };
}
