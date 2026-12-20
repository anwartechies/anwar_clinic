// Resets the database and loads demo data. Run: npm run seed
const bcrypt = require('bcryptjs');
const {
  sequelize, User, Category, Medicine, Batch, Patient, Visit, PickItem, StockEntry,
  QueueToken, TreatmentPlan, PlanItem, PlanItemLog, Payment, FollowUp,
} = require('../models');
const { migrate } = require('../services/migrate');
const { todayStr, addDays } = require('../services/dates');
const env = require('../config/env');

(async () => {
  // Wipes ONLY the inventory schema's tables. Refuses to run unless explicitly allowed.
  if (!env.allowSeed && env.db.host !== 'localhost' && env.db.host !== '127.0.0.1') {
    throw new Error(`Refusing to reset non-local database ${env.db.host}. Set STOCKROOM_ALLOW_SEED=1 to override.`);
  }
  await sequelize.query(`CREATE SCHEMA IF NOT EXISTS "${env.db.schema.replace(/"/g, '')}"`);
  await sequelize.sync({ force: true });
  const pin = await bcrypt.hash('1234', 10);
  const [admin, mgr, ravi, pooja, amit] = await User.bulkCreate([
    { name: 'Dr. Admin', mobile: '9000000001', role: 'super_admin', pinHash: pin },
    { name: 'Priya', mobile: '9000000002', role: 'manager', pinHash: pin },
    { name: 'Ravi K.', mobile: '9000000003', role: 'employee', pinHash: pin },
    { name: 'Pooja M.', mobile: '9000000004', role: 'employee', pinHash: pin },
    { name: 'Amit S.', mobile: '9000000005', role: 'employee', pinHash: pin },
  ]);
  const [doc] = await User.bulkCreate([
    { name: 'Dr. Mehta', mobile: '9000000006', role: 'doctor', pinHash: pin },
    { name: 'Neha (Reception)', mobile: '9000000007', role: 'receptionist', pinHash: pin },
  ]);
  const cats = {};
  for (const n of ['Injections', 'Tablets', 'Topicals', 'Surgical']) cats[n] = await Category.create({ name: n });

  const t = todayStr();
  const meds = [
    ['Ceftriaxone 1g inj', 'Injections', 'Vial', 85, 10, [['C-2391', addDays(t, 24), 46], ['C-2455', addDays(t, 600), 0]]],
    ['Lignocaine 2% 30 ml', 'Injections', 'Vial', 40, 10, [['L-882', addDays(t, 19), 12]]],
    ['Finasteride 1 mg', 'Tablets', 'Strip', 120, 10, [['F-310', addDays(t, 300), 8]]],
    ['Minoxidil 5% solution', 'Topicals', 'Bottle', 650, 5, [['MX-77', addDays(t, 400), 34]]],
    ['PRP kit', 'Surgical', 'Kit', 1800, 5, [['PRP-12', addDays(t, 200), 20]]],
    ['Pantoprazole 40 mg', 'Tablets', 'Strip', 95, 10, [['PN-501', addDays(t, 75), 52]]],
    ['Biotin 10 mg', 'Tablets', 'Strip', 150, 5, [['BT-117', addDays(t, 29), 6]]],
    ['Amoxicillin 500 mg', 'Tablets', 'Strip', 70, 10, [['AX-09', addDays(t, -3), 4], ['AX-14', addDays(t, 180), 30]]],
  ];
  const byName = {};
  for (const [name, cat, unit, price, alertBelow, batches] of meds) {
    const m = await Medicine.create({ name, CategoryId: cats[cat].id, unit, price, alertBelow });
    byName[name] = m;
    for (const [batchNo, expiry, qty] of batches) {
      const b = await Batch.create({ MedicineId: m.id, batchNo, expiry, qty: qty || 50 });
      await StockEntry.create({ type: 'add', qty: qty || 50, BatchId: b.id, UserId: mgr.id, createdAt: new Date(Date.now() - 20 * 864e5) });
    }
  }
  const pts = await Patient.bulkCreate([
    { code: 'PT-0987', name: 'Sunil P.', phone: '9811111111', age: 41, gender: 'male', address: 'Boring Road, Patna', concern: 'Receding hairline for 3 years' },
    { code: 'PT-1042', name: 'Rahul S.', phone: '9822222222', age: 29, gender: 'male', address: 'Kankarbagh, Patna', conditions: 'None', concern: 'Thinning on crown' },
    { code: 'PT-1050', name: 'Meena R.', phone: '9833333333', age: 35, gender: 'female', address: 'Rajendra Nagar, Patna', conditions: 'Thyroid (on medication)', concern: 'Diffuse hair fall after pregnancy' },
    { code: 'PT-1051', name: 'Vikram Singh', phone: '9844444444', age: 52, gender: 'male', address: 'Bailey Road, Patna', conditions: 'Diabetes', concern: 'Baldness on top', referredBy: 'MLA office' },
  ]);

  async function pick(user, patient, medName, qty) {
    const m = byName[medName];
    const b = await Batch.findOne({ where: { MedicineId: m.id }, order: [['expiry', 'ASC']] });
    const usable = b.expiry < t ? await Batch.findOne({ where: { MedicineId: m.id, batchNo: 'AX-14' } }) : b;
    usable.qty -= qty; await usable.save();
    const v = await Visit.create({ UserId: user.id, PatientId: patient.id });
    await PickItem.create({ VisitId: v.id, BatchId: usable.id, MedicineId: m.id, qty, unitPrice: m.price });
  }
  await pick(ravi, pts[0], 'Minoxidil 5% solution', 1);
  await pick(ravi, pts[1], 'Lignocaine 2% 30 ml', 3);
  await pick(pooja, pts[2], 'Pantoprazole 40 mg', 2);
  await pick(amit, pts[1], 'Ceftriaxone 1g inj', 2);

  // Today's OPD: one non-surgical plan already submitted and part-paid (follow-up in 5 days), three patients waiting (one VIP).
  const tok = (n, p, extra = {}) => QueueToken.create({ date: t, tokenNo: n, PatientId: p.id, CreatedById: mgr.id, ...extra });
  const t1 = await tok(1, pts[1], { status: 'done', calledAt: new Date(), doneAt: new Date() });
  await tok(2, pts[0]);
  await tok(3, pts[2]);
  await tok(4, pts[3], { priority: 'vip', note: 'Sent by MLA office' });
  const plan = await TreatmentPlan.create({
    type: 'non_surgical', pricing: 'non_package', followUpOn: addDays(todayStr(), 5),
    status: 'submitted', submittedAt: new Date(), PatientId: pts[1].id, QueueTokenId: t1.id, DoctorId: doc.id,
    details: { grade: 'Norwood III vertex', diagnosis: 'Androgenetic alopecia', followUps: ['1 month', '3 months'] },
  });
  const prp = await PlanItem.create({ TreatmentPlanId: plan.id, kind: 'procedure', name: 'PRP', sessions: 6, gapDays: 30, price: 18000, sort: 0, AssigneeId: ravi.id, status: 'assigned', done: 1 });
  await PlanItemLog.create({ PlanItemId: prp.id, UserId: ravi.id, qty: 1 });
  await PlanItem.create({ TreatmentPlanId: plan.id, kind: 'medicine', name: 'Minoxidil 5% solution', MedicineId: byName['Minoxidil 5% solution'].id, qty: 1, dose: '1 ml on scalp', frequency: 'Twice daily', duration: '6 months', price: 650, sort: 1 });
  await PlanItem.create({ TreatmentPlanId: plan.id, kind: 'medicine', name: 'Finasteride 1 mg', MedicineId: byName['Finasteride 1 mg'].id, qty: 3, dose: '1 tablet', frequency: 'Once daily', duration: '3 months', price: 360, sort: 2 });
  await Payment.create({ TreatmentPlanId: plan.id, PatientId: pts[1].id, UserId: mgr.id, amount: 5000, mode: 'upi' });
  await FollowUp.create({ dueOn: addDays(todayStr(), 5), reason: 'Treatment follow-up', PatientId: pts[1].id, TreatmentPlanId: plan.id, CreatedById: doc.id });

  // Last: gives the demo patients their permanent IDs and installs the database guards.
  await migrate();

  console.log('Seeded. Log in with PIN 1234:');
  console.log('  Super Admin 9000000001 · Manager 9000000002 · Employees 9000000003/4/5 · Doctor 9000000006 · Reception 9000000007');
  await sequelize.close();
})().catch((e) => { console.error(e); process.exit(1); });
