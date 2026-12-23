const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const path = require('path');
const cfg = require('./config');
const pg = require('./pg');
const pw = require('./password');

const app = express();
if (cfg.trustProxy) app.set('trust proxy', /^\d+$/.test(cfg.trustProxy) ? +cfg.trustProxy : cfg.trustProxy);
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"],
                  imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], objectSrc: ["'none'"],
                  frameAncestors: ["'none'"], baseUri: ["'self'"], formAction: ["'self'"] },
  },
  hsts: cfg.isProd,                         // only send HSTS when you really serve HTTPS
}));
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: cfg.isProd ? '1h' : 0 }));

app.get('/healthz', async (req, res) => {
  try { await pg.query('SELECT 1'); res.json({ ok: true }); } catch { res.status(503).json({ ok: false }); }
});

// ---------- helpers ----------
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const bearer = req => (req.headers.authorization || '').replace(/^Bearer /, '');
const idParam = req => {
  if (!/^\d{1,15}$/.test(req.params.id)) { const e = new Error('Invalid id'); e.status = 400; throw e; }
  return req.params.id;
};

/** Map DB errors to HTTP. Procedures raise SQLSTATE ECnnn where nnn is the HTTP status. */
function toHttp(e) {
  if (e.status) return [e.status, e.message];
  if (/^EC\d{3}$/.test(e.code || '')) return [+e.code.slice(2), e.message];
  if (e.code === '23505') return [409, 'Duplicate record'];
  if ((e.code || '').startsWith('22') || (e.code || '').startsWith('23')) return [400, 'Invalid value in the request'];
  return [500, 'Internal error'];
}
const wrap = fn => async (req, res) => {
  try { res.json(await fn(req)); } catch (e) {
    const [status, msg] = toHttp(e);
    if (status === 500) console.error(e);
    res.status(status).json({ error: msg });
  }
};

// ---------- auth ----------
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: true,
  standardHeaders: true, legacyHeaders: false, message: { error: 'Too many failed log-ins. Try again in 15 minutes.' } });
const DUMMY_HASH = pw.hash('not-a-real-password');          // keeps timing equal for unknown users

app.post('/api/login', loginLimiter, wrap(async req => {
  const { empno, password } = req.body || {};
  const u = (await pg.query('SELECT empno,name,role,dept,pw_hash,active FROM ec.users WHERE empno = $1', [String(empno ?? '')])).rows[0];
  const ok = pw.verify(String(password ?? ''), u ? u.pw_hash : DUMMY_HASH) && u && u.active;
  if (!ok) { const e = new Error('Invalid employee number or password'); e.status = 401; throw e; }
  const token = crypto.randomBytes(32).toString('hex');
  await pg.query(`INSERT INTO ec.sessions(token_hash, empno, expires_at) VALUES ($1,$2, now() + make_interval(hours => $3))`,
                 [sha(token), u.empno, cfg.sessionHours]);
  pg.query('DELETE FROM ec.sessions WHERE expires_at < now()').catch(() => {});   // housekeeping
  return { token, user: { empno: u.empno, name: u.name, role: u.role, dept: u.dept } };
}));

async function auth(req, res, next) {
  try {
    const t = bearer(req);
    const u = t && (await pg.query(`SELECT u.empno,u.name,u.role,u.dept FROM ec.sessions s
                                    JOIN ec.users u ON u.empno = s.empno
                                    WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`, [sha(t)])).rows[0];
    if (!u) return res.status(401).json({ error: 'Please log in' });
    req.user = u;
    next();
  } catch (e) { console.error(e); res.status(500).json({ error: 'Internal error' }); }
}

const api = express.Router();
api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
api.use(auth);

api.post('/logout', wrap(async req => { await pg.query('DELETE FROM ec.sessions WHERE token_hash = $1', [sha(bearer(req))]); return { ok: true }; }));
api.get('/me', wrap(async req => req.user));

api.post('/change-password', wrap(async req => {
  const { current, next } = req.body || {};
  const row = (await pg.query('SELECT pw_hash FROM ec.users WHERE empno = $1', [req.user.empno])).rows[0];
  if (!pw.verify(String(current ?? ''), row.pw_hash)) { const e = new Error('Current password is wrong'); e.status = 400; throw e; }
  const bad = pw.policyError(next);
  if (bad) { const e = new Error(bad); e.status = 400; throw e; }
  await pg.query('UPDATE ec.users SET pw_hash = $2 WHERE empno = $1', [req.user.empno, pw.hash(next)]);
  await pg.query('DELETE FROM ec.sessions WHERE empno = $1 AND token_hash <> $2', [req.user.empno, sha(bearer(req))]);
  return { ok: true };
}));

// ---------- business API: every route is a single procedure/function call ----------
const me = req => req.user.empno;
api.get('/masters',            wrap(req => pg.fn('fn_masters', [me(req)])));
api.get('/proposals',          wrap(req => pg.fn('fn_list_proposals', [me(req), req.query.status || null, req.query.dept || null])));
api.get('/proposals/:id',      wrap(req => pg.fn('fn_get_proposal', [me(req), idParam(req)])));
api.get('/proposals/:id/audit', wrap(req => pg.fn('fn_proposal_audit', [me(req), idParam(req)])));
api.post('/proposals',         wrap(req => pg.call('sp_put_up', [me(req), JSON.stringify(req.body || {})])));                       // screen 1
api.post('/proposals/:id/hod-submit', wrap(req => pg.call('sp_hod_submit', [me(req), idParam(req), req.body?.remarks ?? null]))); // screen 2
api.post('/proposals/:id/hod-return', wrap(req => pg.call('sp_hod_return', [me(req), idParam(req), req.body?.remarks ?? null])));
api.post('/proposals/:id/approve',    wrap(req => pg.call('sp_committee_approve', [me(req), idParam(req), req.body?.recommendation ?? null]))); // screen 3
api.post('/proposals/:id/send-back',  wrap(req => pg.call('sp_committee_send_back', [me(req), idParam(req), req.body?.recommendation ?? null])));
api.get('/lookup-ref',         wrap(req => pg.fn('fn_lookup_ref', [me(req), String(req.query.dept ?? ''), String(req.query.exp_ref_no ?? '')])));
api.post('/work-orders',       wrap(req => pg.call('sp_generate_work_order', [me(req), JSON.stringify(req.body || {})])));          // screen 4
api.get('/work-orders',        wrap(req => pg.fn('fn_list_work_orders', [me(req), req.query.fin_year || null])));                   // screen 5
api.get('/work-orders/:id',    wrap(req => pg.fn('fn_get_work_order', [me(req), idParam(req)])));

app.use('/api', api);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {                        // bad JSON etc.
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON' });
  console.error(err); res.status(500).json({ error: 'Internal error' });
});

if (require.main === module) {
  const { migrate } = require('./migrate');
  (async () => {
    if (process.env.AUTO_MIGRATE !== 'false') await migrate();
    const srv = app.listen(cfg.port, () => console.log(`Expert Committee module on http://localhost:${cfg.port}`));
    const stop = () => srv.close(() => pg.pool.end().then(() => process.exit(0)));
    process.on('SIGTERM', stop); process.on('SIGINT', stop);
  })().catch(e => { console.error('Startup failed:', e.message); process.exit(1); });
}
module.exports = app;
