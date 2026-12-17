import { timingSafeEqual } from "node:crypto";
import { connection } from "next/server";
import { env } from "@/lib/env";
import { createAdminClient } from "@/lib/supabase/admin";
import { sweepDue } from "@/lib/runtime/sweep";
import type { UserClient } from "@/lib/supabase/server";

/**
 * Recuperación opcional sin intervención (Vercel Cron). Requiere
 * Authorization: Bearer <CRON_SECRET>. Sin CRON_SECRET la ruta queda deshabilitada.
 */
export async function GET(req: Request) {
  // Siempre en tiempo de request: nunca se prerenderiza ni se ejecuta en el build.
  await connection();
  const secret = env.cronSecret();
  if (!secret) return Response.json({ error: "Cron deshabilitado (falta CRON_SECRET)" }, { status: 404 });
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret}`);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return Response.json({ error: "No autorizado" }, { status: 401 });
  const db = createAdminClient();
  const { data: scenarios } = await db.from("pwa_erp_scenarios").select("id").eq("status", "active");
  const out: Record<string, unknown> = {};
  for (const s of scenarios ?? []) {
    try {
      out[s.id] = await sweepDue(db as unknown as UserClient, s.id);
    } catch (e) {
      out[s.id] = { error: (e as Error).message.slice(0, 200) };
    }
  }
  return Response.json(out);
}
