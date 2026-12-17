// Pruebas de integridad de la capa de datos del módulo de Compras.
// Ejecutar: npm run test:db   (levanta PostgreSQL 17 embebido; no toca Supabase)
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
const anon = (fn) => asRole(db.pool, { role: "anon" }, fn);
const svc = (fn) => asRole(db.pool, { role: "service_role" }, fn);
const admin = (fn) => asRole(db.pool, { role: "admin" }, fn);
const rows = async (c, sql, params = []) => (await c.query(sql, params)).rows;
const one = async (c, sql, params = []) => (await c.query(sql, params)).rows[0];

// Ejecuta dentro de un SAVEPOINT para que un error esperado no aborte la transacción.
async function sq(c, sql, params = []) {
  await c.query("savepoint t");
  try {
    const r = await c.query(sql, params);
    await c.query("release savepoint t");
    return r;
  } catch (err) {
    await c.query("rollback to savepoint t");
    throw err;
  }
}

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

before(async () => {
  db = await startDatabase();
  await admin(async (c) => {
    await c.query("insert into auth.users (id, email) values ($1, 'docente@example.com'), ($2, 'otro@example.com')", [OWNER, OTHER]);
    await c.query("select pwa_erp_private.admin_set_owner($1)", [OWNER]);
    const r = await one(c, "select pwa_erp_seed_demo_scenario($1::date) as r", [DEMO_DATE]);
    scenarioId = r.r.scenario_id;
  });
});

after(async () => {
  await db?.stop();
});

describe("seed didáctico", () => {
  test("crea el escenario con los volúmenes pedidos y reloj congelado", async () => {
    await owner(async (c) => {
      const counts = await one(c, `select
        (select count(*) from pwa_erp_areas where scenario_id = $1)::int areas,
        (select count(*) from pwa_erp_requesters where scenario_id = $1)::int requesters,
        (select count(*) from pwa_erp_catalog_items where scenario_id = $1 and status = 'active')::int items,
        (select count(*) from pwa_erp_requisitions where scenario_id = $1)::int reqs,
        (select count(*) from pwa_erp_rfqs where scenario_id = $1 and status = 'sent_simulated')::int rfqs,
        (select count(*) from pwa_erp_purchase_orders where scenario_id = $1)::int pos,
        (select count(*) from pwa_erp_agent_runs where scenario_id = $1)::int runs,
        (select count(*) from pwa_erp_mail_drafts where scenario_id = $1)::int mails`, [scenarioId]);
      assert.deepEqual(counts, { areas: 3, requesters: 4, items: 8, reqs: 12, rfqs: 4, pos: 4, runs: 0, mails: 0 });
      const lines = await rows(c, `select requisition_id, count(*)::int n from pwa_erp_requisition_lines
                                    where scenario_id = $1 group by 1`, [scenarioId]);
      assert.ok(lines.every((l) => l.n >= 1 && l.n <= 3));
      const bd = await one(c, "select pwa_erp_business_date($1)::text d", [scenarioId]);
      assert.equal(bd.d, DEMO_DATE);
      const emails = await rows(c, `select email from pwa_erp_supplier_contacts where scenario_id = $1`, [scenarioId]);
      assert.ok(emails.every((e) => e.email.endsWith("@example.com")));
    });
  });

  test("es idempotente y el reinicio afecta solo al escenario semilla", async () => {
    await admin(async (c) => {
      const again = await one(c, "select pwa_erp_seed_demo_scenario($1::date) r", [DEMO_DATE]);
      assert.equal(again.r.existing, true);
      assert.equal(again.r.scenario_id, scenarioId);
    });
    // Escenario manual de otro ejercicio con un área propia.
    const otherScenario = await owner(async (c) => {
      const s = await one(c, "insert into pwa_erp_scenarios (code, name, origin) values ('PRACTICA-2', 'Práctica 2', 'manual') returning id, owner_id");
      assert.equal(s.owner_id, OWNER);
      await c.query("insert into pwa_erp_areas (scenario_id, code, name, cost_center) values ($1, 'X', 'Área X', 'CC-9')", [s.id]);
      return s.id;
    });
    await owner(async (c) => {
      const r = await one(c, "select pwa_erp_reset_seed_scenario($1) r", [scenarioId]);
      assert.equal(r.r.existing, false);
      const n = await one(c, "select count(*)::int n from pwa_erp_requisitions where scenario_id = $1", [scenarioId]);
      assert.equal(n.n, 12);
      const kept = await one(c, "select count(*)::int n from pwa_erp_areas where scenario_id = $1", [otherScenario]);
      assert.equal(kept.n, 1);
      await expectError(sq(c, "select pwa_erp_reset_seed_scenario($1)", [otherScenario]), "42501");
    });
  });
});

describe("permisos", () => {
  test("SQL Editor de Supabase (sin JWT, role postgres) es administrador; la Data API no", async () => {
    const ROLLBACK = new Error("rollback intencional");
    await assert.rejects(
      admin(async (c) => {
        await c.query("set local role postgres");
        const r = await one(c, "select pwa_erp_private.is_privileged() as p, auth.jwt() is null as jwt_null");
        assert.equal(r.jwt_null, true);
        assert.equal(r.p, true);
        const s = await one(c, "select pwa_erp_seed_demo_scenario($1::date, 'DEMO-EDITOR') as r", [DEMO_DATE]);
        assert.ok(s.r.scenario_id);
        throw ROLLBACK; // asRole hace rollback: no deja el escenario creado
      }),
      (e) => e === ROLLBACK,
    );
    await expectError(anon((c) => c.query("select pwa_erp_seed_demo_scenario(null, 'DEMO-API')")), "42501");
    await expectError(other((c) => c.query("select pwa_erp_seed_demo_scenario(null, 'DEMO-API2')")), "42501");
  });

  test("anon no accede a tablas ni RPC", async () => {
    await expectError(anon((c) => c.query("select * from pwa_erp_requisitions")), "42501");
    await expectError(anon((c) => c.query("select * from pwa_erp_v_po_line_delivery")), "42501");
    await expectError(anon((c) => c.query("select pwa_erp_business_now($1)", [scenarioId])), "42501");
    await expectError(anon((c) => c.query("select pwa_erp_seed_demo_scenario()")), "42501");
  });

  test("usuario autenticado ajeno no ve ni modifica nada", async () => {
    await other(async (c) => {
      for (const t of ["pwa_erp_scenarios", "pwa_erp_requisitions", "pwa_erp_suppliers", "pwa_erp_agent_runs", "pwa_erp_settings", "pwa_erp_audit_events"]) {
        const r = await one(c, `select count(*)::int n from ${t}`);
        assert.equal(r.n, 0, `${t} visible para usuario ajeno`);
      }
    });
    await expectError(other((c) => c.query(
      "insert into pwa_erp_areas (scenario_id, code, name, cost_center) values ($1, 'HACK', 'Hack', 'CC')", [scenarioId])), "42501");
    await expectError(other((c) => c.query("select pwa_erp_business_now($1)", [scenarioId])), "42501");
    await expectError(other((c) => c.query("select pwa_erp_ensure_due_comparisons($1)", [scenarioId])), "42501");
    await expectError(other((c) => c.query("insert into pwa_erp_scenarios (code, name, origin) values ('MIO', 'Mío', 'manual')")), "42501");
  });

  test("el dueño no puede cambiar propietario ni escenario de un registro", async () => {
    await owner(async (c) => {
      const area = await one(c, "select id from pwa_erp_areas where scenario_id = $1 limit 1", [scenarioId]);
      const s2 = await one(c, "select id from pwa_erp_scenarios where code = 'PRACTICA-2'");
      await expectError(sq(c, "update pwa_erp_areas set scenario_id = $1 where id = $2", [s2.id, area.id]), "42501");
    });
    await expectError(owner((c) => c.query("update pwa_erp_scenarios set owner_id = $1", [OTHER])), "42501");
    await expectError(owner((c) => c.query("update pwa_erp_settings set owner_user_id = $1", [OTHER])), "42501");
  });

  test("decisiones humanas no las puede tomar el trabajador (service_role)", async () => {
    await svc(async (c) => {
      const cand = await one(c, "select id, version from pwa_erp_sourcing_candidates where scenario_id = $1 and status = 'pending_review' limit 1", [scenarioId]);
      await expectError(sq(c, "select pwa_erp_approve_sourcing($1, $2, array[]::uuid[])", [cand.id, cand.version]), "42501");
    });
  });
});

describe("integridad entre escenarios", () => {
  test("FK compuestas rechazan referencias cruzadas", async () => {
    await owner(async (c) => {
      const s2 = await one(c, "select id from pwa_erp_scenarios where code = 'PRACTICA-2'");
      const areaA = await one(c, "select id from pwa_erp_areas where scenario_id = $1 limit 1", [scenarioId]);
      const err = await expectError(sq(c, 
        "insert into pwa_erp_requesters (scenario_id, code, full_name, area_id) values ($1, 'RX', 'Persona X', $2)",
        [s2.id, areaA.id]), "23503");
      assert.match(err.message, /foreign key/);
    });
  });
});

describe("requisiciones y búsqueda", () => {
  test("submit duplicado con la misma clave crea una sola ejecución", async () => {
    await owner(async (c) => {
      const req = await one(c, "select id, version from pwa_erp_requisitions where scenario_id = $1 and status = 'draft'", [scenarioId]);
      const a = await one(c, "select pwa_erp_submit_requisition($1, $2, 'clave-submit-001') r", [req.id, req.version]);
      const b = await one(c, "select pwa_erp_submit_requisition($1, $2, 'clave-submit-001') r", [req.id, req.version]);
      assert.equal(a.r.run_id, b.r.run_id);
      assert.equal(b.r.replayed, true);
      const runs = await one(c, "select count(*)::int n from pwa_erp_agent_runs where entity_id = $1", [req.id]);
      assert.equal(runs.n, 1);
      const ev = await one(c, `select count(*)::int n from pwa_erp_agent_run_events e
                               join pwa_erp_agent_runs r on r.id = e.run_id where r.entity_id = $1 and e.event_type = 'dispatched'`, [req.id]);
      assert.equal(ev.n, 1);
      await expectError(sq(c, "select pwa_erp_submit_requisition($1, $2, 'otra-clave-002')", [req.id, req.version]), "P0001", /ya fue enviada/);
      await expectError(sq(c, "update pwa_erp_requisition_lines set quantity = 5 where requisition_id = $1", [req.id]), "42501");
    });
  });

  test("submit concurrente (doble clic en dos pestañas) crea una sola ejecución", async () => {
    const reqId = await owner(async (c) => {
      const area = await one(c, "select id, cost_center from pwa_erp_areas where scenario_id = $1 and code = 'PRD'", [scenarioId]);
      const rq = await one(c, "select id from pwa_erp_requesters where scenario_id = $1 and code = 'R01'", [scenarioId]);
      const r = await one(c, `insert into pwa_erp_requisitions (scenario_id, requester_id, area_id, cost_center, destination)
                              values ($1, $2, $3, $4, 'Planta') returning id, number, status`, [scenarioId, rq.id, area.id, area.cost_center]);
      assert.equal(r.status, "draft");
      assert.match(r.number, /^REQ-\d{6}$/);
      await c.query(`insert into pwa_erp_requisition_lines (scenario_id, requisition_id, line_no, description, quantity, unit, required_date)
                     values ($1, $2, 1, 'Tornillo hexagonal M8 x 30 mm acero 8.8 zincado', 100, 'un', '2026-04-01')`, [scenarioId, r.id]);
      return r.id;
    });
    const s1 = await openSession(db.pool, { role: "authenticated", sub: OWNER });
    const s2 = await openSession(db.pool, { role: "authenticated", sub: OWNER });
    try {
      await s1.begin();
      await s2.begin();
      const v = (await s1.client.query("select version from pwa_erp_requisitions where id = $1", [reqId])).rows[0].version;
      const p1 = s1.client.query("select pwa_erp_submit_requisition($1, $2, 'doble-click-xyz') r", [reqId, v]);
      await new Promise((r) => setTimeout(r, 100));
      const p2 = s2.client.query("select pwa_erp_submit_requisition($1, $2, 'doble-click-xyz') r", [reqId, v]);
      const r1 = (await p1).rows[0].r;
      await s1.commit();
      const r2 = (await p2).rows[0].r;
      await s2.commit();
      assert.equal(r1.run_id, r2.run_id);
    } finally {
      s1.release();
      s2.release();
    }
    await owner(async (c) => {
      const n = await one(c, "select count(*)::int n from pwa_erp_agent_runs where entity_id = $1", [reqId]);
      assert.equal(n.n, 1);
    });
  });

  test("el borrador no dispara búsqueda y sin descripción suficiente no se envía", async () => {
    await owner(async (c) => {
      const area = await one(c, "select id, cost_center from pwa_erp_areas where scenario_id = $1 and code = 'MNT'", [scenarioId]);
      const rq = await one(c, "select id from pwa_erp_requesters where scenario_id = $1 and code = 'R02'", [scenarioId]);
      const r = await one(c, `insert into pwa_erp_requisitions (scenario_id, requester_id, area_id, cost_center, destination)
                              values ($1, $2, $3, $4, 'Planta') returning id, version`, [scenarioId, rq.id, area.id, area.cost_center]);
      await c.query(`insert into pwa_erp_requisition_lines (scenario_id, requisition_id, line_no, description, quantity, unit, required_date)
                     values ($1, $2, 1, 'Tornillos', 10, 'un', '2026-04-01')`, [scenarioId, r.id]);
      const runs = await one(c, "select count(*)::int n from pwa_erp_agent_runs where entity_id = $1", [r.id]);
      assert.equal(runs.n, 0);
      await expectError(sq(c, "select pwa_erp_submit_requisition($1, $2, 'clave-corta-1')", [r.id, r.version]), "23514");
    });
  });

  test("cambio material invalida aprobación y resultados en curso quedan superseded", async () => {
    // Requisición enviada en la prueba anterior de submit: tomar su run de búsqueda.
    const run = await svc(async (c) => one(c, "select * from pwa_erp_claim_agent_run('worker-test-1', array['sourcing'], $1)", [scenarioId]));
    assert.ok(run?.id, "el trabajador debe poder tomar una ejecución");
    assert.equal(run.status, "running");
    await owner(async (c) => {
      const req = await one(c, "select status from pwa_erp_requisitions where id = $1", [run.entity_id]);
      assert.equal(req.status, "in_sourcing");
      const line = await one(c, "select id, version from pwa_erp_requisition_lines where requisition_id = $1 and line_no = 1", [run.entity_id]);
      const rev = await one(c, "select pwa_erp_revise_requisition_line($1, $2, $3::jsonb, 'Cambio de cantidad pedido por planta') r",
        [line.id, line.version, JSON.stringify({ quantity: 1500 })]);
      assert.equal(rev.r.material_change, true);
    });
    await svc(async (c) => {
      // El run fue marcado superseded por la revisión: ya no está en curso para el trabajador.
      await expectError(sq(c, "select pwa_erp_publish_sourcing_results($1, 'worker-test-1', '{}'::jsonb)", [run.id]), "40001");
      const r = await one(c, "select status from pwa_erp_agent_runs where id = $1", [run.id]);
      assert.equal(r.status, "superseded");
    });
  });

  test("publicación con snapshot cambiado entre claim y publish queda superseded", async () => {
    const run = await svc(async (c) => one(c, "select * from pwa_erp_claim_agent_run('worker-test-2', array['sourcing'], $1)", [scenarioId]));
    assert.ok(run?.id);
    // Cambio material directo al renglón (simula otra pestaña) sin pasar por la RPC de revisión: se fuerza vía admin.
    await admin(async (c) => {
      await c.query("select pwa_erp_private.begin_trusted_write()");
      await c.query("update pwa_erp_requisition_lines set quantity = quantity + 1 where requisition_id = $1 and line_no = 1", [run.entity_id]);
    });
    await svc(async (c) => {
      const r = await one(c, "select pwa_erp_publish_sourcing_results($1, 'worker-test-2', '{\"candidates\":[]}'::jsonb) r", [run.id]);
      assert.equal(r.r.status, "superseded");
    });
  });

  test("aprobación de búsqueda exige requisitos vigentes y habilita el RFQ", async () => {
    await owner(async (c) => {
      const cand = await one(c, `select c.id, c.version, c.requisition_id from pwa_erp_sourcing_candidates c
                                  join pwa_erp_suppliers s on s.id = c.supplier_id
                                  where c.scenario_id = $1 and c.status = 'pending_review' and s.code = 'FIC-BETA'`, [scenarioId]);
      const lines = await rows(c, "select requisition_line_id from pwa_erp_sourcing_candidate_lines where candidate_id = $1", [cand.id]);
      const r = await one(c, "select pwa_erp_approve_sourcing($1, $2, $3::uuid[], 'ok') r",
        [cand.id, cand.version, lines.map((l) => l.requisition_line_id)]);
      assert.equal(r.r.requisition_status, "ready_for_rfq");
      const hist = await one(c, `select pwa_erp_approve_sourcing(c.id, c.version, array[cl.requisition_line_id]) r
                                  from pwa_erp_sourcing_candidates c join pwa_erp_sourcing_candidate_lines cl on cl.candidate_id = c.id
                                  join pwa_erp_suppliers s on s.id = c.supplier_id
                                  where c.scenario_id = $1 and s.code = 'FIC-DELTA' and c.requisition_id = $2 and cl.technical_fit = 'compliant'`,
        [scenarioId, cand.requisition_id]);
      assert.ok(hist.r.candidate_id);
    });
  });

  test("zona sin verificar se puede aprobar (decide el docente); fuera de zona no", async () => {
    const cl = await owner((c) => one(c, `select cl.id, cl.requisition_line_id from pwa_erp_sourcing_candidate_lines cl
                                          join pwa_erp_sourcing_candidates c on c.id = cl.candidate_id
                                          join pwa_erp_suppliers s on s.id = c.supplier_id
                                          where c.scenario_id = $1 and s.code = 'FIC-DELTA' and cl.approval_status = 'pending'
                                            and cl.technical_fit = 'unknown' limit 1`, [scenarioId]));
    const approve = () => owner(async (c) => {
      const cand = await one(c, "select c.id, c.version from pwa_erp_sourcing_candidates c join pwa_erp_sourcing_candidate_lines cl on cl.candidate_id = c.id where cl.id = $1", [cl.id]);
      return one(c, "select pwa_erp_approve_sourcing($1, $2, array[$3]::uuid[]) r", [cand.id, cand.version, cl.requisition_line_id]);
    });
    const setZone = (z) => admin(async (c) => {
      await c.query("select pwa_erp_private.begin_trusted_write()");
      await c.query("update pwa_erp_sourcing_candidate_lines set zone_status = $2 where id = $1", [cl.id, z]);
    });
    await setZone("out_of_scope");
    await expectError(approve(), "P0001");
    await setZone("unverified");
    const r = await approve();
    assert.ok(r.r.candidate_id);
  });
});

describe("cantidades: concurrencia y no sobre-compromiso", () => {
  test("dos RFQ concurrentes sobre la misma necesidad no exceden la cantidad", async () => {
    const { lineId, supplierId } = await owner(async (c) => {
      const l = await one(c, `select l.id from pwa_erp_requisition_lines l join pwa_erp_requisitions r on r.id = l.requisition_id
                               where r.scenario_id = $1 and r.justification like 'Film para palletizado%'`, [scenarioId]);
      const s = await one(c, "select id from pwa_erp_suppliers where scenario_id = $1 and code = 'FIC-BETA'", [scenarioId]);
      return { lineId: l.id, supplierId: s.id };
    });
    const payload = (q) => JSON.stringify({
      subject: "RFQ concurrente de prueba", deadline_at: "2026-03-20T15:00:00Z",
      lines: [{ sources: [{ requisition_line_id: lineId, quantity: q }] }],
      invitations: [{ supplier_id: supplierId, selection_origin: "sourcing_approval", line_nos: [1] }],
    });
    const s1 = await openSession(db.pool, { role: "authenticated", sub: OWNER });
    const s2 = await openSession(db.pool, { role: "authenticated", sub: OWNER });
    let err2;
    try {
      await s1.begin();
      await s2.begin();
      await s1.client.query("select pwa_erp_create_rfq($1, $2::jsonb, 'rfq-conc-a')", [scenarioId, payload(20)]);
      const p2 = s2.client.query("select pwa_erp_create_rfq($1, $2::jsonb, 'rfq-conc-b')", [scenarioId, payload(20)]).catch((e) => { err2 = e; });
      await new Promise((r) => setTimeout(r, 150));
      await s1.commit();
      await p2;
      await s2.rollback();
    } finally {
      s1.release();
      s2.release();
    }
    assert.ok(err2, "la segunda creación debía fallar");
    assert.equal(err2.code, "23514");
    await owner(async (c) => {
      const a = await one(c, "select available::numeric::text av, in_rfq::numeric::text r from pwa_erp_v_requisition_line_availability where requisition_line_id = $1", [lineId]);
      assert.equal(Number(a.r), 20);
      assert.equal(Number(a.av), 10);
    });
  });

  test("recepciones concurrentes no sobre-reciben", async () => {
    const pol = await owner(async (c) => one(c, `select po_line_id, po_id, pending_quantity::text p from pwa_erp_v_po_line_delivery
                                                   where scenario_id = $1 and delivery_state = 'partial'`, [scenarioId]));
    assert.equal(Number(pol.p), 6);
    const s1 = await openSession(db.pool, { role: "authenticated", sub: OWNER });
    const s2 = await openSession(db.pool, { role: "authenticated", sub: OWNER });
    let err2;
    try {
      await s1.begin();
      await s2.begin();
      const lines = JSON.stringify([{ po_line_id: pol.po_line_id, quantity: 4 }]);
      await s1.client.query("select pwa_erp_record_receipt($1, '2026-03-02', $2::jsonb, 'rec-a')", [pol.po_id, lines]);
      const p2 = s2.client.query("select pwa_erp_record_receipt($1, '2026-03-02', $2::jsonb, 'rec-b')", [pol.po_id, lines]).catch((e) => { err2 = e; });
      await new Promise((r) => setTimeout(r, 150));
      await s1.commit();
      await p2;
      await s2.rollback();
    } finally {
      s1.release();
      s2.release();
    }
    assert.equal(err2?.code, "23514");
    await owner(async (c) => {
      const d = await one(c, "select received_quantity::text r, pending_quantity::text p from pwa_erp_v_po_line_delivery where po_line_id = $1", [pol.po_line_id]);
      assert.equal(Number(d.r), 8);
      assert.equal(Number(d.p), 2);
      const idem = await one(c, "select (pwa_erp_record_receipt($1, '2026-03-02', $2::jsonb, 'rec-a')).id", [pol.po_id, JSON.stringify([{ po_line_id: pol.po_line_id, quantity: 4 }])]);
      assert.ok(idem.id, "reintento con la misma clave devuelve la recepción existente");
      await expectError(sq(c, "delete from pwa_erp_receipts where po_id = $1", [pol.po_id]), "42501");
    });
  });

  test("estado de entregas: atrasada, parcial, futura y completa", async () => {
    await owner(async (c) => {
      const states = await rows(c, `select delivery_state, count(*)::int n from pwa_erp_v_po_line_delivery
                                     where scenario_id = $1 group by 1 order by 1`, [scenarioId]);
      const m = Object.fromEntries(states.map((s) => [s.delivery_state, s.n]));
      assert.deepEqual(m, { complete: 1, future: 1, overdue: 1, partial: 1 });
    });
  });
});

describe("comparativas", () => {
  test("ensure_due_comparisons es idempotente (dos veces y en paralelo)", async () => {
    const first = await owner((c) => rows(c, "select * from pwa_erp_ensure_due_comparisons($1)", [scenarioId]));
    assert.equal(first.length, 3, "3 RFQ vencidos; el no vencido no se incluye");
    assert.ok(first.every((r) => r.created));
    const [a, b] = await Promise.all([
      owner((c) => rows(c, "select * from pwa_erp_ensure_due_comparisons($1)", [scenarioId])),
      owner((c) => rows(c, "select * from pwa_erp_ensure_due_comparisons($1)", [scenarioId])),
    ]);
    assert.ok([...a, ...b].every((r) => !r.created));
    await owner(async (c) => {
      const n = await one(c, "select count(*)::int n from pwa_erp_agent_runs where scenario_id = $1 and agent = 'comparison'", [scenarioId]);
      assert.equal(n.n, 3);
      const mails = await one(c, "select count(*)::int n from pwa_erp_mail_drafts where scenario_id = $1", [scenarioId]);
      assert.equal(mails.n, 0, "las comparativas no generan correos");
    });
  });

  test("build_comparison: empate, parcial, IVA/base desconocida, tardía y flete", async () => {
    const results = {};
    for (let i = 0; i < 3; i++) {
      await svc(async (c) => {
        const run = await one(c, "select * from pwa_erp_claim_agent_run('worker-cmp', array['comparison'], $1)", [scenarioId]);
        const b = await one(c, "select pwa_erp_build_comparison($1, 'worker-cmp') r", [run.id]);
        assert.equal(b.r.status, "computed");
        await c.query("select pwa_erp_set_comparison_comment($1, $2, 'worker-cmp', 'Comentario de prueba (no adjudica).')", [b.r.comparison_id, run.id]);
        await c.query("select pwa_erp_complete_agent_run($1, 'worker-cmp', 'succeeded')", [run.id]);
        const subj = await one(c, "select r.subject from pwa_erp_rfqs r where r.id = $1", [run.entity_id]);
        results[subj.subject] = b.r.comparison_id;
      });
    }
    await owner(async (c) => {
      const lines = async (subjectLike) => rows(c, `
        select rl.line_no, s.code, cl.outcome, cl.comparable_total::text total, cl.reasons
          from pwa_erp_comparison_lines cl join pwa_erp_comparisons cm on cm.id = cl.comparison_id and cm.is_current
          join pwa_erp_rfqs r on r.id = cm.rfq_id join pwa_erp_rfq_lines rl on rl.id = cl.rfq_line_id
          join pwa_erp_suppliers s on s.id = cl.supplier_id
         where r.scenario_id = $1 and r.subject like $2 order by rl.line_no, s.code`, [scenarioId, subjectLike]);

      const t = await lines("%Tornillería%");
      const pick = (arr, ln, code) => arr.find((x) => x.line_no === ln && x.code === code);
      assert.equal(pick(t, 1, "FIC-DELTA").outcome, "best");
      assert.equal(pick(t, 1, "FIC-DELTA").total, "155371.90");
      assert.equal(pick(t, 2, "FIC-ALFA").outcome, "tie_best");
      assert.equal(pick(t, 2, "FIC-GAMMA").outcome, "tie_best");
      assert.equal(pick(t, 2, "FIC-DELTA").outcome, "comparable");

      const k = await lines("%Cajas y film%");
      assert.equal(pick(k, 1, "FIC-DELTA").outcome, "best");
      assert.equal(pick(k, 1, "FIC-GAMMA").outcome, "insufficient_information");
      assert.ok(pick(k, 1, "FIC-GAMMA").reasons.includes("iva_desconocido"));
      assert.equal(pick(k, 2, "FIC-DELTA").outcome, "not_quoted");
      assert.equal(pick(k, 2, "FIC-GAMMA").outcome, "insufficient_information");
      assert.ok(pick(k, 2, "FIC-GAMMA").reasons.includes("base_de_precio_desconocida"));
      assert.ok(pick(k, 2, "FIC-GAMMA").reasons.includes("cantidad_desconocida"));
      assert.equal(pick(k, 2, "FIC-BETA").outcome, "best");

      const p = await lines("%Pallets%");
      assert.equal(pick(p, 1, "FIC-GAMMA").outcome, "late_excluded");
      assert.equal(pick(p, 1, "FIC-DELTA").outcome, "best");
      assert.equal(pick(p, 1, "FIC-ZETA").total, "2340000.00", "flete prorrateado una sola vez");

      const cmp = await one(c, "select result, ai_comment from pwa_erp_comparisons where id = $1", [results["Pedido de cotización - Tornillería M8 (demo)"]]);
      assert.equal(cmp.result.lines_with_tie, 1);
      assert.ok(cmp.ai_comment.length > 0);
    });
    // Sin cambios en ofertas, asegurar de nuevo no crea tareas.
    const again = await owner((c) => rows(c, "select * from pwa_erp_ensure_due_comparisons($1)", [scenarioId]));
    assert.equal(again.length, 0);
  });

  test("oferta tardía con excepción del docente vuelve a comparar con nueva huella", async () => {
    await owner(async (c) => {
      const q = await one(c, `select q.id, q.version from pwa_erp_supplier_quotes q join pwa_erp_rfqs r on r.id = q.rfq_id
                               join pwa_erp_suppliers s on s.id = q.supplier_id
                              where r.scenario_id = $1 and r.subject like '%Pallets%' and s.code = 'FIC-GAMMA'`, [scenarioId]);
      await c.query("select pwa_erp_grant_late_exception($1, $2, 'Demora atribuible al correo; se acepta')", [q.id, q.version]);
      const due = await rows(c, "select * from pwa_erp_ensure_due_comparisons($1)", [scenarioId]);
      assert.equal(due.length, 1);
      assert.equal(due[0].created, true);
    });
  });
});

describe("adjudicación", () => {
  test("adjudicación concurrente del mismo RFQ: solo una genera OC", async () => {
    const { rfq, ql } = await owner(async (c) => {
      const rfq = await one(c, "select id, version from pwa_erp_rfqs where scenario_id = $1 and subject like '%Tornillería%'", [scenarioId]);
      const ql = await rows(c, `select ql.id, rl.line_no from pwa_erp_quote_lines ql join pwa_erp_supplier_quotes q on q.id = ql.quote_id and q.is_current
                                  join pwa_erp_suppliers s on s.id = q.supplier_id join pwa_erp_rfq_lines rl on rl.id = ql.rfq_line_id
                                 where q.rfq_id = $1 and ((rl.line_no = 1 and s.code = 'FIC-DELTA') or (rl.line_no = 2 and s.code = 'FIC-ALFA'))
                                 order by rl.line_no`, [rfq.id]);
      return { rfq, ql };
    });
    const awards = JSON.stringify(ql.map((x) => ({ quote_line_id: x.id, quantity: 2000 })));
    const s1 = await openSession(db.pool, { role: "authenticated", sub: OWNER });
    const s2 = await openSession(db.pool, { role: "authenticated", sub: OWNER });
    let err2;
    try {
      await s1.begin();
      await s2.begin();
      await s1.client.query("select pwa_erp_award($1, $2, $3::jsonb, null, 'empate resuelto por plazo', 'award-a-001')", [rfq.id, rfq.version, awards]);
      const p2 = s2.client.query("select pwa_erp_award($1, $2, $3::jsonb, null, null, 'award-b-002')", [rfq.id, rfq.version, awards]).catch((e) => { err2 = e; });
      await new Promise((r) => setTimeout(r, 150));
      await s1.commit();
      await p2;
      await s2.rollback();
    } finally {
      s1.release();
      s2.release();
    }
    assert.equal(err2?.code, "40001");
    await owner(async (c) => {
      const pos = await rows(c, "select id, origin from pwa_erp_purchase_orders where rfq_id = $1", [rfq.id]);
      assert.equal(pos.length, 2, "una OC por proveedor adjudicado");
      const req = await one(c, `select distinct r.status from pwa_erp_requisitions r join pwa_erp_requisition_lines l on l.requisition_id = r.id
                                join pwa_erp_requisition_allocations a on a.requisition_line_id = l.id join pwa_erp_rfq_lines rl on rl.id = a.rfq_line_id
                                where rl.rfq_id = $1`, [rfq.id]);
      assert.equal(req.status, "ordered");
      const av = await rows(c, `select v.ordered::text o, v.available::text a from pwa_erp_v_requisition_line_availability v
                                 join pwa_erp_requisition_allocations x on x.requisition_line_id = v.requisition_line_id and x.kind = 'po_line'
                                 join pwa_erp_purchase_order_lines pl on pl.id = x.po_line_id join pwa_erp_purchase_orders po on po.id = pl.po_id
                                where po.rfq_id = $1`, [rfq.id]);
      assert.ok(av.every((x) => Number(x.o) === 2000 && Number(x.a) === 0));
      const replay = await one(c, "select pwa_erp_award($1, 0, '[]'::jsonb, null, null, 'award-a-001') r", [rfq.id]);
      assert.equal(replay.r.replayed, true);
    });
  });

  test("no se adjudica una oferta con información insuficiente", async () => {
    await owner(async (c) => {
      const rfq = await one(c, "select id, version from pwa_erp_rfqs where scenario_id = $1 and subject like '%Cajas y film%'", [scenarioId]);
      const ql = await one(c, `select ql.id from pwa_erp_quote_lines ql join pwa_erp_supplier_quotes q on q.id = ql.quote_id
                                join pwa_erp_suppliers s on s.id = q.supplier_id join pwa_erp_rfq_lines rl on rl.id = ql.rfq_line_id
                               where q.rfq_id = $1 and s.code = 'FIC-GAMMA' and rl.line_no = 1`, [rfq.id]);
      await expectError(sq(c, "select pwa_erp_award($1, $2, $3::jsonb, null, null, 'award-bad-01')",
        [rfq.id, rfq.version, JSON.stringify([{ quote_line_id: ql.id, quantity: 500 }])]), "P0001", /insuficiente/);
    });
  });
});

describe("correos (solo borradores)", () => {
  test("protocolo de borrador Gmail: incierto → reconciliación → creado → drafts_ready", async () => {
    const rfqId = await owner(async (c) => {
      const r = await one(c, "select id, version from pwa_erp_rfqs where create_idempotency_key = 'rfq-conc-a'");
      const q = await one(c, "select pwa_erp_request_rfq_drafts($1, $2) r", [r.id, r.version]);
      assert.equal(q.r.created, true);
      return r.id;
    });
    const draftId = await svc(async (c) => {
      const run = await one(c, "select * from pwa_erp_claim_agent_run('worker-mail', array['rfq_drafting'], $1)", [scenarioId]);
      const sup = await one(c, "select supplier_id from pwa_erp_rfq_invitations where rfq_id = $1", [rfqId]);
      await expectError(sq(c, "select pwa_erp_publish_mail_drafts($1, 'worker-mail', $2::jsonb)", [run.id, JSON.stringify([
        { supplier_id: sup.supplier_id, to_emails: ["compras@empresa-real.com.ar"], subject: "Pedido de cotización", body: "Estimados, solicitamos cotización." }])]), "23514");
      const p = await one(c, "select pwa_erp_publish_mail_drafts($1, 'worker-mail', $2::jsonb) r", [run.id, JSON.stringify([
        { supplier_id: sup.supplier_id, to_emails: ["ventas.beta@example.com"], subject: "Pedido de cotización (demo)", body: "Estimados, solicitamos cotización del renglón adjunto." }])]);
      return p.r.mail_draft_ids[0];
    });
    await owner(async (c) => {
      const d = await one(c, "select revision, status from pwa_erp_mail_drafts where id = $1", [draftId]);
      assert.equal(d.status, "prepared");
      await c.query("update pwa_erp_mail_drafts set body = body || ' Saludos.' where id = $1", [draftId]);
      const d2 = await one(c, "select revision from pwa_erp_mail_drafts where id = $1", [draftId]);
      assert.equal(d2.revision, d.revision + 1);
      await expectError(sq(c, "select pwa_erp_begin_gmail_draft($1, $2)", [draftId, d.revision]), "40001");
      const b = await one(c, "select pwa_erp_begin_gmail_draft($1, $2) r", [draftId, d2.revision]);
      assert.equal(b.r.status, "creating");
      const f = await one(c, "select (pwa_erp_fail_gmail_draft($1, $2, 'uncertain', 'timeout Bearer abc.def.ghi')).status s, (select last_error from pwa_erp_mail_drafts where id = $1) e",
        [draftId, b.r.reconciliation_marker]);
      assert.equal(f.s, "needs_reconciliation");
      await expectError(sq(c, "select pwa_erp_begin_gmail_draft($1, $2)", [draftId, d2.revision]), "P0001", /reconciliar/);
      await c.query("select pwa_erp_confirm_gmail_draft($1, $2, 'r-123456', 'm-1', 't-1')", [draftId, b.r.reconciliation_marker]);
      const err = await one(c, "select last_error, status from pwa_erp_mail_drafts where id = $1", [draftId]);
      assert.equal(err.status, "created");
      assert.doesNotMatch(err.last_error, /abc\.def/);
      const rfq = await one(c, "select status, version from pwa_erp_rfqs where id = $1", [rfqId]);
      assert.equal(rfq.status, "drafts_ready", "crear borradores no marca el RFQ como enviado");
      const sent = await one(c, "select (pwa_erp_confirm_rfq_sent($1, $2)).status s", [rfqId, rfq.version]);
      assert.equal(sent.s, "sent_confirmed");
    });
  });
});

describe("importación del Excel (staging)", () => {
  const header = ["Solicitud", "Fecha ingreso a Compras", "Artículo / servicio", "Rubro", "Proveedor", "Fecha cotización", "Moneda cotizada", "Precio en moneda cotizada", "Observación"];
  // Filas SINTÉTICAS con el mismo formato que el archivo real (no se versionan datos reales).
  const sample = [
    ["SC-900001", "2025-05-10", "TO003", "Tornillería y fijaciones", "PR0901", "2025-05-20", "ARS", "8010", ""],
    ["SC-900001", "2025-05-10", "TO003", "Tornillería y fijaciones", "PR0902", "2025-05-22", "ARS", "7905", ""],
    ["SC-900001", "2025-05-10", "TO003", "Tornillería y fijaciones", "PR0903", "2025-05-18", "ARS", "9089.95", "Carga manual"],
    ["SC-900002", "2025-06-01", "MO010", "Motores y actuadores", "PR0904", "2025-06-10", "USD", "1520.5", ""],
    ["SC-900003", "2025-06-03", "SE001", "Seguridad y vigilancia", "PR0905", "2025-06-12", "ARS", "250000", ""],
    ["SC-900004", "2025-06-05", "LI001", "Limpieza", "PR0906", "2025-06-15", "ARS", "54000", ""],
    ["SC-900005", "2025-06-07", "EM002", "Cajas y cartonería", "PR0907", "2025-06-17", "ARS", "1230678.7", ""],
    ["SC-900005", "2025-06-07", "EM002", "Cajas y cartonería", "PR0907", "2025-06-25", "ARS", "1199000", ""],
    ["SC-900006", "2025-06-09", "PN001", "Pinturas, barnices y tintas", "PR0908", "no-fecha", "ARS", "abc", ""],
  ];
  const toRows = (arr) => JSON.stringify(arr.map((v, i) => ({ row_number: i + 2, values: v })));
  let batchId;
  let importScenario;

  test("staging preserva todas las filas y clasifica moneda/rubro", async () => {
    importScenario = await owner(async (c) => (await one(c,
      "insert into pwa_erp_scenarios (code, name, origin) values ('IMPORT-1', 'Importación', 'import') returning id")).id);
    await owner(async (c) => {
      await c.query(`insert into pwa_erp_areas (scenario_id, code, name, cost_center) values ($1, 'CMP', 'Compras', 'CC-500')`, [importScenario]);
      await c.query(`insert into pwa_erp_requesters (scenario_id, code, full_name, area_id)
                     select $1, 'IMP', 'Importación histórica', id from pwa_erp_areas where scenario_id = $1`, [importScenario]);
      const b = await one(c, "select pwa_erp_import_begin_batch($1, 'muestra.xlsx', $2, 'Cotizaciones', $3::jsonb, $4) r",
        [importScenario, "a".repeat(64), JSON.stringify(header), sample.length]);
      batchId = b.r.batch_id;
      await c.query("select pwa_erp_import_stage_rows($1, $2::jsonb)", [batchId, toRows(sample)]);
      const f = await one(c, "select pwa_erp_import_finalize_batch($1) r", [batchId]);
      assert.equal(f.r.stats.rows, sample.length);
      await c.query("select pwa_erp_import_confirm_default_categories($1)", [importScenario]);
      const st = Object.fromEntries((await rows(c, "select row_number, status, reasons from pwa_erp_import_rows where batch_id = $1", [batchId]))
        .map((r) => [r.row_number, r]));
      assert.equal(st[2].status, "eligible");
      assert.equal(st[5].status, "excluded");
      assert.ok(st[5].reasons.includes("moneda_no_ars:USD"));
      assert.equal(st[6].status, "excluded");
      assert.ok(st[6].reasons.includes("rubro_de_servicios"));
      assert.equal(st[7].status, "needs_mapping");
      assert.ok(st[7].reasons.includes("rubro_ambiguo_revision_manual"));
      assert.equal(st[8].status, "needs_mapping");
      assert.ok(st[8].reasons.includes("posible_revision_misma_solicitud_articulo_proveedor"));
      assert.equal(st[10].status, "error");
      const usd = await one(c, "select raw, currency_original, price_original::text p from pwa_erp_import_rows where batch_id = $1 and row_number = 5", [batchId]);
      assert.equal(usd.currency_original, "USD");
      assert.equal(usd.p, "1520.5000");
      assert.equal(usd.raw["Moneda cotizada"], "USD");
    });
  });

  test("reimportar el mismo archivo no duplica; otro archivo con filas iguales las marca duplicadas", async () => {
    await owner(async (c) => {
      const again = await one(c, "select pwa_erp_import_begin_batch($1, 'muestra.xlsx', $2, 'Cotizaciones', $3::jsonb, $4) r",
        [importScenario, "a".repeat(64), JSON.stringify(header), sample.length]);
      assert.equal(again.r.existing, true);
      assert.equal(again.r.batch_id, batchId);
      const n = await one(c, "select count(*)::int n from pwa_erp_import_rows where scenario_id = $1", [importScenario]);
      assert.equal(n.n, sample.length);
    });
  });

  test("resolución de revisión y promoción: sin base/cantidad la oferta no es comparable", async () => {
    await owner(async (c) => {
      const keep = await one(c, "select id from pwa_erp_import_rows where batch_id = $1 and row_number = 9", [batchId]);
      await c.query("select pwa_erp_import_resolve_revision($1, 'La fecha posterior es la revisión vigente')", [keep.id]);
      const r8 = await one(c, "select status, reasons from pwa_erp_import_rows where batch_id = $1 and row_number = 8", [batchId]);
      assert.equal(r8.status, "excluded");
      const ids = Object.fromEntries((await rows(c, "select row_number, id from pwa_erp_import_rows where batch_id = $1", [batchId])).map((r) => [r.row_number, r.id]));
      const area = await one(c, "select id from pwa_erp_areas where scenario_id = $1", [importScenario]);
      const rq = await one(c, "select id from pwa_erp_requesters where scenario_id = $1", [importScenario]);
      const payload = {
        subject: "RFQ simulado desde histórico", deadline_at: "2025-05-25T15:00:00Z", sent_at: "2025-05-12T12:00:00Z",
        requisition_defaults: { requester_id: rq.id, area_id: area.id, destination: "Depósito" },
        lines: [{ line_no: 1, requisition_code: "SC-900001", item_code: "TO003", description: "Tornillo autoperforante 8 x 1/2 cabeza fijadora (definido por docente)", unit: "caja", quantity: 10 }],
        rows: [
          { row_id: ids[2], rfq_line_no: 1, received_at: "2025-05-26T15:00:00Z", offered_quantity: 10, unit: "caja", price_basis: "unit", vat_treatment: "net", vat_rate: 21 },
          { row_id: ids[3], rfq_line_no: 1, received_at: "2025-05-22T15:00:00Z", price_basis: "unknown", vat_treatment: "unknown" },
          { row_id: ids[4], rfq_line_no: 1, received_at: "2025-05-18T15:00:00Z", offered_quantity: 10, unit: "caja", price_basis: "unit", vat_treatment: "net", vat_rate: 21 },
        ],
      };
      // Una fila no elegible (USD) no se promociona.
      const bad = structuredClone(payload);
      bad.rows.push({ row_id: ids[5], rfq_line_no: 1, received_at: "2025-05-20T15:00:00Z" });
      await expectError(sq(c, "select pwa_erp_import_promote_rfq($1, $2::jsonb, 'promo-bad-1')", [batchId, JSON.stringify(bad)]), "P0001", /no elegible/);

      const p = await one(c, "select pwa_erp_import_promote_rfq($1, $2::jsonb, 'promo-001') r", [batchId, JSON.stringify(payload)]);
      const cmp = await one(c, "select pwa_erp_preview_comparison($1) r", [p.r.rfq_id]);
      const byCode = {};
      for (const l of cmp.r.lines) {
        const s = await one(c, "select external_code from pwa_erp_suppliers where id = $1", [l.supplier_id]);
        byCode[s.external_code] = l;
      }
      assert.equal(byCode.PR0902.outcome, "insufficient_information");
      assert.equal(byCode.PR0902.comparable_total, null);
      assert.ok(byCode.PR0902.reasons.includes("base_de_precio_desconocida"));
      assert.equal(byCode.PR0902.amount_sources.original_price, 7905, "se muestra el precio original sin ranking");
      assert.equal(byCode.PR0901.outcome, "late_excluded", "recibida después del deadline");
      assert.equal(byCode.PR0903.outcome, "best");

      const sup = await one(c, "select origin, address, website from pwa_erp_suppliers where scenario_id = $1 and external_code = 'PR0901'", [importScenario]);
      assert.deepEqual(sup, { origin: "historical_code_only", address: null, website: null });
      const item = await one(c, "select status from pwa_erp_catalog_items where scenario_id = $1 and external_code = 'TO003'", [importScenario]);
      assert.equal(item.status, "incomplete");

      // Reintento del asistente: misma clave -> mismo RFQ, sin duplicar ofertas.
      const p2 = await one(c, "select pwa_erp_import_promote_rfq($1, $2::jsonb, 'promo-001') r", [batchId, JSON.stringify(payload)]);
      assert.equal(p2.r.rfq_id, p.r.rfq_id);
      const n = await one(c, "select count(*)::int n from pwa_erp_quote_lines where scenario_id = $1", [importScenario]);
      assert.equal(n.n, 3);
    });
  });

  test("otro archivo con las mismas filas: duplicados excluidos, sin nuevas ofertas", async () => {
    await owner(async (c) => {
      const b = await one(c, "select pwa_erp_import_begin_batch($1, 'copia.xlsx', $2, 'Cotizaciones', $3::jsonb, $4) r",
        [importScenario, "b".repeat(64), JSON.stringify(header), 3]);
      await c.query("select pwa_erp_import_stage_rows($1, $2::jsonb)", [b.r.batch_id, toRows(sample.slice(0, 3))]);
      await c.query("select pwa_erp_import_finalize_batch($1)", [b.r.batch_id]);
      const st = await rows(c, "select status, reasons from pwa_erp_import_rows where batch_id = $1", [b.r.batch_id]);
      assert.ok(st.every((r) => r.status === "excluded" && r.reasons.includes("duplicado_de_importacion_previa")));
    });
  });

  test("encabezado distinto al esperado se rechaza", async () => {
    await expectError(owner((c) => c.query("select pwa_erp_import_begin_batch($1, 'x.xlsx', $2, 'Hoja1', $3::jsonb, 1)",
      [importScenario, "c".repeat(64), JSON.stringify(header.slice(0, 8))])), "22023");
  });
});

describe("reinicio tras actividad", () => {
  test("reinicia solo el escenario semilla, informa borradores Gmail y no toca otros escenarios", async () => {
    const before = await owner((c) => one(c, `select count(*)::int n from pwa_erp_quote_lines ql join pwa_erp_scenarios s on s.id = ql.scenario_id
                                               where s.code = 'IMPORT-1'`));
    const r = await owner((c) => one(c, "select pwa_erp_reset_seed_scenario($1, '2026-06-01') r", [scenarioId]));
    assert.equal(r.r.gmail_drafts_left_untouched, 1, "el borrador ya creado en Gmail no se borra de Gmail");
    await owner(async (c) => {
      const counts = await one(c, `select
        (select count(*) from pwa_erp_requisitions where scenario_id = $1)::int reqs,
        (select count(*) from pwa_erp_agent_runs where scenario_id = $1)::int runs,
        (select count(*) from pwa_erp_comparisons where scenario_id = $1)::int cmps,
        (select count(*) from pwa_erp_mail_drafts where scenario_id = $1)::int mails,
        (select count(*) from pwa_erp_purchase_orders where scenario_id = $1)::int pos`, [scenarioId]);
      assert.deepEqual(counts, { reqs: 12, runs: 0, cmps: 0, mails: 0, pos: 4 });
      const bd = await one(c, "select pwa_erp_business_date($1)::text d", [scenarioId]);
      assert.equal(bd.d, "2026-06-01");
      const after = await one(c, `select count(*)::int n from pwa_erp_quote_lines ql join pwa_erp_scenarios s on s.id = ql.scenario_id
                                  where s.code = 'IMPORT-1'`);
      assert.equal(after.n, before.n);
      const states = await rows(c, "select delivery_state, count(*)::int n from pwa_erp_v_po_line_delivery where scenario_id = $1 group by 1", [scenarioId]);
      assert.deepEqual(Object.fromEntries(states.map((s) => [s.delivery_state, s.n])), { complete: 1, future: 1, overdue: 1, partial: 1 });
      const due = await rows(c, "select * from pwa_erp_ensure_due_comparisons($1)", [scenarioId]);
      assert.equal(due.length, 3, "con la nueva fecha de demo los mismos 3 RFQ siguen vencidos");
    });
  });
});
