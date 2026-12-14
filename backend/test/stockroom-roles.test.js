// Role restrictions for the NextGen 360 clinic flow, checked at the API and inside the database.
// Runs against a throwaway schema (never the real data): `npm test`.
//   STOCKROOM_TEST_SCHEMA  schema to (re)create, default sr_roles_test
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const SCHEMA = process.env.STOCKROOM_TEST_SCHEMA || 'sr_roles_test';
if (['public', 'stockroom', 'inventory'].includes(SCHEMA)) throw new Error(`Refusing to test against schema ${SCHEMA}`);
process.env.STOCKROOM_DB_SCHEMA = SCHEMA;
process.env.STOCKROOM_BRANCH_CODE = 'PAT01';
process.env.STOCKROOM_PATIENT_ID_PREFIX = 'NG';

// Fresh demo data in the throwaway schema.
execFileSync(process.execPath, [path.join(__dirname, '../src/modules/stockroom/scripts/seed.js')], { env: process.env, stdio: 'inherit' });

const express = require('express');
const stockroom = require('../src/modules/stockroom/app');
const { sequelize, Batch, Medicine } = stockroom.models || require('../src/modules/stockroom/models');
const patientId = require('../src/modules/stockroom/services/patientId');

let base, server;
const tokens = {};
const MOBILE = { admin: '9000000001', manager: '9000000002', staff: '9000000003', doctor: '9000000006', reception: '9000000007' };

async function call(who, method, url, body) {
  const res = await fetch(base + url, {
    method, headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

test.before(async () => {
  await stockroom.init();
  const app = express();
  app.use('/api', stockroom.router);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api`;
  for (const [who, mobile] of Object.entries(MOBILE)) {
    const r = await call(null, 'POST', '/auth/login', { mobile, pin: '1234' });
    assert.equal(r.status, 200, `login ${who}`);
    tokens[who] = r.data.accessToken || r.data.token || r.data.access;
  }
});
test.after(async () => { server?.close(); await sequelize.close(); });

const today = () => require('../src/modules/stockroom/services/dates').todayStr();
const pid = (n) => `9${String(n).padStart(9, '0')}`;
let seq = 100;

// ── 1. Quick registration ───────────────────────────────────────────────
test('registration needs only name, age and phone; reception auto-queues and gets a permanent ID', async () => {
  let r = await call('reception', 'POST', '/patients', { name: 'Asha', phone: pid(seq) });
  assert.equal(r.status, 400, 'age required');
  r = await call('reception', 'POST', '/patients', { name: 'Asha', age: 30, phone: '12345' });
  assert.equal(r.status, 400, '10-digit phone required');
  r = await call('reception', 'POST', '/patients', { name: 'Asha Kumari', age: 30, phone: pid(seq++) });
  assert.equal(r.status, 201);
  assert.match(r.data.uid, /^NG-PAT01-\d{4}-\d{4}-\d$/);
  assert.equal(patientId.check(r.data.uid).ok, true);
  assert.ok(r.data.token && r.data.token.status === 'waiting', 'added to today\'s queue');
  r = await call('reception', 'PUT', `/patients/${r.data.id}`, { uid: 'NG-PAT01-0000-0000-0', code: 'X', name: 'Asha K.' });
  assert.equal(r.status, 200);
  assert.match(r.data.uid, /^NG-PAT01-/, 'ID never changes on edit');
  assert.notEqual(r.data.uid, 'NG-PAT01-0000-0000-0');
});

// ── 6. Patient ID ────────────────────────────────────────────────────────
test('IDs are unique under concurrent registrations', async () => {
  const many = await Promise.all(Array.from({ length: 12 }, (_, i) => call('reception', 'POST', '/patients', { name: `Same Name ${i}x`, age: 40, phone: pid(500 + i), queue: false })));
  for (const r of many) assert.equal(r.status, 201, JSON.stringify(r.data));
  const ids = many.map((r) => r.data.uid);
  assert.equal(new Set(ids).size, ids.length);
  const [[dup]] = await sequelize.query(`SELECT count(*)::int AS n FROM "${SCHEMA}"."Patients" GROUP BY uid HAVING count(*) > 1 LIMIT 1`).catch(() => [[]]);
  assert.equal(dup, undefined);
  await assert.rejects(sequelize.query(`UPDATE "${SCHEMA}"."Patients" SET uid = :u WHERE uid = :v`, { replacements: { u: ids[0], v: ids[1] } }), 'unique index');
});

test('search by ID / phone / name; mistyped ID rejected by check digit; results show age and last 4', async () => {
  const r = await call('reception', 'POST', '/patients', { name: 'Ravi Verma', age: 33, phone: pid(seq++), queue: false });
  const uid = r.data.uid;
  let s = await call('reception', 'GET', `/patients?q=${uid}`);
  assert.equal(s.status, 200); assert.equal(s.data.length, 1); assert.equal(s.data[0].uid, uid);
  const bad = uid.slice(0, -1) + ((Number(uid.slice(-1)) + 1) % 10);
  s = await call('reception', 'GET', `/patients?q=${bad}`);
  assert.equal(s.status, 400);
  s = await call('reception', 'GET', `/patients?q=${r.data.phone}`);
  assert.equal(s.data[0].id, r.data.id);
  s = await call('reception', 'GET', '/patients?q=Ravi');
  const hit = s.data.find((p) => p.id === r.data.id);
  assert.equal(hit.age, 33); assert.equal(hit.phoneLast4, r.data.phone.slice(-4));
  s = await call('reception', 'GET', '/patients?q=PT-1042');
  assert.equal(s.data.length, 1, 'legacy code still searchable');
});

test('duplicate warning, then merge by doctor/manager only (older ID kept, audited)', async () => {
  const phone = pid(seq++);
  const a = await call('reception', 'POST', '/patients', { name: 'Sanjay Gupta', age: 45, phone, queue: false });
  let b = await call('reception', 'POST', '/patients', { name: 'Sanjay Gupt', age: 45, phone, queue: false });
  assert.equal(b.status, 409); assert.equal(b.data.duplicates[0].id, a.data.id);
  b = await call('reception', 'POST', '/patients', { name: 'Sanjay Gupt', age: 45, phone, queue: false, confirmDuplicate: true });
  assert.equal(b.status, 201);
  const other = await call('reception', 'POST', '/patients', { name: 'Meera', age: 45, phone, queue: false });
  assert.equal(other.status, 201, 'same phone but different name is a family member, not a duplicate');

  const d = await call('doctor', 'GET', `/patients/${b.data.id}`);
  assert.ok(d.data.possibleDuplicates.some((x) => x.id === a.data.id));
  for (const who of ['reception', 'staff']) assert.equal((await call(who, 'POST', `/patients/${b.data.id}/merge`, { otherId: a.data.id })).status, 403, who);
  const m = await call('manager', 'POST', `/patients/${b.data.id}/merge`, { otherId: a.data.id });
  assert.equal(m.status, 200); assert.equal(m.data.id, a.data.id); assert.equal(m.data.uid, a.data.uid);
  const s = await call('reception', 'GET', `/patients?q=${b.data.uid}`);
  assert.equal(s.data.length, 0, 'merged ID no longer listed');
  const [logs] = await sequelize.query(`SELECT * FROM "${SCHEMA}"."AuditLogs" WHERE action = 'patient.merge' AND "entityId" = :id`, { replacements: { id: a.data.id } });
  assert.equal(logs.length, 1);
});

// ── 2/3. Treatment plan pricing & dues ──────────────────────────────────
let htPlan, nsPlan, htPatient;
test('only a doctor writes the treatment plan; hair transplant is always a package', async () => {
  const p = await call('reception', 'POST', '/patients', { name: 'HT Patient', age: 38, phone: pid(seq++) });
  htPatient = p.data;
  const body = { patientId: p.data.id, type: 'surgical', pricing: 'package', packageAmount: 80000, dueDate: today(), items: [{ kind: 'procedure', name: 'FUE 2500 grafts', price: 0 }] };
  for (const who of ['reception', 'manager', 'staff']) assert.equal((await call(who, 'POST', '/plans', body)).status, 403, who);
  assert.equal((await call('doctor', 'POST', '/plans', { ...body, pricing: 'non_package' })).status, 400);
  let r = await call('doctor', 'POST', '/plans', { ...body, packageAmount: undefined });
  assert.equal(r.status, 201);
  assert.equal((await call('doctor', 'POST', `/plans/${r.data.id}/submit`)).status, 400, 'package needs an amount');
  r = await call('doctor', 'PUT', `/plans/${r.data.id}`, { packageAmount: 80000, dueDate: today() });
  r = await call('doctor', 'POST', `/plans/${r.data.id}/submit`);
  assert.equal(r.status, 200);
  assert.equal(r.data.totals.due, 80000); assert.equal(r.data.totals.remindOn, today());
  htPlan = r.data;

  r = await call('doctor', 'POST', '/plans', { patientId: p.data.id, type: 'non_surgical', pricing: 'non_package', dueDate: today(), items: [{ kind: 'procedure', name: 'PRP', price: 3000 }, { kind: 'medicine', name: 'Minoxidil 5% solution', qty: 2, price: 1300 }] });
  r = await call('doctor', 'POST', `/plans/${r.data.id}/submit`);
  assert.equal(r.data.totals.due, 0, 'non-package never has a due');
  assert.equal(r.data.totals.dueDate, null);
  nsPlan = r.data;
});

test('only a doctor can create or edit a due (API)', async () => {
  for (const who of ['reception', 'manager', 'staff']) {
    assert.equal((await call(who, 'PATCH', `/plans/${htPlan.id}/billing`, { waived: 1000 })).status, 403, who);
    assert.equal((await call(who, 'PUT', `/plans/${htPlan.id}`, { packageAmount: 1 })).status, 403, who);
  }
  const r = await call('doctor', 'PATCH', `/plans/${htPlan.id}/billing`, { packageAmount: 75000 });
  assert.equal(r.status, 200); assert.equal(r.data.totals.due, 75000);
  const [logs] = await sequelize.query(`SELECT * FROM "${SCHEMA}"."AuditLogs" WHERE action = 'plan.billing' AND "entityId" = :id`, { replacements: { id: htPlan.id } });
  assert.equal(logs.length, 1);
});

test('only a doctor can create or edit a due (database triggers)', async () => {
  const T = `"${SCHEMA}"."TreatmentPlans"`;
  const asRole = (role, sql) => sequelize.transaction(async (t) => {
    await sequelize.query("SELECT set_config('stockroom.role', :role, true)", { replacements: { role }, transaction: t });
    await sequelize.query(sql, { transaction: t });
  });
  for (const role of ['none', 'receptionist', 'manager', 'employee']) {
    await assert.rejects(asRole(role, `UPDATE ${T} SET "packageAmount" = 1 WHERE id = ${htPlan.id}`), /Only a doctor/, role);
    await assert.rejects(asRole(role, `UPDATE ${T} SET waived = 1 WHERE id = ${htPlan.id}`), /Only a doctor/, role);
    await assert.rejects(asRole(role, `UPDATE ${T} SET "dueDate" = '2030-01-01' WHERE id = ${htPlan.id}`), /Only a doctor/, role);
    await assert.rejects(asRole(role, `UPDATE "${SCHEMA}"."PlanItems" SET price = 1 WHERE "TreatmentPlanId" = ${nsPlan.id}`), /Only a doctor/, role);
  }
  await assert.rejects(sequelize.query(`UPDATE ${T} SET "packageAmount" = 1 WHERE id = ${htPlan.id}`), /Only a doctor/, 'no role set at all');
  await asRole('receptionist', `UPDATE ${T} SET "remindOn" = '${today()}' WHERE id = ${htPlan.id}`); // snoozing is allowed
  await asRole('doctor', `UPDATE ${T} SET waived = 0 WHERE id = ${htPlan.id}`);
  await assert.rejects(asRole('doctor', `DELETE FROM "${SCHEMA}"."Payments"`), /cannot be deleted/);
});

test('reception records payments: package up to the due, non-package paid in full', async () => {
  let r = await call('reception', 'POST', `/plans/${htPlan.id}/payments`, { amount: 999999 });
  assert.equal(r.status, 400);
  r = await call('reception', 'POST', `/plans/${htPlan.id}/payments`, { amount: 25000, mode: 'upi' });
  assert.equal(r.status, 201); assert.equal(r.data.totals.due, 50000);
  r = await call('reception', 'POST', `/plans/${nsPlan.id}/payments`, { amount: 4300 });
  assert.equal(r.status, 201); assert.equal(r.data.totals.balance, 0); assert.equal(r.data.totals.due, 0);
  assert.equal((await call('staff', 'POST', `/plans/${nsPlan.id}/payments`, { amount: 1 })).status, 403);
});

// ── 5. Privacy & reminders ──────────────────────────────────────────────
test('hair transplant amounts visible only to doctor and super admin', async () => {
  for (const who of ['doctor', 'admin']) {
    const r = await call(who, 'GET', `/plans/${htPlan.id}`);
    assert.equal(r.data.amountsHidden, false, who); assert.equal(Number(r.data.packageAmount), 75000);
  }
  for (const who of ['reception', 'manager']) {
    const r = await call(who, 'GET', `/plans/${htPlan.id}`);
    assert.equal(r.data.amountsHidden, true, who);
    assert.equal(r.data.packageAmount, undefined); assert.equal(r.data.payments, undefined);
    assert.ok(r.data.items.every((i) => i.price === undefined));
    assert.deepEqual(Object.keys(r.data.totals).sort(), ['due', 'dueDate', 'pricing', 'remindOn']);
    assert.equal(r.data.totals.due, 50000);
    const p = await call(who, 'GET', `/patients/${htPatient.id}`);
    assert.ok(p.data.plans.filter((x) => x.type === 'surgical').every((x) => x.amountsHidden && x.packageAmount === undefined));
    const d = await call(who, 'GET', '/dashboard/dues');
    const row = d.data.find((x) => x.planId === htPlan.id);
    assert.equal(row.payable, undefined); assert.equal(row.due, 50000);
  }
  const ns = await call('reception', 'GET', `/plans/${nsPlan.id}`);
  assert.equal(ns.data.amountsHidden, false, 'non-surgical amounts are fine for reception');
});

test('due calls today, call notes (snooze), and doctors see the notes', async () => {
  let r = await call('reception', 'GET', '/reminders');
  assert.ok(r.data.reminders.some((x) => x.planId === htPlan.id && x.patient.uid === htPatient.uid && x.due === 50000));
  assert.ok(!r.data.reminders.some((x) => x.planId === nsPlan.id), 'non-package never reminded');
  assert.equal((await call('staff', 'GET', '/reminders')).status, 403);
  const tomorrow = require('../src/modules/stockroom/services/dates').addDays(today(), 1);
  assert.equal((await call('reception', 'POST', `/patients/${htPatient.id}/call-notes`, { note: 'x', planId: htPlan.id, nextCallOn: '2000-01-01' })).status, 400);
  r = await call('reception', 'POST', `/patients/${htPatient.id}/call-notes`, { note: 'Will pay next week', planId: htPlan.id, nextCallOn: tomorrow });
  assert.equal(r.status, 201);
  r = await call('reception', 'GET', '/reminders');
  assert.ok(!r.data.reminders.some((x) => x.planId === htPlan.id), 'snoozed to tomorrow');
  r = await call('reception', 'GET', `/reminders?date=${tomorrow}`);
  assert.ok(r.data.reminders.some((x) => x.planId === htPlan.id));
  const d = await call('doctor', 'GET', `/patients/${htPatient.id}`);
  assert.equal(d.data.callNotes[0].note, 'Will pay next week');
  assert.equal((await call('staff', 'POST', `/patients/${htPatient.id}/call-notes`, { note: 'x' })).status, 403);
});

// ── 4. Dispensing ───────────────────────────────────────────────────────
test('reception dispenses prescribed medicines; stock drops only when marked given', async () => {
  const med = await Medicine.findOne({ where: { name: 'Minoxidil 5% solution' } });
  const stock = async () => Batch.sum('qty', { where: { MedicineId: med.id } });
  const before = await stock();
  let r = await call('reception', 'GET', '/tasks');
  assert.equal(r.status, 200);
  assert.ok(r.data.length && r.data.every((t) => t.kind === 'medicine' && t.price === undefined));
  const task = r.data.find((t) => t.TreatmentPlanId === nsPlan.id);
  assert.equal(await stock(), before, 'nothing deducted before it is given');
  const proc = (await call('admin', 'GET', '/tasks')).data.find((t) => t.TreatmentPlanId === nsPlan.id && t.kind === 'procedure');
  assert.equal((await call('reception', 'POST', `/tasks/${proc.id}/complete`)).status, 403, 'reception only dispenses medicines');
  r = await call('reception', 'POST', `/tasks/${task.id}/complete`, { medicineId: med.id, qty: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await stock(), before - 2);
});

test('roles outside the clinic are blocked', async () => {
  assert.equal((await call('staff', 'GET', '/queue')).status, 403);
  assert.equal((await call('staff', 'GET', '/plans')).status, 403);
  assert.equal((await call('reception', 'POST', '/queue/call-next')).status, 403);
  assert.equal((await call(null, 'GET', '/patients')).status, 401);
});
