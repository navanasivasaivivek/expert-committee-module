/** DEMO ONLY: creates sample users (password "DemoPass123"). Refuses to run when NODE_ENV=production. */
const { Client } = require('pg');
const cfg = require('../server/config');
const { hash } = require('../server/password');

async function seedDemo(url = cfg.adminDatabaseUrl) {
  if (cfg.isProd) throw new Error('Refusing to create demo users in production');
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const users = [
      ['1001', 'Ravi Kumar (SN Clerk)', 'DEPT', 'SN'], ['1002', 'Meena Iyer (SN HOD)', 'HOD', 'SN'],
      ['2001', 'Arun Das (TR Clerk)', 'DEPT', 'TR'], ['2002', 'Sunita Rao (TR HOD)', 'HOD', 'TR'],
      ['9001', 'Expert Committee Secretary', 'EXPERT', null], ['9002', 'Work Order Section', 'WO', null],
      ['9999', 'Administrator', 'ADMIN', null],
    ];
    for (const [e, n, r, d] of users)
      await c.query(`INSERT INTO ec.users(empno,name,role,dept,pw_hash) VALUES ($1,$2,$3,$4,$5)
                     ON CONFLICT (empno) DO NOTHING`, [e, n, r, d, hash('DemoPass123')]);
  } finally { await c.end(); }
}
module.exports = { seedDemo };
if (require.main === module) seedDemo().then(() => console.log('demo users ready (password DemoPass123)')).catch(e => { console.error(e.message); process.exit(1); });
