const { Sequelize } = require('sequelize');
const env = require('./env');

// Own connection pool, scoped to its own schema: tables and enum types are created as
// "<schema>"."Users" etc., so they never collide with the host app's tables.
const sequelize = new Sequelize(env.db.name, env.db.user, env.db.password, {
  host: env.db.host,
  port: env.db.port,
  dialect: 'postgres',
  logging: false,
  timezone: env.timezone,
  define: { schema: env.db.schema },
  pool: { max: 5, min: 0, idle: 10000 },
  dialectOptions: env.db.ssl ? { ssl: { require: true, rejectUnauthorized: false } } : {},
});

module.exports = sequelize;
