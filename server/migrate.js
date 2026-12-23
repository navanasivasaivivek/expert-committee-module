/**
 * Minimal migration runner.
 *   db/migrations/V###__name.sql  - applied once, in order
 *   db/migrations/R__name.sql     - re-applied whenever the file's checksum changes (procedures)
 * Run:  npm run migrate     (uses ADMIN_DATABASE_URL / DATABASE_URL)
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');
const cfg = require('./config');

async function migrate(url = cfg.adminDatabaseUrl, log = console.log) {
  const dir = path.join(__dirname, '..', 'db', 'migrations');
  const files = fs.readdirSync(dir).filter(f => /^(V\d+|R)__.+\.sql$/.test(f)).sort();
  const c = new Client({ connectionString: url, ssl: cfg.dbSsl ? { rejectUnauthorized: false } : undefined });
  await c.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727001)');         // one migrator at a time
    await c.query('CREATE SCHEMA IF NOT EXISTS ec');
    await c.query(`CREATE TABLE IF NOT EXISTS ec.schema_migrations(
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Map((await c.query('SELECT name, checksum FROM ec.schema_migrations')).rows.map(r => [r.name, r.checksum]));

    // versioned first (in order), then repeatable
    const ordered = [...files.filter(f => f.startsWith('V')), ...files.filter(f => f.startsWith('R'))];
    for (const f of ordered) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      const sum = crypto.createHash('sha256').update(sql).digest('hex');
      const repeatable = f.startsWith('R__');
      if (done.has(f)) {
        if (!repeatable && done.get(f) !== sum) throw new Error(`Applied migration ${f} was modified - add a new V file instead`);
        if (!repeatable || done.get(f) === sum) continue;
      }
      log(`applying ${f}`);
      await c.query('BEGIN');
      try {
        await c.query(sql);
        await c.query(`INSERT INTO ec.schema_migrations(name, checksum) VALUES ($1,$2)
                       ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now()`, [f, sum]);
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK'); throw new Error(`${f}: ${e.message}`); }
    }
    if (cfg.appDbPassword) {                                   // least-privilege login for the app
      const { rows: [{ stmt }] } = await c.query(`SELECT format(
        CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ec_app')
             THEN 'ALTER ROLE ec_app LOGIN PASSWORD %L'
             ELSE 'CREATE ROLE ec_app LOGIN PASSWORD %L IN ROLE ec_app_group' END, $1::text) AS stmt`, [cfg.appDbPassword]);
      await c.query(stmt);
      await c.query('GRANT ec_app_group TO ec_app');
      log('login role ec_app is ready');
    }
    log('database is up to date');
  } finally {
    await c.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    await c.end();
  }
}

module.exports = { migrate };
if (require.main === module) migrate().catch(e => { console.error(e.message); process.exit(1); });
