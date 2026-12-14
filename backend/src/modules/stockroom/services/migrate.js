// Additive schema upgrades for databases created by an older version of this module.
// sync() creates missing tables but never touches existing ones, so here we only ADD:
// missing columns (all new columns are nullable or have defaults) and new enum values.
// Nothing is ever altered, renamed or dropped.
const env = require('../config/env');
const { sequelize, ROLES } = require('../models');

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
}

module.exports = { migrate };
