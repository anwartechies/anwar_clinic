// Additive schema upgrades for databases created by an older version of this module.
// sync() creates missing tables but never touches existing ones, so here we only ADD:
// missing columns (all new columns are nullable or have defaults) and new enum values.
// Nothing is ever altered, renamed or dropped.
const env = require('../config/env');
const { Op } = require('sequelize');
const { sequelize, ROLES, Patient, TreatmentPlan, PlanItem } = require('../models');
const { installGuards, asRole } = require('./guard');
const patientId = require('./patientId');

const q = (s) => `"${String(s).replace(/"/g, '')}"`;

async function migrate() {
  const schema = env.db.schema;
  const qi = sequelize.getQueryInterface();

  // New roles on the existing Users.role enum. ADD VALUE cannot run inside a transaction.
  const [types] = await sequelize.query(
    `SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = :schema AND t.typname = 'enum_Users_role'`,
    { replacements: { schema } },
  );
  if (types.length) {
    for (const r of ROLES) await sequelize.query(`ALTER TYPE ${q(schema)}.${q('enum_Users_role')} ADD VALUE IF NOT EXISTS '${r}'`);
  }

  for (const model of Object.values(sequelize.models)) {
    const table = { tableName: model.getTableName().tableName || model.tableName, schema };
    let existing;
    try { existing = await qi.describeTable(table); } catch { continue; }
    for (const [name, attr] of Object.entries(model.getAttributes())) {
      const col = attr.field || name;
      if (existing[col]) continue;
      const def = { ...attr };
      delete def.Model; delete def.fieldName; delete def._modelAttribute; delete def.references;
      if (def.allowNull === false && def.defaultValue === undefined) def.allowNull = true; // never fail on old rows
      await qi.addColumn(table, col, def);
      console.log(`[Stockroom] Added column ${model.name}.${col}`);
    }
  }
  // One patient ID per patient, unique across the clinic (enforced by the database).
  await sequelize.query(`CREATE UNIQUE INDEX IF NOT EXISTS "Patients_uid_unique" ON ${q(schema)}."Patients" (uid)`);

  await asRole('system', async (t) => {
    // Existing patients get an ID from the month they were first registered, oldest first.
    const missing = await Patient.findAll({ where: { uid: null }, order: [['createdAt', 'ASC'], ['id', 'ASC']], transaction: t });
    for (const p of missing) {
      const ist = new Date(new Date(p.createdAt).getTime() + 330 * 60000).toISOString().slice(0, 10);
      await p.update({ uid: await patientId.next(t, ist) }, { transaction: t, hooks: false });
    }
    if (missing.length) console.log(`[Stockroom] Gave patient IDs to ${missing.length} existing patients`);

    // Plans from before packages existed: hair transplant becomes a package at its current total.
    const old = await TreatmentPlan.findAll({
      where: { type: 'surgical', packageAmount: null, status: { [Op.ne]: 'cancelled' } },
      include: [{ model: PlanItem, as: 'items', attributes: ['price'] }], transaction: t,
    });
    for (const p of old) {
      const total = p.items.reduce((s, i) => s + Number(i.price || 0), 0) - Number(p.discount || 0);
      await p.update({ pricing: 'package', packageAmount: Math.max(0, total), discount: 0 }, { transaction: t });
    }
  });

  await installGuards();
}

module.exports = { migrate };
