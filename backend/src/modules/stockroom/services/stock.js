// Stock issue, shared by employee pickups and treatment-plan dispensing.
// FEFO: "use first" batches, then the batch that expires soonest. Expired batches are never issued.
const { Op } = require('sequelize');
const { Patient, Visit, PickItem, Batch, Medicine } = require('../models');
const { HttpError } = require('../middleware/errors');
const { todayStr } = require('./dates');

const FEFO = [['useFirst', 'DESC'], ['expiry', 'ASC'], ['id', 'ASC']];
const usableWhere = (medicineId) => ({
  MedicineId: medicineId, status: 'active', qty: { [Op.gt]: 0 }, expiry: { [Op.gte]: todayStr() },
});

// Creates one Visit for `userId` and deducts every item. Must run inside transaction `t`.
async function issue(t, { userId, patientId, items, note }) {
  const patient = await Patient.findByPk(patientId, { transaction: t });
  if (!patient) throw new HttpError(400, 'Patient not found');
  if (!Array.isArray(items) || !items.length) throw new HttpError(400, 'Add at least one medicine');
  const v = await Visit.create({ UserId: userId, PatientId: patient.id, note }, { transaction: t });
  for (const it of items) {
    let need = Number(it.qty);
    if (!Number.isInteger(need) || need <= 0) throw new HttpError(400, 'Quantity must be a positive number');
    const med = await Medicine.findByPk(it.medicineId, { transaction: t });
    if (!med) throw new HttpError(400, 'Medicine not found');
    const batches = await Batch.findAll({ where: usableWhere(med.id), order: FEFO, transaction: t, lock: t.LOCK.UPDATE });
    const available = batches.reduce((s, b) => s + b.qty, 0);
    if (available < need) throw new HttpError(409, `Only ${available} ${med.unit.toLowerCase()} of ${med.name} in stock`);
    for (const b of batches) {
      if (!need) break;
      const take = Math.min(need, b.qty);
      b.qty -= take;
      await b.save({ transaction: t });
      await PickItem.create({
        VisitId: v.id, BatchId: b.id, MedicineId: med.id, qty: take, unitPrice: b.price ?? med.price,
      }, { transaction: t });
      need -= take;
    }
  }
  patient.changed('updatedAt', true);
  await patient.save({ transaction: t });
  return v;
}

module.exports = { FEFO, usableWhere, issue };
