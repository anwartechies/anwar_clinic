// Clinic flow: quick registration (+ auto queue) → doctor calls to OPD and writes on the paper pad →
//   non-surgical: reception enters the plan (medicines, PRP/GFC, tests, prices, follow-up date)
//   surgical:     the doctor enters everything on one screen (plan, price, discount, payments, due)
// → reception dispenses medicines and assigns sessions → payments → follow-ups (call / WhatsApp).
//
// Every write that touches a plan runs through guard.asRole(), so the database itself also enforces
// "surgical plans and dues are doctor-only" (see services/guard.js). Responses go through money.view(),
// which hides surgical plans from everyone but doctors and the super admin.
const router = require('express').Router();
const { Op } = require('sequelize');
const {
  Patient, QueueToken, TreatmentPlan, PlanItem, PlanItemLog, Payment, Medicine, User, Visit, CallNote, AuditLog, PAY_MODES,
  FollowUp, FollowUpLog, FOLLOWUP_OUTCOMES,
} = require('../models');
const { allow } = require('../middleware/auth');
const { wrap, HttpError } = require('../middleware/errors');
const { todayStr, dayRange, addDays } = require('../services/dates');
const { issue } = require('../services/stock');
const templates = require('../services/templates');
const money = require('../services/money');
const patientId = require('../services/patientId');
const { asRole } = require('../services/guard');
const { sequelize } = require('../models');
const sequelizeTx = (fn) => sequelize.transaction(fn);
const { clean } = require('./auth');

const DOCTOR = ['super_admin', 'doctor'];
// The manager handles stock only; the clinic desk is reception, the doctor and the super admin.
const FRONT_DESK = ['super_admin', 'doctor', 'receptionist'];
const ASSIGNERS = ['super_admin', 'doctor', 'receptionist'];
const MERGERS = ['super_admin', 'doctor'];
const isRole = (req, roles) => roles.includes(req.user.role);
const { num } = money;
const as = (req, fn) => asRole(req.user.role, fn);
const audit = (t, req, action, entity, entityId, data) => AuditLog.create({ action, entity, entityId, data, UserId: req.user.id }, { transaction: t });
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const isDoctor = (req) => isRole(req, DOCTOR);
// Who may write a plan: doctors any plan; reception only non-surgical pay-in-full plans.
function assertCanEdit(req, plan) {
  if (isDoctor(req)) return;
  if (req.user.role === 'receptionist' && plan.type === 'non_surgical' && plan.pricing !== 'package') return;
  throw new HttpError(403, plan.type === 'surgical' ? 'Surgical plans are entered by the doctor' : 'Not allowed for your role');
}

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
  return out;
}

const last4 = (phone) => (phone ? String(phone).slice(-4) : null);
// What staff need to pick the right person when names match.
const brief = (p) => ({ id: p.id, uid: p.uid, code: p.code, name: p.name, age: p.age, gender: p.gender, phone: p.phone, phoneLast4: last4(p.phone), createdAt: p.createdAt });

// "Similar" names: same after normalising, one contains the other, same first word, or ≤ 2 typos.
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}
function similarName(x, y) {
  const a = norm(x), b = norm(y);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a) || a.split(' ')[0] === b.split(' ')[0] || lev(a, b) <= 2;
}
async function duplicatesOf({ name, phone }, exceptId) {
  if (!phone || phone.length !== 10) return [];
  const same = await Patient.findAll({ where: { phone, mergedIntoId: null, ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) } });
  return same.filter((p) => similarName(p.name, name));
}

router.get('/patients', wrap(async (req, res) => {
  const q = (req.query.q || '').trim();
  const where = { mergedIntoId: null };
  if (q) {
    const asId = patientId.check(q);
    if (asId && !asId.ok) throw new HttpError(400, `${asId.id} is not a valid patient ID (check digit doesn't match). Please re-check it.`);
    if (asId) where.uid = asId.id;
    else if (/^\d{3,}$/.test(q)) where.phone = { [Op.like]: `%${q}%` };
    else where[Op.or] = [{ name: { [Op.iLike]: `%${q}%` } }, { uid: { [Op.iLike]: `%${q}%` } }, { code: { [Op.iLike]: `%${q}%` } }];
  }
  const rows = await Patient.findAll({ where, order: [['updatedAt', 'DESC']], limit: Math.min(Number(req.query.limit || 20), 100) });
  res.json(rows.map((p) => ({ ...p.toJSON(), phoneLast4: last4(p.phone) })));
}));

async function createToken(t, req, patient, { priority = 'normal', note } = {}) {
  if (!['normal', 'vip'].includes(priority)) throw new HttpError(400, 'Priority must be normal or vip');
  const date = todayStr();
  const open = await QueueToken.findOne({ where: { date, PatientId: patient.id, status: { [Op.in]: ['waiting', 'with_doctor'] } }, transaction: t });
  if (open) throw new HttpError(409, `${patient.name} already has token ${open.tokenNo} today`);
  const max = (await QueueToken.max('tokenNo', { where: { date }, transaction: t })) || 0;
  return QueueToken.create({ date, tokenNo: max + 1, priority, note, PatientId: patient.id, CreatedById: req.user.id }, { transaction: t });
}
// The unique (date, tokenNo) index catches two desks issuing the same number; retry the whole step.
async function retrying(fn) {
  for (let attempt = 0; ; attempt++) {
    try { return await fn(); } catch (e) {
      if (e.name !== 'SequelizeUniqueConstraintError' || attempt >= 3) throw e;
    }
  }
}

// Quick registration: name, age, mobile. Everything else can be filled later.
// The permanent patient ID is generated here; reception never types it.
// Front desk registrations go straight into today's queue (send queue:false to skip).
router.post('/patients', wrap(async (req, res) => {
  const data = patientInput(req.body);
  if (!data.name) throw new HttpError(400, 'Patient name required');
  if (data.age === undefined || data.age === null) throw new HttpError(400, 'Age required');
  if (!data.phone || data.phone.length !== 10) throw new HttpError(400, 'Enter a 10-digit mobile number');
  if (!req.body.confirmDuplicate) {
    const dups = await duplicatesOf(data);
    if (dups.length) {
      return res.status(409).json({
        error: `Possible duplicate: ${dups.map((d) => `${d.uid || d.code} ${d.name}`).join(', ')} has the same mobile and a similar name.`,
        duplicates: dups.map(brief),
      });
    }
  }
  const queue = isRole(req, FRONT_DESK) && req.body.queue !== false;
  const out = await retrying(() => as(req, async (t) => {
    const uid = await patientId.next(t);
    const patient = await Patient.create({ ...data, uid, code: uid }, { transaction: t });
    const token = queue ? await createToken(t, req, patient, { priority: req.body.priority, note: req.body.note }) : null;
    return { patient, token };
  }));
  res.status(201).json({ ...out.patient.toJSON(), token: out.token });
}));

router.get('/patients/:id', wrap(async (req, res) => {
  const p = await Patient.findByPk(req.params.id);
  if (!p) throw new HttpError(404, 'Patient not found');
  const [tokens, plans, callNotes, dups, followUps] = await Promise.all([
    QueueToken.findAll({ where: { PatientId: p.id }, order: [['createdAt', 'DESC']], limit: 20 }),
    TreatmentPlan.findAll({ where: { PatientId: p.id }, include: planInclude, order: [['createdAt', 'DESC'], [{ model: PlanItem, as: 'items' }, 'sort', 'ASC']] }),
    isRole(req, FRONT_DESK) ? CallNote.findAll({ where: { PatientId: p.id }, include: [{ model: User, attributes: ['id', 'name', 'role'] }], order: [['createdAt', 'DESC']], limit: 50 }) : [],
    isRole(req, MERGERS) && !p.mergedIntoId ? duplicatesOf(p, p.id) : [],
    isRole(req, FRONT_DESK) ? FollowUp.findAll({ where: { PatientId: p.id }, include: followUpInclude, order: [['dueOn', 'DESC'], [{ model: FollowUpLog, as: 'logs' }, 'createdAt', 'DESC']], limit: 20 }) : [],
  ]);
  res.json({
    ...p.toJSON(), phoneLast4: last4(p.phone), tokens, callNotes, followUps: followUps.map((x) => followUpJson(x)),
    plans: plans.map((pl) => money.view(pl, req.user)),
    possibleDuplicates: dups.map(brief),
  });
}));

router.put('/patients/:id', allow(...FRONT_DESK), wrap(async (req, res) => {
  const p = await Patient.findByPk(req.params.id);
  if (!p) throw new HttpError(404, 'Patient not found');
  if (p.mergedIntoId) throw new HttpError(409, 'This record was merged into another patient');
  const data = patientInput(req.body);   // uid / code are not in PATIENT_FIELDS: they never change
  if (data.name === '') throw new HttpError(400, 'Patient name required');
  if (data.phone !== undefined && (!data.phone || data.phone.length !== 10)) throw new HttpError(400, 'Enter a 10-digit mobile number');
  await p.update(data);
  res.json(p);
}));

// Merge a duplicate into the older record. The older ID is kept; the newer one is retired, never reused.
router.post('/patients/:id/merge', allow(...MERGERS), wrap(async (req, res) => {
  const ids = [Number(req.params.id), Number(req.body.otherId)];
  if (!ids[1] || ids[0] === ids[1]) throw new HttpError(400, 'Choose the duplicate record to merge');
  const keptId = await as(req, async (t) => {
    const pair = await Patient.findAll({ where: { id: ids }, order: [['createdAt', 'ASC'], ['id', 'ASC']], transaction: t, lock: t.LOCK.UPDATE });
    if (pair.length !== 2) throw new HttpError(404, 'Patient not found');
    if (pair.some((x) => x.mergedIntoId)) throw new HttpError(409, 'One of these records is already merged');
    const [keep, drop] = pair;
    const where = { where: { PatientId: drop.id }, transaction: t };
    const moved = {};
    for (const [name, M] of Object.entries({ QueueToken, TreatmentPlan, Payment, Visit, CallNote, FollowUp, FollowUpLog })) {
      [moved[name]] = await M.update({ PatientId: keep.id }, where);
    }
    const fill = {};
    for (const k of PATIENT_FIELDS) if ((keep[k] === null || keep[k] === '') && drop[k] !== null && drop[k] !== '') fill[k] = drop[k];
    await keep.update(fill, { transaction: t });
    await drop.update({ mergedIntoId: keep.id }, { transaction: t });
    await audit(t, req, 'patient.merge', 'Patient', keep.id, { kept: keep.uid || keep.code, merged: drop.uid || drop.code, mergedId: drop.id, moved, filled: Object.keys(fill) });
    return keep.id;
  });
  res.json(await Patient.findByPk(keptId));
}));

// ───────────────────────── Call notes & due reminders ─────────────────────────
router.get('/patients/:id/call-notes', allow(...FRONT_DESK), wrap(async (req, res) => {
  res.json(await CallNote.findAll({ where: { PatientId: req.params.id }, include: [{ model: User, attributes: ['id', 'name', 'role'] }], order: [['createdAt', 'DESC']] }));
}));

// Reception logs what the patient said; "call again on" moves the plan's next reminder.
router.post('/patients/:id/call-notes', allow(...FRONT_DESK), wrap(async (req, res) => {
  const note = String(req.body.note || '').trim();
  if (!note) throw new HttpError(400, 'Write what the patient said');
  const { nextCallOn } = req.body;
  if (nextCallOn && (!isDate(nextCallOn) || nextCallOn < todayStr())) throw new HttpError(400, 'Call-again date must be today or later');
  const id = await as(req, async (t) => {
    const p = await Patient.findByPk(req.params.id, { transaction: t });
    if (!p) throw new HttpError(404, 'Patient not found');
    let plan = null;
    if (req.body.planId) {
      plan = await TreatmentPlan.findOne({ where: { id: req.body.planId, PatientId: p.id }, transaction: t });
      if (!plan) throw new HttpError(400, 'Plan not found for this patient');
      if (nextCallOn) await plan.update({ remindOn: nextCallOn }, { transaction: t });
    }
    const cn = await CallNote.create({ note, nextCallOn: nextCallOn || null, PatientId: p.id, TreatmentPlanId: plan?.id, UserId: req.user.id }, { transaction: t });
    return cn.id;
  });
  res.status(201).json(await CallNote.findByPk(id, { include: [{ model: User, attributes: ['id', 'name', 'role'] }] }));
}));

// Doctor's due list: package plans with money due whose reminder date has arrived.
router.get('/reminders', allow(...DOCTOR), wrap(async (req, res) => {
  const date = isDate(req.query.date) ? req.query.date : todayStr();
  const plans = await TreatmentPlan.findAll({
    where: { pricing: 'package', status: { [Op.in]: ['submitted', 'completed'] }, remindOn: { [Op.lte]: date } },
    include: [
      { model: Patient }, { model: PlanItem, as: 'items', attributes: ['price'] }, { model: Payment, as: 'payments', attributes: ['amount'] },
    ],
    order: [['remindOn', 'ASC']],
  });
  const rows = [];
  for (const pl of plans) {
    const t = money.totals(pl);
    if (t.due <= 0) continue;
    const lastNote = await CallNote.findOne({ where: { PatientId: pl.PatientId }, include: [{ model: User, attributes: ['id', 'name'] }], order: [['createdAt', 'DESC']] });
    rows.push({
      planId: pl.id, type: pl.type, patient: brief(pl.Patient),
      due: t.due, dueDate: t.dueDate, remindOn: t.remindOn, overdue: t.remindOn < date, lastNote,
    });
  }
  res.json({ date, reminders: rows });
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
  const patient = await Patient.findByPk(req.body.patientId);
  if (!patient) throw new HttpError(400, 'Choose a patient');
  if (patient.mergedIntoId) throw new HttpError(409, 'This record was merged into another patient');
  const tok = await retrying(() => as(req, (t) => createToken(t, req, patient, req.body)));
  res.status(201).json(await QueueToken.findByPk(tok.id, { include: queueInclude }));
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

// ───────────────────────── Treatment plans (prescription pad) ─────────────────────────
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

const loadPlan = (id) => TreatmentPlan.findByPk(id, {
  include: planInclude, order: [[{ model: PlanItem, as: 'items' }, 'sort', 'ASC'], [{ model: Payment, as: 'payments' }, 'createdAt', 'ASC']],
});
const sendPlan = async (req, res, id, status = 200) => res.status(status).json(money.view(await loadPlan(id), req.user));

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
  res.json(plans.map((p) => money.view(p, req.user)));
}));

router.get('/plans/:id', wrap(async (req, res) => {
  const plan = await loadPlan(req.params.id);
  if (!plan) throw new HttpError(404, 'Plan not found');
  if (req.user.role === 'employee' && !plan.items.some((i) => i.AssigneeId === req.user.id)) throw new HttpError(403, 'Not allowed for your role');
  res.json(money.view(plan, req.user));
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
  const outside = it.source === 'outside';
  const price = outside ? 0 : num(it.price);
  if (price < 0) throw new HttpError(400, `${name}: price cannot be negative`);
  return {
    kind: it.kind, name, price, sort: i,
    source: outside ? 'outside' : 'clinic',
    altFor: it.altFor ? String(it.altFor).trim() || null : null,
    sessions: it.kind === 'medicine' ? 1 : int(it.sessions, 1),
    gapDays: it.gapDays ? int(it.gapDays, null, 0) : null,
    qty: it.kind === 'medicine' ? int(it.qty, 1) : 1,
    dose: it.dose || null, frequency: it.frequency || null, duration: it.duration || null, note: it.note || null,
    MedicineId: it.kind === 'medicine' && it.medicineId && !outside ? Number(it.medicineId) : null,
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
      if (cur.done > 0 && data.source === 'outside') throw new HttpError(409, `${cur.name} was already given from the clinic`);
      const status = data.source === 'outside' ? 'outside' : cur.done >= (data.kind === 'medicine' ? data.qty : data.sessions) ? 'done' : cur.AssigneeId ? 'assigned' : 'pending';
      await cur.update({ ...data, status }, { transaction: t });
    } else {
      await PlanItem.create({ ...data, status: data.source === 'outside' ? 'outside' : 'pending', TreatmentPlanId: plan.id }, { transaction: t });
    }
  }
  for (const e of existing) {
    if (keep.has(e.id)) continue;
    if (e.done > 0) throw new HttpError(409, `${e.name} is already in progress and can't be removed`);
    await e.destroy({ transaction: t });
  }
}

const money0 = (v, label) => {
  if (v === null || v === '') return null;
  const n = num(v);
  if (!(n >= 0)) throw new HttpError(400, `${label} cannot be negative`);
  return n;
};
function dateOrNull(v, label) {
  if (v === null || v === '') return null;
  if (!isDate(v)) throw new HttpError(400, `${label}: use YYYY-MM-DD`);
  return v;
}

// Plan fields. Pricing follows the type: surgical → package (doctor's final price, discount, due);
// non-surgical → non-package (reception enters item prices; paid in full; never a due).
function planInput(body, current = {}) {
  const out = {};
  if (body.type !== undefined) {
    if (!['non_surgical', 'surgical'].includes(body.type)) throw new HttpError(400, 'Choose surgical or non-surgical');
    out.type = body.type;
  }
  if (body.details !== undefined) out.details = body.details && typeof body.details === 'object' ? body.details : {};
  if (body.notes !== undefined) out.notes = body.notes;
  if (body.packageAmount !== undefined) out.packageAmount = money0(body.packageAmount, 'Package amount');
  if (body.discount !== undefined) out.discount = money0(body.discount, 'Discount') || 0;
  if (body.dueDate !== undefined) out.dueDate = dateOrNull(body.dueDate, 'Due date');
  if (body.remindOn !== undefined) out.remindOn = dateOrNull(body.remindOn, 'Reminder date');

  if (body.followUpOn !== undefined) out.followUpOn = dateOrNull(body.followUpOn, 'Follow-up date');
  // Surgical = package (final price − discount, may carry a due). Non-surgical = pay in full.
  // Plans saved before this rule keep their pricing.
  const type = out.type || current.type;
  if (!current.pricing) out.pricing = type === 'surgical' ? 'package' : 'non_package';
  const pricing = out.pricing || current.pricing;
  if (pricing === 'package') {
    if (out.dueDate !== undefined && body.remindOn === undefined) out.remindOn = out.dueDate;
  } else {
    // Non-package patients clear everything per visit: no due, no write-off, no reminders.
    Object.assign(out, { packageAmount: null, waived: 0, dueDate: null, remindOn: null });
  }
  return out;
}

// The plan's follow-up date is mirrored as one open FollowUp row (what reception's list works from).
async function syncFollowUp(t, req, plan) {
  if (!plan.followUpOn) {
    await FollowUp.update({ status: 'closed', outcome: 'other' }, { where: { TreatmentPlanId: plan.id, status: 'open' }, transaction: t });
    return;
  }
  const open = await FollowUp.findOne({ where: { TreatmentPlanId: plan.id, status: { [Op.in]: ['open', 'confirmed'] } }, transaction: t });
  if (open) {
    if (open.dueOn !== plan.followUpOn) await open.update({ dueOn: plan.followUpOn, status: 'open', appointmentOn: null }, { transaction: t });
  } else {
    await FollowUp.create({ dueOn: plan.followUpOn, reason: plan.type === 'surgical' ? 'Surgical follow-up' : 'Treatment follow-up', PatientId: plan.PatientId, TreatmentPlanId: plan.id, CreatedById: req.user.id }, { transaction: t });
  }
}

router.post('/plans', allow(...FRONT_DESK), wrap(async (req, res) => {
  const data = planInput(req.body);
  if (!data.type) throw new HttpError(400, 'Choose surgical or non-surgical');
  assertCanEdit(req, data);
  if (data.followUpOn && data.followUpOn < todayStr()) throw new HttpError(400, 'Follow-up date must be today or later');
  const id = await as(req, async (t) => {
    let token = null;
    if (req.body.queueTokenId) {
      token = await QueueToken.findByPk(req.body.queueTokenId, { transaction: t });
      if (!token) throw new HttpError(400, 'Token not found');
      const already = await TreatmentPlan.findOne({ where: { QueueTokenId: token.id }, transaction: t });
      if (already) throw new HttpError(409, 'This visit already has a plan');
      if (token.status === 'waiting' && isDoctor(req)) await token.update({ status: 'with_doctor', calledAt: new Date() }, { transaction: t });
    }
    const patientId = token ? token.PatientId : req.body.patientId;
    if (!(await Patient.findByPk(patientId, { transaction: t }))) throw new HttpError(400, 'Choose a patient');
    const doctorId = isDoctor(req) ? req.user.id : (await User.findOne({ where: { role: 'doctor', active: true }, order: [['id', 'ASC']], transaction: t }))?.id;
    const plan = await TreatmentPlan.create({ ...data, PatientId: patientId, QueueTokenId: token?.id, DoctorId: doctorId }, { transaction: t });
    await saveItems(t, plan, req.body.items || []);
    await syncFollowUp(t, req, plan);
    return plan.id;
  });
  await sendPlan(req, res, id, 201);
}));

router.put('/plans/:id', allow(...FRONT_DESK), wrap(async (req, res) => {
  await as(req, async (t) => {
    const plan = await TreatmentPlan.findByPk(req.params.id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!plan) throw new HttpError(404, 'Plan not found');
    assertCanEdit(req, plan);
    if (plan.status === 'cancelled' || (plan.status === 'completed' && !isDoctor(req))) throw new HttpError(409, `Plan is ${plan.status}`);
    const data = planInput(req.body, plan);
    if (data.type && data.type !== plan.type) {
      if (plan.status !== 'draft') throw new HttpError(409, 'Plan type can’t change after it is submitted');
      data.pricing = data.type === 'surgical' ? 'package' : 'non_package';
      assertCanEdit(req, { type: data.type, pricing: data.pricing });
    }
    if (data.followUpOn && data.followUpOn !== plan.followUpOn && data.followUpOn < todayStr()) throw new HttpError(400, 'Follow-up date must be today or later');
    await plan.update(data, { transaction: t });
    await saveItems(t, plan, req.body.items);
    await syncFollowUp(t, req, plan);
  });
  await sendPlan(req, res, req.params.id);
}));

router.post('/plans/:id/submit', allow(...FRONT_DESK), wrap(async (req, res) => {
  await as(req, async (t) => {
    const plan = await TreatmentPlan.findByPk(req.params.id, { include: [{ model: PlanItem, as: 'items' }], transaction: t });
    if (!plan) throw new HttpError(404, 'Plan not found');
    assertCanEdit(req, plan);
    if (plan.status !== 'draft') throw new HttpError(409, 'Plan already submitted');
    if (!plan.items.length) throw new HttpError(400, 'Add at least one treatment item');
    if (plan.pricing === 'package' && !(Number(plan.packageAmount) > 0)) throw new HttpError(400, 'Enter the package amount');
    const open = plan.items.filter((i) => !['done', 'outside'].includes(i.status)).length;
    await plan.update({ status: open ? 'submitted' : 'completed', submittedAt: new Date() }, { transaction: t });
    if (plan.QueueTokenId) await QueueToken.update({ status: 'done', doneAt: new Date() }, { where: { id: plan.QueueTokenId }, transaction: t });
  });
  await sendPlan(req, res, req.params.id);
}));

router.post('/plans/:id/cancel', allow(...FRONT_DESK), wrap(async (req, res) => {
  await as(req, async (t) => {
    const plan = await TreatmentPlan.findByPk(req.params.id, { include: [{ model: PlanItem, as: 'items' }, { model: Payment, as: 'payments' }], transaction: t });
    if (!plan) throw new HttpError(404, 'Plan not found');
    assertCanEdit(req, plan);
    if (plan.items.some((i) => i.done > 0)) throw new HttpError(409, 'Treatment has started; it cannot be cancelled');
    if (plan.payments.length) throw new HttpError(409, 'Payments are recorded on this plan; it cannot be cancelled');
    await plan.update({ status: 'cancelled' }, { transaction: t });
    await FollowUp.update({ status: 'closed' }, { where: { TreatmentPlanId: plan.id, status: { [Op.ne]: 'closed' } }, transaction: t });
  });
  await sendPlan(req, res, req.params.id);
}));

// Surgical: final price, discount, write-off, due date: the doctor only. Non-surgical: reception may
// change item prices and the discount (they enter the plan).
router.patch('/plans/:id/billing', allow(...FRONT_DESK), wrap(async (req, res) => {
  await as(req, async (t) => {
    const plan = await TreatmentPlan.findByPk(req.params.id, { include: [{ model: PlanItem, as: 'items' }], transaction: t, lock: { level: t.LOCK.UPDATE, of: TreatmentPlan } });
    if (!plan) throw new HttpError(404, 'Plan not found');
    assertCanEdit(req, plan);
    const before = { packageAmount: plan.packageAmount, waived: plan.waived, discount: plan.discount, dueDate: plan.dueDate, remindOn: plan.remindOn };
    const upd = planInput({
      packageAmount: req.body.packageAmount, discount: req.body.discount, dueDate: req.body.dueDate, remindOn: req.body.remindOn,
    }, plan);
    for (const k of Object.keys(upd)) if (upd[k] === undefined) delete upd[k];
    if (req.body.waived !== undefined) {
      if (plan.pricing !== 'package') throw new HttpError(400, 'Non-package plans have no due to write off');
      upd.waived = money0(req.body.waived, 'Waived amount') || 0;
    }
    if (plan.pricing === 'package' && upd.packageAmount === null) throw new HttpError(400, 'A package needs an amount');
    if (Array.isArray(req.body.prices)) {
      for (const p of req.body.prices) {
        const it = plan.items.find((i) => i.id === Number(p.id));
        if (!it) throw new HttpError(400, 'Unknown item');
        await it.update({ price: money0(p.price, 'Price') || 0 }, { transaction: t });
      }
    }
    await plan.update(upd, { transaction: t });
    await audit(t, req, 'plan.billing', 'TreatmentPlan', plan.id, { before, after: upd, prices: req.body.prices });
  });
  await sendPlan(req, res, req.params.id);
}));

// ───────────────────────── Staff tasks (plan items) ─────────────────────────
// Who a task can be given to (names only; full user management stays super-admin only).
router.get('/staff', allow(...ASSIGNERS), wrap(async (req, res) => {
  res.json(await User.findAll({ where: { active: true }, attributes: ['id', 'name', 'role'], order: [['name', 'ASC']] }));
}));

const taskInclude = [
  { model: TreatmentPlan, attributes: ['id', 'type', 'status', 'PatientId'], include: [{ model: Patient, attributes: ['id', 'uid', 'code', 'name', 'phone', 'age'] }, { model: User, as: 'doctor', attributes: ['id', 'name'] }] },
  { model: Medicine, attributes: ['id', 'name', 'unit'] },
  { model: User, as: 'assignee', attributes: ['id', 'name'] },
];
// Task lists never carry prices (staff and reception don't need them).
const taskJson = (row) => { const { price, ...rest } = row.toJSON(); return rest; };

router.get('/tasks', wrap(async (req, res) => {
  const where = { '$TreatmentPlan.status$': 'submitted' };
  if (req.user.role === 'receptionist') where.kind = 'medicine';   // reception dispenses prescribed medicines
  else if (req.user.role === 'employee' || req.query.mine) where.AssigneeId = req.user.id;
  if (req.query.kind && KINDS.includes(req.query.kind)) where.kind = req.user.role === 'receptionist' ? 'medicine' : req.query.kind;
  if (req.query.status === 'done') where.status = 'done';
  else if (req.query.status === 'unassigned') where.status = 'pending';
  else where.status = { [Op.notIn]: ['done', 'outside'] };
  if (req.query.patientId) where['$TreatmentPlan.PatientId$'] = Number(req.query.patientId);
  const rows = await PlanItem.findAll({ where, include: taskInclude, order: [[TreatmentPlan, 'submittedAt', 'ASC'], ['sort', 'ASC']], limit: 300 });
  res.json(rows.map(taskJson));
}));

router.post('/tasks/:id/assign', allow(...ASSIGNERS), wrap(async (req, res) => {
  const item = await PlanItem.findByPk(req.params.id, { include: [TreatmentPlan] });
  if (!item) throw new HttpError(404, 'Task not found');
  if (item.TreatmentPlan.status !== 'submitted') throw new HttpError(409, 'Plan is not active');
  if (item.status === 'done' || item.status === 'outside') throw new HttpError(409, 'Nothing to do for this item');
  const user = await User.findByPk(req.body.userId);
  if (!user || !user.active) throw new HttpError(400, 'Choose an active staff member');
  await item.update({ AssigneeId: user.id, status: 'assigned' });
  res.json(taskJson(await PlanItem.findByPk(item.id, { include: taskInclude })));
}));

// Procedure/test: records one session. Medicine: marks it given, which deducts that quantity
// from stock (FEFO). Nothing is deducted for a medicine until it is marked given.
router.post('/tasks/:id/complete', wrap(async (req, res) => {
  const id = await as(req, async (t) => {
    const item = await PlanItem.findByPk(req.params.id, { include: [TreatmentPlan], transaction: t, lock: { level: t.LOCK.UPDATE, of: PlanItem } });
    if (!item) throw new HttpError(404, 'Task not found');
    if (item.TreatmentPlan.status !== 'submitted') throw new HttpError(409, 'Plan is not active');
    if (item.status === 'done') throw new HttpError(409, 'Task is already done');
    if (item.status === 'outside') throw new HttpError(409, 'The patient is buying this outside');
    const receptionDispense = req.user.role === 'receptionist' && item.kind === 'medicine';
    if (req.user.role === 'receptionist' && !receptionDispense) throw new HttpError(403, 'Reception can only dispense medicines');
    if (item.AssigneeId !== req.user.id && !isRole(req, ASSIGNERS) && !receptionDispense) throw new HttpError(403, 'This task is assigned to someone else');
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
    const open = await PlanItem.count({ where: { TreatmentPlanId: item.TreatmentPlanId, status: { [Op.notIn]: ['done', 'outside'] } }, transaction: t });
    if (!open) await TreatmentPlan.update({ status: 'completed' }, { where: { id: item.TreatmentPlanId }, transaction: t });
    return item.id;
  });
  res.json(taskJson(await PlanItem.findByPk(id, { include: taskInclude })));
}));

// ───────────────────────── Payments ─────────────────────────
// Reception records what was received. Package: up to the due. Non-package: the full balance is
// collected per visit (there is never a due). Only the doctor can change the due itself.
router.post('/plans/:id/payments', allow(...FRONT_DESK), wrap(async (req, res) => {
  const amount = num(req.body.amount);
  const mode = req.body.mode || 'cash';
  if (!(amount > 0)) throw new HttpError(400, 'Enter the amount paid');
  if (!PAY_MODES.includes(mode)) throw new HttpError(400, 'Unknown payment mode');
  await as(req, async (t) => {
    const plan = await TreatmentPlan.findByPk(req.params.id, {
      include: [{ model: PlanItem, as: 'items' }, { model: Payment, as: 'payments' }], transaction: t, lock: { level: t.LOCK.UPDATE, of: TreatmentPlan },
    });
    if (!plan) throw new HttpError(404, 'Plan not found');
    if (plan.type === 'surgical' && !isDoctor(req)) throw new HttpError(403, 'Surgical payments are recorded by the doctor');
    if (plan.status === 'draft' || plan.status === 'cancelled') throw new HttpError(409, 'Plan is not submitted');
    const tot = money.totals(plan);
    const limit = plan.pricing === 'package' ? tot.due : tot.balance;
    if (amount > limit + 0.001) throw new HttpError(400, plan.pricing === 'package' ? `Only ₹${limit} is due on this plan` : `Only ₹${limit} is left to collect on this plan`);
    await Payment.create({ amount, mode, note: req.body.note, TreatmentPlanId: plan.id, PatientId: plan.PatientId, UserId: req.user.id }, { transaction: t });
  });
  await sendPlan(req, res, req.params.id, 201);
}));

router.get('/payments', allow(...FRONT_DESK), wrap(async (req, res) => {
  const where = {};
  const from = req.query.from || todayStr();
  where.createdAt = { [Op.gte]: dayRange(from).start, [Op.lt]: dayRange(req.query.to || from).end };
  if (!isDoctor(req)) where['$TreatmentPlan.type$'] = { [Op.ne]: 'surgical' };
  res.json(await Payment.findAll({
    where, include: [{ model: Patient, attributes: ['id', 'uid', 'code', 'name'] }, { model: User, attributes: ['id', 'name'] }, { model: TreatmentPlan, attributes: ['id', 'type', 'pricing'] }],
    order: [['createdAt', 'DESC']], limit: 500,
  }));
}));

// ───────────────────────── Follow-ups (call / WhatsApp) ─────────────────────────
// Reception's list shows follow-ups from a week before they are due. Each call, WhatsApp message or
// status change is logged; the doctor sees the whole activity feed. Surgical follow-ups carry the
// patient and the date only, never money.
const followUpInclude = [
  { model: Patient, attributes: ['id', 'uid', 'code', 'name', 'age', 'gender', 'phone'] },
  { model: TreatmentPlan, attributes: ['id', 'type', 'status'] },
  { model: FollowUpLog, as: 'logs', include: [{ model: User, attributes: ['id', 'name', 'role'] }] },
];
const OUTCOME_LABEL = {
  confirmed: 'Appointment confirmed', not_picked: 'Call not picked', not_connecting: 'Call not connecting',
  switched_off: 'Phone switched off', call_later: 'Asked to call later', wrong_number: 'Wrong number',
  not_interested: 'Not interested', visited: 'Visited clinic', whatsapp_sent: 'WhatsApp message sent', other: 'Other',
};
const CLOSES = ['visited', 'not_interested', 'wrong_number'];
const longDate = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
function followUpMessage(fu) {
  const p = fu.Patient || {};
  const when = fu.appointmentOn || fu.dueOn;
  const id = p.uid || p.code;
  return fu.appointmentOn
    ? `Hello ${p.name}, this is NexGen Hair Clinic. Your follow-up appointment is confirmed for ${longDate(when)}. Patient ID: ${id}. Please reply here if you need to change it. Thank you!`
    : `Hello ${p.name}, this is NexGen Hair Clinic. Your follow-up visit is due on ${longDate(when)}. Please reply with a convenient day and time to visit. Patient ID: ${id}. Thank you!`;
}
function followUpJson(fu) {
  const j = fu.toJSON();
  const phone = String(j.Patient?.phone || '').replace(/\D/g, '');
  const message = followUpMessage(fu);
  const today = todayStr();
  return {
    ...j,
    planType: j.TreatmentPlan?.type || null,
    outcomeLabel: j.outcome ? OUTCOME_LABEL[j.outcome] : null,
    overdue: j.status === 'open' && j.dueOn < today,
    message,
    whatsappUrl: phone ? `https://wa.me/${phone.length === 10 ? '91' + phone : phone}?text=${encodeURIComponent(message)}` : null,
    logs: (j.logs || []).map((l) => ({ ...l, outcomeLabel: OUTCOME_LABEL[l.outcome] })),
  };
}

router.get('/followup-outcomes', wrap(async (req, res) => res.json(FOLLOWUP_OUTCOMES.map((k) => ({ key: k, label: OUTCOME_LABEL[k], closes: CLOSES.includes(k), needsDate: k === 'confirmed' })))));

// view=upcoming (default): open or confirmed, due within the next 7 days or overdue.
// view=closed / all, and from / to (dueOn) for history.
router.get('/followups', allow(...FRONT_DESK), wrap(async (req, res) => {
  const today = todayStr();
  const where = {};
  const view = req.query.view || 'upcoming';
  if (view === 'upcoming') {
    const until = addDays(today, 7);
    where.status = { [Op.in]: ['open', 'confirmed'] };
    where[Op.or] = [{ dueOn: { [Op.lte]: until } }, { appointmentOn: { [Op.lte]: until } }];
  } else if (view === 'closed') where.status = 'closed';
  if (isDate(req.query.from)) where.dueOn = { ...(where.dueOn || {}), [Op.gte]: req.query.from };
  if (isDate(req.query.to)) where.dueOn = { ...(where.dueOn || {}), [Op.lte]: req.query.to };
  if (req.query.patientId) where.PatientId = Number(req.query.patientId);
  const rows = await FollowUp.findAll({
    where, include: followUpInclude,
    order: [['dueOn', 'ASC'], [{ model: FollowUpLog, as: 'logs' }, 'createdAt', 'DESC']], limit: 500,
  });
  res.json(rows.map(followUpJson));
}));

// A follow-up not tied to a plan date (or a second one). Surgical plan follow-ups: the doctor's call.
router.post('/followups', allow(...FRONT_DESK), wrap(async (req, res) => {
  const { patientId, planId, dueOn } = req.body;
  if (!isDate(dueOn) || dueOn < todayStr()) throw new HttpError(400, 'Choose a follow-up date (today or later)');
  const p = await Patient.findByPk(patientId);
  if (!p) throw new HttpError(400, 'Choose a patient');
  let plan = null;
  if (planId) {
    plan = await TreatmentPlan.findOne({ where: { id: planId, PatientId: p.id } });
    if (!plan) throw new HttpError(400, 'Plan not found for this patient');
    if (plan.type === 'surgical' && !isDoctor(req)) throw new HttpError(403, 'Surgical follow-ups are set by the doctor');
  }
  const fu = await FollowUp.create({ dueOn, reason: String(req.body.reason || '').trim() || 'Follow-up', PatientId: p.id, TreatmentPlanId: plan?.id, CreatedById: req.user.id });
  res.status(201).json(followUpJson(await FollowUp.findByPk(fu.id, { include: followUpInclude })));
}));

// Record what happened: a call outcome, a WhatsApp message, or a visit.
router.post('/followups/:id/log', allow(...FRONT_DESK), wrap(async (req, res) => {
  const { outcome, appointmentOn } = req.body;
  if (!FOLLOWUP_OUTCOMES.includes(outcome)) throw new HttpError(400, 'Choose what happened');
  if (outcome === 'confirmed' && (!isDate(appointmentOn) || appointmentOn < todayStr())) throw new HttpError(400, 'Choose the appointment date (today or later)');
  const channel = outcome === 'whatsapp_sent' ? 'whatsapp' : outcome === 'visited' ? 'visit' : 'call';
  await sequelizeTx(async (t) => {
    const fu = await FollowUp.findByPk(req.params.id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!fu) throw new HttpError(404, 'Follow-up not found');
    if (fu.status === 'closed' && outcome !== 'visited') throw new HttpError(409, 'This follow-up is closed');
    const upd = { outcome, lastContactAt: new Date() };
    if (outcome === 'confirmed') Object.assign(upd, { status: 'confirmed', appointmentOn });
    if (CLOSES.includes(outcome)) upd.status = 'closed';
    if (outcome !== 'whatsapp_sent') await fu.update(upd, { transaction: t });
    else await fu.update({ lastContactAt: upd.lastContactAt, outcome: fu.outcome || outcome }, { transaction: t });
    await FollowUpLog.create({
      outcome, channel, note: String(req.body.note || '').trim() || null, appointmentOn: outcome === 'confirmed' ? appointmentOn : null,
      FollowUpId: fu.id, PatientId: fu.PatientId, UserId: req.user.id,
    }, { transaction: t });
  });
  res.status(201).json(followUpJson(await FollowUp.findByPk(req.params.id, { include: followUpInclude, order: [[{ model: FollowUpLog, as: 'logs' }, 'createdAt', 'DESC']] })));
}));

// Move the follow-up date (e.g. patient asked to come later).
router.patch('/followups/:id', allow(...FRONT_DESK), wrap(async (req, res) => {
  const fu = await FollowUp.findByPk(req.params.id, { include: [TreatmentPlan] });
  if (!fu) throw new HttpError(404, 'Follow-up not found');
  const { dueOn } = req.body;
  if (!isDate(dueOn) || dueOn < todayStr()) throw new HttpError(400, 'Choose a date (today or later)');
  await fu.update({ dueOn, status: 'open', appointmentOn: null });
  await FollowUpLog.create({ outcome: 'other', channel: 'call', note: `Follow-up moved to ${dueOn}${req.body.note ? ': ' + req.body.note : ''}`, FollowUpId: fu.id, PatientId: fu.PatientId, UserId: req.user.id });
  res.json(followUpJson(await FollowUp.findByPk(fu.id, { include: followUpInclude })));
}));

// The doctor's view of reception's follow-up work.
router.get('/followups/activity', allow(...DOCTOR), wrap(async (req, res) => {
  const from = isDate(req.query.from) ? req.query.from : addDays(todayStr(), -6);
  const to = isDate(req.query.to) ? req.query.to : todayStr();
  const logs = await FollowUpLog.findAll({
    where: { createdAt: { [Op.gte]: dayRange(from).start, [Op.lt]: dayRange(to).end } },
    include: [
      { model: User, attributes: ['id', 'name', 'role'] },
      { model: Patient, attributes: ['id', 'uid', 'code', 'name', 'phone'] },
      { model: FollowUp, attributes: ['id', 'dueOn', 'status', 'appointmentOn', 'reason'], include: [{ model: TreatmentPlan, attributes: ['id', 'type'] }] },
    ],
    order: [['createdAt', 'DESC']], limit: 500,
  });
  const byOutcome = {};
  for (const l of logs) byOutcome[l.outcome] = (byOutcome[l.outcome] || 0) + 1;
  const today = todayStr();
  const [pending, overdue] = await Promise.all([
    FollowUp.count({ where: { status: { [Op.in]: ['open', 'confirmed'] }, dueOn: { [Op.lte]: addDays(today, 7) } } }),
    FollowUp.count({ where: { status: 'open', dueOn: { [Op.lt]: today } } }),
  ]);
  res.json({
    from, to, pending, overdue,
    summary: Object.entries(byOutcome).map(([k, n]) => ({ outcome: k, label: OUTCOME_LABEL[k], count: n })).sort((a, b) => b.count - a.count),
    logs: logs.map((l) => ({ ...l.toJSON(), outcomeLabel: OUTCOME_LABEL[l.outcome] })),
  });
}));

module.exports = { router, totals: money.totals, planInclude, similarName };
