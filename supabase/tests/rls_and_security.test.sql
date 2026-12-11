-- M4-A / M5-A Adversarial pgTAP Security, Forced RLS, Cross-Currency Parity & Deletion Test Suite
-- Executes inside a single rolled-back transaction (BEGIN ... ROLLBACK) against hosted Supabase Cloud Postgres.
-- All pgTAP assertion functions execute as `postgres` (owner of pg_temp.__tresults__ with USAGE on `extensions`),
-- while every adversarial query executes under the exact restricted target role (`anon`, `authenticated`, `pfos_sync`, `service_role`).

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET LOCAL search_path = public, extensions, pg_catalog;
SELECT plan(62);

-- =============================================================================
-- 1. ROLE & FORCED RLS HARDENING INVARIANTS (Assertions 1–10)
-- =============================================================================

SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'pfos_sync' AND rolbypassrls = false AND rolcanlogin = false
  ),
  'pfos_sync role exists with NOBYPASSRLS and NOLOGIN'
);

SELECT is(
  (SELECT count(*)::integer FROM pg_tables WHERE schemaname = 'pfos' AND tableowner = 'pfos_sync'),
  0,
  'pfos_sync owns ZERO tables in pfos schema'
);

SELECT is(
  (
    SELECT count(*)::integer
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'pfos' AND c.relkind = 'r'
      AND (c.relrowsecurity = false OR c.relforcerowsecurity = false)
  ),
  0,
  'Every table in pfos schema has BOTH ENABLE and FORCE ROW LEVEL SECURITY'
);

SELECT is(
  (
    SELECT count(*)::integer
    FROM information_schema.role_table_grants
    WHERE table_schema = 'pfos' AND grantee IN ('anon', 'authenticated')
  ),
  0,
  'anon and authenticated have ZERO table privileges on pfos schema'
);

SELECT ok(
  NOT has_function_privilege('authenticated', 'pfos.execute_account_deletion(uuid)', 'EXECUTE'),
  'authenticated cannot execute pfos.execute_account_deletion'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'api.execute_account_deletion_v1(uuid)', 'EXECUTE'),
  'authenticated cannot execute api.execute_account_deletion_v1'
);
SELECT ok(
  NOT has_function_privilege('anon', 'api.execute_account_deletion_v1(uuid)', 'EXECUTE'),
  'anon cannot execute api.execute_account_deletion_v1'
);
SELECT ok(
  NOT has_function_privilege('pfos_sync', 'api.execute_account_deletion_v1(uuid)', 'EXECUTE'),
  'pfos_sync cannot execute api.execute_account_deletion_v1'
);
SELECT ok(
  has_schema_privilege('service_role', 'api', 'USAGE')
    AND has_function_privilege('service_role', 'api.execute_account_deletion_v1(uuid)', 'EXECUTE'),
  'service_role has USAGE on api schema and EXECUTE on api.execute_account_deletion_v1'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'pfos.ledger_has_any_member(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'pfos.ledger_has_any_member(uuid)', 'EXECUTE'),
  'anon and authenticated cannot execute pfos.ledger_has_any_member'
);

-- =============================================================================
-- 2. SEED THREE SYNTHETIC AUTH USERS FOR ADVERSARIAL TESTING (ROLLED BACK AT END)
-- =============================================================================

INSERT INTO auth.users (id, instance_id, aud, role, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES
  ('11111111-1111-7111-8111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'usera@example.test', '{"provider":"google"}'::jsonb, '{}'::jsonb, now(), now()),
  ('22222222-2222-7222-8222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'userb@example.test', '{"provider":"google"}'::jsonb, '{}'::jsonb, now(), now()),
  ('33333333-3333-7333-8333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'userc@example.test', '{"provider":"google"}'::jsonb, '{}'::jsonb, now(), now());

-- =============================================================================
-- 3. DIRECT TABLE ACCESS & PRIVILEGE ESCALATION ATTACKS (Assertions 11–16)
-- =============================================================================

DO $$
DECLARE
  v_min_protocol text;
BEGIN
  SET LOCAL ROLE anon;
  v_min_protocol := api.get_config_v1()->>'min_protocol';
  RESET ROLE;
  PERFORM set_config('pfos.test_out', COALESCE(v_min_protocol, ''), true);
END $$;

SELECT ok(
  current_setting('pfos.test_out')::int = 1,
  'anon can call api.get_config_v1'
);

SELECT throws_ok(
  $$ SET LOCAL ROLE anon; SELECT * FROM pfos.ledgers; RESET ROLE; $$,
  '42501',
  NULL,
  'anon is denied direct SELECT on pfos.ledgers'
);

SELECT throws_ok(
  $$ SET LOCAL ROLE anon; SELECT api.register_device_v1('{}'::jsonb); RESET ROLE; $$,
  '42501',
  NULL,
  'anon is denied EXECUTE on api.register_device_v1'
);

SELECT throws_ok(
  $$
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    SELECT set_config('request.jwt.claim.role', 'authenticated', true);
    SELECT * FROM pfos.transactions;
    RESET ROLE;
  $$,
  '42501',
  NULL,
  'authenticated is denied direct SELECT on pfos.transactions'
);

SELECT throws_ok(
  $$
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    SELECT set_config('request.jwt.claim.role', 'authenticated', true);
    SELECT * FROM pfos.devices;
    RESET ROLE;
  $$,
  '42501',
  NULL,
  'authenticated is denied direct SELECT on pfos.devices'
);

SELECT throws_ok(
  $$
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    SELECT set_config('request.jwt.claim.role', 'authenticated', true);
    SELECT api.execute_account_deletion_v1('11111111-1111-7111-8111-111111111111');
    RESET ROLE;
  $$,
  '42501',
  NULL,
  'authenticated is denied EXECUTE on api.execute_account_deletion_v1 at runtime'
);

-- =============================================================================
-- 4. DEVICE REGISTRATION, PROTOCOL GATE & LEDGER CLAIM RPCs (Assertions 17–26)
-- =============================================================================

SELECT throws_ok(
  $$
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    SELECT set_config('request.jwt.claim.role', 'authenticated', true);
    SELECT api.register_device_v1('{"device_id":"aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa","platform":"android","protocol":0,"schema":1}'::jsonb);
    RESET ROLE;
  $$,
  'PF100',
  NULL,
  'register_device_v1 rejects protocol below min_protocol with PF100'
);

SELECT throws_ok(
  $$
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    SELECT set_config('request.jwt.claim.role', 'authenticated', true);
    SELECT api.register_device_v1('{"device_id":"aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa","protocol":1,"schema":1}'::jsonb);
    RESET ROLE;
  $$,
  'PF200',
  NULL,
  'register_device_v1 rejects missing/NULL platform with PF200'
);

SELECT throws_ok(
  $$
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    SELECT set_config('request.jwt.claim.role', 'authenticated', true);
    SELECT api.claim_ledger_v1('{"ledger_id":"aaaa1111-1111-7111-8111-111111111111","device_id":"aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa","name":"Personal","reporting_currency":"PKR"}'::jsonb);
    RESET ROLE;
  $$,
  'PF111',
  NULL,
  'claim_ledger_v1 rejects unregistered device with PF111'
);

DO $$
DECLARE
  v_res jsonb;
BEGIN
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  v_res := api.register_device_v1(
    '{"device_id":"aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa","platform":"android","os_version":"14","model":"Pixel","app_version":"0.1.0","protocol":1,"schema":1}'::jsonb
  );
  RESET ROLE;
  PERFORM set_config('pfos.test_out', COALESCE(v_res->>'revoked', ''), true);
END $$;

SELECT ok(
  current_setting('pfos.test_out') = 'false',
  'User A registers device_a successfully'
);

DO $$
DECLARE
  v_res jsonb;
BEGIN
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  v_res := api.claim_ledger_v1(
    '{"ledger_id":"aaaa1111-1111-7111-8111-111111111111","device_id":"aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa","name":"User A Ledger","reporting_currency":"PKR","timezone":"Asia/Karachi"}'::jsonb
  );
  RESET ROLE;
  PERFORM set_config('pfos.test_out', COALESCE(v_res->'ledger'->>'id', ''), true);
END $$;

SELECT is(
  current_setting('pfos.test_out'),
  'aaaa1111-1111-7111-8111-111111111111',
  'claim_ledger_v1 preserves client-chosen local_ledger_id verbatim'
);

DO $$
DECLARE
  v_res jsonb;
BEGIN
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  v_res := api.claim_ledger_v1(
    '{"ledger_id":"aaaa1111-1111-7111-8111-111111111111","device_id":"aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa","name":"User A Ledger","reporting_currency":"PKR"}'::jsonb
  );
  RESET ROLE;
  PERFORM set_config('pfos.test_out', COALESCE(v_res->>'idempotent_replay', ''), true);
END $$;

SELECT is(
  current_setting('pfos.test_out'),
  'true',
  'claim_ledger_v1 retry with same ledger_id is idempotent'
);

SELECT throws_ok(
  $$
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    SELECT set_config('request.jwt.claim.role', 'authenticated', true);
    SELECT api.claim_ledger_v1('{"ledger_id":"aaaa2222-2222-7222-8222-222222222222","device_id":"aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa","name":"Second Ledger","reporting_currency":"PKR"}'::jsonb);
    RESET ROLE;
  $$,
  'PF201',
  NULL,
  'claim_ledger_v1 rejects claiming a second different ledger when user already owns one'
);

-- Switch to User B: verify device hijack & ledger hijack are blocked
SELECT throws_ok(
  $$
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub', '22222222-2222-7222-8222-222222222222', true);
    SELECT set_config('request.jwt.claim.role', 'authenticated', true);
    SELECT api.register_device_v1('{"device_id":"aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa","platform":"android","protocol":1,"schema":1}'::jsonb);
    RESET ROLE;
  $$,
  'PF205',
  NULL,
  'User B cannot hijack User A device_id'
);

DO $$
DECLARE
  v_res jsonb;
BEGIN
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', '22222222-2222-7222-8222-222222222222', true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  v_res := api.register_device_v1(
    '{"device_id":"bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb","platform":"android","protocol":1,"schema":1}'::jsonb
  );
  RESET ROLE;
  PERFORM set_config('pfos.test_out', COALESCE(v_res->>'revoked', ''), true);
END $$;

SELECT ok(
  current_setting('pfos.test_out') = 'false',
  'User B registers device_b successfully'
);

SELECT throws_ok(
  $$
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub', '22222222-2222-7222-8222-222222222222', true);
    SELECT set_config('request.jwt.claim.role', 'authenticated', true);
    SELECT api.claim_ledger_v1('{"ledger_id":"aaaa1111-1111-7111-8111-111111111111","device_id":"bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb","name":"Stolen","reporting_currency":"PKR"}'::jsonb);
    RESET ROLE;
  $$,
  'PF205',
  NULL,
  'User B cannot claim User A ledger_id'
);

-- =============================================================================
-- 5. FORCED RLS ISOLATION, ADVISORY-LOCK TRIGGER & IMMUTABLE REVISIONS (Assertions 27–40)
-- =============================================================================

SELECT throws_ok(
  $$
    SET LOCAL ROLE pfos_sync;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    INSERT INTO pfos.accounts (id, ledger_id, name, kind, currency_code, created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id)
    VALUES ('ac000001-1111-7111-8111-111111111111', 'aaaa1111-1111-7111-8111-111111111111', 'No Lock', 'bank', 'PKR', now(), now(), '11111111-1111-7111-8111-111111111111', '11111111-1111-7111-8111-111111111111', gen_random_uuid(), 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa');
    RESET ROLE;
  $$,
  'PF299',
  NULL,
  'Advisory-lock trigger blocks writes without pg_advisory_xact_lock (PF299)'
);

-- Insert financial rows for User A via pfos_sync WITH transaction-scoped advisory lock held
DO $$
BEGIN
  SET LOCAL ROLE pfos_sync;
  PERFORM set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
  PERFORM pg_advisory_xact_lock(pfos.scope_lock_key('ledger', 'aaaa1111-1111-7111-8111-111111111111'));

  INSERT INTO pfos.accounts (id, ledger_id, name, kind, currency_code, created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id)
  VALUES
    ('ac000001-1111-7111-8111-111111111111', 'aaaa1111-1111-7111-8111-111111111111', 'PKR Bank', 'bank', 'PKR', now(), now(), '11111111-1111-7111-8111-111111111111', '11111111-1111-7111-8111-111111111111', gen_random_uuid(), 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa'),
    ('ac000002-1111-7111-8111-111111111111', 'aaaa1111-1111-7111-8111-111111111111', 'USD Wallet', 'savings', 'USD', now(), now(), '11111111-1111-7111-8111-111111111111', '11111111-1111-7111-8111-111111111111', gen_random_uuid(), 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa');

  INSERT INTO pfos.transactions (id, ledger_id, type, status, occurred_at, local_date, timezone, description, created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id)
  VALUES
    ('70000001-1111-7111-8111-111111111111', 'aaaa1111-1111-7111-8111-111111111111', 'expense', 'cleared', now(), '2026-12-11', 'Asia/Karachi', 'Secret Expense', now(), now(), '11111111-1111-7111-8111-111111111111', '11111111-1111-7111-8111-111111111111', gen_random_uuid(), 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa');

  INSERT INTO pfos.transaction_revisions (id, ledger_id, transaction_id, revision, reason, snapshot, changed_fields, actor_user_id, hlc)
  VALUES
    ('80000001-1111-7111-8111-111111111111', 'aaaa1111-1111-7111-8111-111111111111', '70000001-1111-7111-8111-111111111111', 1, 'create', '{}'::jsonb, ARRAY['description'], '11111111-1111-7111-8111-111111111111', '001765428710000-00000-aaaaaaaaaaaaaaaa');

  RESET ROLE;
END $$;

-- Trigger blocks implied_transfer on expense line
SELECT throws_ok(
  $$
    SET LOCAL ROLE pfos_sync;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    INSERT INTO pfos.transaction_lines (id, ledger_id, transaction_id, position, role, account_id, amount_minor, currency_code, reporting_currency, fx_rate, fx_rate_source, fx_rate_date, reporting_amount_minor)
    VALUES ('90000001-1111-7111-8111-111111111111', 'aaaa1111-1111-7111-8111-111111111111', '70000001-1111-7111-8111-111111111111', 0, 'primary', 'ac000002-1111-7111-8111-111111111111', -1000, 'USD', 'PKR', 279.5, 'implied_transfer', '2026-12-11', -279500);
    RESET ROLE;
  $$,
  'PF201',
  NULL,
  'Trigger blocks implied_transfer on non-transfer (expense) transaction line'
);

-- Immutable revision enforcement (pfos_sync has no UPDATE/DELETE privilege)
SELECT throws_ok(
  $$
    SET LOCAL ROLE pfos_sync;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    UPDATE pfos.transaction_revisions SET reason = 'edit' WHERE id = '80000001-1111-7111-8111-111111111111';
    RESET ROLE;
  $$,
  '42501',
  NULL,
  'pfos_sync cannot UPDATE transaction_revisions'
);

SELECT throws_ok(
  $$
    SET LOCAL ROLE pfos_sync;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    DELETE FROM pfos.transaction_revisions WHERE id = '80000001-1111-7111-8111-111111111111';
    RESET ROLE;
  $$,
  '42501',
  NULL,
  'pfos_sync cannot DELETE transaction_revisions'
);

-- Cross-user isolation as User B inside pfos_sync (proves FORCE ROW LEVEL SECURITY!)
DO $$
DECLARE
  v_accounts integer;
  v_txs integer;
  v_revs integer;
  v_devs integer;
BEGIN
  SET LOCAL ROLE pfos_sync;
  PERFORM set_config('request.jwt.claim.sub', '22222222-2222-7222-8222-222222222222', true);
  SELECT count(*)::integer INTO v_accounts FROM pfos.accounts WHERE ledger_id = 'aaaa1111-1111-7111-8111-111111111111';
  SELECT count(*)::integer INTO v_txs FROM pfos.transactions WHERE ledger_id = 'aaaa1111-1111-7111-8111-111111111111';
  SELECT count(*)::integer INTO v_revs FROM pfos.transaction_revisions WHERE ledger_id = 'aaaa1111-1111-7111-8111-111111111111';
  SELECT count(*)::integer INTO v_devs FROM pfos.devices WHERE id = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
  RESET ROLE;
  PERFORM set_config('pfos.test_accounts', v_accounts::text, true);
  PERFORM set_config('pfos.test_txs', v_txs::text, true);
  PERFORM set_config('pfos.test_revs', v_revs::text, true);
  PERFORM set_config('pfos.test_devs', v_devs::text, true);
END $$;

SELECT is(current_setting('pfos.test_accounts')::integer, 0, 'Forced RLS: User B sees 0 of User A accounts via pfos_sync');
SELECT is(current_setting('pfos.test_txs')::integer, 0, 'Forced RLS: User B sees 0 of User A transactions via pfos_sync');
SELECT is(current_setting('pfos.test_revs')::integer, 0, 'Forced RLS: User B sees 0 of User A revisions via pfos_sync');
SELECT is(current_setting('pfos.test_devs')::integer, 0, 'Forced RLS: User B sees 0 of User A devices via pfos_sync');

SELECT throws_ok(
  $$
    SET LOCAL ROLE pfos_sync;
    SELECT set_config('request.jwt.claim.sub', '22222222-2222-7222-8222-222222222222', true);
    INSERT INTO pfos.accounts (id, ledger_id, name, kind, currency_code, created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id)
    VALUES ('ac999999-2222-7222-8222-222222222222', 'aaaa1111-1111-7111-8111-111111111111', 'Injected', 'cash', 'PKR', now(), now(), '22222222-2222-7222-8222-222222222222', '22222222-2222-7222-8222-222222222222', gen_random_uuid(), 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb');
    RESET ROLE;
  $$,
  '42501',
  NULL,
  'Forced RLS: User B cannot INSERT account into User A ledger'
);

-- Even table owner (postgres) cannot mutate transaction_revisions without deletion purge GUC
SELECT throws_ok(
  $$ UPDATE pfos.transaction_revisions SET reason = 'edit' WHERE id = '80000001-1111-7111-8111-111111111111' $$,
  'PF203',
  NULL,
  'Immutability trigger blocks even owner UPDATE on transaction_revisions (PF203)'
);
SELECT throws_ok(
  $$ DELETE FROM pfos.transaction_revisions WHERE id = '80000001-1111-7111-8111-111111111111' $$,
  'PF203',
  NULL,
  'Immutability trigger blocks even owner DELETE on transaction_revisions without purge GUC (PF203)'
);

-- Removed member immediately loses access
SELECT pg_advisory_xact_lock(pfos.scope_lock_key('user', '11111111-1111-7111-8111-111111111111'));
UPDATE pfos.ledger_members SET status = 'removed'
WHERE ledger_id = 'aaaa1111-1111-7111-8111-111111111111' AND user_id = '11111111-1111-7111-8111-111111111111';

DO $$
DECLARE
  v_txs integer;
  v_ledgers integer;
BEGIN
  SET LOCAL ROLE pfos_sync;
  PERFORM set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
  SELECT count(*)::integer INTO v_txs FROM pfos.transactions WHERE ledger_id = 'aaaa1111-1111-7111-8111-111111111111';
  SELECT count(*)::integer INTO v_ledgers FROM pfos.ledgers WHERE id = 'aaaa1111-1111-7111-8111-111111111111';
  RESET ROLE;
  PERFORM set_config('pfos.test_removed_txs', v_txs::text, true);
  PERFORM set_config('pfos.test_removed_ledgers', v_ledgers::text, true);
END $$;

SELECT is(
  current_setting('pfos.test_removed_txs')::integer,
  0,
  'Removed member immediately sees 0 rows in ledger'
);
SELECT is(
  current_setting('pfos.test_removed_ledgers')::integer,
  0,
  'Removed creator immediately sees 0 rows in pfos.ledgers (hardened ledgers_select)'
);

UPDATE pfos.ledger_members SET status = 'active'
WHERE ledger_id = 'aaaa1111-1111-7111-8111-111111111111' AND user_id = '11111111-1111-7111-8111-111111111111';

-- Revoked device blocked with PF110
UPDATE pfos.devices SET revoked_at = now() WHERE id = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';

SELECT throws_ok(
  $$
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claim.sub', '11111111-1111-7111-8111-111111111111', true);
    SELECT set_config('request.jwt.claim.role', 'authenticated', true);
    SELECT api.register_device_v1('{"device_id":"aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa","platform":"android","protocol":1,"schema":1}'::jsonb);
    RESET ROLE;
  $$,
  'PF110',
  NULL,
  'Revoked device is rejected with PF110 on register_device_v1'
);

UPDATE pfos.devices SET revoked_at = NULL WHERE id = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';

-- =============================================================================
-- 6. SHARED HALF-EVEN & CROSS-CURRENCY TRANSFER PARITY VECTORS (Assertions 41–54)
-- =============================================================================

SELECT is(pfos.round_half_even_reporting_amount(10005, 279.5, 'USD', 'PKR'), 2796398::bigint, 'PG half-even +2796397.5 -> +2796398');
SELECT is(pfos.round_half_even_reporting_amount(-10005, 279.5, 'USD', 'PKR'), -2796398::bigint, 'PG half-even -2796397.5 -> -2796398');
SELECT is(pfos.round_half_even_reporting_amount(10003, 279.5, 'USD', 'PKR'), 2795838::bigint, 'PG half-even +2795838.5 -> +2795838');
SELECT is(pfos.round_half_even_reporting_amount(-10003, 279.5, 'USD', 'PKR'), -2795838::bigint, 'PG half-even -2795838.5 -> -2795838');
SELECT is(pfos.round_half_even_reporting_amount(1000, 1.85, 'JPY', 'PKR'), 185000::bigint, 'PG JPY(0) -> PKR(2)');
SELECT is(pfos.round_half_even_reporting_amount(1000, 905.125, 'KWD', 'PKR'), 90512::bigint, 'PG KWD(3) -> PKR(2) half-even 90512.5 -> 90512');

-- Vector 1: PKR -> USD (reporting PKR)
SELECT lives_ok(
  $$ SELECT pfos.validate_transfer_lines_parity(
    'transfer',
    'ac000001-1111-7111-8111-111111111111', -2795000, 'PKR', 'PKR', 1, 'identity', -2795000,
    'ac000002-1111-7111-8111-111111111111',  10000,   'USD', 'PKR', 279.5, 'implied_transfer', 2795000
  ) $$,
  'Shared Vector 1: PKR -> USD (reporting PKR) passes PG validation'
);

-- Vector 2: USD -> PKR (reporting PKR)
SELECT lives_ok(
  $$ SELECT pfos.validate_transfer_lines_parity(
    'transfer',
    'ac000002-1111-7111-8111-111111111111', -10000,   'USD', 'PKR', 278.25, 'implied_transfer', -2782500,
    'ac000001-1111-7111-8111-111111111111',  2782500, 'PKR', 'PKR', 1, 'identity', 2782500
  ) $$,
  'Shared Vector 2: USD -> PKR (reporting PKR) passes PG validation'
);

-- Vector 3: USD -> EUR (reporting PKR)
SELECT lives_ok(
  $$ SELECT pfos.validate_transfer_lines_parity(
    'transfer',
    'ac000002-1111-7111-8111-111111111111', -10005, 'USD', 'PKR', 279.5, 'provider_open_er_api', -2796398,
    'ac000001-1111-7111-8111-111111111111',  9200,  'EUR', 'PKR', 303.956304347826, 'implied_transfer', 2796398
  ) $$,
  'Shared Vector 3: USD -> EUR (reporting PKR) passes PG validation'
);

-- Negative parity vectors: PF208 float corruption, PF201 same-currency implied_transfer, 23514 CHECK, PF206 future HLC
SELECT throws_ok(
  $$ SELECT pfos.validate_transfer_lines_parity(
    'transfer',
    'ac000002-1111-7111-8111-111111111111', -10005, 'USD', 'PKR', 279.5, 'provider_open_er_api', -2796397,
    'ac000001-1111-7111-8111-111111111111',  9200,  'EUR', 'PKR', 303.956304347826, 'implied_transfer', 2796398
  ) $$,
  'PF208',
  NULL,
  'Tampered reporting_amount_minor (-2796397 instead of -2796398) rejected with PF208'
);

SELECT throws_ok(
  $$ SELECT pfos.validate_transfer_lines_parity(
    'transfer',
    'ac000001-1111-7111-8111-111111111111', -5000, 'USD', 'PKR', 279.5, 'provider_open_er_api', -1397500,
    'ac000002-1111-7111-8111-111111111111',  5000, 'USD', 'PKR', 279.5, 'implied_transfer', 1397500
  ) $$,
  'PF201',
  NULL,
  'Same-currency transfer using implied_transfer rejected with PF201'
);

SELECT throws_ok(
  $$ SELECT pfos.validate_transfer_lines_parity(
    'transfer',
    'ac000001-1111-7111-8111-111111111111', -2795000, 'PKR', 'PKR', 2, 'manual', -5590000,
    'ac000002-1111-7111-8111-111111111111',  10000,   'USD', 'PKR', 279.5, 'implied_transfer', 2795000
  ) $$,
  'PF201',
  NULL,
  'Reporting-currency transfer leg with non-1 manual rate rejected with PF201'
);

SELECT throws_ok(
  $$ INSERT INTO pfos.transaction_lines (id, ledger_id, transaction_id, position, role, account_id, amount_minor, currency_code, reporting_currency, fx_rate, fx_rate_source, fx_rate_date, reporting_amount_minor)
     VALUES ('90000002-1111-7111-8111-111111111111', 'aaaa1111-1111-7111-8111-111111111111', '70000001-1111-7111-8111-111111111111', 0, 'primary', 'ac000001-1111-7111-8111-111111111111', -1000, 'PKR', 'PKR', 2, 'manual', '2026-12-11', -2000) $$,
  '23514',
  NULL,
  'CHECK constraint rejects reporting-currency line with non-1 manual rate'
);

SELECT throws_ok(
  $$ SELECT pfos.validate_hlc('009999999999999-00000-aaaaaaaaaaaaaaaa', 300) $$,
  'PF206',
  NULL,
  'HLC > 5 minutes in the future rejected with PF206'
);

-- =============================================================================
-- 7. ACCOUNT DELETION OWNERSHIP CASES & SERVICE_ROLE EXECUTION (Assertions 55–62)
-- =============================================================================

-- Case 1: User A is sole owner of ledger_a with 0 other members -> full clean erasure
SELECT ok(
  (api.execute_account_deletion_v1('11111111-1111-7111-8111-111111111111')->'deleted_ledger_ids')
    @> '["aaaa1111-1111-7111-8111-111111111111"]'::jsonb,
  'Case 1: Sole-owner personal ledger explicitly deleted by execute_account_deletion_v1'
);
SELECT is(
  (SELECT count(*)::integer FROM pfos.ledgers WHERE id = 'aaaa1111-1111-7111-8111-111111111111')
  + (SELECT count(*)::integer FROM pfos.transaction_revisions WHERE ledger_id = 'aaaa1111-1111-7111-8111-111111111111')
  + (SELECT count(*)::integer FROM pfos.devices WHERE user_id = '11111111-1111-7111-8111-111111111111'),
  0,
  'Case 1: Zero orphaned ledger, revision, or device rows remain after sole-owner deletion'
);
SELECT is(
  (SELECT count(*)::integer FROM pfos.profiles WHERE user_id = '11111111-1111-7111-8111-111111111111'),
  0,
  'Case 1: Profile row removed cleanly before ledger deletion'
);

-- Prepare shared ledger fixtures for Case 2 (sole owner + active editor) and Case 3 (co-owners)
-- Temporarily relax V1 role CHECK inside this rolled-back test transaction only to exercise future-ready deletion guards.
ALTER TABLE pfos.ledger_members DROP CONSTRAINT ledger_members_role_check;
ALTER TABLE pfos.ledger_members ADD CONSTRAINT ledger_members_role_check CHECK (role IN ('owner', 'editor', 'viewer'));

SELECT pg_advisory_xact_lock(pfos.scope_lock_key('ledger', 'bbbb1111-1111-7111-8111-111111111111'));
SELECT pg_advisory_xact_lock(pfos.scope_lock_key('user', '22222222-2222-7222-8222-222222222222'));
SELECT pg_advisory_xact_lock(pfos.scope_lock_key('user', '33333333-3333-7333-8333-333333333333'));

INSERT INTO pfos.ledgers (id, name, kind, reporting_currency, timezone, created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id)
VALUES ('bbbb1111-1111-7111-8111-111111111111', 'Shared Family', 'personal', 'PKR', 'Asia/Karachi', now(), now(), '22222222-2222-7222-8222-222222222222', '22222222-2222-7222-8222-222222222222', gen_random_uuid(), 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb');

INSERT INTO pfos.ledger_members (ledger_id, user_id, role, status, joined_at, last_mutation_id)
VALUES
  ('bbbb1111-1111-7111-8111-111111111111', '22222222-2222-7222-8222-222222222222', 'owner',  'active', now(), gen_random_uuid()),
  ('bbbb1111-1111-7111-8111-111111111111', '33333333-3333-7333-8333-333333333333', 'editor', 'active', now(), gen_random_uuid());

INSERT INTO pfos.accounts (id, ledger_id, name, kind, currency_code, created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id)
VALUES ('acbbbb01-2222-7222-8222-222222222222', 'bbbb1111-1111-7111-8111-111111111111', 'Shared Account', 'bank', 'PKR', now(), now(), '22222222-2222-7222-8222-222222222222', '22222222-2222-7222-8222-222222222222', gen_random_uuid(), 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb');

-- Case 2: User B is sole owner with active editor User C -> ABORT with PF301!
SELECT throws_ok(
  $$ SELECT api.execute_account_deletion_v1('22222222-2222-7222-8222-222222222222') $$,
  'PF301',
  NULL,
  'Case 2: Sole owner of shared ledger with active editor is blocked with PF301'
);

-- Case 3: Promote User C to co-owner, then delete User B -> ledger & shared account MUST survive!
UPDATE pfos.ledger_members SET role = 'owner'
WHERE ledger_id = 'bbbb1111-1111-7111-8111-111111111111' AND user_id = '33333333-3333-7333-8333-333333333333';

SELECT ok(
  (api.execute_account_deletion_v1('22222222-2222-7222-8222-222222222222')->'detached_ledger_ids')
    @> '["bbbb1111-1111-7111-8111-111111111111"]'::jsonb,
  'Case 3: Co-owner deletion detaches membership instead of deleting shared ledger'
);

SELECT is(
  (SELECT count(*)::integer FROM pfos.accounts WHERE id = 'acbbbb01-2222-7222-8222-222222222222'),
  1,
  'Case 3: Co-owner financial data remains intact after other owner deletes account'
);

SELECT is(
  (SELECT count(*)::integer FROM pfos.ledger_members WHERE ledger_id = 'bbbb1111-1111-7111-8111-111111111111' AND user_id = '22222222-2222-7222-8222-222222222222'),
  0,
  'Case 3: Deleted co-owner membership row removed'
);

-- End-to-end execution under actual `service_role` (User C is now sole owner of ledger bbbb1111-...)
DO $$
DECLARE
  v_res jsonb;
BEGIN
  SET LOCAL ROLE service_role;
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  v_res := api.execute_account_deletion_v1('33333333-3333-7333-8333-333333333333');
  RESET ROLE;
  PERFORM set_config('pfos.test_out', COALESCE((v_res->'deleted_ledger_ids')::text, '[]'), true);
END $$;

SELECT ok(
  (current_setting('pfos.test_out')::jsonb) @> '["bbbb1111-1111-7111-8111-111111111111"]'::jsonb,
  'service_role can execute api.execute_account_deletion_v1 end-to-end'
);

SELECT * FROM finish();
ROLLBACK;
