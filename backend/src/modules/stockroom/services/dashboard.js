// Clinic insights for Today / This week / This month (IST). Shared by doctor, reception, manager, admin.
const { Op } = require('sequelize');
const {
  Patient, QueueToken, TreatmentPlan, PlanItem, PlanItemLog, Payment, Visit, PickItem, Medicine,
} = require('../models');
const { dayRange, todayStr, addDays } = require('./dates');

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

function planMoney(plan) {
  const subtotal = plan.items.reduce((s, i) => s + Number(i.price || 0), 0);
  const payable = Math.max(0, subtotal - Number(plan.discount || 0));
  const paid = plan.payments.reduce((s, p) => s + Number(p.amount), 0);
  return { payable: num(payable), paid: num(paid), due: num(Math.max(0, payable - paid - Number(plan.waived || 0))) };
}

async function outstanding() {
  const plans = await TreatmentPlan.findAll({
    where: { status: { [Op.in]: ['submitted', 'completed'] } },
    include: [{ model: PlanItem, as: 'items', attributes: ['price'] }, { model: Payment, as: 'payments', attributes: ['amount'] }, { model: Patient, attributes: ['id', 'code', 'name', 'phone'] }],
  });
  return plans.map((p) => ({ plan: p, ...planMoney(p) })).filter((r) => r.due > 0);
}

async function summary(rangeName) {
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

  const billed = plans.reduce((s, pl) => s + planMoney(pl).payable, 0);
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

async function dues() {
  const rows = await outstanding();
  return rows
    .map(({ plan, payable, paid, due }) => ({
      planId: plan.id, type: plan.type, status: plan.status, submittedAt: plan.submittedAt,
      patient: plan.Patient, payable, paid, waived: num(plan.waived), due,
    }))
    .sort((a, b) => b.due - a.due);
}

module.exports = { summary, dues, period };
