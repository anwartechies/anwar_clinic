// Config for the inventory module.
// The module's own .env file is read privately (never written into process.env), so when this
// module is mounted inside another server it cannot change that server's environment.
// Values in process.env take precedence only when prefixed with STOCKROOM_ (e.g. STOCKROOM_DB_HOST), so a
// host server's DB_HOST / JWT_SECRET / PORT are never picked up by mistake.
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

const file = path.resolve(__dirname, '../../.env');
const local = fs.existsSync(file) ? dotenv.parse(fs.readFileSync(file)) : {};
const get = (key, def) => process.env[`STOCKROOM_${key}`] ?? local[`STOCKROOM_${key}`] ?? local[key] ?? def;

module.exports = {
  port: Number(get('PORT', 4000)),
  db: {
    host: get('DB_HOST', 'localhost'),
    port: Number(get('DB_PORT', 5432)),
    name: get('DB_NAME', 'nexgen_inventory'),
    user: get('DB_USER', 'postgres'),
    password: get('DB_PASSWORD', ''),
    // All inventory tables live in this Postgres schema, separate from the host app's tables.
    // Not "inventory": the clinic backend's pharmacy module already owns that schema.
    schema: get('DB_SCHEMA', 'stockroom'),
    ssl: get('DB_SSL', '0') === '1',
  },
  dbAlter: get('DB_ALTER', '0') === '1',
  jwtSecret: get('JWT_SECRET', 'dev-access'),
  jwtRefreshSecret: get('JWT_REFRESH_SECRET', 'dev-refresh'),
  corsOrigin: get('CORS_ORIGIN', '*'),
  timezone: get('TZ_OFFSET', '+05:30'),
  allowSeed: get('ALLOW_SEED', '0') === '1',
  // Patient IDs: NG-<BRANCH>-<YYMM>-<SEQ>-<CHECK>. Prefix is per clinic, branch per location.
  idPrefix: String(get('PATIENT_ID_PREFIX', 'NG')).toUpperCase(),
  branch: String(get('BRANCH_CODE', 'PAT01')).toUpperCase(),
};
