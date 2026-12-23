-- Expert Committee module - PostgreSQL schema (schema name: ec)
-- Status flow:  PUT_UP -> HOD_CLEARED -> APPROVED -> WO_GENERATED
--               PUT_UP / HOD_CLEARED -> SENT_BACK -> (edit) -> PUT_UP

CREATE TABLE ec.departments (
  code   text PRIMARY KEY,
  name   text NOT NULL,
  active boolean NOT NULL DEFAULT true
);

-- drop-down values: CLASSIF1 | CLASSIF2 | CATEGORY | AWARD_HISTORY
CREATE TABLE ec.lookups (
  type   text NOT NULL,
  code   text NOT NULL,
  label  text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (type, code),
  CHECK (type IN ('CLASSIF1','CLASSIF2','CATEGORY','AWARD_HISTORY'))
);

CREATE TABLE ec.users (
  empno      text PRIMARY KEY,
  name       text NOT NULL,
  role       text NOT NULL CHECK (role IN ('DEPT','HOD','EXPERT','WO','ADMIN')),
  dept       text REFERENCES ec.departments(code),
  pw_hash    text NOT NULL,                          -- scrypt$salt$hash (created by the app)
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (role NOT IN ('DEPT','HOD') OR dept IS NOT NULL)   -- dept staff must belong to a dept
);

CREATE TABLE ec.sessions (
  token_hash text PRIMARY KEY,                       -- sha256 of the bearer token
  empno      text NOT NULL REFERENCES ec.users(empno) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX ix_sessions_exp ON ec.sessions(expires_at);

CREATE TABLE ec.counters (
  name  text PRIMARY KEY,
  value integer NOT NULL
);

CREATE TABLE ec.proposals (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  dept           text NOT NULL REFERENCES ec.departments(code),
  budget_year    text NOT NULL CHECK (budget_year ~ '^\d{4}-\d{2}$'),
  sno            integer NOT NULL,
  notesheet_no   text NOT NULL,
  notesheet_date date NOT NULL,
  work_desc      text NOT NULL,
  agency_name    text NOT NULL,
  classif1       text,
  classif2       text,
  category       text,
  award_history  text,
  prop_empno     text NOT NULL REFERENCES ec.users(empno),
  justification  text,
  status         text NOT NULL DEFAULT 'PUT_UP'
                 CHECK (status IN ('PUT_UP','HOD_CLEARED','APPROVED','SENT_BACK','WO_GENERATED')),
  exp_ref_no     text UNIQUE,
  dept_incharge  text REFERENCES ec.users(empno),
  recommendation text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dept, budget_year, sno),
  CHECK (status NOT IN ('HOD_CLEARED','APPROVED','WO_GENERATED') OR exp_ref_no IS NOT NULL)
);
CREATE INDEX ix_prop_status_dept ON ec.proposals(status, dept);

CREATE TABLE ec.proposal_history (
  proposal_id bigint NOT NULL REFERENCES ec.proposals(id) ON DELETE CASCADE,
  row_type    text NOT NULL CHECK (row_type IN ('PROPOSED','PREV1','PREV2','PREV3')),
  period      text,
  value       numeric(16,2) CHECK (value IS NULL OR value >= 0),
  agency_name text,
  PRIMARY KEY (proposal_id, row_type)
);

CREATE TABLE ec.work_orders (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  wo_no           text NOT NULL UNIQUE,
  wo_date         date NOT NULL,
  fin_year        text NOT NULL,
  qtr_fin_year    smallint NOT NULL CHECK (qtr_fin_year BETWEEN 1 AND 4),
  proposal_id     bigint NOT NULL UNIQUE REFERENCES ec.proposals(id),   -- one WO per proposal
  exp_ref_no      text NOT NULL,
  dept            text NOT NULL REFERENCES ec.departments(code),
  veh_type        text,
  veh_model       text,
  veh_no          text,
  neg_done        text NOT NULL DEFAULT 'No' CHECK (neg_done IN ('Yes','No')),
  estimate_value  numeric(16,2) NOT NULL CHECK (estimate_value > 0),
  award_value     numeric(16,2) NOT NULL CHECK (award_value > 0),
  cont_period     integer NOT NULL CHECK (cont_period > 0),             -- days
  est_remarks     text,
  award_remarks   text,
  fin_concur_done text NOT NULL CHECK (fin_concur_done = 'Yes'),
  approved_by     text NOT NULL,
  approved_dt     date NOT NULL,
  wo_desc         text,
  created_by      text NOT NULL REFERENCES ec.users(empno),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_wo_fy ON ec.work_orders(fin_year, id DESC);

CREATE TABLE ec.audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  proposal_id bigint REFERENCES ec.proposals(id),
  action      text NOT NULL,
  from_status text,
  to_status   text,
  empno       text,
  remarks     text,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_audit_prop ON ec.audit_log(proposal_id, id);

-- audit_log is append-only: block UPDATE / DELETE
CREATE FUNCTION ec.trg_audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_immutable BEFORE UPDATE OR DELETE ON ec.audit_log
  FOR EACH ROW EXECUTE FUNCTION ec.trg_audit_immutable();

CREATE FUNCTION ec.trg_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TRIGGER proposals_touch BEFORE UPDATE ON ec.proposals
  FOR EACH ROW EXECUTE FUNCTION ec.trg_touch();
