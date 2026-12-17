"use server";

import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

export type LoginState = { error: string } | null;

export async function signIn(_prev: LoginState, form: FormData): Promise<LoginState> {
  const email = String(form.get("email") ?? "").trim();
  const password = String(form.get("password") ?? "");
  if (!email || !password) return { error: "Ingresá email y contraseña." };
  const db = await createClient();
  const { error } = await db.auth.signInWithPassword({ email, password });
  // Mensaje genérico: no revela si el usuario existe.
  if (error) return { error: "Credenciales inválidas." };
  redirect("/erp");
}
