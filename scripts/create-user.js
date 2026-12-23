/**
 * Create or update a user (run with the owner/admin DB connection).
 *   node scripts/create-user.js <empno> "<name>" <ROLE> [DEPT] [password]
 * ROLE: DEPT | HOD | EXPERT | WO | ADMIN.  DEPT is required for DEPT and HOD.
 * If no password is given a random one is generated and printed once.
 */
const crypto = require('crypto');
const { Client } = require('pg');
const cfg = require('../server/config');
const { hash, policyError } = require('../server/password');

(async () => {
  const [empno, name, role, deptArg, pwArg] = process.argv.slice(2);
  if (!empno || !name || !role) { console.error('usage: create-user.js <empno> "<name>" <ROLE> [DEPT] [password]'); process.exit(1); }
  const dept = deptArg && deptArg !== '-' ? deptArg : null;
  const pw = pwArg || crypto.randomBytes(9).toString('base64url');
  const err = policyError(pw);
  if (err) { console.error(err); process.exit(1); }
  const c = new Client({ connectionString: cfg.adminDatabaseUrl });
  await c.connect();
  try {
    await c.query(`INSERT INTO ec.users(empno,name,role,dept,pw_hash) VALUES ($1,$2,$3,$4,$5)
                   ON CONFLICT (empno) DO UPDATE SET name=$2, role=$3, dept=$4, pw_hash=$5, active=true`,
                  [empno, name, role.toUpperCase(), dept, hash(pw)]);
    console.log(`user ${empno} (${role.toUpperCase()}${dept ? ' ' + dept : ''}) saved. Password: ${pw}`);
  } catch (e) { console.error(e.message); process.exitCode = 1; } finally { await c.end(); }
})();
