// Clinic insights for Today / This week / This month (IST). Shared by doctor, reception, manager, admin.
const { Op } = require('sequelize');
const {
  Patient, QueueToken, TreatmentPlan, PlanItem, PlanItemLog, Payment, Visit, PickItem, Medicine,
} = require('../models');
const { dayRange, todayStr, addDays } = require('./dates');
const money = require('./money');

const num = (v) => Math.round(Number(v || 0) * 100) / 100;

function period(range) {
  const today = todayStr();
  let from = today;
  if (range === 'week') {
    const dow = new Date(today + 'T00:00:00Z').getUTCDay(); // 0 = Sunday
    from = addDays(today, -((dow + 6) % 7));                // Monday
  } else if (range === 'month') {
    from = today.slice(0, 8) + '01';
  }
  return { range: ['week', 'month'].includes(range) ? range : 'today', from, to: today, start: dayRange(from).start, end: dayRange(today).end };
}

// Only packages carry a due (non-package patients pay in full per visit).
async function outstanding() {
  const plans = await TreatmentPlan.findAll({
    where: { status: { [Op.in]: ['submitted', 'completed'] }, pricing: 'package' },
    include: [{ model: PlanItem, as: 'items', attributes: ['price'] }, { model: Payment, as: 'payments', attributes: ['amount'] }, { model: Patient, attributes: ['id', 'uid', 'code', 'name', 'phone', 'age'] }],
  });
  return plans.map((p) => ({ plan: p, ...money.totals(p) })).filter((r) => r.due > 0);
}

async function summary(rangeName, user = { role: 'super_admin' }) {
  const p = period(rangeName);
  const inRange = { [Op.gte]: p.start, [Op.lt]: p.end };
  const today = todayStr();

  const [registered, tokens, plans, logs, payments, visits, dues] = await Promise.all([
    Patient.count({ where: { createdAt: inRange } }),
    QueueToken.findAll({ where: { date: { [Op.between]: [p.from, p.to] } }, attributes: ['date', 'status', 'priority'] }),
    TreatmentPlan.findAll({
      where: { submittedAt: inRange, status: { [Op.ne]: 'cancelled' } },
      include: [{ model: PlanItem, as: 'items', attributes: ['price'] }, { model: Payment, as: 'payments', attributes: ['amount'] }],
    }),
    PlanItemLog.findAll({ where: { createdAt: inRange }, include: [{ model: PlanItem, attributes: ['kind', 'name'] }] }),
    Payment.findAll({ where: { createdAt: inRange }, attributes: ['amount', 'mode', 'createdAt'] }),
    Visit.findAll({ where: { createdAt: inRange }, attributes: ['id', 'createdAt'], include: [{ model: PickItem, as: 'items', attributes: ['qty', 'unitPrice', 'MedicineId'], include: [{ model: Medicine, attributes: ['name'] }] }] }),
    outstanding(),
  ]);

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
  for (const pay of payments) byMode[pay.mode] = num((byMode[pay.mode] || 0) + Number(pay.amount));

  // Day-by-day series for week / month charts.
  const daily = [];
  if (p.range !== 'today') {
    for (let d = p.from; d <= p.to; d = addDays(d, 1)) {
      const { start, end } = dayRange(d);
      const inDay = (x) => new Date(x) >= start && new Date(x) < end;
      daily.push({
        date: d,
        patients: tokens.filter((t) => t.date === d && t.status !== 'cancelled').length,
        collected: num(payments.filter((x) => inDay(x.createdAt)).reduce((s, x) => s + Number(x.amount), 0)),
      });
    }
  }

  // Hair-transplant package amounts stay out of "billed" for anyone who may not see them.
  const billed = plans.filter((pl) => money.canSeeAmounts(user, pl)).reduce((s, pl) => s + money.totals(pl).payable, 0);
  const active = tokens.filter((t) => t.status !== 'cancelled');
  return {
    range: p.range, from: p.from, to: p.to,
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
      collected: num(payments.reduce((s, x) => s + Number(x.amount), 0)),
      byMode,
      dueTotal: num(dues.reduce((s, d) => s + d.due, 0)),
      duePatients: new Set(dues.map((d) => d.plan.PatientId)).size,
    },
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
