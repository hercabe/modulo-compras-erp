"use server";

import { cookies } from "next/headers";
import { refresh } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { SCENARIO_COOKIE } from "@/lib/erp/scenario";

export async function selectScenario(form: FormData) {
  const owner = await requireOwner();
  const id = String(form.get("scenario_id") ?? "");
  // Se valida con RLS: solo escenarios del docente.
  const { data } = await owner.db.from("pwa_erp_scenarios").select("id").eq("id", id).eq("status", "active").maybeSingle();
  if (!data) return;
  (await cookies()).set(SCENARIO_COOKIE, data.id, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 60 * 60 * 24 * 180 });
  refresh();
}
