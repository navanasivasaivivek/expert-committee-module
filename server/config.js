// All settings come from environment variables (see .env.example).
const env = process.env;
module.exports = {
  port: +env.PORT || 3000,
  databaseUrl: env.DATABASE_URL || 'postgres://localhost:5432/expert_committee',
  // owner/migration connection (needs DDL rights); falls back to DATABASE_URL
  adminDatabaseUrl: env.ADMIN_DATABASE_URL || env.DATABASE_URL || 'postgres://localhost:5432/expert_committee',
  appDbPassword: env.APP_DB_PASSWORD || '',    // if set, migrate creates/updates login role ec_app with it
  dbSsl: env.DB_SSL === 'true',
  poolMax: +env.DB_POOL_MAX || 10,
  sessionHours: +env.SESSION_HOURS || 8,
  trustProxy: env.TRUST_PROXY || '',          // e.g. "1" when behind nginx / a load balancer
  isProd: env.NODE_ENV === 'production',
};
