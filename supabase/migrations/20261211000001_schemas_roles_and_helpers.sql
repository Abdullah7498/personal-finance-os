-- M4-A Migration 0001: Private `pfos` schema, exposed `api` schema, `pfos_sync` role,
-- global version sequence, reference data (`currencies`, `app_config`), and pure validation helpers.
-- Refs: docs/specs/data-model.md, sync-protocol.md, security-model.md, ADR-0016.

CREATE SCHEMA IF NOT EXISTS pfos;
CREATE SCHEMA IF NOT EXISTS api;

-- Lock down schemas strictly: anon & authenticated have ZERO privileges on `pfos`.
REVOKE ALL ON SCHEMA pfos FROM PUBLIC;
REVOKE ALL ON SCHEMA pfos FROM anon, authenticated;

REVOKE ALL ON SCHEMA api FROM PUBLIC;
GRANT USAGE ON SCHEMA api TO anon, authenticated, service_role;

-- Create dedicated RPC execution role: NOLOGIN, NOINHERIT, NOBYPASSRLS, NEVER owns pfos tables.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'pfos_sync') THEN
    CREATE ROLE pfos_sync NOLOGIN NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  ELSE
    ALTER ROLE pfos_sync NOLOGIN NOINHERIT NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
  -- Allow migration role (postgres) to assign function ownership of api.* RPCs to pfos_sync
  -- without granting pfos_sync any elevated privileges or table ownership.
  EXECUTE format('GRANT pfos_sync TO %I', current_user);
END
$$;

GRANT USAGE ON SCHEMA pfos TO pfos_sync;
GRANT USAGE ON SCHEMA api TO pfos_sync;

-- JWT caller identity helper matching Supabase `auth.uid()` without requiring privileges on schema `auth`.
CREATE OR REPLACE FUNCTION pfos.current_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
  SELECT coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
    (nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid;
$$;

REVOKE ALL ON FUNCTION pfos.current_user_id() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pfos.current_user_id() TO pfos_sync;

-- Global monotonic sync version sequence (ordering meaningful per scope under advisory lock).
CREATE SEQUENCE IF NOT EXISTS pfos.sync_version_seq
  AS bigint
  START WITH 1
  INCREMENT BY 1
  NO MINVALUE
  NO MAXVALUE
  CACHE 1
  NO CYCLE;

REVOKE ALL ON SEQUENCE pfos.sync_version_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE pfos.sync_version_seq TO pfos_sync;

-- Server-only app configuration table (read via api.get_config_v1).
CREATE TABLE pfos.app_config (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO pfos.app_config (key, value) VALUES
  ('min_protocol', '1'::jsonb),
  ('min_schema', '1'::jsonb),
  ('latest_app_version', '"0.1.0"'::jsonb),
  ('maintenance', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ISO-4217 reference currencies (exact match with src/core/currency/currencies.ts).
CREATE TABLE pfos.currencies (
  code char(3) PRIMARY KEY CHECK (code = upper(code) AND length(trim(code)) = 3),
  numeric_code smallint NOT NULL UNIQUE CHECK (numeric_code BETWEEN 1 AND 999),
  minor_unit smallint NOT NULL CHECK (minor_unit BETWEEN 0 AND 4),
  symbol text NOT NULL CHECK (length(symbol) BETWEEN 1 AND 10),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  is_active boolean NOT NULL DEFAULT true
);

INSERT INTO pfos.currencies (code, numeric_code, minor_unit, symbol, name, is_active) VALUES
  ('PKR', 586, 2, 'Rs',  'Pakistani Rupee',       true),
  ('USD', 840, 2, '$',   'US Dollar',             true),
  ('EUR', 978, 2, '€',   'Euro',                  true),
  ('GBP', 826, 2, '£',   'British Pound',         true),
  ('AED', 784, 2, 'AED', 'UAE Dirham',            true),
  ('SAR', 682, 2, 'SAR', 'Saudi Riyal',           true),
  ('CAD', 124, 2, 'C$',  'Canadian Dollar',       true),
  ('AUD', 036, 2, 'A$',  'Australian Dollar',     true),
  ('CHF', 756, 2, 'CHF', 'Swiss Franc',           true),
  ('CNY', 156, 2, '¥',   'Chinese Yuan',          true),
  ('INR', 356, 2, '₹',   'Indian Rupee',          true),
  ('SGD', 702, 2, 'S$',  'Singapore Dollar',      true),
  ('MYR', 458, 2, 'RM',  'Malaysian Ringgit',     true),
  ('TRY', 949, 2, '₺',   'Turkish Lira',          true),
  ('QAR', 634, 2, 'QAR', 'Qatari Riyal',          true),
  ('JPY', 392, 0, '¥',   'Japanese Yen',          true),
  ('KRW', 410, 0, '₩',   'South Korean Won',      true),
  ('KWD', 414, 3, 'KWD', 'Kuwaiti Dinar',         true),
  ('BHD', 048, 3, 'BHD', 'Bahraini Dinar',        true),
  ('OMR', 512, 3, 'OMR', 'Omani Rial',            true)
ON CONFLICT (code) DO NOTHING;

-- Deterministic 64-bit advisory lock key per scope (sync-protocol.md §5).
CREATE OR REPLACE FUNCTION pfos.scope_lock_key(p_scope_type text, p_scope_id uuid)
RETURNS bigint
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog
AS $$
  SELECT pg_catalog.hashtextextended(p_scope_type || ':' || pg_catalog.lower(p_scope_id::text), 0);
$$;

-- Verifies the current transaction holds the scope's pg_advisory_xact_lock (sync-protocol.md §8.1).
CREATE OR REPLACE FUNCTION pfos.assert_scope_lock_held(p_scope_type text, p_scope_id uuid)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_key bigint;
  v_hi oid;
  v_lo oid;
  v_held boolean;
BEGIN
  v_key := pfos.scope_lock_key(p_scope_type, p_scope_id);
  v_hi := ((v_key >> 32) & x'ffffffff'::bigint)::oid;
  v_lo := (v_key & x'ffffffff'::bigint)::oid;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_locks l
    WHERE l.locktype = 'advisory'
      AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
      AND l.pid = pg_catalog.pg_backend_pid()
      AND l.objsubid = 1
      AND l.classid = v_hi
      AND l.objid = v_lo
      AND l.granted = true
  ) INTO v_held;

  IF NOT v_held THEN
    RAISE EXCEPTION 'Scope advisory lock not held for %:%', p_scope_type, p_scope_id
      USING ERRCODE = 'PF299';
  END IF;
END;
$$;

-- Server HLC generator (node id = 0000000000000000 per sync-protocol.md §14).
CREATE OR REPLACE FUNCTION pfos.server_hlc_now()
RETURNS text
LANGUAGE sql
VOLATILE
SET search_path = pg_catalog
AS $$
  SELECT pg_catalog.lpad(
    pg_catalog.floor(extract(epoch FROM pg_catalog.clock_timestamp()) * 1000)::bigint::text,
    15,
    '0'
  ) || '-00000-0000000000000000';
$$;

-- Validates HLC format and rejects wall clocks > max_future_skew_seconds ahead of server time (PF206).
CREATE OR REPLACE FUNCTION pfos.validate_hlc(
  p_hlc text,
  p_max_future_skew_seconds integer DEFAULT 300
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog
AS $$
DECLARE
  v_ms bigint;
  v_now_ms bigint;
BEGIN
  IF p_hlc IS NULL OR p_hlc !~ '^[0-9]{15}-[0-9]{5}-[0-9a-f]{16}$' THEN
    RAISE EXCEPTION 'Invalid HLC format' USING ERRCODE = 'PF200';
  END IF;

  v_ms := pg_catalog.substr(p_hlc, 1, 15)::bigint;
  v_now_ms := pg_catalog.floor(extract(epoch FROM pg_catalog.clock_timestamp()) * 1000)::bigint;

  IF v_ms > v_now_ms + (p_max_future_skew_seconds::bigint * 1000) THEN
    RAISE EXCEPTION 'HLC wall time exceeds allowed future skew' USING ERRCODE = 'PF206';
  END IF;
END;
$$;

-- Exact rational banker's rounding (round half to even) matching src/core/money/rounding.ts
-- and src/core/currency/fx.ts with zero floating-point arithmetic.
CREATE OR REPLACE FUNCTION pfos.round_half_even_reporting_amount(
  p_amount_minor bigint,
  p_fx_rate numeric(24,12),
  p_line_currency char(3),
  p_reporting_currency char(3)
)
RETURNS bigint
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_e_line smallint;
  v_e_rep smallint;
  v_exp_diff integer;
  v_fx_text text;
  v_dot_pos integer;
  v_frac_part text;
  v_fx_scale integer;
  v_fx_mantissa numeric;
  v_num numeric;
  v_den numeric;
  v_q numeric;
  v_r numeric;
  v_twice_r numeric;
  v_sign numeric;
  v_res numeric;
BEGIN
  IF p_amount_minor IS NULL OR abs(p_amount_minor) > 1000000000000000 THEN
    RAISE EXCEPTION 'amount_minor out of bounds' USING ERRCODE = 'PF200';
  END IF;
  IF p_fx_rate IS NULL OR p_fx_rate <= 0 THEN
    RAISE EXCEPTION 'fx_rate must be strictly positive' USING ERRCODE = 'PF200';
  END IF;

  SELECT minor_unit INTO v_e_line FROM pfos.currencies WHERE code = p_line_currency;
  IF v_e_line IS NULL THEN
    RAISE EXCEPTION 'Unknown line currency %', p_line_currency USING ERRCODE = 'PF200';
  END IF;

  SELECT minor_unit INTO v_e_rep FROM pfos.currencies WHERE code = p_reporting_currency;
  IF v_e_rep IS NULL THEN
    RAISE EXCEPTION 'Unknown reporting currency %', p_reporting_currency USING ERRCODE = 'PF200';
  END IF;

  -- Trim trailing decimal zeros cleanly to get exact integer mantissa & scale.
  v_fx_text := pg_catalog.btrim(p_fx_rate::text);
  v_dot_pos := pg_catalog.strpos(v_fx_text, '.');
  IF v_dot_pos > 0 THEN
    v_frac_part := pg_catalog.rtrim(pg_catalog.substr(v_fx_text, v_dot_pos + 1), '0');
    v_fx_scale := pg_catalog.length(v_frac_part);
    v_fx_mantissa := (pg_catalog.substr(v_fx_text, 1, v_dot_pos - 1) || v_frac_part)::numeric;
  ELSE
    v_fx_scale := 0;
    v_fx_mantissa := v_fx_text::numeric;
  END IF;

  v_exp_diff := v_e_rep - v_e_line;

  v_num := p_amount_minor::numeric * v_fx_mantissa;
  IF v_exp_diff > 0 THEN
    v_num := v_num * (10::numeric ^ v_exp_diff);
  END IF;

  v_den := (10::numeric ^ v_fx_scale);
  IF v_exp_diff < 0 THEN
    v_den := v_den * (10::numeric ^ (-v_exp_diff));
  END IF;

  -- Exact integer quotient truncated toward zero + exact non-negative remainder.
  v_q := pg_catalog.trunc(v_num / v_den);
  v_r := pg_catalog.abs(v_num - (v_q * v_den));
  v_twice_r := v_r * 2;
  v_sign := CASE WHEN v_num < 0 THEN -1 ELSE 1 END;

  IF v_twice_r > v_den THEN
    v_res := v_q + v_sign;
  ELSIF v_twice_r < v_den THEN
    v_res := v_q;
  ELSE
    -- Exact midpoint: round to even integer.
    IF pg_catalog.mod(pg_catalog.abs(v_q), 2) = 1 THEN
      v_res := v_q + v_sign;
    ELSE
      v_res := v_q;
    END IF;
  END IF;

  IF pg_catalog.abs(v_res) > 1000000000000000 THEN
    RAISE EXCEPTION 'reporting_amount_minor exceeds bounds' USING ERRCODE = 'PF200';
  END IF;

  RETURN v_res::bigint;
END;
$$;

-- Validates cross-currency transfer FX & line invariants (docs/specs/data-model.md §5.5).
-- Enforces identical semantics to src/domain/transactions/invariants.ts.
CREATE OR REPLACE FUNCTION pfos.validate_transfer_lines_parity(
  p_tx_type text,
  p_out_account_id uuid,
  p_out_amount_minor bigint,
  p_out_currency char(3),
  p_out_reporting_currency char(3),
  p_out_fx_rate numeric(24,12),
  p_out_fx_source text,
  p_out_reporting_minor bigint,
  p_in_account_id uuid,
  p_in_amount_minor bigint,
  p_in_currency char(3),
  p_in_reporting_currency char(3),
  p_in_fx_rate numeric(24,12),
  p_in_fx_source text,
  p_in_reporting_minor bigint
)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_expected_out bigint;
  v_expected_in bigint;
BEGIN
  IF p_tx_type != 'transfer' THEN
    RAISE EXCEPTION 'validate_transfer_lines_parity requires type = transfer' USING ERRCODE = 'PF201';
  END IF;
  IF p_out_account_id = p_in_account_id THEN
    RAISE EXCEPTION 'Transfer source and destination accounts must differ' USING ERRCODE = 'PF201';
  END IF;
  IF p_out_amount_minor >= 0 OR p_in_amount_minor <= 0 THEN
    RAISE EXCEPTION 'Transfer leg signs invalid (out must be < 0, in must be > 0)' USING ERRCODE = 'PF201';
  END IF;

  -- Exact identity parity rule matching TypeScript (src/core/currency/fx.ts) and SQLite:
  -- currency = reporting_currency <=> (fx_rate_source = 'identity' AND fx_rate = 1).
  IF NOT (
    (p_out_fx_source = 'identity' AND p_out_currency = p_out_reporting_currency AND p_out_fx_rate = 1)
    OR (p_out_fx_source != 'identity' AND p_out_currency != p_out_reporting_currency)
  ) THEN
    RAISE EXCEPTION 'out-leg violates identity FX rule' USING ERRCODE = 'PF201';
  END IF;
  IF NOT (
    (p_in_fx_source = 'identity' AND p_in_currency = p_in_reporting_currency AND p_in_fx_rate = 1)
    OR (p_in_fx_source != 'identity' AND p_in_currency != p_in_reporting_currency)
  ) THEN
    RAISE EXCEPTION 'in-leg violates identity FX rule' USING ERRCODE = 'PF201';
  END IF;

  -- Same-currency transfer checks.
  IF p_out_currency = p_in_currency THEN
    IF p_out_amount_minor + p_in_amount_minor != 0 THEN
      RAISE EXCEPTION 'Same-currency transfer legs must sum to 0' USING ERRCODE = 'PF201';
    END IF;
    IF p_out_fx_source = 'implied_transfer' OR p_in_fx_source = 'implied_transfer' THEN
      RAISE EXCEPTION 'Same-currency transfer legs must not use implied_transfer' USING ERRCODE = 'PF201';
    END IF;
  END IF;

  -- Recompute exact half-even reporting amounts (PF208 parity).
  v_expected_out := pfos.round_half_even_reporting_amount(
    p_out_amount_minor, p_out_fx_rate, p_out_currency, p_out_reporting_currency
  );
  IF v_expected_out != p_out_reporting_minor THEN
    RAISE EXCEPTION 'out-leg reporting_amount_minor mismatch: expected %, got %', v_expected_out, p_out_reporting_minor
      USING ERRCODE = 'PF208';
  END IF;

  v_expected_in := pfos.round_half_even_reporting_amount(
    p_in_amount_minor, p_in_fx_rate, p_in_currency, p_in_reporting_currency
  );
  IF v_expected_in != p_in_reporting_minor THEN
    RAISE EXCEPTION 'in-leg reporting_amount_minor mismatch: expected %, got %', v_expected_in, p_in_reporting_minor
      USING ERRCODE = 'PF208';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION pfos.scope_lock_key(text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pfos.assert_scope_lock_held(text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pfos.server_hlc_now() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pfos.validate_hlc(text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pfos.round_half_even_reporting_amount(bigint, numeric, char, char) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pfos.validate_transfer_lines_parity(text, uuid, bigint, char, char, numeric, text, bigint, uuid, bigint, char, char, numeric, text, bigint) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION pfos.scope_lock_key(text, uuid) TO pfos_sync;
GRANT EXECUTE ON FUNCTION pfos.assert_scope_lock_held(text, uuid) TO pfos_sync;
GRANT EXECUTE ON FUNCTION pfos.server_hlc_now() TO pfos_sync;
GRANT EXECUTE ON FUNCTION pfos.validate_hlc(text, integer) TO pfos_sync;
GRANT EXECUTE ON FUNCTION pfos.round_half_even_reporting_amount(bigint, numeric, char, char) TO pfos_sync;
GRANT EXECUTE ON FUNCTION pfos.validate_transfer_lines_parity(text, uuid, bigint, char, char, numeric, text, bigint, uuid, bigint, char, char, numeric, text, bigint) TO pfos_sync;
