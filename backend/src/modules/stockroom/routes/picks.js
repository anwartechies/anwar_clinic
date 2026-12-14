// Employee pickups (visits). Stock deduction lives in services/stock.js; patients in routes/clinic.js.
const router = require('express').Router();
const { Op } = require('sequelize');
const { sequelize, Patient, Visit, PickItem, Batch, Medicine, User } = require('../models');
const { wrap, HttpError } = require('../middleware/errors');
const { dayRange } = require('../services/dates');
const { FEFO, usableWhere, issue } = require('../services/stock');

// Which batch will the app pick for this medicine?
router.get('/picks/suggest/:medicineId', wrap(async (req, res) => {
  const batches = await Batch.findAll({ where: usableWhere(req.params.medicineId), order: FEFO });
  res.json({ batches, total: batches.reduce((s, b) => s + b.qty, 0) });
}));

router.post('/visits', wrap(async (req, res) => {
  const { patientId, items, note } = req.body;
  if (!patientId) throw new HttpError(400, 'Choose a patient');
  if (!Array.isArray(items) || !items.length) throw new HttpError(400, 'Add at least one medicine');

  const visit = await sequelize.transaction((t) => issue(t, { userId: req.user.id, patientId, items, note }));
  res.status(201).json(await loadVisit(visit.id));
}));

const visitInclude = [
  { model: User, attributes: ['id', 'name', 'role'] },
  Patient,
  { model: PickItem, as: 'items', include: [Medicine, { model: Batch, attributes: ['id', 'batchNo', 'expiry'] }] },
];
const loadVisit = (id) => Visit.findByPk(id, { include: visitInclude });

router.get('/visits', wrap(async (req, res) => {
  const where = {};
  if (req.user.role === 'employee' || req.query.mine) where.UserId = req.user.id;
  else if (req.query.userId) where.UserId = req.query.userId;
  if (req.query.date) {
    const { start, end } = dayRange(req.query.date);
    where.createdAt = { [Op.gte]: start, [Op.lt]: end };
  } else if (req.query.from || req.query.to) {
    where.createdAt = {};
    if (req.query.from) where.createdAt[Op.gte] = dayRange(req.query.from).start;
    if (req.query.to) where.createdAt[Op.lt] = dayRange(req.query.to).end;
  }
  if (req.query.patientId) where.PatientId = req.query.patientId;
  res.json(await Visit.findAll({
    where, include: visitInclude, order: [['createdAt', 'DESC']], limit: Math.min(Number(req.query.limit || 100), 500),
  }));
}));

module.exports = router;
