-- =====================================================================
--  Expert Committee - stored procedures / functions   (re-applied whenever this file changes)
--
--  Write steps  = PROCEDURES  (CALL ec.sp_xxx(...))  returning the new row in INOUT p_result
--  Read steps   = FUNCTIONS   (SELECT ec.fn_xxx(...)) returning jsonb
--  Every public routine takes the caller's employee number, re-checks role + department +
--  current status itself, locks the row (FOR UPDATE) and writes an audit_log row.
--  Errors use SQLSTATE 'ECnnn' where nnn is the HTTP status (400,401,403,404,409).
-- =====================================================================

-- ---------------- internal helpers (not granted to the app) ----------------
CREATE OR REPLACE FUNCTION ec.fn_fail(p_status int, p_msg text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%', p_msg USING ERRCODE = 'EC' || p_status::text;
END $$;

-- Business date / financial year (Apr-Mar). Change the zone here if your office is elsewhere.
CREATE OR REPLACE FUNCTION ec.fn_today() RETURNS date
LANGUAGE sql STABLE AS $$ SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date $$;

CREATE OR REPLACE FUNCTION ec.fn_fin_year(p_d date DEFAULT ec.fn_today()) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT s || '-' || lpad(((s + 1) % 100)::text, 2, '0')
  FROM (SELECT CASE WHEN extract(month FROM p_d) >= 4 THEN extract(year FROM p_d)::int
                    ELSE extract(year FROM p_d)::int - 1 END AS s) x
$$;

CREATE OR REPLACE FUNCTION ec.fn_fin_qtr(p_d date DEFAULT ec.fn_today()) RETURNS int
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN extract(month FROM p_d) BETWEEN 4 AND 6 THEN 1
              WHEN extract(month FROM p_d) BETWEEN 7 AND 9 THEN 2
              WHEN extract(month FROM p_d) BETWEEN 10 AND 12 THEN 3 ELSE 4 END
$$;

-- gap-free-per-key running number, safe under concurrency (row lock on the counter)
CREATE OR REPLACE FUNCTION ec.fn_next_counter(p_name text) RETURNS int
LANGUAGE sql AS $$
  INSERT INTO ec.counters(name, value) VALUES (p_name, 1)
  ON CONFLICT (name) DO UPDATE SET value = ec.counters.value + 1
  RETURNING value
$$;

CREATE OR REPLACE FUNCTION ec.fn_user(p_empno text) RETURNS ec.users
LANGUAGE plpgsql STABLE AS $$
DECLARE u ec.users;
BEGIN
  SELECT * INTO u FROM ec.users WHERE empno = p_empno AND active;
  IF NOT FOUND THEN PERFORM ec.fn_fail(401, 'Unknown or inactive user'); END IF;
  RETURN u;
END $$;

CREATE OR REPLACE FUNCTION ec.fn_require_role(u ec.users, p_roles text[]) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF u.role <> 'ADMIN' AND NOT (u.role = ANY (p_roles)) THEN
    PERFORM ec.fn_fail(403, format('Role %s is not allowed to do this', u.role));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ec.fn_require_dept(u ec.users, p_dept text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF u.dept IS NOT NULL AND u.dept <> p_dept THEN
    PERFORM ec.fn_fail(403, 'This record belongs to another department');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ec.fn_audit(p_id bigint, p_action text, p_from text, p_to text,
                                       p_empno text, p_remarks text DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO ec.audit_log(proposal_id, action, from_status, to_status, empno, remarks)
  VALUES (p_id, p_action, p_from, p_to, p_empno, p_remarks)
$$;

-- proposal + its 4 history rows as one json object
CREATE OR REPLACE FUNCTION ec.fn_proposal_json(p_id bigint) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT to_jsonb(p) || jsonb_build_object('history', (
           SELECT jsonb_object_agg(t.row_type,
                    CASE WHEN h.proposal_id IS NULL
                         THEN jsonb_build_object('row_type', t.row_type, 'period', '', 'value', NULL, 'agency_name', '')
                         ELSE to_jsonb(h) - 'proposal_id' END)
           FROM unnest(ARRAY['PROPOSED','PREV1','PREV2','PREV3']) AS t(row_type)
           LEFT JOIN ec.proposal_history h ON h.proposal_id = p.id AND h.row_type = t.row_type))
  FROM ec.proposals p WHERE p.id = p_id
$$;

CREATE OR REPLACE FUNCTION ec.fn_work_order_json(p_id bigint) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT to_jsonb(w) || jsonb_build_object('work_desc', p.work_desc, 'agency_name', p.agency_name, 'dept_name', d.name)
  FROM ec.work_orders w
  JOIN ec.proposals p ON p.id = w.proposal_id
  JOIN ec.departments d ON d.code = w.dept
  WHERE w.id = p_id
$$;

-- ---------------- SCREEN 1: put up a proposal ----------------
-- p_data: {id?, dept, budget_year, notesheet_no, notesheet_date, work_desc, agency_name,
--          classif1, classif2, category, award_history, justification,
--          history:{PROPOSED|PREV1|PREV2|PREV3: {period, value, agency_name}}}
-- With id: edit + re-put-up of a SENT_BACK / PUT_UP proposal.
CREATE OR REPLACE PROCEDURE ec.sp_put_up(p_empno text, p_data jsonb, INOUT p_result jsonb DEFAULT NULL)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE
  u ec.users; p ec.proposals;
  v_dept text; v_by text; v_nd date; v_id bigint; v_sno int;
  k text; ty text; t text; r jsonb; v_val numeric;
BEGIN
  u := ec.fn_user(p_empno);
  PERFORM ec.fn_require_role(u, ARRAY['DEPT']);

  v_dept := COALESCE(u.dept, NULLIF(trim(p_data->>'dept'), ''));
  v_by   := trim(COALESCE(p_data->>'budget_year', ''));
  v_id   := NULLIF(p_data->>'id', '')::bigint;

  FOREACH k IN ARRAY ARRAY['notesheet_no','notesheet_date','work_desc','agency_name'] LOOP
    IF trim(COALESCE(p_data->>k, '')) = '' THEN PERFORM ec.fn_fail(400, 'Required: ' || k); END IF;
  END LOOP;
  IF v_dept IS NULL THEN PERFORM ec.fn_fail(400, 'Required: dept'); END IF;
  PERFORM ec.fn_require_dept(u, v_dept);
  IF NOT EXISTS (SELECT 1 FROM ec.departments WHERE code = v_dept AND active) THEN
    PERFORM ec.fn_fail(400, 'Unknown Dept/Sect');
  END IF;
  IF v_by !~ '^\d{4}-\d{2}$' THEN PERFORM ec.fn_fail(400, 'Budget Year must look like 2026-27'); END IF;
  IF (p_data->>'notesheet_date') !~ '^\d{4}-\d{2}-\d{2}$' THEN
    PERFORM ec.fn_fail(400, 'NoteSheet Date must be a valid date');
  END IF;
  v_nd := (p_data->>'notesheet_date')::date;

  FOR k, ty IN SELECT * FROM (VALUES ('classif1','CLASSIF1'),('classif2','CLASSIF2'),
                                     ('category','CATEGORY'),('award_history','AWARD_HISTORY')) x(f, y) LOOP
    IF NULLIF(p_data->>k, '') IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM ec.lookups WHERE type = ty AND code = p_data->>k AND active) THEN
      PERFORM ec.fn_fail(400, 'Invalid value for ' || k);
    END IF;
  END LOOP;

  r := p_data->'history'->'PROPOSED';
  IF r IS NULL OR trim(COALESCE(r->>'period', '')) = '' OR COALESCE(NULLIF(r->>'value', '')::numeric, 0) <= 0 THEN
    PERFORM ec.fn_fail(400, 'Proposed row needs a Period and a Value greater than 0');
  END IF;
  FOREACH t IN ARRAY ARRAY['PREV1','PREV2','PREV3'] LOOP
    v_val := NULLIF(p_data->'history'->t->>'value', '')::numeric;
    IF v_val < 0 THEN PERFORM ec.fn_fail(400, t || ' value cannot be negative'); END IF;
  END LOOP;

  IF v_id IS NULL THEN
    v_sno := ec.fn_next_counter('SNO:' || v_dept || ':' || v_by);
    INSERT INTO ec.proposals(dept, budget_year, sno, notesheet_no, notesheet_date, work_desc, agency_name,
                             classif1, classif2, category, award_history, prop_empno, justification)
    VALUES (v_dept, v_by, v_sno, trim(p_data->>'notesheet_no'), v_nd, trim(p_data->>'work_desc'),
            trim(p_data->>'agency_name'), NULLIF(p_data->>'classif1',''), NULLIF(p_data->>'classif2',''),
            NULLIF(p_data->>'category',''), NULLIF(p_data->>'award_history',''), u.empno,
            NULLIF(p_data->>'justification',''))
    RETURNING id INTO v_id;
    PERFORM ec.fn_audit(v_id, 'PUT_UP', NULL, 'PUT_UP', u.empno);
  ELSE
    SELECT * INTO p FROM ec.proposals WHERE id = v_id FOR UPDATE;
    IF NOT FOUND THEN PERFORM ec.fn_fail(404, 'Proposal not found'); END IF;
    PERFORM ec.fn_require_dept(u, p.dept);
    IF p.status NOT IN ('SENT_BACK', 'PUT_UP') THEN
      PERFORM ec.fn_fail(409, format('Cannot edit a proposal in status %s', p.status));
    END IF;
    UPDATE ec.proposals SET
        notesheet_no = trim(p_data->>'notesheet_no'), notesheet_date = v_nd,
        work_desc = trim(p_data->>'work_desc'), agency_name = trim(p_data->>'agency_name'),
        classif1 = NULLIF(p_data->>'classif1',''), classif2 = NULLIF(p_data->>'classif2',''),
        category = NULLIF(p_data->>'category',''), award_history = NULLIF(p_data->>'award_history',''),
        justification = NULLIF(p_data->>'justification',''), status = 'PUT_UP'
      WHERE id = v_id;
    PERFORM ec.fn_audit(v_id, 'RE_PUT_UP', p.status, 'PUT_UP', u.empno, 'Edited and re-put-up');
  END IF;

  DELETE FROM ec.proposal_history WHERE proposal_id = v_id;
  FOREACH t IN ARRAY ARRAY['PROPOSED','PREV1','PREV2','PREV3'] LOOP
    r := p_data->'history'->t;
    IF r IS NOT NULL AND (trim(COALESCE(r->>'period','')) <> '' OR NULLIF(r->>'value','') IS NOT NULL
                          OR trim(COALESCE(r->>'agency_name','')) <> '') THEN
      INSERT INTO ec.proposal_history(proposal_id, row_type, period, value, agency_name)
      VALUES (v_id, t, NULLIF(trim(r->>'period'),''), NULLIF(r->>'value','')::numeric,
              NULLIF(trim(r->>'agency_name'),''));
    END IF;
  END LOOP;

  p_result := ec.fn_proposal_json(v_id);
END $$;

-- ---------------- SCREEN 2: HOD clearance ----------------
CREATE OR REPLACE PROCEDURE ec.sp_hod_submit(p_empno text, p_id bigint, p_remarks text,
                                             INOUT p_result jsonb DEFAULT NULL)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE u ec.users; p ec.proposals; v_ref text;
BEGIN
  u := ec.fn_user(p_empno);
  PERFORM ec.fn_require_role(u, ARRAY['HOD']);
  SELECT * INTO p FROM ec.proposals WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN PERFORM ec.fn_fail(404, 'Proposal not found'); END IF;
  PERFORM ec.fn_require_dept(u, p.dept);
  IF p.status <> 'PUT_UP' THEN
    PERFORM ec.fn_fail(409, format('Only PUT_UP proposals can be submitted (this is %s)', p.status));
  END IF;

  v_ref := p.exp_ref_no;                       -- keep the same reference after a send-back
  IF v_ref IS NULL THEN
    v_ref := format('EXP/%s/%s', ec.fn_fin_year(), lpad(ec.fn_next_counter('EXP:' || ec.fn_fin_year())::text, 4, '0'));
  END IF;
  UPDATE ec.proposals SET status = 'HOD_CLEARED', exp_ref_no = v_ref, dept_incharge = u.empno WHERE id = p_id;
  PERFORM ec.fn_audit(p_id, 'HOD_SUBMIT', p.status, 'HOD_CLEARED', u.empno, NULLIF(trim(p_remarks), ''));
  p_result := ec.fn_proposal_json(p_id);
END $$;

CREATE OR REPLACE PROCEDURE ec.sp_hod_return(p_empno text, p_id bigint, p_remarks text,
                                             INOUT p_result jsonb DEFAULT NULL)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE u ec.users; p ec.proposals;
BEGIN
  u := ec.fn_user(p_empno);
  PERFORM ec.fn_require_role(u, ARRAY['HOD']);
  IF trim(COALESCE(p_remarks, '')) = '' THEN PERFORM ec.fn_fail(400, 'Remarks are required when returning a proposal'); END IF;
  SELECT * INTO p FROM ec.proposals WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN PERFORM ec.fn_fail(404, 'Proposal not found'); END IF;
  PERFORM ec.fn_require_dept(u, p.dept);
  IF p.status <> 'PUT_UP' THEN
    PERFORM ec.fn_fail(409, format('Only PUT_UP proposals can be returned (this is %s)', p.status));
  END IF;
  UPDATE ec.proposals SET status = 'SENT_BACK', recommendation = trim(p_remarks) WHERE id = p_id;
  PERFORM ec.fn_audit(p_id, 'HOD_RETURN', p.status, 'SENT_BACK', u.empno, trim(p_remarks));
  p_result := ec.fn_proposal_json(p_id);
END $$;

-- ---------------- SCREEN 3: Expert Committee ----------------
CREATE OR REPLACE PROCEDURE ec.sp_committee_approve(p_empno text, p_id bigint, p_recommendation text,
                                                    INOUT p_result jsonb DEFAULT NULL)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE u ec.users; p ec.proposals;
BEGIN
  u := ec.fn_user(p_empno);
  PERFORM ec.fn_require_role(u, ARRAY['EXPERT']);
  SELECT * INTO p FROM ec.proposals WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN PERFORM ec.fn_fail(404, 'Proposal not found'); END IF;
  IF p.status <> 'HOD_CLEARED' THEN
    PERFORM ec.fn_fail(409, format('Only HOD_CLEARED proposals can be approved (this is %s)', p.status));
  END IF;
  UPDATE ec.proposals SET status = 'APPROVED', recommendation = NULLIF(trim(p_recommendation), '') WHERE id = p_id;
  PERFORM ec.fn_audit(p_id, 'COMMITTEE_APPROVE', p.status, 'APPROVED', u.empno, NULLIF(trim(p_recommendation), ''));
  p_result := ec.fn_proposal_json(p_id);
END $$;

CREATE OR REPLACE PROCEDURE ec.sp_committee_send_back(p_empno text, p_id bigint, p_recommendation text,
                                                      INOUT p_result jsonb DEFAULT NULL)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE u ec.users; p ec.proposals;
BEGIN
  u := ec.fn_user(p_empno);
  PERFORM ec.fn_require_role(u, ARRAY['EXPERT']);
  IF trim(COALESCE(p_recommendation, '')) = '' THEN
    PERFORM ec.fn_fail(400, 'Recommendation is required when sending back to the department');
  END IF;
  SELECT * INTO p FROM ec.proposals WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN PERFORM ec.fn_fail(404, 'Proposal not found'); END IF;
  IF p.status <> 'HOD_CLEARED' THEN
    PERFORM ec.fn_fail(409, format('Only HOD_CLEARED proposals can be sent back (this is %s)', p.status));
  END IF;
  UPDATE ec.proposals SET status = 'SENT_BACK', recommendation = trim(p_recommendation) WHERE id = p_id;
  PERFORM ec.fn_audit(p_id, 'COMMITTEE_SEND_BACK', p.status, 'SENT_BACK', u.empno, trim(p_recommendation));
  p_result := ec.fn_proposal_json(p_id);
END $$;

-- ---------------- SCREEN 4: generate work order ----------------
-- p_data: {dept, exp_ref_no, veh_type, veh_model, veh_no, neg_done, estimate_value, award_value,
--          cont_period, est_remarks, award_remarks, fin_concur_done, approved_by, approved_dt, wo_desc}
CREATE OR REPLACE PROCEDURE ec.sp_generate_work_order(p_empno text, p_data jsonb, INOUT p_result jsonb DEFAULT NULL)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE
  u ec.users; p ec.proposals;
  v_est numeric; v_award numeric; v_days numeric; v_neg text; v_fc text; v_apdt date;
  v_today date := ec.fn_today(); v_fy text := ec.fn_fin_year(ec.fn_today());
  v_wo_no text; v_id bigint;
BEGIN
  u := ec.fn_user(p_empno);
  PERFORM ec.fn_require_role(u, ARRAY['WO']);

  SELECT * INTO p FROM ec.proposals
   WHERE exp_ref_no = COALESCE(p_data->>'exp_ref_no', '') AND dept = COALESCE(p_data->>'dept', '') FOR UPDATE;
  IF NOT FOUND THEN PERFORM ec.fn_fail(404, 'No proposal found for this Dept/Sec and Exp Ref No'); END IF;
  IF p.status = 'WO_GENERATED' THEN PERFORM ec.fn_fail(409, 'A work order already exists for this proposal'); END IF;
  IF p.status <> 'APPROVED' THEN
    PERFORM ec.fn_fail(409, format('Proposal is %s; only APPROVED proposals can get a work order', p.status));
  END IF;

  v_est   := NULLIF(p_data->>'estimate_value', '')::numeric;
  v_award := NULLIF(p_data->>'award_value', '')::numeric;
  v_days  := NULLIF(p_data->>'cont_period', '')::numeric;
  v_neg   := COALESCE(NULLIF(p_data->>'neg_done', ''), 'No');
  v_fc    := COALESCE(NULLIF(p_data->>'fin_concur_done', ''), 'No');

  IF COALESCE(v_est, 0) <= 0   THEN PERFORM ec.fn_fail(400, 'Estimate Value must be greater than 0'); END IF;
  IF COALESCE(v_award, 0) <= 0 THEN PERFORM ec.fn_fail(400, 'Award Value must be greater than 0'); END IF;
  IF v_days IS NULL OR v_days <= 0 OR v_days <> trunc(v_days) THEN
    PERFORM ec.fn_fail(400, 'Cont period must be a whole number of days');
  END IF;
  IF v_neg NOT IN ('Yes','No') THEN PERFORM ec.fn_fail(400, 'Neg Done must be Yes or No'); END IF;
  IF v_fc <> 'Yes' THEN
    PERFORM ec.fn_fail(400, 'Financial concurrence must be done before generating a work order');
  END IF;
  IF trim(COALESCE(p_data->>'approved_by', '')) = '' OR COALESCE(p_data->>'approved_dt', '') = '' THEN
    PERFORM ec.fn_fail(400, 'Approved by and Approved Dt are required');
  END IF;
  v_apdt := (p_data->>'approved_dt')::date;
  IF v_neg = 'Yes' AND v_award > v_est THEN
    PERFORM ec.fn_fail(400, 'After negotiation the Award Value cannot exceed the Estimate Value');
  END IF;

  v_wo_no := format('WO/%s/%s/%s', p.dept, v_fy, lpad(ec.fn_next_counter('WO:' || v_fy)::text, 4, '0'));
  INSERT INTO ec.work_orders(wo_no, wo_date, fin_year, qtr_fin_year, proposal_id, exp_ref_no, dept,
        veh_type, veh_model, veh_no, neg_done, estimate_value, award_value, cont_period,
        est_remarks, award_remarks, fin_concur_done, approved_by, approved_dt, wo_desc, created_by)
  VALUES (v_wo_no, v_today, v_fy, ec.fn_fin_qtr(v_today), p.id, p.exp_ref_no, p.dept,
        NULLIF(p_data->>'veh_type',''), NULLIF(p_data->>'veh_model',''), NULLIF(p_data->>'veh_no',''),
        v_neg, v_est, v_award, v_days::int, NULLIF(p_data->>'est_remarks',''), NULLIF(p_data->>'award_remarks',''),
        v_fc, trim(p_data->>'approved_by'), v_apdt, NULLIF(p_data->>'wo_desc',''), u.empno)
  RETURNING id INTO v_id;

  UPDATE ec.proposals SET status = 'WO_GENERATED' WHERE id = p.id;
  PERFORM ec.fn_audit(p.id, 'WO_GENERATED', p.status, 'WO_GENERATED', u.empno, v_wo_no);
  p_result := ec.fn_work_order_json(v_id);
END $$;

-- ---------------- read functions ----------------
CREATE OR REPLACE FUNCTION ec.fn_masters(p_empno text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE u ec.users;
BEGIN
  u := ec.fn_user(p_empno);
  RETURN jsonb_build_object(
    'departments', COALESCE((SELECT jsonb_agg(jsonb_build_object('code', code, 'name', name) ORDER BY code)
                             FROM ec.departments WHERE active), '[]'),
    'lookups', COALESCE((SELECT jsonb_object_agg(type, items) FROM (
                  SELECT type, jsonb_agg(jsonb_build_object('code', code, 'label', label) ORDER BY code) AS items
                  FROM ec.lookups WHERE active GROUP BY type) s), '{}'),
    'fin', jsonb_build_object('fy', ec.fn_fin_year(), 'qtr', ec.fn_fin_qtr()));
END $$;

CREATE OR REPLACE FUNCTION ec.fn_list_proposals(p_empno text, p_status text DEFAULT NULL, p_dept text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE u ec.users; v_dept text;
BEGIN
  u := ec.fn_user(p_empno);
  v_dept := COALESCE(u.dept, NULLIF(p_dept, ''));       -- dept users/HODs are locked to their own dept
  RETURN COALESCE((SELECT jsonb_agg(x ORDER BY (x->>'id')::bigint DESC) FROM (
      SELECT jsonb_build_object('id', id, 'dept', dept, 'budget_year', budget_year, 'sno', sno,
               'notesheet_no', notesheet_no, 'notesheet_date', notesheet_date, 'work_desc', work_desc,
               'agency_name', agency_name, 'status', status, 'exp_ref_no', exp_ref_no) AS x
      FROM ec.proposals
      WHERE (NULLIF(p_status, '') IS NULL OR status = p_status) AND (v_dept IS NULL OR dept = v_dept)
      ORDER BY id DESC LIMIT 500) q), '[]');
END $$;

CREATE OR REPLACE FUNCTION ec.fn_get_proposal(p_empno text, p_id bigint) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE u ec.users; v_dept text;
BEGIN
  u := ec.fn_user(p_empno);
  SELECT dept INTO v_dept FROM ec.proposals WHERE id = p_id;
  IF NOT FOUND THEN PERFORM ec.fn_fail(404, 'Proposal not found'); END IF;
  PERFORM ec.fn_require_dept(u, v_dept);
  RETURN ec.fn_proposal_json(p_id);
END $$;

CREATE OR REPLACE FUNCTION ec.fn_proposal_audit(p_empno text, p_id bigint) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE u ec.users; v_dept text;
BEGIN
  u := ec.fn_user(p_empno);
  SELECT dept INTO v_dept FROM ec.proposals WHERE id = p_id;
  IF NOT FOUND THEN PERFORM ec.fn_fail(404, 'Proposal not found'); END IF;
  PERFORM ec.fn_require_dept(u, v_dept);
  RETURN COALESCE((SELECT jsonb_agg(jsonb_build_object('action', action, 'from_status', from_status,
                    'to_status', to_status, 'empno', empno, 'remarks', remarks,
                    'at', to_char(at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI')) ORDER BY id)
                   FROM ec.audit_log WHERE proposal_id = p_id), '[]');
END $$;

CREATE OR REPLACE FUNCTION ec.fn_lookup_ref(p_empno text, p_dept text, p_ref text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE u ec.users; p ec.proposals;
BEGIN
  u := ec.fn_user(p_empno);
  PERFORM ec.fn_require_role(u, ARRAY['WO']);
  SELECT * INTO p FROM ec.proposals WHERE dept = p_dept AND exp_ref_no = p_ref;
  IF NOT FOUND THEN PERFORM ec.fn_fail(404, 'No proposal for this Dept/Sec and Exp Ref No'); END IF;
  RETURN jsonb_build_object('id', p.id, 'status', p.status, 'work_desc', p.work_desc,
                            'agency_name', p.agency_name, 'exp_ref_no', p.exp_ref_no, 'dept', p.dept);
END $$;

CREATE OR REPLACE FUNCTION ec.fn_list_work_orders(p_empno text, p_fin_year text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE u ec.users;
BEGIN
  u := ec.fn_user(p_empno);
  PERFORM ec.fn_require_role(u, ARRAY['WO']);
  RETURN COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'wo_no', wo_no, 'wo_date', wo_date,
                     'exp_ref_no', exp_ref_no, 'dept', dept) ORDER BY id DESC)
                   FROM ec.work_orders WHERE fin_year = COALESCE(NULLIF(p_fin_year, ''), ec.fn_fin_year())), '[]');
END $$;

CREATE OR REPLACE FUNCTION ec.fn_get_work_order(p_empno text, p_id bigint) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ec, pg_temp AS $$
DECLARE u ec.users; v_dept text;
BEGIN
  u := ec.fn_user(p_empno);
  PERFORM ec.fn_require_role(u, ARRAY['WO']);
  SELECT dept INTO v_dept FROM ec.work_orders WHERE id = p_id;
  IF NOT FOUND THEN PERFORM ec.fn_fail(404, 'Work order not found'); END IF;
  PERFORM ec.fn_require_dept(u, v_dept);
  RETURN ec.fn_work_order_json(p_id);
END $$;

-- ---------------- privileges: the app may only call the public routines ----------------
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ec FROM PUBLIC;
REVOKE ALL ON ALL PROCEDURES IN SCHEMA ec FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ec_app_group') THEN
    GRANT EXECUTE ON PROCEDURE ec.sp_put_up(text, jsonb, jsonb), ec.sp_hod_submit(text, bigint, text, jsonb),
      ec.sp_hod_return(text, bigint, text, jsonb), ec.sp_committee_approve(text, bigint, text, jsonb),
      ec.sp_committee_send_back(text, bigint, text, jsonb), ec.sp_generate_work_order(text, jsonb, jsonb)
      TO ec_app_group;
    GRANT EXECUTE ON FUNCTION ec.fn_masters(text), ec.fn_list_proposals(text, text, text),
      ec.fn_get_proposal(text, bigint), ec.fn_proposal_audit(text, bigint), ec.fn_lookup_ref(text, text, text),
      ec.fn_list_work_orders(text, text), ec.fn_get_work_order(text, bigint) TO ec_app_group;
  END IF;
END $$;
