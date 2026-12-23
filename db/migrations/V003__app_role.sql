-- Least-privilege group role for the application.
-- The app logs in as a member of ec_app_group (see README) and can ONLY:
--   * EXECUTE the public procedures/functions (all business rules live there), and
--   * touch ec.users / ec.sessions for login handling.
-- It has no direct INSERT/UPDATE/DELETE on proposals, work_orders, audit_log, etc.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ec_app_group') THEN
    CREATE ROLE ec_app_group NOLOGIN;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'Could not create ec_app_group (needs CREATEROLE) - create it manually, then re-run';
END $$;

REVOKE ALL ON ALL TABLES IN SCHEMA ec FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ec_app_group') THEN
    GRANT USAGE ON SCHEMA ec TO ec_app_group;
    GRANT SELECT, UPDATE (pw_hash) ON ec.users TO ec_app_group;           -- login + change password
    GRANT SELECT, INSERT, DELETE ON ec.sessions TO ec_app_group;           -- bearer-token sessions
  END IF;
END $$;
