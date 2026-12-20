// Inventory API as a self-contained Express router.
// Everything (CORS, helmet, body parsing, auth, 404, error handling) is scoped to this router,
// so mounting it inside another app does not change that app's middleware or behaviour.
//
// Host usage (see src/app.ts and src/server.ts):
//   app.use('/api/stockroom', stockroom.router);   // before the pharmacy module's catch-all /api
//   stockroom.init().catch(err => console.error('[Stockroom] init failed:', err.message));
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const env = require('./config/env');
const bcrypt = require('bcryptjs');
const { sequelize, User } = require('./models');
const { auth, allow } = require('./middleware/auth');
const { errorHandler, wrap } = require('./middleware/errors');
const { migrate } = require('./services/migrate');
const dashboard = require('./services/dashboard');

const DASHBOARD = ['super_admin', 'doctor', 'receptionist'];
const DOCTOR = ['super_admin', 'doctor'];

let ready = false;

function createRouter() {
  const r = express.Router();
  // Until init() succeeds the module answers 503 instead of touching the database.
  r.use((req, res, next) => (ready ? next() : res.status(503).json({ error: 'Stockroom is starting or unavailable' })));
  r.use(helmet());
  r.use(cors({ origin: env.corsOrigin === '*' ? true : env.corsOrigin.split(','), credentials: true }));
  r.use(express.json({ limit: '1mb' }));

  r.get('/health', (req, res) => res.json({ ok: true, module: 'stockroom' }));
  r.use('/auth', require('./routes/auth').router);
  r.use('/users', auth, require('./routes/users'));
  r.use('/reports', auth, require('./routes/reports'));
  r.get('/dashboard', auth, allow(...DASHBOARD), wrap(async (req, res) => res.json(await dashboard.summary(req.query.range, req.user, req.query))));
  r.get('/dashboard/dues', auth, allow(...DOCTOR), wrap(async (req, res) => res.json(await dashboard.dues(req.user))));
  r.use('/', auth, require('./routes/clinic').router);
  r.use('/', auth, require('./routes/catalog'));
  r.use('/', auth, require('./routes/picks'));
  r.use((req, res) => res.status(404).json({ error: 'Not found' }));
  r.use(errorHandler);
  return r;
}

// Connects and creates missing tables in the module's own schema. Never touches other schemas.
async function init() {
  if (process.env.NODE_ENV === 'production' && (env.jwtSecret === 'dev-access' || env.jwtRefreshSecret === 'dev-refresh')) {
    throw new Error('STOCKROOM_JWT_SECRET and STOCKROOM_JWT_REFRESH_SECRET must be set in production');
  }
  await sequelize.authenticate();
  await sequelize.query(`CREATE SCHEMA IF NOT EXISTS "${env.db.schema.replace(/"/g, '')}"`);
  await sequelize.sync({ alter: env.dbAlter });
  await migrate();
  // First Super Admin, only when the stockroom has no users yet. Remove the PIN env var afterwards.
  const mobile = (process.env.STOCKROOM_ADMIN_MOBILE || '').trim();
  const pin = process.env.STOCKROOM_ADMIN_PIN;
  if (mobile && pin && !(await User.count())) {
    await User.create({ name: 'Super Admin', mobile, role: 'super_admin', pinHash: await bcrypt.hash(String(pin), 10) });
    console.log(`[Stockroom] Created first Super Admin ${mobile}. Remove STOCKROOM_ADMIN_PIN from the env now.`);
  }
  ready = true;
}

module.exports = { router: createRouter(), createRouter, init, sequelize };
