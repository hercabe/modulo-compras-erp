// Pruebas del runtime de agentes (migración 20261217120100): outbox de despacho,
// claim por id, reclamos con selección, credenciales Gmail y dominio de proveedores.
// Ejecutar: npm run test:db
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { startDatabase, asRole, openSession } from "./harness.mjs";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const DEMO_DATE = "2026-03-02";

let db;
let scenarioId;
const owner = (fn) => asRole(db.pool, { role: "authenticated", sub: OWNER }, fn);
const other = (fn) => asRole(db.pool, { role: "authenticated", sub: OTHER }, fn);
const svc = (fn) => asRole(db.pool, { role: "service_role" }, fn);
const admin = (fn) => asRole(db.pool, { role: "admin" }, fn);
const one = async (c, sql, params = []) => (await c.query(sql, params)).rows[0];

async function expectError(promise, code, re) {
  try {
    await promise;
  } catch (err) {
    if (code) assert.equal(err.code, code, `código esperado ${code}, recibido ${err.code}: ${err.message}`);
    if (re) assert.match(err.message, re);
    return err;
  }
  assert.fail(`se esperaba un error ${code ?? ""}`);
}

/** Renglones de OC del seed con su estado de entrega. */
async function deliveryLines() {
  return owner(async (c) => (await c.query(
    `select d.*, po.supplier_id from pwa_erp_v_po_line_delivery d
       join pwa_erp_purchase_orders po on po.id = d.po_id
      where d.scenario_id = $1 order by d.po_number, d.line_no`, [scenarioId])).rows);
}

before(async () => {
  db = await startDatabase();
  await admin(async (c) => {
    await c.query("insert into auth.users (id, email) values ($1, 'docente@example.com'), ($2, 'otro@example.com')", [OWNER, OTHER]);
    await c.query("select pwa_erp_private.admin_set_owner($1)", [OWNER]);
    scenarioId = (await one(c, "select pwa_erp_seed_demo_scenario($1::date) as r", [DEMO_DATE])).r.scenario_id;
  });
});

after(async () => {
  await db?.stop();
});

describe("reclamos con selección de renglones", () => {
  test("solo saldo pendiente; futuro no es atraso; completo no se reclama", async () => {
    const lines = await deliveryLines();
    const partial = lines.find((l) => l.delivery_state === "partial");
    const complete = lines.find((l) => l.delivery_state === "complete");
    const future = lines.find((l) => l.delivery_state === "future");
    assert.ok(partial && complete && future, "el seed trae OC parcial, completa y futura");

    const r = await owner((c) => one(c, "select pwa_erp_request_follow_up_selection($1, $2, $3::uuid[]) as r",
      [scenarioId, partial.supplier_id, [partial.po_line_id]]));
    assert.equal(r.r.lines, 1);
    const run = await owner((c) => one(c, "select input_snapshot from pwa_erp_agent_runs where id = $1", [r.r.run_id]));
    const ln = run.input_snapshot.lines[0];
    assert.equal(Number(ln.pending), Number(partial.ordered_quantity) - Number(partial.received_quantity));
    assert.ok(Number(ln.pending) < Number(partial.ordered_quantity), "reclama saldo, no lo pedido");

    // Misma selección y fecha de negocio: misma ejecución (no duplica).
    const again = await owner((c) => one(c, "select pwa_erp_request_follow_up_selection($1, $2, $3::uuid[]) as r",
      [scenarioId, partial.supplier_id, [partial.po_line_id]]));
    assert.equal(again.r.run_id, r.r.run_id);
    assert.equal(again.r.created, false);
    // Nueva revisión explícita: otra ejecución.
    const rev = await owner((c) => one(c, "select pwa_erp_request_follow_up_selection($1, $2, $3::uuid[], true) as r",
      [scenarioId, partial.supplier_id, [partial.po_line_id]]));
    assert.notEqual(rev.r.run_id, r.r.run_id);

    // Renglón completo: rechazado.
    await expectError(owner((c) => c.query("select pwa_erp_request_follow_up_selection($1, $2, $3::uuid[])",
      [scenarioId, complete.supplier_id, [complete.po_line_id]])), "P0001", /saldo pendiente/);

    // Renglón futuro: se admite como pedido de confirmación, con estado 'future'.
    const fr = await owner((c) => one(c, "select pwa_erp_request_follow_up_selection($1, $2, $3::uuid[]) as r",
      [scenarioId, future.supplier_id, [future.po_line_id]]));
    const fsnap = await owner((c) => one(c, "select input_snapshot from pwa_erp_agent_runs where id = $1", [fr.r.run_id]));
    assert.equal(fsnap.input_snapshot.lines[0].state, "future");
    assert.equal(fsnap.input_snapshot.lines[0].days_overdue, 0);
  });

  test("renglón de otro proveedor es rechazado; otro usuario no puede pedir reclamos", async () => {
    const lines = await deliveryLines();
    const a = lines.find((l) => l.delivery_state === "overdue");
    const b = lines.find((l) => l.supplier_id !== a.supplier_id && l.delivery_state !== "complete");
    await expectError(owner((c) => c.query("select pwa_erp_request_follow_up_selection($1, $2, $3::uuid[])",
      [scenarioId, a.supplier_id, [a.po_line_id, b.po_line_id]])), "P0001");
    await expectError(other((c) => c.query("select pwa_erp_request_follow_up_selection($1, $2, $3::uuid[])",
      [scenarioId, a.supplier_id, [a.po_line_id]])), "42501");
  });
});

describe("outbox y claim por id", () => {
  test("despacho pendiente aparece para redespacho; claim concurrente: gana uno", async () => {
    const lines = await deliveryLines();
    const a = lines.find((l) => l.delivery_state === "overdue");
    const req = await owner((c) => one(c, "select pwa_erp_request_follow_up_selection($1, $2, $3::uuid[], true) as r",
      [scenarioId, a.supplier_id, [a.po_line_id]]));
    const runId = req.r.run_id;

    await admin((c) => c.query("update pwa_erp_agent_runs set queued_at = now() - interval '1 minute' where id = $1", [runId]));
    const pending = await owner(async (c) => (await c.query(
      "select id from pwa_erp_runs_needing_dispatch($1)", [scenarioId])).rows.map((r) => r.id));
    assert.ok(pending.includes(runId), "una fila sin despacho no desaparece: queda para redespacho");

    await owner((c) => c.query("select pwa_erp_mark_run_dispatch_failed($1, 'timeout Bearer abc.def.ghi')", [runId]));
    const failed = await owner((c) => one(c, "select dispatch_status, dispatch_error from pwa_erp_agent_runs where id = $1", [runId]));
    assert.equal(failed.dispatch_status, "failed");
    assert.doesNotMatch(failed.dispatch_error, /abc\.def/, "error saneado");

    // El cliente no puede reclamar: solo el servidor (service_role).
    await expectError(owner((c) => c.query("select pwa_erp_claim_agent_run_by_id($1, 'wf:x1')", [runId])), "42501");

    const s1 = await openSession(db.pool, { role: "service_role" });
    const s2 = await openSession(db.pool, { role: "service_role" });
    try {
      await s1.begin();
      await s2.begin();
      const c1 = (await s1.client.query("select pwa_erp_claim_agent_run_by_id($1, 'wf:aaa') as r", [runId])).rows[0].r;
      const c2 = (await s2.client.query("select pwa_erp_claim_agent_run_by_id($1, 'wf:bbb') as r", [runId])).rows[0].r;
      await s1.commit();
      await s2.commit();
      assert.equal(c1.claimed, true);
      assert.equal(c2.claimed, false);
      assert.equal(c2.reason, "busy");
    } finally {
      s1.release();
      s2.release();
    }
    // Segundo workflow despachado: ve que otro la tiene.
    const c3 = await svc((c) => one(c, "select pwa_erp_claim_agent_run_by_id($1, 'wf:bbb') as r", [runId]));
    assert.equal(c3.r.claimed, false);
    assert.equal(c3.r.reason, "running_elsewhere");
    // Reintento del mismo paso (mismo trabajador): reanuda sin sumar intentos.
    const c4 = await svc((c) => one(c, "select pwa_erp_claim_agent_run_by_id($1, 'wf:aaa') as r", [runId]));
    assert.equal(c4.r.claimed, true);
    assert.equal(c4.r.reason, "resumed");
    assert.equal(c4.r.run.attempts, 1);

    // El trabajador registra progreso y advertencias (antes la RPC rechazaba tool_call/warning).
    for (const t of ["tool_call", "warning"]) {
      await svc((c) => c.query("select pwa_erp_add_run_event($1, 'wf:aaa', $2, 'research', 'x')", [runId, t]));
    }
    await expectError(svc((c) => c.query("select pwa_erp_add_run_event($1, 'wf:aaa', 'succeeded', 'x')", [runId])), "22023");

    // Cancelación cooperativa: el docente cancela y el trabajador lo ve en un punto seguro.
    await owner((c) => c.query("select pwa_erp_cancel_agent_run($1, 'prueba')", [runId]));
    const st = await svc((c) => one(c, "select pwa_erp_run_status($1) as s", [runId]));
    assert.equal(st.s.status, "cancelled");
    await expectError(svc((c) => c.query(
      "select pwa_erp_publish_mail_drafts($1, 'wf:aaa', '[]'::jsonb)", [runId])), "40001");
  });
});

describe("credenciales Gmail", () => {
  test("solo el servidor lee o guarda el token; el docente ve el estado sin token", async () => {
    await expectError(owner((c) => c.query("select pwa_erp_gmail_get_credentials()")), "42501");
    await expectError(owner((c) => c.query(
      "select pwa_erp_gmail_save_credentials('a@b.com', repeat('x', 40), 'k1', array['https://www.googleapis.com/auth/gmail.compose'])")), "42501");
    await expectError(asRole(db.pool, { role: "anon" }, (c) => c.query("select pwa_erp_gmail_status()")), "42501");

    await svc((c) => c.query(
      "select pwa_erp_gmail_save_credentials('Docente@Gmail.com', encode('cifrado-de-prueba-123456789', 'base64'), 'k1', array['https://www.googleapis.com/auth/gmail.compose', 'email'])"));
    const st = await owner((c) => one(c, "select pwa_erp_gmail_status() as s"));
    assert.equal(st.s.connected, true);
    assert.equal(st.s.google_account_email, "docente@gmail.com");
    assert.equal(JSON.stringify(st.s).includes("cifrado"), false, "el estado no expone el token");
    const cred = await svc((c) => one(c, "select pwa_erp_gmail_get_credentials() as c"));
    assert.equal(Buffer.from(cred.c.token_ciphertext_b64, "base64").toString(), "cifrado-de-prueba-123456789");
    // Un scope de lectura total de la bandeja no se admite.
    await expectError(svc((c) => c.query(
      "select pwa_erp_gmail_save_credentials('a@b.com', encode('x123456789012345678901', 'base64'), 'k1', array['https://mail.google.com/'])")), "23514");
    assert.equal((await svc((c) => one(c, "select pwa_erp_gmail_delete_credentials() as d"))).d, true);
    assert.equal((await owner((c) => one(c, "select pwa_erp_gmail_status() as s"))).s.connected, false);
  });
});

describe("identidad de proveedores reales", () => {
  test("mismo dominio no se duplica en el escenario", async () => {
    const ins = (name, web) => admin((c) => c.query(
      `insert into pwa_erp_suppliers (scenario_id, code, name, website, jurisdiction, origin, status)
       values ($1, $2, $3, $4, 'CABA', 'verified_real', 'pending_verification')`,
      [scenarioId, `SUP-T${Math.random().toString(36).slice(2, 8).toUpperCase()}`, name, web]));
    await ins("Empresa Uno SA", "https://www.empresa-uno.com.ar/productos");
    const e = await expectError(ins("Empresa Uno S.A.", "http://EMPRESA-UNO.com.ar"), "23505");
    assert.match(e.message, /real_domain/);
  });
});

describe("planificación: aprobaciones concurrentes", () => {
  /** Encola, toma y publica un plan con un grupo que reserva TODO lo disponible de un renglón. */
  async function proposeFullPlan(key, line) {
    const run = await owner(async (c) => (await one(c, "select pwa_erp_request_purchase_plan($1, '{}'::jsonb, $2) r", [scenarioId, key])).r.run_id);
    return svc(async (c) => {
      const claim = (await one(c, "select pwa_erp_claim_agent_run_by_id($1, 'w-plan') r", [run])).r;
      assert.equal(claim.claimed, true, JSON.stringify(claim));
      const plan = { rationale: "prueba", groups: [{ title: "Grupo", grouping_reason: "prueba", unit: line.unit, lines: [{ requisition_line_id: line.requisition_line_id, quantity: String(line.available) }] }] };
      const res = (await one(c, "select pwa_erp_publish_purchase_plan($1, 'w-plan', $2::jsonb) r", [run, JSON.stringify(plan)])).r;
      assert.equal(res.status, "waiting_review", JSON.stringify(res));
      return res.purchase_plan_id;
    });
  }

  test("dos planes que reservan la misma necesidad: aprobar en paralelo reserva una sola vez", async () => {
    const line = await owner(async (c) => one(c,
      `select requisition_line_id, unit, available from pwa_erp_v_requisition_line_availability
        where scenario_id = $1 and available > 0 and requisition_status in ('submitted','in_sourcing','ready_for_rfq')
        order by requisition_number, line_no limit 1`, [scenarioId]));
    assert.ok(line, "el seed debe tener una necesidad disponible");
    const planA = await proposeFullPlan("conc-A", line);
    const planB = await proposeFullPlan("conc-B", line);
    const s1 = await openSession(db.pool, { role: "authenticated", sub: OWNER });
    const s2 = await openSession(db.pool, { role: "authenticated", sub: OWNER });
    const results = [];
    try {
      await s1.begin();
      await s2.begin();
      const approve = (s, id) => s.client.query("select pwa_erp_approve_purchase_plan($1, (select version from pwa_erp_purchase_plans where id = $1)) r", [id])
        .then(() => s.commit().then(() => "ok"), (e) => s.rollback().then(() => e.code));
      const p1 = approve(s1, planA);
      await new Promise((r) => setTimeout(r, 100));
      const p2 = approve(s2, planB);
      results.push(await p1, await p2);
    } finally {
      s1.release();
      s2.release();
    }
    assert.equal(results.filter((r) => r === "ok").length, 1, `resultados: ${results}`);
    await owner(async (c) => {
      const a = await one(c, "select available, reserved_by_plan from pwa_erp_v_requisition_line_availability where requisition_line_id = $1", [line.requisition_line_id]);
      assert.equal(Number(a.available), 0);
      assert.equal(Number(a.reserved_by_plan), Number(line.available));
    });
  });

  test("aprobar dos veces el mismo plan no duplica reservas", async () => {
    const line = await owner(async (c) => one(c,
      `select requisition_line_id, unit, available from pwa_erp_v_requisition_line_availability
        where scenario_id = $1 and available > 0 and requisition_status in ('submitted','in_sourcing','ready_for_rfq')
        order by requisition_number, line_no limit 1`, [scenarioId]));
    if (!line) return; // todo reservado por la prueba anterior: nada que duplicar
    const plan = await proposeFullPlan("same-twice", line);
    await owner(async (c) => {
      const v = (await one(c, "select version from pwa_erp_purchase_plans where id = $1", [plan])).version;
      await c.query("select pwa_erp_approve_purchase_plan($1, $2)", [plan, v]);
      await c.query("savepoint twice");
      await expectError(c.query("select pwa_erp_approve_purchase_plan($1, $2)", [plan, v]));
      await c.query("rollback to savepoint twice");
      const n = await one(c, "select count(*)::int n from pwa_erp_requisition_allocations where kind = 'plan_group' and requisition_line_id = $1 and status = 'active'", [line.requisition_line_id]);
      assert.equal(n.n, 1);
    });
  });
});
