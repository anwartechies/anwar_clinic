// Clinic insights (IST) for today, week, month, quarter, half-year, year or a custom from–to.
// Doctor and super admin see everything; reception sees the same figures without surgical money.
const { Op } = require('sequelize');
const {
  Patient, QueueToken, TreatmentPlan, PlanItem, PlanItemLog, Payment, Visit, PickItem, Medicine, FollowUp, FollowUpLog,
} = require('../models');
const { dayRange, todayStr, addDays } = require('./dates');
const money = require('./money');

const num = (v) => Math.round(Number(v || 0) * 100) / 100;

const RANGES = ['today', 'week', 'month', 'quarter', 'half', 'year', 'custom'];
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
function period(range, q = {}) {
  const today = todayStr();
  const y = today.slice(0, 4), m = Number(today.slice(5, 7));
  const monthStart = (mm) => `${y}-${String(mm).padStart(2, '0')}-01`;
  let from = today, to = today;
  if (range === 'week') {
    const dow = new Date(today + 'T00:00:00Z').getUTCDay(); // 0 = Sunday
    from = addDays(today, -((dow + 6) % 7));                // Monday
  } else if (range === 'month') from = monthStart(m);
  else if (range === 'quarter') from = monthStart(Math.floor((m - 1) / 3) * 3 + 1);
  else if (range === 'half') from = monthStart(m <= 6 ? 1 : 7);
  else if (range === 'year') from = `${y}-01-01`;
  else if (range === 'custom' && isDate(q.from)) { from = q.from; to = isDate(q.to) && q.to >= q.from ? q.to : today; }
  const name = RANGES.includes(range) && (range !== 'custom' || isDate(q.from)) ? range : 'today';
  return { range: name, from, to, start: dayRange(from).start, end: dayRange(to).end };
}
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5) + 1;

// Only packages carry a due (non-package patients pay in full per visit).
async function outstanding() {
  const plans = await TreatmentPlan.findAll({
    where: { status: { [Op.in]: ['submitted', 'completed'] }, pricing: 'package' },
    include: [{ model: PlanItem, as: 'items', attributes: ['price'] }, { model: Payment, as: 'payments', attributes: ['amount'] }, { model: Patient, attributes: ['id', 'uid', 'code', 'name', 'phone', 'age'] }],
  });
  return plans.map((p) => ({ plan: p, ...money.totals(p) })).filter((r) => r.due > 0);
}

async function summary(rangeName, user = { role: 'super_admin' }, q = {}) {
  const p = period(rangeName, q);
  const seesSurgical = money.AMOUNT_VIEWERS.includes(user.role);
  const inRange = { [Op.gte]: p.start, [Op.lt]: p.end };
  const today = todayStr();

  const [registered, tokens, plans, logs, payments, visits, dues, fuDue, fuLogs] = await Promise.all([
    Patient.count({ where: { createdAt: inRange } }),
    QueueToken.findAll({ where: { date: { [Op.between]: [p.from, p.to] } }, attributes: ['date', 'status', 'priority'] }),
    TreatmentPlan.findAll({
      where: { submittedAt: inRange, status: { [Op.ne]: 'cancelled' } },
      include: [{ model: PlanItem, as: 'items', attributes: ['price'] }, { model: Payment, as: 'payments', attributes: ['amount'] }],
    }),
    PlanItemLog.findAll({ where: { createdAt: inRange }, include: [{ model: PlanItem, attributes: ['kind', 'name'] }] }),
    Payment.findAll({ where: { createdAt: inRange }, attributes: ['amount', 'mode', 'createdAt', 'PatientId'], include: [{ model: TreatmentPlan, attributes: ['type'] }, { model: Patient, attributes: ['id', 'uid', 'code', 'name'] }] }),
    Visit.findAll({ where: { createdAt: inRange }, attributes: ['id', 'createdAt'], include: [{ model: PickItem, as: 'items', attributes: ['qty', 'unitPrice', 'MedicineId'], include: [{ model: Medicine, attributes: ['name'] }] }] }),
    seesSurgical ? outstanding() : [],
    FollowUp.findAll({ where: { dueOn: { [Op.between]: [p.from, p.to] } }, attributes: ['status', 'outcome'] }),
    FollowUpLog.findAll({ where: { createdAt: inRange }, attributes: ['outcome', 'channel'] }),
  ]);
  // Reception never sees surgical money in totals.
  const pays = seesSurgical ? payments : payments.filter((x) => x.TreatmentPlan?.type !== 'surgical');

  // Procedures done (sessions), grouped by name: PRP, GFC, Exosomes, surgery…
  const proc = new Map();
  for (const l of logs) {
    if (!l.PlanItem || l.PlanItem.kind === 'medicine') continue;
    proc.set(l.PlanItem.name, (proc.get(l.PlanItem.name) || 0) + l.qty);
  }
  // Medicines dispensed (all pickups, including those from treatment plans).
  const meds = new Map();
  let medItems = 0, medValue = 0;
  for (const v of visits) for (const it of v.items) {
    const val = it.qty * Number(it.unitPrice || 0);
    medItems += it.qty; medValue += val;
    const m = meds.get(it.MedicineId) || { name: it.Medicine?.name, qty: 0, value: 0 };
    m.qty += it.qty; m.value = num(m.value + val);
    meds.set(it.MedicineId, m);
  }
  const byMode = {};
  for (const pay of pays) byMode[pay.mode] = num((byMode[pay.mode] || 0) + Number(pay.amount));

  // Series: by day up to ~2 months, by month beyond that.
  const daily = [];
  const monthly = days(p.from, p.to) > 62;
  const istDate = (x) => new Date(new Date(x).getTime() + 330 * 60000).toISOString().slice(0, 10);
  if (p.from !== p.to) {
    const buckets = new Map();
    for (let d = p.from; d <= p.to; d = addDays(d, 1)) {
      const k = monthly ? d.slice(0, 7) : d;
      if (!buckets.has(k)) buckets.set(k, { date: monthly ? k + '-01' : d, label: k, patients: 0, collected: 0, newPatients: 0 });
    }
    for (const t of tokens) if (t.status !== 'cancelled') { const b = buckets.get(monthly ? t.date.slice(0, 7) : t.date); if (b) b.patients++; }
    for (const x of pays) { const d = istDate(x.createdAt); const b = buckets.get(monthly ? d.slice(0, 7) : d); if (b) b.collected = num(b.collected + Number(x.amount)); }
    daily.push(...buckets.values());
  }
  // Patient-wise: who paid most in the period (from the payments the viewer may see).
  const byPatient = new Map();
  for (const x of pays) {
    if (!x.Patient) continue;
    const r = byPatient.get(x.PatientId) || { patient: x.Patient, paid: 0, payments: 0 };
    r.paid = num(r.paid + Number(x.amount)); r.payments++;
    byPatient.set(x.PatientId, r);
  }
  const outc = {};
  for (const l of fuLogs) outc[l.outcome] = (outc[l.outcome] || 0) + 1;

  // Hair-transplant package amounts stay out of "billed" for anyone who may not see them.
  const billed = plans.filter((pl) => money.canSeeAmounts(user, pl)).reduce((s, pl) => s + money.totals(pl).payable, 0);
  const discount = plans.filter((pl) => money.canSeeAmounts(user, pl)).reduce((s, pl) => s + Number(pl.discount || 0), 0);
  const active = tokens.filter((t) => t.status !== 'cancelled');
  return {
    range: p.range, from: p.from, to: p.to, monthly,
    patients: {
      registered,
      visits: active.length,
      seen: active.filter((t) => t.status === 'done').length,
      vip: active.filter((t) => t.priority === 'vip').length,
      noShow: active.filter((t) => t.status === 'no_show').length,
      waitingNow: tokens.filter((t) => t.date === today && t.status === 'waiting').length,
      withDoctorNow: tokens.filter((t) => t.date === today && t.status === 'with_doctor').length,
    },
    plans: {
      total: plans.length,
      surgical: plans.filter((x) => x.type === 'surgical').length,
      nonSurgical: plans.filter((x) => x.type === 'non_surgical').length,
    },
    procedures: [...proc.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    medicines: {
      items: medItems, value: num(medValue),
      top: [...meds.values()].sort((a, b) => b.qty - a.qty).slice(0, 5),
    },
    money: {
      billed: num(billed),
      discount: num(discount),
      collected: num(pays.reduce((s, x) => s + Number(x.amount), 0)),
      surgicalCollected: seesSurgical ? num(payments.filter((x) => x.TreatmentPlan?.type === 'surgical').reduce((s, x) => s + Number(x.amount), 0)) : undefined,
      byMode,
      dueTotal: num(dues.reduce((s, d) => s + d.due, 0)),
      duePatients: new Set(dues.map((d) => d.plan.PatientId)).size,
    },
    followUps: {
      due: fuDue.length,
      confirmed: fuDue.filter((f) => f.status === 'confirmed' || f.outcome === 'confirmed').length,
      visited: fuDue.filter((f) => f.outcome === 'visited').length,
      open: fuDue.filter((f) => f.status === 'open').length,
      calls: fuLogs.filter((l) => l.channel === 'call').length,
      whatsapp: fuLogs.filter((l) => l.channel === 'whatsapp').length,
      outcomes: outc,
    },
    topPatients: [...byPatient.values()].sort((a, b) => b.paid - a.paid).slice(0, 10),
    daily,
  };
}

async function dues(user = { role: 'super_admin' }) {
  const rows = await outstanding();
  return rows
    .map(({ plan, payable, paid, waived, due, dueDate, remindOn }) => ({
      planId: plan.id, type: plan.type, status: plan.status, submittedAt: plan.submittedAt,
      patient: plan.Patient, due, dueDate, remindOn,
      ...(money.canSeeAmounts(user, plan) ? { payable, paid, waived } : { amountsHidden: true }),
    }))
    .sort((a, b) => b.due - a.due);
}

module.exports = { summary, dues, period };
