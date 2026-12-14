// Stockroom: the PIN-based clinic & inventory API used by the Nexgen mobile app.
// Embedded: the clinic backend mounts require('./modules/stockroom').router at /api/stockroom.
// Standalone (local dev): `node src/index.js` serves the same router at /api.
const app = require('./app');

if (require.main === module) {
  const express = require('express');
  const env = require('./config/env');
  const server = express();
  server.use(require('morgan')('dev'));
  server.use('/api', app.router);
  app.init()
    .then(() => server.listen(env.port, '0.0.0.0', () => console.log(`API ready on http://localhost:${env.port}/api`)))
    .catch((e) => { console.error('Failed to start:', e.message); process.exit(1); });
}

module.exports = app;
