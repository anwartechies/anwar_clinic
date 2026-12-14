// Clinic flow: patient onboarding → OPD queue → doctor's treatment plan → staff tasks → payments.
const router = require('express').Router();
const { Op } = require('sequelize');
const {
  sequelize, Patient, QueueToken, TreatmentPlan, PlanItem, PlanItemLog, Payment, Medicine, User, PAY_MODES,
} = require('../models');
const { allow } = require('../middleware/auth');
const { wrap, HttpError } = require('../middleware/errors');
const { todayStr, dayRange } = require('../services/dates');
const { issue } = require('../services/stock');
const templates = require('../services/templates');
const { clean } = require('./auth');

const DOCTOR = ['super_admin', 'doctor'];
const FRONT_DESK = ['super_admin', 'doctor', 'receptionist', 'manager'];
const ASSIGNERS = ['super_admin', 'manager', 'doctor'];
const isRole = (req, roles) => roles.includes(req.user.role);
const num = (v) => Math.round(Number(v || 0) * 100) / 100;

// ───────────────────────── Patients ─────────────────────────
const PATIENT_FIELDS = ['name', 'phone', 'age', 'gender', 'address', 'conditions', 'concern', 'referredBy'];
function patientInput(body) {
  const out = {};
  for (const k of PATIENT_FIELDS) if (body[k] !== undefined) out[k] = typeof body[k] === 'string' ? body[k].trim() : body[k];
  if (out.phone !== undefined) out.phone = clean(out.phone) || null;
  if (out.age !== undefined) {
    out.age = out.age === '' || out.age === null ? null : Number(out.age);
    if (out.age !== null && (!Number.isInteger(out.age) || out.age < 0 || out.age > 120)) throw new HttpError(400, 'Age must be 0–120');
  }
  // Not enforced here: the older Pick quick-add may send partial numbers. The reception form requires 10 digits.
  return out;
}

router.get('/patients', wrap(async (req, res) => {
  const q = (req.query.q || '').trim();
  const where = q ? { [Op.or]: [
    { name: { [Op.iLike]: `%${q}%` } }, { code: { [Op.iLike]: `%${q}%` } }, { phone: { [Op.iLike]: `%${q}%` } },
  ] } : {};
  res.json(await Patient.findAll({ where, order: [['updatedAt', 'DESC']], limit: Math.min(Number(req.query.limit || 20), 100) }));
}));

// Open to every role: the employee Pick screen also quick-adds patients (name + phone only).
router.post('/patients', wrap(async (req, res) => {
  const data = patientInput(req.body);
  if (!data.name) throw new HttpError(400, 'Patient name required');
  if (data.phone && data.phone.length === 10) {
    const dup = await Patient.findOne({ where: { phone: data.phone } });
    if (dup) throw new HttpError(409, `Already registered: ${dup.code} ${dup.name}`);
  }
  let code = (req.body.code || '').trim();
  if (!code) {
    // Next free PT-number. Codes can be typed by hand, so skip any that are already taken.
    let n = ((await Patient.max('id')) || 0) + 1001;
    while (await Patient.count({ where: { code: `PT-${String(n).padStart(4, '0')}` } })) n++;
    code = `PT-${String(n).padStart(4, '0')}`;
  }
  res.status(201).json(await Patient.create({ ...data, code }));
}));

router.get('/patients/:id', wrap(async (req, res) => {
  const p = await Patient.findByPk(req.params.id);
  if (!p) throw new HttpError(404, 'Patient not found');
  const tokens = await QueueToken.findAll({ where: { PatientId: p.id }, order: [['createdAt', 'DESC']], limit: 20 });
  const plans = await TreatmentPlan.findAll({
    where: { PatientId: p.id }, include: planInclude, order: [['createdAt', 'DESC'], [{ model: PlanItem, as: 'items' }, 'sort', 'ASC']],
  });
  res.json({ ...p.toJSON(), tokens, plans: plans.map(withTotals) });
}));

router.put('/patients/:id', allow(...FRONT_DESK), wrap(async (req, res) => {
  const p = await Patient.findByPk(req.params.id);
  if (!p) throw new HttpError(404, 'Patient not found');
  const data = patientInput(req.body);
  if (data.name === '') throw new HttpError(400, 'Patient name required');
  if (data.phone && data.phone.length === 10) {
    const dup = await Patient.findOne({ where: { phone: data.phone, id: { [Op.ne]: p.id } } });
    if (dup) throw new HttpError(409, `Mobile already used by ${dup.code} ${dup.name}`);
  }
  await p.update(data);
  res.json(p);
}));

// ───────────────────────── OPD queue ─────────────────────────
const queueInclude = [
  { model: Patient },
  { model: TreatmentPlan, attributes: ['id', 'type', 'status'] },
  { model: User, as: 'createdBy', attributes: ['id', 'name'] },
];
const STATUS_ORDER = { with_doctor: 0, waiting: 1, done: 2, no_show: 3, cancelled: 4 };
const sortQueue = (rows) => rows.sort((a, b) => (STATUS_ORDER[a.status] - STATUS_ORDER[b.status])
  || (a.status === 'waiting' ? (b.priority === 'vip') - (a.priority === 'vip') : 0)
  || (a.status === 'done' ? new Date(b.doneAt) - new Date(a.doneAt) : a.tokenNo - b.tokenNo));

router.get('/queue', allow(...FRONT_DESK), wrap(async (req, res) => {
  const date = req.query.date || todayStr();
  const rows = await QueueToken.findAll({ where: { date }, include: queueInclude });
  res.json({ date, tokens: sortQueue(rows) });
}));

router.post('/queue', allow(...FRONT_DESK), wrap(async (req, res) => {
  const { patientId, priority = 'normal', note } = req.body;
  if (!['normal', 'vip'].includes(priority)) throw new HttpError(400, 'Priority must be normal or vip');
  const patient = await Patient.findByPk(patientId);
  if (!patient) throw new HttpError(400, 'Choose a patient');
  const date = todayStr();
  const open = await QueueToken.findOne({ where: { date, PatientId: patient.id, status: { [Op.in]: ['waiting', 'with_doctor'] } } });
  if (open) throw new HttpError(409, `${patient.name} already has token ${open.tokenNo} today`);
  // Token = today's max + 1. The unique (date, tokenNo) index catches a race; retry once.
  for (let attempt = 0; ; attempt++) {
    try {
      const tok = await sequelize.transaction(async (t) => {
        const max = (await QueueToken.max('tokenNo', { where: { date }, transaction: t })) || 0;
        return QueueToken.create({ date, tokenNo: max + 1, priority, note, PatientId: patient.id, CreatedById: req.user.id }, { transaction: t });
      });
      return res.status(201).json(await QueueToken.findByPk(tok.id, { include: queueInclude }));
    } catch (e) {
      if (e.name !== 'SequelizeUniqueConstraintError' || attempt >= 2) throw e;
    }
  }
}));

async function callToken(tok) {
  tok.status = 'with_doctor';
  tok.calledAt = new Date();
  await tok.save();
  return QueueToken.findByPk(tok.id, { include: queueInclude });
}

router.post('/queue/call-next', allow(...DOCTOR), wrap(async (req, res) => {
  const tok = await QueueToken.findOne({ where: { date: todayStr(), status: 'waiting' }, order: [['tokenNo', 'ASC']] });
  if (!tok) throw new HttpError(404, 'Nobody is waiting');
  res.json(await callToken(tok));
}));

// Doctor picks any patient directly (VIP / referred) without waiting their turn.
router.post('/queue/:id/call', allow(...DOCTOR), wrap(async (req, res) => {
  const tok = await QueueToken.findByPk(req.params.id);
  if (!tok) throw new HttpError(404, 'Token not found');
  if (tok.status !== 'waiting') throw new HttpError(409, 'This patient is not waiting');
  res.json(await callToken(tok));
}));

router.patch('/queue/:id', allow(...FRONT_DESK), wrap(async (req, res) => {
  const tok = await QueueToken.findByPk(req.params.id);
  if (!tok) throw new HttpError(404, 'Token not found');
  const { status, priority, note } = req.body;
  if (status !== undefined) {
    const allowed = isRole(req, DOCTOR) ? ['waiting', 'with_doctor', 'done', 'no_show', 'cancelled'] : ['waiting', 'no_show', 'cancelled'];
    if (!allowed.includes(status)) throw new HttpError(403, 'Not allowed for your role');
    tok.status = status;
    if (status === 'done') tok.doneAt = new Date();
  }
  if (priority !== undefined) {
    if (!['normal', 'vip'].includes(priority)) throw new HttpError(400, 'Priority must be normal or vip');
    tok.priority = priority;
  }
  if (note !== undefined) tok.note = note;
  await tok.save();
  res.json(await QueueToken.findByPk(tok.id, { include: queueInclude }));
}));

// ───────────────────────── Treatment plans ─────────────────────────
const planInclude = [
  { model: Patient },
  { model: User, as: 'doctor', attributes: ['id', 'name'] },
  { model: QueueToken, attributes: ['id', 'tokenNo', 'date', 'priority'] },
  { model: PlanItem, as: 'items', include: [
    { model: Medicine, attributes: ['id', 'name', 'unit'] },
    { model: User, as: 'assignee', attributes: ['id', 'name'] },
  ] },
  { model: Payment, as: 'payments', include: [{ model: User, attributes: ['id', 'name'] }] },
];

function totals(plan) {
  const subtotal = num((plan.items || []).reduce((s, i) => s + Number(i.price || 0), 0));
  const payable = num(Math.max(0, subtotal - Number(plan.discount || 0)));
  const paid = num((plan.payments || []).reduce((s, p) => s + Number(p.amount), 0));
  const due = num(Math.max(0, payable - paid - Number(plan.waived || 0)));
  return { subtotal, discount: num(plan.discount), payable, paid, waived: num(plan.waived), due };
}
const withTotals = (plan) => ({ ...plan.toJSON(), totals: totals(plan) });
const loadPlan = (id) => TreatmentPlan.findByPk(id, {
  include: planInclude, order: [[{ model: PlanItem, as: 'items' }, 'sort', 'ASC'], [{ model: Payment, as: 'payments' }, 'createdAt', 'ASC']],
});

router.get('/plan-templates', wrap(async (req, res) => res.json(templates.all())));

router.get('/plans', allow(...FRONT_DESK), wrap(async (req, res) => {
  const where = {};
  if (req.query.status) where.status = { [Op.in]: String(req.query.status).split(',') };
  if (req.query.patientId) where.PatientId = req.query.patientId;
  if (req.query.date) {
    const { start, end } = dayRange(req.query.date);
    where.createdAt = { [Op.gte]: start, [Op.lt]: end };
  }
  const plans = await TreatmentPlan.findAll({
    where, include: planInclude, order: [['createdAt', 'DESC']], limit: Math.min(Number(req.query.limit || 50), 200),
  });
  res.json(plans.map(withTotals));
}));

router.get('/plans/:id', wrap(async (req, res) => {
  const plan = await loadPlan(req.params.id);
  if (!plan) throw new HttpError(404, 'Plan not found');
  if (req.user.role === 'employee' && !plan.items.some((i) => i.AssigneeId === req.user.id)) throw new HttpError(403, 'Not allowed for your role');
  res.json(withTotals(plan));
}));

const KINDS = ['procedure', 'medicine', 'test', 'other'];
function itemInput(it, i) {
  if (!KINDS.includes(it.kind)) throw new HttpError(400, `Item ${i + 1}: unknown type`);
  const name = String(it.name || '').trim();
  if (!name) throw new HttpError(400, `Item ${i + 1}: name required`);
  const int = (v, d, min = 1) => {
    const n = v === undefined || v === null || v === '' ? d : Number(v);
    if (!Number.isInteger(n) || n < min) throw new HttpError(400, `${name}: must be a whole number`);
    return n;
  };
  const price = num(it.price);
  if (price < 0) throw new HttpError(400, `${name}: price cannot be negative`);
  return {
    kind: it.kind, name, price, sort: i,
    sessions: it.kind === 'medicine' ? 1 : int(it.sessions, 1),
    gapDays: it.gapDays ? int(it.gapDays, null, 0) : null,
    qty: it.kind === 'medicine' ? int(it.qty, 1) : 1,
    dose: it.dose || null, frequency: it.frequency || null, duration: it.duration || null, note: it.note || null,
    MedicineId: it.kind === 'medicine' && it.medicineId ? Number(it.medicineId) : null,
  };
}

// Merges items by id. Items that already have sessions done / medicine dispensed can't be removed.
async function saveItems(t, plan, items) {
  if (!Array.isArray(items)) return;
  const existing = await PlanItem.findAll({ where: { TreatmentPlanId: plan.id }, transaction: t });
  const keep = new Set();
  for (let i = 0; i < items.length; i++) {
    const data = itemInput(items[i], i);
    const cur = items[i].id && existing.find((e) => e.id === Number(items[i].id));
    if (cur) {
      keep.add(cur.id);
      if (cur.done > 0 && (data.kind !== cur.kind || data.MedicineId !== cur.MedicineId)) throw new HttpError(409, `${cur.name} is already in progress; its type can't change`);
      await cur.update({ ...data, status: cur.done >= (data.kind === 'medicine' ? data.qty : data.sessions) ? 'done' : cur.AssigneeId ? 'assigned' : 'pending' }, { transaction: t });
    } else {
      await PlanItem.create({ ...data, TreatmentPlanId: plan.id }, { transaction: t });
    }
  }
  for (const e of existing) {
    if (keep.has(e.id)) continue;
    if (e.done > 0) throw new HttpError(409, `${e.name} is already in progress and can't be removed`);
    await e.destroy({ transaction: t });
  }
}

function planInput(body) {
  const out = {};
  if (body.type !== undefined) {
    if (!['non_surgical', 'surgical'].includes(body.type)) throw new HttpError(400, 'Choose surgical or non-surgical');
    out.type = body.type;
  }
  if (body.details !== undefined) out.details = body.details && typeof body.details === 'object' ? body.details : {};
  if (body.notes !== undefined) out.notes = body.notes;
  if (body.discount !== undefined) {
    out.discount = num(body.discount);
    if (out.discount < 0) throw new HttpError(400, 'Discount cannot be negative');
  }
  return out;
}

router.post('/plans', allow(...DOCTOR), wrap(async (req, res) => {
  const data = planInput(req.body);
  if (!data.type) throw new HttpError(400, 'Choose surgical or non-surgical');
  const id = await sequelize.transaction(async (t) => {
    let token = null;
    if (req.body.queueTokenId) {
      token = await QueueToken.findByPk(req.body.queueTokenId, { transaction: t });
      if (!token) throw new HttpError(400, 'Token not found');
      const already = await TreatmentPlan.findOne({ where: { QueueTokenId: token.id }, transaction: t });
      if (already) throw new HttpError(409, 'This visit already has a plan');
      if (token.status === 'waiting') await token.update({ status: 'with_doctor', calledAt: new Date() }, { transaction: t });
    }
    const patientId = token ? token.PatientId : req.body.patientId;
    if (!(await Patient.findByPk(patientId, { transaction: t }))) throw new HttpError(400, 'Choose a patient');
    const plan = await TreatmentPlan.create({ ...data, PatientId: patientId, QueueTokenId: token?.id, DoctorId: req.user.id }, { transaction: t });
    await saveItems(t, plan, req.body.items || []);
    return plan.id;
  });
  res.status(201).json(withTotals(await loadPlan(id)));
}));

router.put('/plans/:id', allow(...DOCTOR), wrap(async (req, res) => {
  await sequelize.transaction(async (t) => {
    const plan = await TreatmentPlan.findByPk(req.params.id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!plan) throw new HttpError(404, 'Plan not found');
    if (['completed', 'cancelled'].includes(plan.status)) throw new HttpError(409, `Plan is ${plan.status}`);
    await plan.update(planInput(req.body), { transaction: t });
    await saveItems(t, plan, req.body.items);
  });
  res.json(withTotals(await loadPlan(req.params.id)));
}));

router.post('/plans/:id/submit', allow(...DOCTOR), wrap(async (req, res) => {
  await sequelize.transaction(async (t) => {
    const plan = await TreatmentPlan.findByPk(req.params.id, { include: [{ model: PlanItem, as: 'items' }], transaction: t });
    if (!plan) throw new HttpError(404, 'Plan not found');
    if (plan.status !== 'draft') throw new HttpError(409, 'Plan already submitted');
    if (!plan.items.length) throw new HttpError(400, 'Add at least one treatment item');
    await plan.update({ status: 'submitted', submittedAt: new Date() }, { transaction: t });
    if (plan.QueueTokenId) await QueueToken.update({ status: 'done', doneAt: new Date() }, { where: { id: plan.QueueTokenId }, transaction: t });
  });
  res.json(withTotals(await loadPlan(req.params.id)));
}));

router.post('/plans/:id/cancel', allow(...DOCTOR), wrap(async (req, res) => {
  const plan = await loadPlan(req.params.id);
  if (!plan) throw new HttpError(404, 'Plan not found');
  if (plan.items.some((i) => i.done > 0)) throw new HttpError(409, 'Treatment has started; it cannot be cancelled');
  if (plan.payments.length) throw new HttpError(409, 'Payments are recorded on this plan; it cannot be cancelled');
  await plan.update({ status: 'cancelled' });
  res.json(withTotals(await loadPlan(plan.id)));
}));

// Price adjustments and dues are the doctor's decision only.
router.patch('/plans/:id/billing', allow(...DOCTOR), wrap(async (req, res) => {
  const plan = await loadPlan(req.params.id);
  if (!plan) throw new HttpError(404, 'Plan not found');
  const upd = {};
  if (req.body.discount !== undefined) upd.discount = num(req.body.discount);
  if (req.body.waived !== undefined) upd.waived = num(req.body.waived);
  if (upd.discount < 0 || upd.waived < 0) throw new HttpError(400, 'Amounts cannot be negative');
  if (Array.isArray(req.body.prices)) {
    await sequelize.transaction(async (t) => {
      for (const p of req.body.prices) {
        const it = plan.items.find((i) => i.id === Number(p.id));
        if (!it) throw new HttpError(400, 'Unknown item');
        const price = num(p.price);
        if (price < 0) throw new HttpError(400, 'Price cannot be negative');
        await it.update({ price }, { transaction: t });
      }
    });
  }
  await plan.update(upd);
  res.json(withTotals(await loadPlan(plan.id)));
}));

// ───────────────────────── Staff tasks (plan items) ─────────────────────────
// Who a task can be given to (names only; full user management stays super-admin only).
router.get('/staff', allow(...ASSIGNERS), wrap(async (req, res) => {
  res.json(await User.findAll({ where: { active: true }, attributes: ['id', 'name', 'role'], order: [['name', 'ASC']] }));
}));

const taskInclude = [
  { model: TreatmentPlan, attributes: ['id', 'type', 'status', 'PatientId'], include: [{ model: Patient, attributes: ['id', 'code', 'name', 'phone'] }, { model: User, as: 'doctor', attributes: ['id', 'name'] }] },
  { model: Medicine, attributes: ['id', 'name', 'unit'] },
  { model: User, as: 'assignee', attributes: ['id', 'name'] },
];

router.get('/tasks', wrap(async (req, res) => {
  const where = { '$TreatmentPlan.status$': 'submitted' };
  const mine = req.user.role === 'employee' || req.query.mine;
  if (mine) where.AssigneeId = req.user.id;
  else if (req.user.role === 'receptionist') throw new HttpError(403, 'Not allowed for your role');
  if (req.query.status === 'done') where.status = 'done';
  else if (req.query.status === 'unassigned') where.status = 'pending';
  else where.status = { [Op.ne]: 'done' };
  const rows = await PlanItem.findAll({ where, include: taskInclude, order: [[TreatmentPlan, 'submittedAt', 'ASC'], ['sort', 'ASC']], limit: 300 });
  res.json(rows);
}));

router.post('/tasks/:id/assign', allow(...ASSIGNERS), wrap(async (req, res) => {
  const item = await PlanItem.findByPk(req.params.id, { include: [TreatmentPlan] });
  if (!item) throw new HttpError(404, 'Task not found');
  if (item.TreatmentPlan.status !== 'submitted') throw new HttpError(409, 'Plan is not active');
  if (item.status === 'done') throw new HttpError(409, 'Task is already done');
  const user = await User.findByPk(req.body.userId);
  if (!user || !user.active) throw new HttpError(400, 'Choose an active staff member');
  await item.update({ AssigneeId: user.id, status: 'assigned' });
  res.json(await PlanItem.findByPk(item.id, { include: taskInclude }));
}));

// Procedure/test: records one session. Medicine: dispenses from stock (FEFO) and records it.
router.post('/tasks/:id/complete', wrap(async (req, res) => {
  const id = await sequelize.transaction(async (t) => {
    const item = await PlanItem.findByPk(req.params.id, { include: [TreatmentPlan], transaction: t, lock: { level: t.LOCK.UPDATE, of: PlanItem } });
    if (!item) throw new HttpError(404, 'Task not found');
    if (item.TreatmentPlan.status !== 'submitted') throw new HttpError(409, 'Plan is not active');
    if (item.status === 'done') throw new HttpError(409, 'Task is already done');
    if (item.AssigneeId !== req.user.id && !isRole(req, ASSIGNERS)) throw new HttpError(403, 'This task is assigned to someone else');
    const target = item.kind === 'medicine' ? item.qty : item.sessions;
    const left = target - item.done;
    let qty = 1, visitId = null;
    if (item.kind === 'medicine') {
      if (req.body.medicineId) item.MedicineId = Number(req.body.medicineId);
      if (!item.MedicineId) throw new HttpError(400, 'Choose which stock medicine to give');
      qty = req.body.qty === undefined ? left : Number(req.body.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > left) throw new HttpError(400, `Quantity must be 1–${left}`);
      const v = await issue(t, {
        userId: req.user.id, patientId: item.TreatmentPlan.PatientId,
        items: [{ medicineId: item.MedicineId, qty }], note: `Treatment plan #${item.TreatmentPlanId}`,
      });
      visitId = v.id;
    }
    await PlanItemLog.create({ PlanItemId: item.id, UserId: req.user.id, VisitId: visitId, qty, note: req.body.note }, { transaction: t });
    item.done += qty;
    if (!item.AssigneeId) item.AssigneeId = req.user.id;
    item.status = item.done >= target ? 'done' : 'assigned';
    await item.save({ transaction: t });
    const open = await PlanItem.count({ where: { TreatmentPlanId: item.TreatmentPlanId, status: { [Op.ne]: 'done' } }, transaction: t });
    if (!open) await TreatmentPlan.update({ status: 'completed' }, { where: { id: item.TreatmentPlanId }, transaction: t });
    return item.id;
  });
  res.json(await PlanItem.findByPk(id, { include: taskInclude }));
}));

// ───────────────────────── Payments ─────────────────────────
router.post('/plans/:id/payments', allow(...FRONT_DESK), wrap(async (req, res) => {
  const amount = num(req.body.amount);
  const mode = req.body.mode || 'cash';
  if (!(amount > 0)) throw new HttpError(400, 'Enter the amount paid');
  if (!PAY_MODES.includes(mode)) throw new HttpError(400, 'Unknown payment mode');
  await sequelize.transaction(async (t) => {
    const plan = await TreatmentPlan.findByPk(req.params.id, {
      include: [{ model: PlanItem, as: 'items' }, { model: Payment, as: 'payments' }], transaction: t, lock: { level: t.LOCK.UPDATE, of: TreatmentPlan },
    });
    if (!plan) throw new HttpError(404, 'Plan not found');
    if (plan.status === 'draft' || plan.status === 'cancelled') throw new HttpError(409, 'Plan is not submitted');
    const { due } = totals(plan);
    if (amount > due + 0.001) throw new HttpError(400, `Only ₹${due} is due on this plan`);
    await Payment.create({ amount, mode, note: req.body.note, TreatmentPlanId: plan.id, PatientId: plan.PatientId, UserId: req.user.id }, { transaction: t });
  });
  res.status(201).json(withTotals(await loadPlan(req.params.id)));
}));

router.get('/payments', allow(...FRONT_DESK), wrap(async (req, res) => {
  const where = {};
  const from = req.query.from || todayStr();
  where.createdAt = { [Op.gte]: dayRange(from).start, [Op.lt]: dayRange(req.query.to || from).end };
  res.json(await Payment.findAll({
    where, include: [{ model: Patient, attributes: ['id', 'code', 'name'] }, { model: User, attributes: ['id', 'name'] }],
    order: [['createdAt', 'DESC']], limit: 500,
  }));
}));

module.exports = { router, totals, planInclude };
