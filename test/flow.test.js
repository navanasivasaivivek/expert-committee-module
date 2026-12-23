/**
 * End-to-end test against a real PostgreSQL.
 *   TEST_ADMIN_URL=postgres://postgres@127.0.0.1:5432/ec_test npm test
 * WARNING: drops and recreates schema "ec" in that database.
 */
const assert = require('node:assert/strict');
const { Client } = require('pg');

const ADMIN = process.env.TEST_ADMIN_URL || 'postgres://postgres@127.0.0.1:54329/ec_test';
const u = new URL(ADMIN);
const APP = `${u.protocol}//ec_app:apppw@${u.host}${u.pathname}`;       // least-privilege login used by the app
process.env.DATABASE_URL = APP;
process.env.ADMIN_DATABASE_URL = ADMIN;

(async () => {
  // ---- fresh database, migrations, demo users, app login role ----
  const admin = new Client({ connectionString: ADMIN }); await admin.connect();
  await admin.query('DROP SCHEMA IF EXISTS ec CASCADE');
  const { migrate } = require('../server/migrate');
  await migrate(ADMIN, () => {});
  await migrate(ADMIN, () => {});                               // idempotent: second run applies nothing
  await require('../scripts/seed-demo').seedDemo(ADMIN);
  await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ec_app')
      THEN CREATE ROLE ec_app LOGIN PASSWORD 'apppw' IN ROLE ec_app_group; END IF; END $$`);

  const app = require('../server/index');
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api`;
  const call = async (method, url, body, token) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const PW = 'DemoPass123';
  const login = async e => (await call('POST', '/login', { empno: e, password: PW })).body.token;
  const clerk = await login('1001'), hod = await login('1002'), exp = await login('9001'), wo = await login('9002'), otherHod = await login('2002');

  assert.equal((await call('POST', '/login', { empno: '1001', password: 'bad' })).status, 401);
  assert.equal((await call('GET', '/proposals')).status, 401);
  assert.equal((await call('GET', '/proposals', null, 'nope')).status, 401);

  const proposal = {
    dept: 'SN', budget_year: '2026-27', notesheet_no: 'NS/101', notesheet_date: '2026-12-01',
    work_desc: 'Hiring of 5 garbage compactors', agency_name: 'ABC Transport', classif1: 'SERVICES', classif2: 'REVENUE',
    category: 'A', award_history: 'REPEAT', justification: 'Fleet shortage',
    history: { PROPOSED: { period: '12 months', value: 1200000, agency_name: 'ABC Transport' },
               PREV1: { period: '2025-26', value: 1100000, agency_name: 'ABC Transport' } },
  };

  // ---- validation (enforced inside sp_put_up) ----
  for (const bad of [{ work_desc: '' }, { history: {} }, { budget_year: '26-27' }, { notesheet_date: '2026-13-45' },
                     { classif1: 'NOPE' }, { history: { PROPOSED: { period: 'x', value: -5 } } }])
    assert.equal((await call('POST', '/proposals', { ...proposal, ...bad }, clerk)).status, 400, JSON.stringify(bad));

  // ---- screen 1 ----
  let r = await call('POST', '/proposals', proposal, clerk);
  assert.equal(r.status, 200); assert.equal(r.body.sno, 1); assert.equal(r.body.status, 'PUT_UP');
  assert.equal(r.body.history.PREV1.value, 1100000); assert.equal(r.body.history.PREV2.period, '');
  const id = r.body.id;
  assert.equal((await call('POST', '/proposals', { ...proposal, dept: 'TR' }, clerk)).body.dept, 'SN');   // dept is forced to the clerk's own

  // ---- guards ----
  assert.equal((await call('POST', `/proposals/${id}/hod-submit`, {}, clerk)).status, 403);
  assert.equal((await call('POST', `/proposals/${id}/hod-submit`, {}, otherHod)).status, 403);
  assert.equal((await call('GET', `/proposals/${id}`, null, otherHod)).status, 403);
  assert.equal((await call('POST', `/proposals/${id}/approve`, {}, exp)).status, 409);
  assert.equal((await call('GET', '/proposals/abc', null, hod)).status, 400);
  assert.equal((await call('GET', '/proposals/999999', null, hod)).status, 404);
  assert.equal((await call('GET', '/proposals', null, otherHod)).body.length, 0);          // other dept sees nothing

  // ---- screen 2 (+ concurrency: two simultaneous submits, exactly one wins) ----
  const race = await Promise.all([call('POST', `/proposals/${id}/hod-submit`, {}, hod), call('POST', `/proposals/${id}/hod-submit`, {}, hod)]);
  assert.deepEqual(race.map(x => x.status).sort(), [200, 409]);
  const ref = race.find(x => x.status === 200).body.exp_ref_no;
  assert.match(ref, /^EXP\/\d{4}-\d{2}\/0001$/);

  // ---- screen 3: send back needs remarks, ref survives the round trip ----
  assert.equal((await call('POST', `/proposals/${id}/send-back`, {}, exp)).status, 400);
  assert.equal((await call('POST', `/proposals/${id}/send-back`, { recommendation: 'Attach rate comparison' }, exp)).body.status, 'SENT_BACK');
  assert.equal((await call('POST', '/proposals', { ...proposal, id, justification: 'Now with rate comparison' }, clerk)).body.status, 'PUT_UP');
  assert.equal((await call('POST', `/proposals/${id}/hod-submit`, {}, hod)).body.exp_ref_no, ref);
  assert.equal((await call('POST', `/proposals/${id}/approve`, { recommendation: 'Approved for 12 months' }, exp)).body.status, 'APPROVED');
  assert.equal((await call('POST', '/proposals', { ...proposal, id }, clerk)).status, 409);   // cannot edit once approved

  // ---- screen 4 ----
  const woBody = { dept: 'SN', exp_ref_no: ref, veh_type: 'Compactor', veh_model: 'Tata 1109', veh_no: 'KA01AB1234', neg_done: 'Yes',
    estimate_value: 1200000, award_value: 1150000, cont_period: 365, fin_concur_done: 'Yes', approved_by: 'Commissioner', approved_dt: '2026-12-03', wo_desc: 'Hire' };
  assert.equal((await call('GET', `/lookup-ref?dept=SN&exp_ref_no=${encodeURIComponent(ref)}`, null, wo)).body.status, 'APPROVED');
  for (const bad of [{ fin_concur_done: 'No' }, { award_value: 1300000 }, { cont_period: 1.5 }, { estimate_value: 0 }, { approved_by: '' }])
    assert.equal((await call('POST', '/work-orders', { ...woBody, ...bad }, wo)).status, 400, JSON.stringify(bad));
  assert.equal((await call('POST', '/work-orders', woBody, clerk)).status, 403);
  const raceWo = await Promise.all([call('POST', '/work-orders', woBody, wo), call('POST', '/work-orders', woBody, wo)]);
  assert.deepEqual(raceWo.map(x => x.status).sort(), [200, 409]);
  const w = raceWo.find(x => x.status === 200).body;
  assert.match(w.wo_no, /^WO\/SN\/\d{4}-\d{2}\/0001$/); assert.equal(w.estimate_value, 1200000); assert.equal(w.dept_name, 'Sanitation');

  // ---- screen 5 ----
  r = await call('GET', '/work-orders', null, wo);
  assert.equal(r.body.length, 1); assert.equal(r.body[0].exp_ref_no, ref);
  assert.equal((await call('GET', `/work-orders/${w.id}`, null, wo)).body.wo_no, w.wo_no);
  assert.equal((await call('GET', '/work-orders?fin_year=2019-20', null, wo)).body.length, 0);

  // ---- running numbers stay unique under parallel load ----
  const many = await Promise.all(Array.from({ length: 12 }, (_, i) => call('POST', '/proposals', { ...proposal, notesheet_no: 'P' + i, budget_year: '2027-28' }, clerk)));
  assert.ok(many.every(x => x.status === 200));
  assert.deepEqual(many.map(x => x.body.sno).sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i + 1));

  // ---- audit trail ----
  r = await call('GET', `/proposals/${id}/audit`, null, hod);
  assert.deepEqual(r.body.map(a => a.action), ['PUT_UP', 'HOD_SUBMIT', 'COMMITTEE_SEND_BACK', 'RE_PUT_UP', 'HOD_SUBMIT', 'COMMITTEE_APPROVE', 'WO_GENERATED']);

  // ---- database-level protection ----
  const appDb = new Client({ connectionString: APP }); await appDb.connect();
  for (const sql of ["INSERT INTO ec.proposals(dept) VALUES ('SN')", "UPDATE ec.proposals SET status='APPROVED'",
                     "DELETE FROM ec.audit_log", "SELECT * FROM ec.work_orders", "SELECT ec.fn_user('9999')"])
    await assert.rejects(appDb.query(sql), /permission denied/, sql);
  await appDb.end();
  await assert.rejects(admin.query("UPDATE ec.audit_log SET remarks='x'"), /append-only/);       // even the owner cannot rewrite history
  await assert.rejects(admin.query("UPDATE ec.proposals SET status='APPROVED', exp_ref_no=NULL WHERE id=$1", [id + 1]), /violates check constraint/);
  r = await admin.query("SELECT count(*)::int c FROM ec.proposals WHERE status='WO_GENERATED'"); assert.equal(r.rows[0].c, 1);

  // ---- change password / logout ----
  assert.equal((await call('POST', '/change-password', { current: 'wrong', next: 'NewPassw0rd!x' }, clerk)).status, 400);
  assert.equal((await call('POST', '/change-password', { current: PW, next: 'short' }, clerk)).status, 400);
  assert.equal((await call('POST', '/change-password', { current: PW, next: 'NewPassw0rd!x' }, clerk)).status, 200);
  assert.equal((await call('POST', '/login', { empno: '1001', password: PW })).status, 401);
  assert.equal((await call('POST', '/login', { empno: '1001', password: 'NewPassw0rd!x' })).status, 200);
  await call('POST', '/logout', {}, hod);
  assert.equal((await call('GET', '/me', null, hod)).status, 401);
  assert.equal((await call('GET', '/me', null, clerk)).body.empno, '1001');

  console.log('All PostgreSQL flow tests passed');
  srv.close(); await admin.end(); await require('../server/pg').pool.end();
})().catch(e => { console.error(e); process.exit(1); });
