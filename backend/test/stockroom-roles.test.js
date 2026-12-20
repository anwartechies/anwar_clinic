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

test('duplicate warning, then merge by doctor only (older ID kept, audited)', async () => {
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
  for (const who of ['reception', 'staff', 'manager']) assert.equal((await call(who, 'POST', `/patients/${b.data.id}/merge`, { otherId: a.data.id })).status, 403, who);
  const m = await call('doctor', 'POST', `/patients/${b.data.id}/merge`, { otherId: a.data.id });
  assert.equal(m.status, 200); assert.equal(m.data.id, a.data.id); assert.equal(m.data.uid, a.data.uid);
  const s = await call('reception', 'GET', `/patients?q=${b.data.uid}`);
  assert.equal(s.data.length, 0, 'merged ID no longer listed');
  const [logs] = await sequelize.query(`SELECT * FROM "${SCHEMA}"."AuditLogs" WHERE action = 'patient.merge' AND "entityId" = :id`, { replacements: { id: a.data.id } });
  assert.equal(logs.length, 1);
});

// ── Plans: surgical = doctor only; non-surgical = reception enters from the paper pad ────
const addDays = (n) => require('../src/modules/stockroom/services/dates').addDays(today(), n);
let htPlan, nsPlan, htPatient;
test('surgical plan: doctor only, final price minus discount, may carry a due', async () => {
  const p = await call('reception', 'POST', '/patients', { name: 'HT Patient', age: 38, phone: pid(seq++) });
  htPatient = p.data;
  const body = { patientId: p.data.id, type: 'surgical', details: { technique: 'FUE', grafts: '2500' }, notes: 'Private note', packageAmount: 80000, discount: 5000, dueDate: today(), followUpOn: addDays(2),
    items: [{ kind: 'procedure', name: 'FUE 2500 grafts' }, { kind: 'medicine', name: 'Antibiotic (post-op)', qty: 1 }] };
  for (const who of ['reception', 'manager', 'staff']) assert.equal((await call(who, 'POST', '/plans', body)).status, 403, who);
  let r = await call('doctor', 'POST', '/plans', { ...body, packageAmount: undefined });
  assert.equal(r.status, 201);
  assert.equal(r.data.pricing, 'package');
  assert.equal((await call('doctor', 'POST', `/plans/${r.data.id}/submit`)).status, 400, 'package needs an amount');
  await call('doctor', 'PUT', `/plans/${r.data.id}`, { packageAmount: 80000 });
  r = await call('doctor', 'POST', `/plans/${r.data.id}/submit`);
  assert.equal(r.status, 200);
  assert.equal(r.data.totals.payable, 75000); assert.equal(r.data.totals.due, 75000);
  htPlan = r.data;
  for (const who of ['reception', 'manager', 'staff']) {
    assert.equal((await call(who, 'PUT', `/plans/${htPlan.id}`, { packageAmount: 1 })).status, 403, who);
    assert.equal((await call(who, 'PATCH', `/plans/${htPlan.id}/billing`, { waived: 1000 })).status, 403, who);
  }
  const b = await call('doctor', 'PATCH', `/plans/${htPlan.id}/billing`, { packageAmount: 85000 });
  assert.equal(b.data.totals.due, 80000);
  const [logs] = await sequelize.query(`SELECT * FROM "${SCHEMA}"."AuditLogs" WHERE action = 'plan.billing' AND "entityId" = :id`, { replacements: { id: htPlan.id } });
  assert.equal(logs.length, 1);
});

test('reception enters the non-surgical plan: items, prices, outside / alternative medicine, follow-up', async () => {
  const r0 = await call('reception', 'POST', '/plans', {
    patientId: htPatient.id, type: 'non_surgical', details: { diagnosis: 'Androgenetic alopecia' }, notes: 'From paper pad', discount: 300, followUpOn: addDays(3),
    items: [
      { kind: 'procedure', name: 'PRP', sessions: 4, price: 3000 },
      { kind: 'medicine', name: 'Minoxidil 5% solution', qty: 2, price: 1300 },
      { kind: 'medicine', name: 'Biotin 10 mg', qty: 1, price: 999, source: 'outside' },
      { kind: 'medicine', name: 'Hair serum X', qty: 1, price: 500, altFor: 'Serum Y (out of stock)' },
      { kind: 'test', name: 'CBC', price: 400 },
    ],
  });
  assert.equal(r0.status, 201, JSON.stringify(r0.data));
  assert.equal(r0.data.pricing, 'non_package');
  const r = await call('reception', 'POST', `/plans/${r0.data.id}/submit`);
  assert.equal(r.status, 200);
  nsPlan = r.data;
  const outside = nsPlan.items.find((i) => i.name === 'Biotin 10 mg');
  assert.equal(outside.status, 'outside'); assert.equal(Number(outside.price), 0);
  assert.equal(nsPlan.items.find((i) => i.name === 'Hair serum X').altFor, 'Serum Y (out of stock)');
  assert.equal(nsPlan.totals.payable, 3000 + 1300 + 500 + 400 - 300);
  assert.equal(nsPlan.totals.due, 0, 'non-surgical never has a due');
  assert.equal((await call('reception', 'POST', '/plans', { patientId: htPatient.id, type: 'non_surgical', dueDate: today(), packageAmount: 5, items: [] })).data.dueDate ?? null, null, 'no due on non-surgical');
  assert.equal((await call('manager', 'POST', '/plans', { patientId: htPatient.id, type: 'non_surgical', items: [] })).status, 403, 'manager: stock only');
});

test('database triggers: surgical plans, dues and surgical payments are doctor-only', async () => {
  const T = `"${SCHEMA}"."TreatmentPlans"`;
  const asRole = (role, sql) => sequelize.transaction(async (t) => {
    await sequelize.query("SELECT set_config('stockroom.role', :role, true)", { replacements: { role }, transaction: t });
    await sequelize.query(sql, { transaction: t });
  });
  for (const role of ['none', 'receptionist', 'manager', 'employee']) {
    await assert.rejects(asRole(role, `UPDATE ${T} SET "packageAmount" = 1 WHERE id = ${htPlan.id}`), /Only a doctor/, role);
    await assert.rejects(asRole(role, `UPDATE ${T} SET discount = 1 WHERE id = ${htPlan.id}`), /Only a doctor/, role);
    await assert.rejects(asRole(role, `UPDATE ${T} SET "dueDate" = '2030-01-01' WHERE id = ${htPlan.id}`), /Only a doctor/, role);
    await assert.rejects(asRole(role, `UPDATE "${SCHEMA}"."PlanItems" SET price = 1 WHERE "TreatmentPlanId" = ${htPlan.id}`), /Only a doctor/, role);
    await assert.rejects(asRole(role, `INSERT INTO "${SCHEMA}"."Payments" (amount, mode, "TreatmentPlanId", "PatientId", "createdAt", "updatedAt") VALUES (1, 'cash', ${htPlan.id}, ${htPatient.id}, now(), now())`), /Only a doctor/, role);
    await assert.rejects(asRole(role, `UPDATE ${T} SET type = 'surgical' WHERE id = ${nsPlan.id}`), /Only a doctor/, role);
  }
  for (const role of ['none', 'manager', 'employee']) await assert.rejects(asRole(role, `UPDATE "${SCHEMA}"."PlanItems" SET price = 1 WHERE "TreatmentPlanId" = ${nsPlan.id}`), /Only a doctor/, role);
  await asRole('receptionist', `UPDATE "${SCHEMA}"."PlanItems" SET price = price WHERE "TreatmentPlanId" = ${nsPlan.id}`);
  await asRole('receptionist', `UPDATE ${T} SET discount = 300 WHERE id = ${nsPlan.id}`);
  await assert.rejects(asRole('receptionist', `UPDATE ${T} SET "packageAmount" = 9 WHERE id = ${nsPlan.id}`), /Only a doctor/);
  await asRole('doctor', `UPDATE ${T} SET waived = 0 WHERE id = ${htPlan.id}`);
  await assert.rejects(asRole('doctor', `DELETE FROM "${SCHEMA}"."Payments"`), /cannot be deleted/);
});

test('payments: reception collects non-surgical in full; surgical payments by the doctor only', async () => {
  assert.equal((await call('reception', 'POST', `/plans/${htPlan.id}/payments`, { amount: 100 })).status, 403);
  let r = await call('doctor', 'POST', `/plans/${htPlan.id}/payments`, { amount: 999999 });
  assert.equal(r.status, 400);
  r = await call('doctor', 'POST', `/plans/${htPlan.id}/payments`, { amount: 30000, mode: 'upi' });
  assert.equal(r.status, 201); assert.equal(r.data.totals.due, 50000);
  r = await call('reception', 'POST', `/plans/${nsPlan.id}/payments`, { amount: nsPlan.totals.payable });
  assert.equal(r.status, 201, JSON.stringify(r.data)); assert.equal(r.data.totals.balance, 0); assert.equal(r.data.totals.due, 0);
  assert.equal((await call('staff', 'POST', `/plans/${nsPlan.id}/payments`, { amount: 1 })).status, 403);
  const list = await call('reception', 'GET', '/payments');
  assert.ok(list.data.length && list.data.every((x) => x.TreatmentPlan?.type !== 'surgical'), 'reception never lists surgical payments');
  assert.ok((await call('doctor', 'GET', '/payments')).data.some((x) => x.TreatmentPlan?.type === 'surgical'));
});

test('surgical plan is private: price, discount, payments, due and details only for doctor / super admin', async () => {
  for (const who of ['doctor', 'admin']) {
    const r = await call(who, 'GET', `/plans/${htPlan.id}`);
    assert.equal(r.data.amountsHidden, false, who); assert.equal(Number(r.data.packageAmount), 85000); assert.equal(r.data.details.technique, 'FUE');
  }
  const r = await call('reception', 'GET', `/plans/${htPlan.id}`);
  assert.equal(r.data.amountsHidden, true);
  for (const k of ['packageAmount', 'discount', 'payments', 'dueDate', 'notes']) assert.equal(r.data[k], undefined, k);
  assert.deepEqual(r.data.details, {});
  assert.deepEqual(Object.keys(r.data.totals), ['pricing']);
  assert.ok(r.data.items.length && r.data.items.every((i) => i.kind === 'medicine' && i.price === undefined));
  const p = await call('reception', 'GET', `/patients/${htPatient.id}`);
  assert.ok(p.data.plans.filter((x) => x.type === 'surgical').every((x) => x.amountsHidden && x.totals.due === undefined));
  assert.equal((await call('reception', 'GET', '/dashboard/dues')).status, 403);
  assert.equal((await call('reception', 'GET', '/reminders')).status, 403);
  assert.ok((await call('doctor', 'GET', '/dashboard/dues')).data.some((x) => x.planId === htPlan.id && x.due === 50000));
  const dr = await call('reception', 'GET', '/dashboard?range=today');
  const dd = await call('doctor', 'GET', '/dashboard?range=today');
  assert.equal(dd.data.money.collected - dr.data.money.collected, 30000, 'reception totals leave out surgical money');
  assert.equal(dr.data.money.dueTotal, 0);
});

// ── Follow-ups ──────────────────────────────────────────────────────────
test('follow-ups: listed a week ahead, call outcomes, WhatsApp message, doctor sees the activity', async () => {
  let r = await call('reception', 'GET', '/followups');
  assert.equal(r.status, 200);
  const ns = r.data.find((x) => x.TreatmentPlanId === nsPlan.id);
  const ht = r.data.find((x) => x.TreatmentPlanId === htPlan.id);
  assert.ok(ns && ht, 'plan follow-ups due within 7 days are listed');
  assert.equal(ns.dueOn, addDays(3));
  assert.match(ns.whatsappUrl, /^https:\/\/wa\.me\/91\d{10}\?text=/);
  assert.ok(ns.message.includes(htPatient.uid));
  assert.equal(ht.planType, 'surgical');
  assert.ok(!JSON.stringify(ht).match(/packageAmount|85000|payments/), 'no money on a surgical follow-up');
  const far = await call('reception', 'POST', '/followups', { patientId: htPatient.id, dueOn: addDays(20), reason: 'Review' });
  assert.equal(far.status, 201);
  assert.ok(!(await call('reception', 'GET', '/followups')).data.some((x) => x.id === far.data.id), 'not listed until a week before');
  assert.equal((await call('reception', 'POST', '/followups', { patientId: htPatient.id, planId: htPlan.id, dueOn: addDays(1) })).status, 403, 'surgical follow-ups set by the doctor');

  r = await call('reception', 'POST', `/followups/${ns.id}/log`, { outcome: 'not_picked' });
  assert.equal(r.status, 201); assert.equal(r.data.status, 'open'); assert.equal(r.data.outcomeLabel, 'Call not picked');
  r = await call('reception', 'POST', `/followups/${ns.id}/log`, { outcome: 'whatsapp_sent' });
  assert.equal(r.status, 201);
  assert.equal((await call('reception', 'POST', `/followups/${ns.id}/log`, { outcome: 'confirmed' })).status, 400, 'confirmed needs a date');
  r = await call('reception', 'POST', `/followups/${ns.id}/log`, { outcome: 'confirmed', appointmentOn: addDays(4), note: 'Evening slot' });
  assert.equal(r.data.status, 'confirmed'); assert.equal(r.data.appointmentOn, addDays(4));
  assert.ok(r.data.message.includes('confirmed'));
  assert.equal(r.data.logs.length, 3);

  const a = await call('doctor', 'GET', '/followups/activity');
  assert.equal(a.status, 200);
  assert.ok(a.data.logs.some((l) => l.FollowUpId === ns.id && l.outcome === 'confirmed' && l.User.name));
  assert.ok(a.data.summary.some((x) => x.outcome === 'not_picked'));
  assert.equal((await call('reception', 'GET', '/followups/activity')).status, 403);
  for (const who of ['staff', 'manager']) assert.equal((await call(who, 'GET', '/followups')).status, 403, who);
  const pd = await call('doctor', 'GET', `/patients/${htPatient.id}`);
  assert.ok(pd.data.followUps.some((x) => x.id === ns.id));
});

// ── Dispensing ──────────────────────────────────────────────────────────
test('reception dispenses medicines; stock drops only when given; outside medicines never dispensed', async () => {
  const med = await Medicine.findOne({ where: { name: 'Minoxidil 5% solution' } });
  const stock = async () => Batch.sum('qty', { where: { MedicineId: med.id } });
  const before = await stock();
  const r = await call('reception', 'GET', '/tasks');
  assert.equal(r.status, 200);
  assert.ok(r.data.length && r.data.every((t) => t.kind === 'medicine' && t.price === undefined));
  assert.ok(!r.data.some((t) => t.name === 'Biotin 10 mg'), 'outside medicine is not a task');
  const task = r.data.find((t) => t.TreatmentPlanId === nsPlan.id && t.name === 'Minoxidil 5% solution');
  assert.equal(await stock(), before, 'nothing deducted before it is given');
  const proc = (await call('admin', 'GET', '/tasks')).data.find((t) => t.TreatmentPlanId === nsPlan.id && t.kind === 'procedure');
  assert.equal((await call('reception', 'POST', `/tasks/${proc.id}/complete`)).status, 403, 'reception only dispenses medicines');
  const staffList = await call('reception', 'GET', '/staff');
  assert.equal(staffList.status, 200, 'reception assigns sessions');
  const res = await call('reception', 'POST', `/tasks/${task.id}/complete`, { medicineId: med.id, qty: 2 });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(await stock(), before - 2);
});

test('dashboard ranges up to a year; manager is stock only; other roles blocked', async () => {
  for (const range of ['week', 'month', 'quarter', 'half', 'year']) {
    const r = await call('doctor', 'GET', `/dashboard?range=${range}`);
    assert.equal(r.status, 200, range); assert.equal(r.data.range, range);
    assert.ok(r.data.followUps && Array.isArray(r.data.topPatients) && r.data.daily.length >= 1);
  }
  assert.equal((await call('doctor', 'GET', '/dashboard?range=year')).data.monthly, true);
  const c = await call('doctor', 'GET', `/dashboard?range=custom&from=${addDays(-3)}&to=${today()}`);
  assert.equal(c.data.range, 'custom'); assert.equal(c.data.daily.length, 4);
  for (const url of ['/queue', '/plans', '/dashboard', '/patients/1/call-notes']) assert.equal((await call('manager', 'GET', url)).status, 403, `manager ${url}`);
  assert.equal((await call('manager', 'GET', '/medicines')).status, 200, 'manager still runs stock');
  assert.equal((await call('staff', 'GET', '/queue')).status, 403);
  assert.equal((await call('reception', 'POST', '/queue/call-next')).status, 403);
  assert.equal((await call(null, 'GET', '/patients')).status, 401);
});
