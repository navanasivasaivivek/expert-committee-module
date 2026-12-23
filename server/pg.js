const { Pool, types } = require('pg');
const cfg = require('./config');

types.setTypeParser(1082, v => v);            // DATE -> 'YYYY-MM-DD' string (no timezone shifts)
types.setTypeParser(1700, v => parseFloat(v)); // NUMERIC -> number

function makePool(url, max) {
  return new Pool({ connectionString: url, max, ssl: cfg.dbSsl ? { rejectUnauthorized: false } : undefined,
                    idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000 });
}

const pool = makePool(cfg.databaseUrl, cfg.poolMax);
pool.on('error', e => console.error('Idle PG client error', e.message));

const query = (text, params) => pool.query(text, params);

/** CALL ec.sp_xxx(...) - INOUT result is the last argument; returns the jsonb. */
async function call(proc, args) {
  const ph = args.map((_, i) => `$${i + 1}`).join(', ');
  const r = await pool.query(`CALL ec.${proc}(${ph}, NULL::jsonb)`, args);
  return r.rows[0].p_result;
}

/** SELECT ec.fn_xxx(...) returning jsonb */
async function fn(name, args) {
  const ph = args.map((_, i) => `$${i + 1}`).join(', ');
  const r = await pool.query(`SELECT ec.${name}(${ph}) AS r`, args);
  return r.rows[0].r;
}

module.exports = { pool, query, call, fn, makePool };
