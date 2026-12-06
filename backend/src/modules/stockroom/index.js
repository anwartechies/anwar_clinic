// Stockroom: the PIN-based inventory API used by the Nexgen mobile app.
// Mounted by src/app.ts at /api/stockroom; tables live in the "stockroom" schema.
// Configured only through STOCKROOM_* env vars (see backend/.env.example).
module.exports = require('./app');
