# Expert Committee Module (Nomination Contracts) – PostgreSQL edition

Five screens from *expert_committe_module.docx*, built to run for real: PostgreSQL stored procedures hold every
business rule, a thin Node/Express API calls them, and a plain-JS front end renders the screens.

```
 Browser  ──HTTPS──▶  nginx/Caddy  ──▶  Node API  ──▶  PostgreSQL
 (public/)                              server/       CALL ec.sp_*()  /  SELECT ec.fn_*()
```

| # | Screen | Role | Procedure | Status change |
|---|---|---|---|---|
| 1 | Put-Up the proposal | `DEPT` | `ec.sp_put_up` | → `PUT_UP` (with `id`: edit & re-put-up) |
| 2 | HOD clearance – *Submit to Exp* | `HOD` | `ec.sp_hod_submit` / `ec.sp_hod_return` | `PUT_UP` → `HOD_CLEARED` (issues `EXP/2026-27/0001`) / `SENT_BACK` |
| 3 | Approval screen | `EXPERT` | `ec.sp_committee_approve` / `ec.sp_committee_send_back` | `HOD_CLEARED` → `APPROVED` / `SENT_BACK` |
| 4 | Generation of Work Orders | `WO` | `ec.sp_generate_work_order` | `APPROVED` → `WO_GENERATED` (issues `WO/SN/2026-27/0001`) |
| 5 | List of Work Orders | `WO` | `ec.fn_list_work_orders`, `ec.fn_get_work_order` | – |

Read helpers: `fn_masters`, `fn_list_proposals`, `fn_get_proposal`, `fn_proposal_audit`, `fn_lookup_ref`.

## Why the logic is in the database

* **One place for the rules.** Every procedure takes the caller's employee number and itself checks role, department and
  current status, validates the data, locks the row (`SELECT … FOR UPDATE`) and writes an `audit_log` row. Any other client
  (a report, another app, psql) gets the same rules.
* **Safe under concurrency.** Two people clicking *Approve* / *Generate* at once: one wins, the other gets a clean `409`.
  S.No, Exp.Ref.no and WO No come from `ec.counters` with an atomic `INSERT … ON CONFLICT DO UPDATE`, so no duplicates, no gaps from races.
* **Least privilege.** The app logs in as `ec_app`, which can only `EXECUTE` the public procedures (and touch `users`/`sessions`
  for login). It cannot insert/update/delete proposals, work orders or the audit log directly.
* **Tamper-evident history.** `audit_log` is append-only (trigger blocks UPDATE/DELETE, even for the owner).
* **Constraints as a last line of defence:** one work order per proposal (`UNIQUE`), financial concurrence must be `Yes`,
  values > 0, a cleared/approved proposal must have an Exp.Ref.no, etc.

Errors are raised with SQLSTATE `ECnnn` (nnn = HTTP status: 400, 401, 403, 404, 409) and the API maps them straight to HTTP.

## Calling the procedures directly (psql)

```sql
-- write steps are PROCEDURES: the result comes back in the INOUT p_result
CALL ec.sp_hod_submit('1002', 1, 'Cleared', NULL);
CALL ec.sp_committee_approve('9001', 1, 'Approved for 12 months', NULL);
CALL ec.sp_generate_work_order('9002', '{"dept":"SN","exp_ref_no":"EXP/2026-27/0001","estimate_value":1200000,
     "award_value":1150000,"cont_period":365,"neg_done":"Yes","fin_concur_done":"Yes",
     "approved_by":"Commissioner","approved_dt":"2026-12-03"}', NULL);

-- read steps are FUNCTIONS returning jsonb
SELECT ec.fn_list_proposals('9001', 'HOD_CLEARED');
SELECT ec.fn_list_work_orders('9002', '2026-27');
```

## Deploy

### Option A – Docker (quickest)
```bash
cp .env.example .env            # for compose you only need these two lines:
#   DB_OWNER_PASSWORD=<long random>
#   DB_APP_PASSWORD=<another long random>
docker compose up -d --build
docker compose exec app node scripts/create-user.js 9999 "Administrator" ADMIN - '<strong password>'
```
Put nginx or Caddy with HTTPS in front of `127.0.0.1:3000` (keep `TRUST_PROXY=1`).

### Option B – existing PostgreSQL server
```bash
createdb expert_committee                       # owned by an owner role of your choice
cp .env.example .env && edit it                 # DATABASE_URL, ADMIN_DATABASE_URL, APP_DB_PASSWORD …
npm ci --omit=dev
npm run migrate                                 # creates schema ec, tables, procedures, and the ec_app login
node scripts/create-user.js 1001 "Ravi Kumar" DEPT SN   # one per person; prints a one-time password
npm start                                       # also auto-migrates unless AUTO_MIGRATE=false
```
Needs Node 22+ and PostgreSQL 12+ (developed and tested on 16).

### Users
`node scripts/create-user.js <empno> "<name>" <DEPT|HOD|EXPERT|WO|ADMIN> [DEPT-CODE|-] [password]` – DEPT and HOD users
need a department code. Re-running with the same empno resets the password / reactivates. To disable someone:
`UPDATE ec.users SET active=false WHERE empno='…'` (their sessions stop working immediately).
Users change their own password from the **Password** button (10+ characters).

### Master data
Departments and the drop-downs (Classif.1, Classif.2, Category, Award Histry) are plain tables – `ec.departments`,
`ec.lookups`. **`V002__masters.sql` holds placeholder values; replace them with your real ones** (edit the file before the first
migrate, or just `INSERT/UPDATE` the rows afterwards).

## Changing the rules later
* Procedures live in `db/migrations/R__procedures.sql`. Edit it and run `npm run migrate` – repeatable (`R__`) files are
  re-applied whenever their contents change.
* Table changes: add a new `db/migrations/V004__something.sql` (never edit an applied `V` file – the runner refuses).
* Business date/time zone and financial year (April–March) are in `ec.fn_today()` / `ec.fn_fin_year()`.

## Operations checklist
- [ ] HTTPS in front (nginx/Caddy); `NODE_ENV=production`; `TRUST_PROXY` set correctly
- [ ] Strong, unique `DB_OWNER_PASSWORD` / `DB_APP_PASSWORD`; DB port not exposed to the internet
- [ ] Backups: `pg_dump -Fc expert_committee > ec_$(date +%F).dump` nightly (test a restore!)
- [ ] No demo users (`scripts/seed-demo.js` refuses to run when `NODE_ENV=production`)
- [ ] Monitor `GET /healthz`; app logs go to stdout
- [ ] Sessions last `SESSION_HOURS` (default 8); log-in is rate-limited to 10 failures / 15 min / IP

## Develop & test
```bash
export ADMIN_DATABASE_URL=postgres://postgres@localhost:5432/expert_committee_dev
npm run migrate && npm run seed:demo       # demo users 1001/1002/2001/2002/9001/9002/9999, password DemoPass123
npm start                                  # http://localhost:3000

TEST_ADMIN_URL=postgres://postgres@localhost:5432/ec_test npm test    # WARNING: drops schema "ec" in that DB
```
The test suite walks the full flow through the API against real PostgreSQL and also checks validation, role/department
guards, simultaneous approvals and work-order generation, parallel numbering, permission-denied for direct table access,
the append-only audit log, and password change / logout.

## Layout
```
db/migrations/V001__schema.sql        tables, constraints, triggers
db/migrations/V002__masters.sql       departments + drop-down values (placeholders)
db/migrations/V003__app_role.sql      ec_app_group role + table privileges
db/migrations/R__procedures.sql       ALL stored procedures / functions + EXECUTE grants
server/                               config, pg pool, migrate runner, password hashing, Express API
scripts/create-user.js, seed-demo.js  user management / demo data
public/                               front end (no build step)
test/flow.test.js                     end-to-end test
Dockerfile, docker-compose.yml, .env.example
```

## Rules I assumed (the document shows only the screens) – change them in `R__procedures.sql` if needed
Required fields on screen 1 and the *Proposed* row (period + value > 0); numbering per Dept+Budget Year (S.No) and per financial
year (Exp.Ref.no, WO No); HOD return and committee send-back need remarks; a send-back keeps the same Exp.Ref.no on re-submit;
a work order needs an APPROVED proposal, Estimate/Award > 0, whole-day period, Approved by/Dt, **Fin.Concur.Done = Yes**, and
Award ≤ Estimate when negotiation was done; Qtr Fin Year = Apr–Jun → 1 … Jan–Mar → 4.
