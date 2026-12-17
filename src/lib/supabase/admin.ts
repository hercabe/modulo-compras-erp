import "server-only";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/erp/database.types";
import { env } from "@/lib/env";

// Cliente con la clave secreta (rol service_role). SOLO para el trabajador de
// agentes, el despacho y el OAuth de Gmail. Las RPC igualmente validan que el
// escenario pertenezca al docente configurado. Nunca se entrega al navegador
// ni a herramientas del modelo de IA.
export function createAdminClient() {
  const key = env.supabaseSecretKey();
  if (key.startsWith("sb_publishable_")) {
    throw new Error("SUPABASE_SECRET_KEY contiene una clave publicable; se requiere la clave secreta.");
  }
  return createClient<Database>(env.supabaseUrl(), key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export type AdminClient = ReturnType<typeof createAdminClient>;
