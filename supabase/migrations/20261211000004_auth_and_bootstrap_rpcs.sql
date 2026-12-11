-- M4-A Migration 0004: Auth, Device Registration, Ledger Claim RPCs (`api.*`)
-- and Service-Role Account Deletion Transaction (`pfos.execute_account_deletion`).
-- All `api.*` RPCs are SECURITY DEFINER owned by `pfos_sync` (NOBYPASSRLS, forced RLS active).
-- Refs: docs/specs/sync-protocol.md §4 & §11, authentication-and-account-lifecycle.md §5–6.

-- Temporarily grant CREATE on schema `api` to `pfos_sync` so migration role can assign
-- ownership of `api.*` RPCs, then revoke CREATE at the end of this migration.
GRANT CREATE ON SCHEMA api TO pfos_sync;

-- =============================================================================
-- 1. api.get_config_v1() — anon or authenticated
-- =============================================================================

CREATE OR REPLACE FUNCTION api.get_config_v1()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_cfg jsonb;
BEGIN
  SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
  INTO v_cfg
  FROM pfos.app_config;

  RETURN v_cfg || jsonb_build_object(
    'server_time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END;
$$;

ALTER FUNCTION api.get_config_v1() OWNER TO pfos_sync;
REVOKE ALL ON FUNCTION api.get_config_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.get_config_v1() TO anon, authenticated;

-- =============================================================================
-- 2. api.register_device_v1(req jsonb) — authenticated only
-- =============================================================================

CREATE OR REPLACE FUNCTION api.register_device_v1(req jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_uid uuid;
  v_device_id uuid;
  v_platform text;
  v_os_version text;
  v_model text;
  v_app_version text;
  v_protocol smallint;
  v_schema smallint;
  v_min_protocol smallint;
  v_min_schema smallint;
  v_existing_revoked timestamptz;
  v_existing_owner uuid;
  v_now timestamptz := now();
  v_mut_id uuid := gen_random_uuid();
  v_config jsonb;
  v_memberships jsonb;
BEGIN
  v_uid := pfos.current_user_id();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'PF205';
  END IF;

  IF req IS NULL OR jsonb_typeof(req) != 'object' THEN
    RAISE EXCEPTION 'Malformed request payload' USING ERRCODE = 'PF140';
  END IF;

  -- Validate protocol & schema minimums.
  SELECT (value::text)::smallint INTO v_min_protocol FROM pfos.app_config WHERE key = 'min_protocol';
  SELECT (value::text)::smallint INTO v_min_schema FROM pfos.app_config WHERE key = 'min_schema';

  BEGIN
    v_device_id := (req->>'device_id')::uuid;
    v_protocol := COALESCE((req->>'protocol')::smallint, 0);
    v_schema := COALESCE((req->>'schema')::smallint, 0);
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'Invalid device_id, protocol, or schema' USING ERRCODE = 'PF140';
  END;

  IF v_device_id IS NULL THEN
    RAISE EXCEPTION 'device_id is required' USING ERRCODE = 'PF140';
  END IF;
  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_schema < COALESCE(v_min_schema, 1) THEN
    RAISE EXCEPTION 'Client protocol/schema upgrade required' USING ERRCODE = 'PF100';
  END IF;

  v_platform := req->>'platform';
  IF v_platform IS NULL OR v_platform NOT IN ('android', 'ios') THEN
    RAISE EXCEPTION 'platform must be android or ios' USING ERRCODE = 'PF200';
  END IF;

  v_os_version := left(NULLIF(btrim(req->>'os_version'), ''), 40);
  v_model := left(NULLIF(btrim(req->>'model'), ''), 40);
  v_app_version := left(NULLIF(btrim(req->>'app_version'), ''), 40);

  -- Acquire user scope advisory lock before writing user-scoped rows.
  PERFORM pg_catalog.pg_advisory_xact_lock(pfos.scope_lock_key('user', v_uid));

  -- Check revocation status on this user's device row (forced RLS scopes SELECT to v_uid).
  SELECT user_id, revoked_at INTO v_existing_owner, v_existing_revoked
  FROM pfos.devices
  WHERE id = v_device_id;

  IF v_existing_revoked IS NOT NULL THEN
    RAISE EXCEPTION 'Device has been revoked' USING ERRCODE = 'PF110';
  END IF;

  IF v_existing_owner IS NULL THEN
    -- Prevent hijacking a device_id belonging to another user (PK violation -> PF205).
    BEGIN
      INSERT INTO pfos.devices (
        id, user_id, platform, os_version, model, app_version,
        protocol_version, schema_version, first_seen_at, last_seen_at,
        created_at, updated_at, last_mutation_id, origin_device_id
      ) VALUES (
        v_device_id, v_uid, v_platform, v_os_version, v_model, v_app_version,
        v_protocol, v_schema, v_now, v_now,
        v_now, v_now, v_mut_id, v_device_id
      );
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'Device identifier unavailable' USING ERRCODE = 'PF205';
    END;
  ELSE
    UPDATE pfos.devices
    SET platform = v_platform,
        os_version = v_os_version,
        model = v_model,
        app_version = v_app_version,
        protocol_version = v_protocol,
        schema_version = v_schema,
        last_seen_at = v_now,
        updated_at = v_now,
        last_mutation_id = v_mut_id,
        origin_device_id = v_device_id
    WHERE id = v_device_id AND user_id = v_uid;
  END IF;

  -- Ensure profile exists for this user (idempotent).
  INSERT INTO pfos.profiles (
    user_id, locale, number_grouping, currency_display,
    created_at, updated_at, last_mutation_id, origin_device_id
  ) VALUES (
    v_uid, 'en-PK', 'intl', 'symbol',
    v_now, v_now, v_mut_id, v_device_id
  )
  ON CONFLICT (user_id) DO NOTHING;

  SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
  INTO v_config
  FROM pfos.app_config;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'ledger_id', lm.ledger_id,
        'role', lm.role,
        'status', lm.status,
        'joined_at', to_char(lm.joined_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'ledger_name', l.name,
        'reporting_currency', btrim(l.reporting_currency),
        'timezone', l.timezone
      )
      ORDER BY lm.joined_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_memberships
  FROM pfos.ledger_members lm
  JOIN pfos.ledgers l ON l.id = lm.ledger_id
  WHERE lm.user_id = v_uid AND lm.status = 'active';

  RETURN jsonb_build_object(
    'config', v_config,
    'memberships', v_memberships,
    'server_time', to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'server_hlc', pfos.server_hlc_now(),
    'revoked', false
  );
END;
$$;

ALTER FUNCTION api.register_device_v1(jsonb) OWNER TO pfos_sync;
REVOKE ALL ON FUNCTION api.register_device_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.register_device_v1(jsonb) TO authenticated;

-- =============================================================================
-- 3. api.claim_ledger_v1(req jsonb) — preserves client local_ledger_id verbatim
-- =============================================================================

CREATE OR REPLACE FUNCTION api.claim_ledger_v1(req jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_uid uuid;
  v_ledger_id uuid;
  v_device_id uuid;
  v_name text;
  v_currency char(3);
  v_timezone text;
  v_month_start smallint;
  v_week_start smallint;
  v_now timestamptz := now();
  v_mut_id uuid := gen_random_uuid();
  v_device_revoked timestamptz;
  v_device_found boolean;
  v_existing_other_ledger uuid;
  v_existing_ledger pfos.ledgers%ROWTYPE;
  v_lock_1 bigint;
  v_lock_2 bigint;
BEGIN
  v_uid := pfos.current_user_id();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'PF205';
  END IF;

  IF req IS NULL OR jsonb_typeof(req) != 'object' THEN
    RAISE EXCEPTION 'Malformed request payload' USING ERRCODE = 'PF140';
  END IF;

  BEGIN
    v_ledger_id := (req->>'ledger_id')::uuid;
    v_device_id := (req->>'device_id')::uuid;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'Invalid ledger_id or device_id' USING ERRCODE = 'PF140';
  END;

  IF v_ledger_id IS NULL OR v_device_id IS NULL THEN
    RAISE EXCEPTION 'ledger_id and device_id are required' USING ERRCODE = 'PF140';
  END IF;

  v_name := btrim(COALESCE(req->>'name', 'Personal'));
  IF length(v_name) < 1 OR length(v_name) > 60 THEN
    RAISE EXCEPTION 'Ledger name must be 1–60 characters' USING ERRCODE = 'PF200';
  END IF;

  v_currency := upper(btrim(COALESCE(req->>'reporting_currency', 'PKR')))::char(3);
  IF NOT EXISTS (SELECT 1 FROM pfos.currencies WHERE code = v_currency AND is_active = true) THEN
    RAISE EXCEPTION 'Unsupported reporting_currency %', v_currency USING ERRCODE = 'PF200';
  END IF;

  v_timezone := btrim(COALESCE(req->>'timezone', 'Asia/Karachi'));
  IF length(v_timezone) < 1 OR length(v_timezone) > 64 THEN
    RAISE EXCEPTION 'Invalid timezone' USING ERRCODE = 'PF200';
  END IF;

  v_month_start := COALESCE((req->>'month_start_day')::smallint, 1);
  v_week_start := COALESCE((req->>'week_start')::smallint, 1);
  IF v_month_start NOT BETWEEN 1 AND 28 OR v_week_start NOT BETWEEN 1 AND 7 THEN
    RAISE EXCEPTION 'month_start_day (1-28) or week_start (1-7) out of bounds' USING ERRCODE = 'PF200';
  END IF;

  -- Acquire user and ledger advisory locks in deterministic sorted order (deadlock-free).
  v_lock_1 := pfos.scope_lock_key('user', v_uid);
  v_lock_2 := pfos.scope_lock_key('ledger', v_ledger_id);
  IF v_lock_1 <= v_lock_2 THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_1);
    IF v_lock_2 != v_lock_1 THEN
      PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_2);
    END IF;
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_2);
    PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_1);
  END IF;

  -- Verify device is registered to this user and not revoked.
  SELECT true, revoked_at INTO v_device_found, v_device_revoked
  FROM pfos.devices
  WHERE id = v_device_id AND user_id = v_uid;

  IF NOT COALESCE(v_device_found, false) THEN
    RAISE EXCEPTION 'Device is not registered' USING ERRCODE = 'PF111';
  END IF;
  IF v_device_revoked IS NOT NULL THEN
    RAISE EXCEPTION 'Device has been revoked' USING ERRCODE = 'PF110';
  END IF;

  -- Idempotent retry: if caller already owns this exact ledger_id, return it cleanly.
  PERFORM 1
  FROM pfos.ledger_members
  WHERE ledger_id = v_ledger_id AND user_id = v_uid AND status = 'active' AND role = 'owner';

  IF FOUND THEN
    SELECT * INTO v_existing_ledger FROM pfos.ledgers WHERE id = v_ledger_id;
    RETURN jsonb_build_object(
      'claimed', false,
      'idempotent_replay', true,
      'ledger', jsonb_build_object(
        'id', v_existing_ledger.id,
        'name', v_existing_ledger.name,
        'kind', v_existing_ledger.kind,
        'reporting_currency', btrim(v_existing_ledger.reporting_currency),
        'timezone', v_existing_ledger.timezone,
        'month_start_day', v_existing_ledger.month_start_day,
        'week_start', v_existing_ledger.week_start,
        'version', v_existing_ledger.version
      ),
      'server_hlc', pfos.server_hlc_now()
    );
  END IF;

  -- V1 guard: if user already has another active personal ledger, refuse claim (must use 3-choice bootstrap).
  SELECT ledger_id INTO v_existing_other_ledger
  FROM pfos.ledger_members
  WHERE user_id = v_uid AND status = 'active'
  LIMIT 1;

  IF v_existing_other_ledger IS NOT NULL THEN
    RAISE EXCEPTION 'User already owns an active cloud ledger; use Merge/Replace/Cancel bootstrap'
      USING ERRCODE = 'PF201';
  END IF;

  -- Insert ledger preserving client-chosen ledger_id verbatim (reject PK collision with PF205).
  BEGIN
    INSERT INTO pfos.ledgers (
      id, name, kind, reporting_currency, timezone, month_start_day, week_start,
      created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id
    ) VALUES (
      v_ledger_id, v_name, 'personal', v_currency, v_timezone, v_month_start, v_week_start,
      v_now, v_now, v_uid, v_uid, v_mut_id, v_device_id
    )
    RETURNING * INTO v_existing_ledger;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Ledger identifier is not available for claim' USING ERRCODE = 'PF205';
  END;

  INSERT INTO pfos.ledger_members (
    ledger_id, user_id, role, status, joined_at, last_mutation_id
  ) VALUES (
    v_ledger_id, v_uid, 'owner', 'active', v_now, v_mut_id
  );

  INSERT INTO pfos.profiles (
    user_id, default_ledger_id, created_at, updated_at, last_mutation_id, origin_device_id
  ) VALUES (
    v_uid, v_ledger_id, v_now, v_now, v_mut_id, v_device_id
  )
  ON CONFLICT (user_id) DO UPDATE
  SET default_ledger_id = COALESCE(pfos.profiles.default_ledger_id, EXCLUDED.default_ledger_id),
      updated_at = v_now,
      last_mutation_id = v_mut_id,
      origin_device_id = v_device_id;

  RETURN jsonb_build_object(
    'claimed', true,
    'idempotent_replay', false,
    'ledger', jsonb_build_object(
      'id', v_existing_ledger.id,
      'name', v_existing_ledger.name,
      'kind', v_existing_ledger.kind,
      'reporting_currency', btrim(v_existing_ledger.reporting_currency),
      'timezone', v_existing_ledger.timezone,
      'month_start_day', v_existing_ledger.month_start_day,
      'week_start', v_existing_ledger.week_start,
      'version', v_existing_ledger.version
    ),
    'server_hlc', pfos.server_hlc_now()
  );
END;
$$;

ALTER FUNCTION api.claim_ledger_v1(jsonb) OWNER TO pfos_sync;
REVOKE ALL ON FUNCTION api.claim_ledger_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.claim_ledger_v1(jsonb) TO authenticated;

-- =============================================================================
-- 4. pfos.execute_account_deletion(target_user_id uuid) — service_role ONLY
-- Handles Case 1 (sole owner, 0 others), Case 2 (sole owner + others -> PF301),
-- and Case 3 (co-owner / non-owner -> remove membership only, preserve data).
-- =============================================================================

CREATE OR REPLACE FUNCTION pfos.execute_account_deletion(target_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_rec record;
  v_other_owners integer;
  v_other_active integer;
  v_blocking_ledgers uuid[] := ARRAY[]::uuid[];
  v_delete_ledgers uuid[] := ARRAY[]::uuid[];
  v_detach_ledgers uuid[] := ARRAY[]::uuid[];
  v_lid uuid;
BEGIN
  IF target_user_id IS NULL THEN
    RAISE EXCEPTION 'target_user_id is required' USING ERRCODE = 'PF140';
  END IF;

  -- Lock user scope advisory lock.
  PERFORM pg_catalog.pg_advisory_xact_lock(pfos.scope_lock_key('user', target_user_id));

  -- Lock all active memberships & ledgers in deterministic ledger_id order to prevent deadlocks.
  FOR v_rec IN
    SELECT lm.ledger_id, lm.role
    FROM pfos.ledger_members lm
    JOIN pfos.ledgers l ON l.id = lm.ledger_id
    WHERE lm.user_id = target_user_id AND lm.status = 'active'
    ORDER BY lm.ledger_id ASC
    FOR UPDATE OF lm, l
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(pfos.scope_lock_key('ledger', v_rec.ledger_id));

    SELECT
      count(*) FILTER (WHERE user_id != target_user_id AND status = 'active' AND role = 'owner'),
      count(*) FILTER (WHERE user_id != target_user_id AND status = 'active')
    INTO v_other_owners, v_other_active
    FROM pfos.ledger_members
    WHERE ledger_id = v_rec.ledger_id;

    IF v_rec.role = 'owner' AND v_other_owners = 0 AND v_other_active > 0 THEN
      -- Case 2: Sole active owner of a ledger with other active members -> ABORT.
      v_blocking_ledgers := array_append(v_blocking_ledgers, v_rec.ledger_id);
    ELSIF v_rec.role = 'owner' AND v_other_active = 0 THEN
      -- Case 1: Sole active owner, zero other active members -> full erasure.
      v_delete_ledgers := array_append(v_delete_ledgers, v_rec.ledger_id);
    ELSE
      -- Case 3: Co-owner or non-owner -> remove membership only, NEVER cascade data.
      v_detach_ledgers := array_append(v_detach_ledgers, v_rec.ledger_id);
    END IF;
  END LOOP;

  IF array_length(v_blocking_ledgers, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot delete account while sole owner of shared ledger(s): %', v_blocking_ledgers
      USING ERRCODE = 'PF301';
  END IF;

  -- Authorize transaction-local purge of immutable transaction_revisions for sole-owner ledgers only.
  PERFORM pg_catalog.set_config('pfos.allow_account_deletion_purge', 'on', true);

  -- Delete user-scoped profile BEFORE deleting sole-owner ledgers so `profiles.default_ledger_id`
  -- ON DELETE SET NULL never triggers `trg_profiles_version` unnecessarily on the deleting user.
  DELETE FROM pfos.profiles WHERE user_id = target_user_id;

  -- Case 1: Explicit topological delete of sole-owner ledgers.
  FOREACH v_lid IN ARRAY v_delete_ledgers LOOP
    DELETE FROM pfos.sync_conflicts WHERE ledger_id = v_lid;
    DELETE FROM pfos.sync_mutations WHERE scope_type = 'ledger' AND scope_id = v_lid;
    DELETE FROM pfos.transaction_revisions WHERE ledger_id = v_lid;
    DELETE FROM pfos.transaction_tags WHERE ledger_id = v_lid;
    DELETE FROM pfos.transaction_lines WHERE ledger_id = v_lid;
    DELETE FROM pfos.transactions WHERE ledger_id = v_lid;
    DELETE FROM pfos.tags WHERE ledger_id = v_lid;
    DELETE FROM pfos.merchants WHERE ledger_id = v_lid;
    UPDATE pfos.categories SET parent_id = NULL WHERE ledger_id = v_lid;
    DELETE FROM pfos.categories WHERE ledger_id = v_lid;
    DELETE FROM pfos.accounts WHERE ledger_id = v_lid;
    DELETE FROM pfos.ledger_members WHERE ledger_id = v_lid;
    DELETE FROM pfos.ledgers WHERE id = v_lid;
  END LOOP;

  -- Case 3: Detach membership only (and clear any removed memberships for this user).
  DELETE FROM pfos.ledger_members WHERE user_id = target_user_id;

  -- Delete remaining user-scoped records.
  DELETE FROM pfos.sync_mutations WHERE user_id = target_user_id;
  DELETE FROM pfos.devices WHERE user_id = target_user_id;
  DELETE FROM pfos.user_settings WHERE user_id = target_user_id;

  RETURN jsonb_build_object(
    'deleted_ledger_ids', to_jsonb(v_delete_ledgers),
    'detached_ledger_ids', to_jsonb(v_detach_ledgers)
  );
END;
$$;

REVOKE ALL ON FUNCTION pfos.execute_account_deletion(uuid) FROM PUBLIC, anon, authenticated, pfos_sync;
GRANT EXECUTE ON FUNCTION pfos.execute_account_deletion(uuid) TO service_role;

-- PostgREST-reachable wrapper in `api` schema restricted EXCLUSIVELY to `service_role`.
-- `anon`, `authenticated`, and `pfos_sync` have ZERO execute privileges (verified by pgTAP).
CREATE OR REPLACE FUNCTION api.execute_account_deletion_v1(target_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pfos
AS $$
BEGIN
  IF session_user NOT IN ('postgres', 'supabase_admin', 'service_role')
     AND pg_catalog.current_setting('role', true) NOT IN ('postgres', 'supabase_admin', 'service_role')
     AND COALESCE(pg_catalog.current_setting('request.jwt.claim.role', true), '') != 'service_role' THEN
    RAISE EXCEPTION 'Forbidden: service_role required' USING ERRCODE = 'PF205';
  END IF;

  RETURN pfos.execute_account_deletion(target_user_id);
END;
$$;

REVOKE ALL ON FUNCTION api.execute_account_deletion_v1(uuid) FROM PUBLIC, anon, authenticated, pfos_sync;
GRANT EXECUTE ON FUNCTION api.execute_account_deletion_v1(uuid) TO service_role;

-- Revoke temporary CREATE privilege on schema `api` from `pfos_sync` after RPC ownership transfer.
REVOKE CREATE ON SCHEMA api FROM pfos_sync;
