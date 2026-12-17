import { requireOwnerApi } from "@/lib/auth";
import { requireScenario } from "@/lib/erp/scenario";
import { sweepDue } from "@/lib/runtime/sweep";
import { describeDbError } from "@/lib/erp/errors";
import { sameOrigin } from "@/lib/http";

/** POST idempotente: al entrar a /erp y con "Revisar vencidos". Nunca GET ni por render. */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return Response.json({ error: "Origen no permitido" }, { status: 403 });
  const owner = await requireOwnerApi();
  if (owner instanceof Response) return owner;
  try {
    const scenario = await requireScenario(owner);
    return Response.json(await sweepDue(owner.db, scenario.id));
  } catch (err) {
    return Response.json({ error: describeDbError(err).message }, { status: 500 });
  }
}
