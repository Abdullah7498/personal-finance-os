-- M5-B Migration 0006: Bidirectional Sync Engine RPCs (`api.sync_push_v1`, `api.sync_pull_v1`)
-- Plus Postgres helper functions for canonical row serialization, HLC field-clock LWW + protected
-- financial conflict detection, multi-account split-tender validation, and strict R2 storage_path guards.
-- Refs: docs/specs/sync-protocol.md §§6–10, docs/specs/data-model.md §5.5, ADR-0016.

GRANT CREATE ON SCHEMA api TO pfos_sync;

-- =============================================================================
-- 1. PURE & DETERMINISTIC SYNC HELPERS IN `pfos`
-- =============================================================================

CREATE OR REPLACE FUNCTION pfos.fmt_utc(ts timestamptz)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN ts IS NULL THEN NULL
    ELSE to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  END;
$$;

CREATE OR REPLACE FUNCTION pfos.fmt_fx(val numeric)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN val IS NULL THEN NULL
    WHEN strpos(val::text, '.') > 0 THEN
      rtrim(rtrim(val::text, '0'), '.')
    ELSE val::text
  END;
$$;

CREATE OR REPLACE FUNCTION pfos.parse_ts(val jsonb)
RETURNS timestamptz
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $$
DECLARE
  v_type text;
  v_num double precision;
BEGIN
  IF val IS NULL OR jsonb_typeof(val) = 'null' THEN
    RETURN NULL;
  END IF;
  v_type := jsonb_typeof(val);
  IF v_type = 'string' THEN
    RETURN (val #>> '{}')::timestamptz;
  ELSIF v_type = 'number' THEN
    v_num := (val::text)::double precision;
    RETURN to_timestamp(v_num / 1000.0);
  END IF;
  RAISE EXCEPTION 'Invalid timestamp value' USING ERRCODE = 'PF200';
END;
$$;

CREATE OR REPLACE FUNCTION pfos.parse_minor(val jsonb, p_allow_null boolean DEFAULT false)
RETURNS bigint
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $$
DECLARE
  v_txt text;
  v_out bigint;
BEGIN
  IF val IS NULL OR jsonb_typeof(val) = 'null' THEN
    IF p_allow_null THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'Expected integer minor-unit string, got null' USING ERRCODE = 'PF200';
  END IF;
  v_txt := val #>> '{}';
  IF v_txt !~ '^(0|-?[1-9][0-9]*)$' THEN
    RAISE EXCEPTION 'Expected canonical integer minor-unit string, got %', v_txt USING ERRCODE = 'PF200';
  END IF;
  v_out := v_txt::bigint;
  IF abs(v_out) > 1000000000000000 THEN
    RAISE EXCEPTION 'Monetary value exceeds +/- 1e15 bounds' USING ERRCODE = 'PF200';
  END IF;
  RETURN v_out;
END;
$$;

-- Canonical entity serializer (wire format parity across push/pull).
CREATE OR REPLACE FUNCTION pfos.serialize_transaction_aggregate(p_tx_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pfos
AS $$
  SELECT jsonb_build_object(
    'id', t.id,
    'ledger_id', t.ledger_id,
    'type', t.type,
    'status', t.status,
    'occurred_at', pfos.fmt_utc(t.occurred_at),
    'local_date', to_char(t.local_date, 'YYYY-MM-DD'),
    'timezone', t.timezone,
    'description', t.description,
    'merchant_id', t.merchant_id,
    'notes', t.notes,
    'source', t.source,
    'recurring_occurrence_id', t.recurring_occurrence_id,
    'duplicate_of_id', t.duplicate_of_id,
    'duplicate_status', t.duplicate_status,
    'revision', t.revision,
    'tag_ids', COALESCE((
      SELECT jsonb_agg(tt.tag_id ORDER BY tt.tag_id)
      FROM pfos.transaction_tags tt
      WHERE tt.transaction_id = t.id
    ), '[]'::jsonb),
    'lines', COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'id', tl.id,
          'position', tl.position,
          'role', tl.role,
          'account_id', tl.account_id,
          'category_id', tl.category_id,
          'amount_minor', tl.amount_minor::text,
          'currency_code', btrim(tl.currency_code),
          'reporting_currency', btrim(tl.reporting_currency),
          'fx_rate', pfos.fmt_fx(tl.fx_rate),
          'fx_rate_source', tl.fx_rate_source,
          'fx_rate_date', to_char(tl.fx_rate_date, 'YYYY-MM-DD'),
          'reporting_amount_minor', tl.reporting_amount_minor::text,
          'memo', tl.memo
        )
        ORDER BY tl.position ASC
      )
      FROM pfos.transaction_lines tl
      WHERE tl.transaction_id = t.id
    ), '[]'::jsonb),
    'created_at', pfos.fmt_utc(t.created_at),
    'updated_at', pfos.fmt_utc(t.updated_at),
    'origin_device_id', t.origin_device_id,
    'deleted_at', pfos.fmt_utc(t.deleted_at),
    'version', t.version,
    'server_updated_at', pfos.fmt_utc(t.server_updated_at)
  )
  FROM pfos.transactions t
  WHERE t.id = p_tx_id;
$$;

CREATE OR REPLACE FUNCTION pfos.serialize_entity_row(p_entity text, p_entity_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_row jsonb;
BEGIN
  IF p_entity = 'transaction' THEN
    RETURN pfos.serialize_transaction_aggregate(p_entity_id);
  ELSIF p_entity = 'profile' THEN
    SELECT jsonb_build_object(
      'user_id', user_id,
      'display_name', display_name,
      'locale', locale,
      'number_grouping', number_grouping,
      'currency_display', currency_display,
      'default_ledger_id', default_ledger_id,
      'avatar_url', avatar_url,
      'created_at', pfos.fmt_utc(created_at),
      'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.profiles WHERE user_id = p_entity_id;
  ELSIF p_entity = 'user_setting' THEN
    SELECT jsonb_build_object(
      'id', id, 'user_id', user_id, 'key', key, 'value', value,
      'deleted_at', pfos.fmt_utc(deleted_at),
      'created_at', pfos.fmt_utc(created_at),
      'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.user_settings WHERE id = p_entity_id;
  ELSIF p_entity = 'ledger' THEN
    SELECT jsonb_build_object(
      'id', id, 'name', name, 'kind', kind,
      'reporting_currency', btrim(reporting_currency),
      'timezone', timezone, 'month_start_day', month_start_day, 'week_start', week_start,
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.ledgers WHERE id = p_entity_id;
  ELSIF p_entity = 'account' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'name', name, 'kind', kind,
      'currency_code', btrim(currency_code), 'institution', institution,
      'icon', icon, 'color', color, 'include_in_net_worth', include_in_net_worth,
      'credit_limit_minor', CASE WHEN credit_limit_minor IS NULL THEN NULL ELSE credit_limit_minor::text END,
      'billing_cycle_day', billing_cycle_day, 'payment_due_day', payment_due_day,
      'sort_key', sort_key, 'notes', notes,
      'archived_at', pfos.fmt_utc(archived_at), 'deleted_at', pfos.fmt_utc(deleted_at),
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.accounts WHERE id = p_entity_id;
  ELSIF p_entity = 'category' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'name', name, 'kind', kind,
      'parent_id', parent_id, 'icon', icon, 'color', color, 'slug', slug,
      'is_system', is_system, 'sort_key', sort_key,
      'archived_at', pfos.fmt_utc(archived_at), 'deleted_at', pfos.fmt_utc(deleted_at),
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.categories WHERE id = p_entity_id;
  ELSIF p_entity = 'merchant' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'name', name, 'normalized_name', normalized_name,
      'default_category_id', default_category_id, 'archived_at', pfos.fmt_utc(archived_at),
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.merchants WHERE id = p_entity_id;
  ELSIF p_entity = 'tag' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'name', name, 'normalized_name', normalized_name,
      'color', color, 'deleted_at', pfos.fmt_utc(deleted_at),
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.tags WHERE id = p_entity_id;
  ELSIF p_entity = 'budget' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'name', name, 'period', period,
      'currency_code', btrim(currency_code),
      'overall_limit_minor', CASE WHEN overall_limit_minor IS NULL THEN NULL ELSE overall_limit_minor::text END,
      'starts_on', to_char(starts_on, 'YYYY-MM-DD'),
      'ends_on', CASE WHEN ends_on IS NULL THEN NULL ELSE to_char(ends_on, 'YYYY-MM-DD') END,
      'rollover', rollover, 'alert_thresholds', alert_thresholds, 'sort_key', sort_key,
      'archived_at', pfos.fmt_utc(archived_at), 'deleted_at', pfos.fmt_utc(deleted_at),
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.budgets WHERE id = p_entity_id;
  ELSIF p_entity = 'budget_item' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'budget_id', budget_id, 'category_id', category_id,
      'amount_minor', amount_minor::text, 'deleted_at', pfos.fmt_utc(deleted_at),
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.budget_items WHERE id = p_entity_id;
  ELSIF p_entity = 'budget_period_override' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'budget_item_id', budget_item_id,
      'period_start', to_char(period_start, 'YYYY-MM-DD'),
      'amount_minor', amount_minor::text, 'deleted_at', pfos.fmt_utc(deleted_at),
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.budget_period_overrides WHERE id = p_entity_id;
  ELSIF p_entity = 'savings_goal' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'name', name,
      'target_amount_minor', target_amount_minor::text,
      'currency_code', btrim(currency_code),
      'target_date', CASE WHEN target_date IS NULL THEN NULL ELSE to_char(target_date, 'YYYY-MM-DD') END,
      'tracking', tracking, 'linked_account_id', linked_account_id,
      'starting_amount_minor', starting_amount_minor::text,
      'status', status, 'achieved_at', pfos.fmt_utc(achieved_at),
      'icon', icon, 'color', color, 'notes', notes, 'sort_key', sort_key,
      'deleted_at', pfos.fmt_utc(deleted_at),
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.savings_goals WHERE id = p_entity_id;
  ELSIF p_entity = 'goal_contribution' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'goal_id', goal_id,
      'amount_minor', amount_minor::text, 'currency_code', btrim(currency_code),
      'fx_rate_to_goal', pfos.fmt_fx(fx_rate_to_goal),
      'goal_amount_minor', goal_amount_minor::text,
      'contributed_on', to_char(contributed_on, 'YYYY-MM-DD'),
      'transaction_id', transaction_id, 'note', note,
      'deleted_at', pfos.fmt_utc(deleted_at),
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.goal_contributions WHERE id = p_entity_id;
  ELSIF p_entity = 'receipt' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'transaction_id', transaction_id,
      'content_hash', btrim(content_hash), 'mime', mime,
      'byte_size', byte_size, 'width', width, 'height', height,
      'captured_at', pfos.fmt_utc(captured_at),
      'ocr_engine', ocr_engine, 'ocr_status', ocr_status, 'ocr_text', ocr_text,
      'parsed', parsed, 'parse_version', parse_version, 'storage_path', storage_path,
      'deleted_at', pfos.fmt_utc(deleted_at),
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.receipts WHERE id = p_entity_id;
  ELSIF p_entity = 'sync_conflict' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'entity', entity, 'entity_id', entity_id,
      'mutation_id', mutation_id, 'device_id', device_id, 'actor_user_id', actor_user_id,
      'base_version', base_version, 'server_version', server_version,
      'fields', to_jsonb(fields), 'server_snapshot', server_snapshot, 'client_snapshot', client_snapshot,
      'status', status, 'resolution', resolution, 'resolved_by', resolved_by,
      'resolved_at', pfos.fmt_utc(resolved_at),
      'created_at', pfos.fmt_utc(created_at), 'updated_at', pfos.fmt_utc(updated_at),
      'version', version
    ) INTO v_row FROM pfos.sync_conflicts WHERE id = p_entity_id;
  END IF;
  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION pfos.fmt_utc(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pfos.fmt_fx(numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pfos.parse_ts(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pfos.parse_minor(jsonb, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pfos.serialize_transaction_aggregate(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION pfos.serialize_entity_row(text, uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION pfos.fmt_utc(timestamptz) TO pfos_sync;
GRANT EXECUTE ON FUNCTION pfos.fmt_fx(numeric) TO pfos_sync;
GRANT EXECUTE ON FUNCTION pfos.parse_ts(jsonb) TO pfos_sync;
GRANT EXECUTE ON FUNCTION pfos.parse_minor(jsonb, boolean) TO pfos_sync;
GRANT EXECUTE ON FUNCTION pfos.serialize_transaction_aggregate(uuid) TO pfos_sync;
GRANT EXECUTE ON FUNCTION pfos.serialize_entity_row(text, uuid) TO pfos_sync;

-- =============================================================================
-- 2. TRANSACTION AGGREGATE UPSERT HELPER (WITH MULTI-ACCOUNT SPLIT-TENDER SUPPORT)
-- =============================================================================

CREATE OR REPLACE FUNCTION pfos.apply_transaction_mutation(
  p_uid uuid,
  p_device_id uuid,
  p_ledger_id uuid,
  p_entity_id uuid,
  p_mutation_id uuid,
  p_op text,
  p_base_version bigint,
  p_hlc text,
  p_changed_fields text[],
  p_field_hlcs jsonb,
  p_data jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_existing pfos.transactions%ROWTYPE;
  v_has_existing boolean := false;
  v_now timestamptz := now();
  v_lines jsonb := p_data->'lines';
  v_line jsonb;
  v_idx integer;
  v_line_count integer;
  v_tx_type text;
  v_tx_status text;
  v_occurred_at timestamptz;
  v_local_date date;
  v_timezone text;
  v_desc text;
  v_merchant_id uuid;
  v_notes text;
  v_source text;
  v_rec_occ_id uuid;
  v_deleted_at timestamptz;
  v_created_at timestamptz;
  v_updated_at timestamptz;
  v_first_account_id uuid;
  v_acc pfos.accounts%ROWTYPE;
  v_cat pfos.categories%ROWTYPE;
  v_expected_rep bigint;
  v_out_line jsonb;
  v_in_line jsonb;
  v_conflicts text[] := ARRAY[]::text[];
  v_overridden text[] := ARRAY[]::text[];
  v_field_clock jsonb;
  v_server_fc jsonb;
  v_f text;
  v_f_hlc text;
  v_protected_fields text[] := ARRAY['type', 'status', 'occurred_at', 'lines.money', 'deleted_at'];
  v_changed_on_server boolean;
  v_conflict_id uuid := NULL;
  v_next_rev integer;
  v_new_ver bigint;
  v_row_json jsonb;
  v_rev_reason text;
  v_old_snap jsonb;
  v_tag_id_txt text;
  v_existing_cat_id uuid;
BEGIN
  SELECT * INTO v_existing FROM pfos.transactions WHERE id = p_entity_id FOR UPDATE;
  v_has_existing := FOUND;

  IF v_has_existing AND v_existing.ledger_id != p_ledger_id THEN
    RAISE EXCEPTION 'Transaction belongs to another ledger' USING ERRCODE = 'PF205';
  END IF;

  IF NOT v_has_existing THEN
    IF p_base_version IS NOT NULL THEN
      RAISE EXCEPTION 'Target transaction not found for base_version %', p_base_version USING ERRCODE = 'PF204';
    END IF;
    IF p_op = 'delete' THEN
      RETURN jsonb_build_object(
        'status', 'applied', 'version', NULL, 'row', NULL,
        'overridden_fields', '[]'::jsonb, 'conflict_id', NULL
      );
    END IF;

    v_tx_type := p_data->>'type';
    v_tx_status := COALESCE(p_data->>'status', 'cleared');
    v_occurred_at := pfos.parse_ts(p_data->'occurred_at');
    v_local_date := (p_data->>'local_date')::date;
    v_timezone := COALESCE(NULLIF(btrim(p_data->>'timezone'), ''), 'Asia/Karachi');
    v_desc := NULLIF(p_data->>'description', '');
    v_merchant_id := NULLIF(p_data->>'merchant_id', '')::uuid;
    v_notes := NULLIF(p_data->>'notes', '');
    v_source := COALESCE(p_data->>'source', 'manual');
    v_rec_occ_id := NULLIF(p_data->>'recurring_occurrence_id', '')::uuid;
    v_deleted_at := pfos.parse_ts(p_data->'deleted_at');
    v_created_at := COALESCE(pfos.parse_ts(p_data->'created_at'), v_now);
    v_updated_at := COALESCE(pfos.parse_ts(p_data->'updated_at'), v_now);
    v_next_rev := 1;
    v_rev_reason := 'create';
    v_field_clock := '{}'::jsonb;
  ELSE
    v_old_snap := pfos.serialize_transaction_aggregate(p_entity_id);
    v_field_clock := COALESCE(v_existing.field_clock, '{}'::jsonb);

    v_tx_type := v_existing.type;
    v_tx_status := v_existing.status;
    v_occurred_at := v_existing.occurred_at;
    v_local_date := v_existing.local_date;
    v_timezone := v_existing.timezone;
    v_desc := v_existing.description;
    v_merchant_id := v_existing.merchant_id;
    v_notes := v_existing.notes;
    v_source := v_existing.source;
    v_rec_occ_id := v_existing.recurring_occurrence_id;
    v_deleted_at := v_existing.deleted_at;
    v_created_at := v_existing.created_at;
    v_updated_at := COALESCE(pfos.parse_ts(p_data->'updated_at'), v_now);

    -- Merge each changed field according to sync-protocol.md §8.3
    FOREACH v_f IN ARRAY p_changed_fields LOOP
      v_f_hlc := COALESCE(p_field_hlcs->>v_f, p_hlc);
      v_server_fc := v_field_clock->v_f;
      v_changed_on_server := v_server_fc IS NOT NULL AND (v_server_fc->>'v')::bigint > COALESCE(p_base_version, 0);

      IF v_f = 'type' THEN
        IF (p_data->>'type') IS DISTINCT FROM v_existing.type THEN
          IF v_changed_on_server THEN
            v_conflicts := array_append(v_conflicts, v_f);
          ELSE
            v_tx_type := p_data->>'type';
            v_field_clock := jsonb_set(v_field_clock, ARRAY[v_f], jsonb_build_object('v', 0, 'h', v_f_hlc));
          END IF;
        END IF;
      ELSIF v_f = 'status' THEN
        IF (p_data->>'status') IS DISTINCT FROM v_existing.status THEN
          IF v_changed_on_server THEN
            v_conflicts := array_append(v_conflicts, v_f);
          ELSE
            v_tx_status := p_data->>'status';
            v_field_clock := jsonb_set(v_field_clock, ARRAY[v_f], jsonb_build_object('v', 0, 'h', v_f_hlc));
          END IF;
        END IF;
      ELSIF v_f = 'occurred_at' THEN
        IF pfos.parse_ts(p_data->'occurred_at') IS DISTINCT FROM v_existing.occurred_at
           OR (p_data->>'local_date')::date IS DISTINCT FROM v_existing.local_date THEN
          IF v_changed_on_server THEN
            v_conflicts := array_append(v_conflicts, v_f);
          ELSE
            v_occurred_at := pfos.parse_ts(p_data->'occurred_at');
            v_local_date := (p_data->>'local_date')::date;
            v_timezone := COALESCE(NULLIF(btrim(p_data->>'timezone'), ''), v_existing.timezone);
            v_field_clock := jsonb_set(v_field_clock, ARRAY[v_f], jsonb_build_object('v', 0, 'h', v_f_hlc));
          END IF;
        END IF;
      ELSIF v_f = 'deleted_at' THEN
        IF pfos.parse_ts(p_data->'deleted_at') IS DISTINCT FROM v_existing.deleted_at THEN
          IF v_changed_on_server THEN
            v_conflicts := array_append(v_conflicts, v_f);
          ELSE
            v_deleted_at := pfos.parse_ts(p_data->'deleted_at');
            v_field_clock := jsonb_set(v_field_clock, ARRAY[v_f], jsonb_build_object('v', 0, 'h', v_f_hlc));
          END IF;
        END IF;
      ELSIF v_f = 'lines.money' THEN
        IF v_changed_on_server THEN
          v_conflicts := array_append(v_conflicts, v_f);
          v_lines := v_old_snap->'lines';
        ELSE
          v_field_clock := jsonb_set(v_field_clock, ARRAY[v_f], jsonb_build_object('v', 0, 'h', v_f_hlc));
        END IF;
      ELSIF v_f = 'description' THEN
        IF v_changed_on_server AND v_f_hlc <= (v_server_fc->>'h') THEN
          v_overridden := array_append(v_overridden, v_f);
        ELSE
          v_desc := NULLIF(p_data->>'description', '');
          v_field_clock := jsonb_set(v_field_clock, ARRAY[v_f], jsonb_build_object('v', 0, 'h', v_f_hlc));
        END IF;
      ELSIF v_f = 'merchant_id' THEN
        IF v_changed_on_server AND v_f_hlc <= (v_server_fc->>'h') THEN
          v_overridden := array_append(v_overridden, v_f);
        ELSE
          v_merchant_id := NULLIF(p_data->>'merchant_id', '')::uuid;
          v_field_clock := jsonb_set(v_field_clock, ARRAY[v_f], jsonb_build_object('v', 0, 'h', v_f_hlc));
        END IF;
      ELSIF v_f = 'notes' THEN
        IF v_changed_on_server AND v_f_hlc <= (v_server_fc->>'h') THEN
          v_overridden := array_append(v_overridden, v_f);
        ELSE
          v_notes := NULLIF(p_data->>'notes', '');
          v_field_clock := jsonb_set(v_field_clock, ARRAY[v_f], jsonb_build_object('v', 0, 'h', v_f_hlc));
        END IF;
      ELSIF v_f = 'source' THEN
        IF (p_data->>'source') IS DISTINCT FROM v_existing.source THEN
          RAISE EXCEPTION 'Transaction source is immutable' USING ERRCODE = 'PF203';
        END IF;
      ELSIF v_f = 'recurring_occurrence_id' THEN
        IF NULLIF(p_data->>'recurring_occurrence_id', '')::uuid IS DISTINCT FROM v_existing.recurring_occurrence_id THEN
          RAISE EXCEPTION 'Transaction recurring_occurrence_id is immutable' USING ERRCODE = 'PF203';
        END IF;
      END IF;
    END LOOP;

    IF NOT ('lines.money' = ANY(p_changed_fields)) THEN
      v_lines := v_old_snap->'lines';
    END IF;

    v_next_rev := v_existing.revision + 1;
    IF p_op = 'delete' AND v_deleted_at IS NOT NULL THEN
      v_rev_reason := 'delete';
    ELSIF v_existing.status != 'void' AND v_tx_status = 'void' THEN
      v_rev_reason := 'void';
    ELSIF v_existing.status = 'void' AND v_tx_status = 'cleared' THEN
      v_rev_reason := 'unvoid';
    ELSIF array_length(v_conflicts, 1) IS NOT NULL THEN
      v_rev_reason := 'merge';
    ELSE
      v_rev_reason := 'edit';
    END IF;
  END IF;

  -- Validate line structure & domain invariants identically to M2 domain + PF201 / PF208
  IF v_lines IS NULL OR jsonb_typeof(v_lines) != 'array' OR jsonb_array_length(v_lines) < 1 OR jsonb_array_length(v_lines) > 50 THEN
    RAISE EXCEPTION 'Transaction must have 1 to 50 lines' USING ERRCODE = 'PF201';
  END IF;

  v_line_count := jsonb_array_length(v_lines);
  IF v_merchant_id IS NOT NULL THEN
    PERFORM 1 FROM pfos.merchants WHERE id = v_merchant_id AND ledger_id = p_ledger_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Merchant not found in ledger' USING ERRCODE = 'PF202';
    END IF;
  END IF;

  IF v_tx_type = 'transfer' THEN
    IF v_line_count != 2 THEN
      RAISE EXCEPTION 'Transfer requires exactly 2 lines' USING ERRCODE = 'PF201';
    END IF;
    v_out_line := v_lines->0;
    v_in_line := v_lines->1;
    IF (v_out_line->>'role') != 'transfer_out' OR (v_in_line->>'role') != 'transfer_in' THEN
      IF (v_out_line->>'role') = 'transfer_in' AND (v_in_line->>'role') = 'transfer_out' THEN
        v_out_line := v_lines->1;
        v_in_line := v_lines->0;
      ELSE
        RAISE EXCEPTION 'Transfer requires one transfer_out and one transfer_in line' USING ERRCODE = 'PF201';
      END IF;
    END IF;
    IF NULLIF(v_out_line->>'category_id', '') IS NOT NULL OR NULLIF(v_in_line->>'category_id', '') IS NOT NULL THEN
      RAISE EXCEPTION 'Transfer lines cannot have categories' USING ERRCODE = 'PF201';
    END IF;

    SELECT * INTO v_acc FROM pfos.accounts WHERE id = (v_out_line->>'account_id')::uuid AND ledger_id = p_ledger_id AND deleted_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Transfer source account missing' USING ERRCODE = 'PF202'; END IF;
    IF btrim(v_acc.currency_code) != (v_out_line->>'currency_code') THEN RAISE EXCEPTION 'Currency mismatch on out line' USING ERRCODE = 'PF201'; END IF;

    SELECT * INTO v_acc FROM pfos.accounts WHERE id = (v_in_line->>'account_id')::uuid AND ledger_id = p_ledger_id AND deleted_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Transfer destination account missing' USING ERRCODE = 'PF202'; END IF;
    IF btrim(v_acc.currency_code) != (v_in_line->>'currency_code') THEN RAISE EXCEPTION 'Currency mismatch on in line' USING ERRCODE = 'PF201'; END IF;

    PERFORM pfos.validate_transfer_lines_parity(
      'transfer',
      (v_out_line->>'account_id')::uuid,
      pfos.parse_minor(v_out_line->'amount_minor'),
      (v_out_line->>'currency_code')::char(3),
      (v_out_line->>'reporting_currency')::char(3),
      (v_out_line->>'fx_rate')::numeric(24,12),
      v_out_line->>'fx_rate_source',
      pfos.parse_minor(v_out_line->'reporting_amount_minor'),
      (v_in_line->>'account_id')::uuid,
      pfos.parse_minor(v_in_line->'amount_minor'),
      (v_in_line->>'currency_code')::char(3),
      (v_in_line->>'reporting_currency')::char(3),
      (v_in_line->>'fx_rate')::numeric(24,12),
      v_in_line->>'fx_rate_source',
      pfos.parse_minor(v_in_line->'reporting_amount_minor')
    );
  ELSE
    v_first_account_id := NULL;
    FOR v_idx IN 0..(v_line_count - 1) LOOP
      v_line := v_lines->v_idx;
      IF (v_line->>'position')::integer != v_idx THEN
        RAISE EXCEPTION 'Contiguous line positions required' USING ERRCODE = 'PF201';
      END IF;
      SELECT * INTO v_acc FROM pfos.accounts WHERE id = (v_line->>'account_id')::uuid AND ledger_id = p_ledger_id AND deleted_at IS NULL;
      IF NOT FOUND THEN RAISE EXCEPTION 'Referenced account missing in ledger' USING ERRCODE = 'PF202'; END IF;
      IF btrim(v_acc.currency_code) != (v_line->>'currency_code') THEN
        RAISE EXCEPTION 'Line currency must match account currency' USING ERRCODE = 'PF201';
      END IF;
      IF (v_line->>'fx_rate_source') = 'implied_transfer' THEN
        RAISE EXCEPTION 'implied_transfer only allowed on transfers' USING ERRCODE = 'PF201';
      END IF;

      v_expected_rep := pfos.round_half_even_reporting_amount(
        pfos.parse_minor(v_line->'amount_minor'),
        (v_line->>'fx_rate')::numeric(24,12),
        (v_line->>'currency_code')::char(3),
        (v_line->>'reporting_currency')::char(3)
      );
      IF v_expected_rep != pfos.parse_minor(v_line->'reporting_amount_minor') THEN
        RAISE EXCEPTION 'reporting_amount_minor mismatch' USING ERRCODE = 'PF208';
      END IF;

      IF v_tx_type IN ('income', 'expense', 'refund') THEN
        IF (v_line->>'role') NOT IN ('primary', 'split') THEN
          RAISE EXCEPTION 'Categorized line requires primary or split role' USING ERRCODE = 'PF201';
        END IF;
        IF v_tx_type = 'expense' AND pfos.parse_minor(v_line->'amount_minor') >= 0 THEN
          RAISE EXCEPTION 'Expense line amount_minor must be negative' USING ERRCODE = 'PF201';
        ELSIF v_tx_type IN ('income', 'refund') AND pfos.parse_minor(v_line->'amount_minor') <= 0 THEN
          RAISE EXCEPTION 'Income/refund line amount_minor must be positive' USING ERRCODE = 'PF201';
        END IF;
        -- Refunds stay single-account; expense and income permit multi-account split-tender legs
        IF v_tx_type = 'refund' THEN
          IF v_first_account_id IS NULL THEN
            v_first_account_id := v_acc.id;
          ELSIF v_acc.id != v_first_account_id THEN
            RAISE EXCEPTION 'Refund lines must post to the same account' USING ERRCODE = 'PF201';
          END IF;
        END IF;

        IF NULLIF(v_line->>'category_id', '') IS NULL THEN
          RAISE EXCEPTION 'Categorized line requires category_id' USING ERRCODE = 'PF201';
        END IF;
        SELECT * INTO v_cat FROM pfos.categories WHERE id = (v_line->>'category_id')::uuid AND ledger_id = p_ledger_id AND deleted_at IS NULL;
        IF NOT FOUND THEN RAISE EXCEPTION 'Referenced category missing' USING ERRCODE = 'PF202'; END IF;
        IF (v_tx_type = 'income' AND v_cat.kind != 'income') OR (v_tx_type IN ('expense', 'refund') AND v_cat.kind != 'expense') THEN
          RAISE EXCEPTION 'Category kind mismatch' USING ERRCODE = 'PF201';
        END IF;
      ELSE
        -- opening_balance / adjustment
        IF v_line_count != 1 OR (v_line->>'role') != 'primary' OR NULLIF(v_line->>'category_id', '') IS NOT NULL THEN
          RAISE EXCEPTION 'Uncategorized transaction must have 1 primary uncategorized line' USING ERRCODE = 'PF201';
        END IF;
      END IF;
    END LOOP;
  END IF;

  -- Upsert transaction header
  IF NOT v_has_existing THEN
    INSERT INTO pfos.transactions (
      id, ledger_id, type, status, occurred_at, local_date, timezone,
      description, merchant_id, notes, source, recurring_occurrence_id,
      duplicate_of_id, duplicate_status, revision, deleted_at,
      created_at, updated_at, created_by, updated_by, field_clock,
      last_mutation_id, origin_device_id
    ) VALUES (
      p_entity_id, p_ledger_id, v_tx_type, v_tx_status, v_occurred_at, v_local_date, v_timezone,
      v_desc, v_merchant_id, v_notes, v_source, v_rec_occ_id,
      NULLIF(p_data->>'duplicate_of_id', '')::uuid,
      COALESCE(p_data->>'duplicate_status', 'none'),
      1, v_deleted_at,
      v_created_at, v_updated_at, p_uid, p_uid, '{}'::jsonb,
      p_mutation_id, p_device_id
    )
    RETURNING version INTO v_new_ver;
  ELSE
    UPDATE pfos.transactions
    SET type = v_tx_type,
        status = v_tx_status,
        occurred_at = v_occurred_at,
        local_date = v_local_date,
        timezone = v_timezone,
        description = v_desc,
        merchant_id = v_merchant_id,
        notes = v_notes,
        revision = v_next_rev,
        deleted_at = v_deleted_at,
        updated_at = v_updated_at,
        updated_by = p_uid,
        last_mutation_id = p_mutation_id,
        origin_device_id = p_device_id
    WHERE id = p_entity_id
    RETURNING version INTO v_new_ver;
  END IF;

  -- Stamp resolved field clock versions to v_new_ver for changed fields
  IF NOT v_has_existing THEN
    v_field_clock := '{}'::jsonb;
    FOREACH v_f IN ARRAY p_changed_fields LOOP
      v_field_clock := jsonb_set(v_field_clock, ARRAY[v_f], jsonb_build_object('v', v_new_ver, 'h', COALESCE(p_field_hlcs->>v_f, p_hlc)));
    END LOOP;
    UPDATE pfos.transactions SET field_clock = v_field_clock WHERE id = p_entity_id;
  ELSE
    -- Update version numbers inside field_clock entries that were refreshed to 0 during merge
    FOR v_f IN SELECT key FROM jsonb_object_keys(v_field_clock) AS t(key) LOOP
      IF (v_field_clock->v_f->>'v')::bigint = 0 THEN
        v_field_clock := jsonb_set(v_field_clock, ARRAY[v_f, 'v'], to_jsonb(v_new_ver));
      END IF;
    END LOOP;
    UPDATE pfos.transactions SET field_clock = v_field_clock WHERE id = p_entity_id;
  END IF;

  -- Replace lines when creating OR when lines.money/lines.categories/lines.memos changed (unless lines.money conflicted)
  IF NOT v_has_existing OR NOT ('lines.money' = ANY(v_conflicts)) THEN
    DELETE FROM pfos.transaction_lines WHERE transaction_id = p_entity_id;
    FOR v_idx IN 0..(v_line_count - 1) LOOP
      v_line := v_lines->v_idx;
      INSERT INTO pfos.transaction_lines (
        id, ledger_id, transaction_id, position, role, account_id, category_id,
        amount_minor, currency_code, reporting_currency, fx_rate, fx_rate_source,
        fx_rate_date, reporting_amount_minor, memo
      ) VALUES (
        (v_line->>'id')::uuid,
        p_ledger_id,
        p_entity_id,
        (v_line->>'position')::smallint,
        v_line->>'role',
        (v_line->>'account_id')::uuid,
        NULLIF(v_line->>'category_id', '')::uuid,
        pfos.parse_minor(v_line->'amount_minor'),
        v_line->>'currency_code',
        v_line->>'reporting_currency',
        (v_line->>'fx_rate')::numeric(24,12),
        v_line->>'fx_rate_source',
        (v_line->>'fx_rate_date')::date,
        pfos.parse_minor(v_line->'reporting_amount_minor'),
        NULLIF(v_line->>'memo', '')
      );
    END LOOP;
  END IF;

  IF p_data ? 'tag_ids' AND jsonb_typeof(p_data->'tag_ids') = 'array' THEN
    IF NOT v_has_existing OR 'tag_ids' = ANY(p_changed_fields) THEN
      DELETE FROM pfos.transaction_tags WHERE transaction_id = p_entity_id;
      FOR v_tag_id_txt IN SELECT value #>> '{}' FROM jsonb_array_elements(p_data->'tag_ids') LOOP
        INSERT INTO pfos.transaction_tags (transaction_id, tag_id, ledger_id)
        VALUES (p_entity_id, v_tag_id_txt::uuid, p_ledger_id)
        ON CONFLICT DO NOTHING;
      END LOOP;
    END IF;
  END IF;

  v_row_json := pfos.serialize_transaction_aggregate(p_entity_id);

  INSERT INTO pfos.transaction_revisions (
    id, ledger_id, transaction_id, revision, reason, snapshot,
    changed_fields, mutation_id, device_id, actor_user_id, hlc
  ) VALUES (
    gen_random_uuid(), p_ledger_id, p_entity_id, v_next_rev, v_rev_reason, v_row_json,
    p_changed_fields, p_mutation_id, p_device_id, p_uid, p_hlc
  );

  IF array_length(v_conflicts, 1) IS NOT NULL THEN
    v_conflict_id := gen_random_uuid();
    INSERT INTO pfos.sync_conflicts (
      id, ledger_id, entity, entity_id, mutation_id, device_id, actor_user_id,
      base_version, server_version, fields, server_snapshot, client_snapshot, status,
      created_by, updated_by, last_mutation_id, origin_device_id
    ) VALUES (
      v_conflict_id, p_ledger_id, 'transaction', p_entity_id, p_mutation_id, p_device_id, p_uid,
      p_base_version, v_new_ver, v_conflicts, v_row_json, p_data, 'open',
      p_uid, p_uid, p_mutation_id, p_device_id
    );
    RETURN jsonb_build_object(
      'status', 'conflict',
      'version', v_new_ver,
      'row', v_row_json,
      'overridden_fields', to_jsonb(v_overridden),
      'conflict_id', v_conflict_id
    );
  END IF;

  RETURN jsonb_build_object(
    'status', CASE WHEN array_length(v_overridden, 1) IS NOT NULL THEN 'merged' ELSE 'applied' END,
    'version', v_new_ver,
    'row', v_row_json,
    'overridden_fields', to_jsonb(v_overridden),
    'conflict_id', NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION pfos.apply_transaction_mutation(uuid, uuid, uuid, uuid, uuid, text, bigint, text, text[], jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pfos.apply_transaction_mutation(uuid, uuid, uuid, uuid, uuid, text, bigint, text, text[], jsonb, jsonb) TO pfos_sync;

-- =============================================================================
-- 3. api.sync_push_v1(req jsonb) — authenticated, strict per-mutation savepoints
-- =============================================================================

CREATE OR REPLACE FUNCTION api.sync_push_v1(req jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_uid uuid;
  v_device_id uuid;
  v_protocol integer;
  v_schema integer;
  v_min_protocol integer;
  v_min_schema integer;
  v_revoked timestamptz;
  v_muts jsonb;
  v_mut jsonb;
  v_lock_key bigint;
  v_results jsonb := '[]'::jsonb;
  v_mut_id uuid;
  v_parent_mut_id uuid;
  v_scope_type text;
  v_scope_id uuid;
  v_entity text;
  v_entity_id uuid;
  v_op text;
  v_base_version bigint;
  v_hlc text;
  v_changed_fields text[];
  v_field_hlcs jsonb;
  v_data jsonb;
  v_existing_mut pfos.sync_mutations%ROWTYPE;
  v_parent_mut pfos.sync_mutations%ROWTYPE;
  v_effective_base bigint;
  v_res jsonb;
  v_row_json jsonb;
  v_new_ver bigint;
  v_now timestamptz := now();
  v_sqlstate text;
  v_sqlerrm text;
  v_retryable boolean;
  v_existing_exists boolean;
  v_old_storage text;
  v_expected_prefix text;
  v_deleted_ts timestamptz;
BEGIN
  v_uid := pfos.current_user_id();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'PF205';
  END IF;
  IF req IS NULL OR jsonb_typeof(req) != 'object' THEN
    RAISE EXCEPTION 'Malformed push request' USING ERRCODE = 'PF140';
  END IF;

  SELECT (value::text)::integer INTO v_min_protocol FROM pfos.app_config WHERE key = 'min_protocol';
  SELECT (value::text)::integer INTO v_min_schema FROM pfos.app_config WHERE key = 'min_schema';

  BEGIN
    v_protocol := (req->>'protocol')::integer;
    v_schema := (req->>'schema')::integer;
    v_device_id := (req->>'device_id')::uuid;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'Invalid envelope parameters' USING ERRCODE = 'PF140';
  END;

  IF v_protocol < COALESCE(v_min_protocol, 1) OR v_schema < COALESCE(v_min_schema, 1) THEN
    RAISE EXCEPTION 'Client protocol/schema upgrade required' USING ERRCODE = 'PF100';
  END IF;

  v_muts := req->'mutations';
  IF v_muts IS NULL OR jsonb_typeof(v_muts) != 'array' OR jsonb_array_length(v_muts) > 100 THEN
    RAISE EXCEPTION 'mutations must be an array of at most 100 items' USING ERRCODE = 'PF140';
  END IF;

  -- Acquire all scope advisory locks in sorted numeric key order (deadlock-free), including caller's user lock.
  FOR v_lock_key IN
    SELECT DISTINCT k FROM (
      SELECT pfos.scope_lock_key('user', v_uid) AS k
      UNION ALL
      SELECT pfos.scope_lock_key(m->'scope'->>'type', (m->'scope'->>'id')::uuid) AS k
      FROM jsonb_array_elements(v_muts) AS m
      WHERE (m->'scope'->>'type') IN ('user', 'ledger') AND NULLIF(m->'scope'->>'id', '') IS NOT NULL
    ) s
    ORDER BY k ASC
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);
  END LOOP;

  -- Check registered device & revocation
  SELECT revoked_at INTO v_revoked FROM pfos.devices WHERE id = v_device_id AND user_id = v_uid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Device is not registered' USING ERRCODE = 'PF111';
  END IF;
  IF v_revoked IS NOT NULL THEN
    RAISE EXCEPTION 'Device has been revoked' USING ERRCODE = 'PF110';
  END IF;

  UPDATE pfos.devices SET last_push_at = v_now, updated_at = v_now WHERE id = v_device_id AND user_id = v_uid;

  FOR v_mut IN SELECT value FROM jsonb_array_elements(v_muts) LOOP
    v_mut_id := (v_mut->>'mutation_id')::uuid;
    v_parent_mut_id := NULLIF(v_mut->>'parent_mutation_id', '')::uuid;
    v_scope_type := v_mut->'scope'->>'type';
    v_scope_id := (v_mut->'scope'->>'id')::uuid;
    v_entity := v_mut->>'entity';
    v_entity_id := (v_mut->>'entity_id')::uuid;
    v_op := v_mut->>'op';
    v_base_version := CASE WHEN v_mut->'base_version' IS NULL OR jsonb_typeof(v_mut->'base_version') = 'null' THEN NULL ELSE (v_mut->>'base_version')::bigint END;
    v_hlc := v_mut->>'hlc';
    v_field_hlcs := COALESCE(v_mut->'field_hlcs', '{}'::jsonb);
    v_data := COALESCE(v_mut->'data', '{}'::jsonb);
    SELECT COALESCE(array_agg(x), ARRAY[]::text[]) INTO v_changed_fields
      FROM jsonb_array_elements_text(COALESCE(v_mut->'changed_fields', '[]'::jsonb)) AS t(x);

    -- Check idempotency ledger first
    SELECT * INTO v_existing_mut FROM pfos.sync_mutations WHERE mutation_id = v_mut_id;
    IF FOUND THEN
      v_row_json := pfos.serialize_entity_row(v_entity, v_entity_id);
      v_results := v_results || jsonb_build_object(
        'mutation_id', v_mut_id,
        'status', 'duplicate',
        'version', v_existing_mut.result_version,
        'row', v_row_json,
        'overridden_fields', '[]'::jsonb,
        'conflict_id', v_existing_mut.conflict_id,
        'error', NULL
      );
      CONTINUE;
    END IF;

    BEGIN
      PERFORM pfos.validate_hlc(v_hlc, 300);

      IF v_entity NOT IN (
        'profile','user_setting','ledger','account','category','merchant','tag',
        'budget','budget_item','budget_period_override','savings_goal',
        'goal_contribution','transaction','receipt','sync_conflict'
      ) THEN
        RAISE EXCEPTION 'Entity % is not client-writable', v_entity USING ERRCODE = 'PF207';
      END IF;

      -- Authorization & scope ownership
      IF v_scope_type = 'user' THEN
        IF v_scope_id != v_uid THEN
          RAISE EXCEPTION 'Cross-user write forbidden' USING ERRCODE = 'PF205';
        END IF;
      ELSIF v_scope_type = 'ledger' THEN
        IF v_entity = 'ledger' THEN
          IF NOT pfos.is_member(v_scope_id, 'owner') THEN
            RAISE EXCEPTION 'Owner role required for ledger settings' USING ERRCODE = 'PF205';
          END IF;
        ELSE
          IF NOT pfos.is_member(v_scope_id, 'editor') THEN
            RAISE EXCEPTION 'Editor role required for ledger writes' USING ERRCODE = 'PF205';
          END IF;
          IF (v_data->>'ledger_id')::uuid IS DISTINCT FROM v_scope_id THEN
            RAISE EXCEPTION 'Payload ledger_id does not match scope.id' USING ERRCODE = 'PF205';
          END IF;
        END IF;
      ELSE
        RAISE EXCEPTION 'Unknown scope type' USING ERRCODE = 'PF200';
      END IF;

      -- Parent mutation chaining check
      v_effective_base := COALESCE(v_base_version, 0);
      IF v_parent_mut_id IS NOT NULL THEN
        SELECT * INTO v_parent_mut
        FROM pfos.sync_mutations
        WHERE mutation_id = v_parent_mut_id AND entity_id = v_entity_id AND device_id = v_device_id;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Parent mutation % not yet applied', v_parent_mut_id USING ERRCODE = 'PF202';
        END IF;
        IF v_parent_mut.status = 'rejected' THEN
          v_results := v_results || jsonb_build_object(
            'mutation_id', v_mut_id, 'status', 'skipped_dependency',
            'version', NULL, 'row', NULL, 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL,
            'error', jsonb_build_object('code', 'PF210', 'message', 'Parent mutation rejected', 'retryable', true)
          );
          CONTINUE;
        END IF;
        IF v_parent_mut.status IN ('applied', 'merged', 'duplicate') AND v_parent_mut.result_version IS NOT NULL THEN
          v_effective_base := GREATEST(v_effective_base, v_parent_mut.result_version);
        END IF;
      END IF;

      -- Dispatch per entity
      IF v_entity = 'transaction' THEN
        v_res := pfos.apply_transaction_mutation(
          v_uid, v_device_id, v_scope_id, v_entity_id, v_mut_id, v_op,
          v_base_version, v_hlc, v_changed_fields, v_field_hlcs, v_data
        );
      ELSIF v_entity = 'profile' THEN
        INSERT INTO pfos.profiles (
          user_id, display_name, locale, number_grouping, currency_display, default_ledger_id, avatar_url,
          created_at, updated_at, last_mutation_id, origin_device_id
        ) VALUES (
          v_uid,
          NULLIF(btrim(v_data->>'display_name'), ''),
          COALESCE(NULLIF(btrim(v_data->>'locale'), ''), 'en-PK'),
          COALESCE(NULLIF(v_data->>'number_grouping', ''), 'intl'),
          COALESCE(NULLIF(v_data->>'currency_display', ''), 'symbol'),
          NULLIF(v_data->>'default_ledger_id', '')::uuid,
          NULLIF(btrim(v_data->>'avatar_url'), ''),
          COALESCE(pfos.parse_ts(v_data->'created_at'), v_now),
          COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
          v_mut_id, v_device_id
        )
        ON CONFLICT (user_id) DO UPDATE SET
          display_name = CASE WHEN 'display_name' = ANY(v_changed_fields) THEN NULLIF(btrim(v_data->>'display_name'), '') ELSE pfos.profiles.display_name END,
          locale = CASE WHEN 'locale' = ANY(v_changed_fields) THEN COALESCE(NULLIF(btrim(v_data->>'locale'), ''), pfos.profiles.locale) ELSE pfos.profiles.locale END,
          number_grouping = CASE WHEN 'number_grouping' = ANY(v_changed_fields) THEN COALESCE(v_data->>'number_grouping', pfos.profiles.number_grouping) ELSE pfos.profiles.number_grouping END,
          currency_display = CASE WHEN 'currency_display' = ANY(v_changed_fields) THEN COALESCE(v_data->>'currency_display', pfos.profiles.currency_display) ELSE pfos.profiles.currency_display END,
          default_ledger_id = CASE WHEN 'default_ledger_id' = ANY(v_changed_fields) THEN NULLIF(v_data->>'default_ledger_id', '')::uuid ELSE pfos.profiles.default_ledger_id END,
          avatar_url = CASE WHEN 'avatar_url' = ANY(v_changed_fields) THEN NULLIF(btrim(v_data->>'avatar_url'), '') ELSE pfos.profiles.avatar_url END,
          updated_at = COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
          last_mutation_id = v_mut_id,
          origin_device_id = v_device_id
        RETURNING version INTO v_new_ver;
        v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('profile', v_uid), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
      ELSIF v_entity = 'ledger' THEN
        UPDATE pfos.ledgers SET
          name = CASE WHEN 'name' = ANY(v_changed_fields) THEN btrim(v_data->>'name') ELSE name END,
          reporting_currency = CASE WHEN 'reporting_currency' = ANY(v_changed_fields) THEN upper(btrim(v_data->>'reporting_currency'))::char(3) ELSE reporting_currency END,
          timezone = CASE WHEN 'timezone' = ANY(v_changed_fields) THEN btrim(v_data->>'timezone') ELSE timezone END,
          month_start_day = CASE WHEN 'month_start_day' = ANY(v_changed_fields) THEN (v_data->>'month_start_day')::smallint ELSE month_start_day END,
          week_start = CASE WHEN 'week_start' = ANY(v_changed_fields) THEN (v_data->>'week_start')::smallint ELSE week_start END,
          updated_at = COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
          updated_by = v_uid,
          last_mutation_id = v_mut_id,
          origin_device_id = v_device_id
        WHERE id = v_entity_id
        RETURNING version INTO v_new_ver;
        IF NOT FOUND THEN RAISE EXCEPTION 'Ledger not found (claim via claim_ledger_v1 first)' USING ERRCODE = 'PF204'; END IF;
        v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('ledger', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
      ELSIF v_entity = 'account' THEN
        v_deleted_ts := CASE WHEN v_op = 'delete' THEN COALESCE(pfos.parse_ts(v_data->'deleted_at'), v_now) ELSE pfos.parse_ts(v_data->'deleted_at') END;
        PERFORM 1 FROM pfos.accounts WHERE id = v_entity_id;
        v_existing_exists := FOUND;
        IF v_existing_exists AND 'currency_code' = ANY(v_changed_fields) THEN
          IF EXISTS (SELECT 1 FROM pfos.accounts a WHERE a.id = v_entity_id AND btrim(a.currency_code) != (v_data->>'currency_code'))
             AND EXISTS (SELECT 1 FROM pfos.transaction_lines tl JOIN pfos.transactions t ON t.id = tl.transaction_id WHERE tl.account_id = v_entity_id AND t.deleted_at IS NULL) THEN
            RAISE EXCEPTION 'Account currency_code is immutable after use' USING ERRCODE = 'PF203';
          END IF;
        END IF;
        INSERT INTO pfos.accounts (
          id, ledger_id, name, kind, currency_code, institution, icon, color,
          include_in_net_worth, credit_limit_minor, billing_cycle_day, payment_due_day,
          sort_key, notes, archived_at, deleted_at,
          created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id
        ) VALUES (
          v_entity_id, v_scope_id, v_data->>'name', v_data->>'kind', v_data->>'currency_code',
          NULLIF(v_data->>'institution', ''), NULLIF(v_data->>'icon', ''), NULLIF(v_data->>'color', ''),
          COALESCE((v_data->>'include_in_net_worth')::boolean, true),
          pfos.parse_minor(v_data->'credit_limit_minor', true),
          NULLIF(v_data->>'billing_cycle_day', '')::smallint,
          NULLIF(v_data->>'payment_due_day', '')::smallint,
          COALESCE(NULLIF(v_data->>'sort_key', ''), 'a0'),
          NULLIF(v_data->>'notes', ''),
          pfos.parse_ts(v_data->'archived_at'), v_deleted_ts,
          COALESCE(pfos.parse_ts(v_data->'created_at'), v_now),
          COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
          v_uid, v_uid, v_mut_id, v_device_id
        )
        ON CONFLICT (id) DO UPDATE SET
          name = CASE WHEN 'name' = ANY(v_changed_fields) THEN EXCLUDED.name ELSE pfos.accounts.name END,
          currency_code = CASE WHEN 'currency_code' = ANY(v_changed_fields) THEN EXCLUDED.currency_code ELSE pfos.accounts.currency_code END,
          institution = CASE WHEN 'institution' = ANY(v_changed_fields) THEN EXCLUDED.institution ELSE pfos.accounts.institution END,
          icon = CASE WHEN 'icon' = ANY(v_changed_fields) THEN EXCLUDED.icon ELSE pfos.accounts.icon END,
          color = CASE WHEN 'color' = ANY(v_changed_fields) THEN EXCLUDED.color ELSE pfos.accounts.color END,
          include_in_net_worth = CASE WHEN 'include_in_net_worth' = ANY(v_changed_fields) THEN EXCLUDED.include_in_net_worth ELSE pfos.accounts.include_in_net_worth END,
          credit_limit_minor = CASE WHEN 'credit_limit_minor' = ANY(v_changed_fields) THEN EXCLUDED.credit_limit_minor ELSE pfos.accounts.credit_limit_minor END,
          billing_cycle_day = CASE WHEN 'billing_cycle_day' = ANY(v_changed_fields) THEN EXCLUDED.billing_cycle_day ELSE pfos.accounts.billing_cycle_day END,
          payment_due_day = CASE WHEN 'payment_due_day' = ANY(v_changed_fields) THEN EXCLUDED.payment_due_day ELSE pfos.accounts.payment_due_day END,
          sort_key = CASE WHEN 'sort_key' = ANY(v_changed_fields) THEN EXCLUDED.sort_key ELSE pfos.accounts.sort_key END,
          notes = CASE WHEN 'notes' = ANY(v_changed_fields) THEN EXCLUDED.notes ELSE pfos.accounts.notes END,
          archived_at = CASE WHEN 'archived_at' = ANY(v_changed_fields) THEN EXCLUDED.archived_at ELSE pfos.accounts.archived_at END,
          deleted_at = CASE WHEN 'deleted_at' = ANY(v_changed_fields) OR v_op = 'delete' THEN COALESCE(pfos.accounts.deleted_at, EXCLUDED.deleted_at) ELSE pfos.accounts.deleted_at END,
          updated_at = COALESCE(EXCLUDED.updated_at, v_now),
          updated_by = v_uid, last_mutation_id = v_mut_id, origin_device_id = v_device_id
        RETURNING version INTO v_new_ver;
        v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('account', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
      ELSIF v_entity = 'category' THEN
        v_deleted_ts := CASE WHEN v_op = 'delete' THEN COALESCE(pfos.parse_ts(v_data->'deleted_at'), v_now) ELSE pfos.parse_ts(v_data->'deleted_at') END;
        INSERT INTO pfos.categories (
          id, ledger_id, name, kind, parent_id, icon, color, slug, is_system, sort_key,
          archived_at, deleted_at, created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id
        ) VALUES (
          v_entity_id, v_scope_id, v_data->>'name', v_data->>'kind',
          NULLIF(v_data->>'parent_id', '')::uuid,
          NULLIF(v_data->>'icon', ''), NULLIF(v_data->>'color', ''), NULLIF(v_data->>'slug', ''),
          COALESCE((v_data->>'is_system')::boolean, false),
          COALESCE(NULLIF(v_data->>'sort_key', ''), 'a0'),
          pfos.parse_ts(v_data->'archived_at'), v_deleted_ts,
          COALESCE(pfos.parse_ts(v_data->'created_at'), v_now),
          COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
          v_uid, v_uid, v_mut_id, v_device_id
        )
        ON CONFLICT (id) DO UPDATE SET
          name = CASE WHEN 'name' = ANY(v_changed_fields) THEN EXCLUDED.name ELSE pfos.categories.name END,
          parent_id = CASE WHEN 'parent_id' = ANY(v_changed_fields) THEN EXCLUDED.parent_id ELSE pfos.categories.parent_id END,
          icon = CASE WHEN 'icon' = ANY(v_changed_fields) THEN EXCLUDED.icon ELSE pfos.categories.icon END,
          color = CASE WHEN 'color' = ANY(v_changed_fields) THEN EXCLUDED.color ELSE pfos.categories.color END,
          sort_key = CASE WHEN 'sort_key' = ANY(v_changed_fields) THEN EXCLUDED.sort_key ELSE pfos.categories.sort_key END,
          archived_at = CASE WHEN 'archived_at' = ANY(v_changed_fields) THEN EXCLUDED.archived_at ELSE pfos.categories.archived_at END,
          deleted_at = CASE WHEN 'deleted_at' = ANY(v_changed_fields) OR v_op = 'delete' THEN COALESCE(pfos.categories.deleted_at, EXCLUDED.deleted_at) ELSE pfos.categories.deleted_at END,
          updated_at = COALESCE(EXCLUDED.updated_at, v_now),
          updated_by = v_uid, last_mutation_id = v_mut_id, origin_device_id = v_device_id
        RETURNING version INTO v_new_ver;
        v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('category', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
      ELSIF v_entity = 'budget' THEN
        v_deleted_ts := CASE WHEN v_op = 'delete' THEN COALESCE(pfos.parse_ts(v_data->'deleted_at'), v_now) ELSE pfos.parse_ts(v_data->'deleted_at') END;
        INSERT INTO pfos.budgets (
          id, ledger_id, name, period, currency_code, overall_limit_minor, starts_on, ends_on,
          rollover, alert_thresholds, sort_key, archived_at, deleted_at,
          created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id
        ) VALUES (
          v_entity_id, v_scope_id, v_data->>'name', COALESCE(v_data->>'period', 'monthly'),
          v_data->>'currency_code', pfos.parse_minor(v_data->'overall_limit_minor', true),
          (v_data->>'starts_on')::date, NULLIF(v_data->>'ends_on', '')::date,
          COALESCE(v_data->>'rollover', 'none'),
          COALESCE(v_data->'alert_thresholds', '[80,100]'::jsonb),
          COALESCE(NULLIF(v_data->>'sort_key', ''), 'a0'),
          pfos.parse_ts(v_data->'archived_at'), v_deleted_ts,
          COALESCE(pfos.parse_ts(v_data->'created_at'), v_now),
          COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
          v_uid, v_uid, v_mut_id, v_device_id
        )
        ON CONFLICT (id) DO UPDATE SET
          name = CASE WHEN 'name' = ANY(v_changed_fields) THEN EXCLUDED.name ELSE pfos.budgets.name END,
          overall_limit_minor = CASE WHEN 'overall_limit_minor' = ANY(v_changed_fields) THEN EXCLUDED.overall_limit_minor ELSE pfos.budgets.overall_limit_minor END,
          ends_on = CASE WHEN 'ends_on' = ANY(v_changed_fields) THEN EXCLUDED.ends_on ELSE pfos.budgets.ends_on END,
          rollover = CASE WHEN 'rollover' = ANY(v_changed_fields) THEN EXCLUDED.rollover ELSE pfos.budgets.rollover END,
          alert_thresholds = CASE WHEN 'alert_thresholds' = ANY(v_changed_fields) THEN EXCLUDED.alert_thresholds ELSE pfos.budgets.alert_thresholds END,
          archived_at = CASE WHEN 'archived_at' = ANY(v_changed_fields) THEN EXCLUDED.archived_at ELSE pfos.budgets.archived_at END,
          deleted_at = CASE WHEN 'deleted_at' = ANY(v_changed_fields) OR v_op = 'delete' THEN COALESCE(pfos.budgets.deleted_at, EXCLUDED.deleted_at) ELSE pfos.budgets.deleted_at END,
          updated_at = COALESCE(EXCLUDED.updated_at, v_now),
          updated_by = v_uid, last_mutation_id = v_mut_id, origin_device_id = v_device_id
        RETURNING version INTO v_new_ver;
        v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('budget', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
      ELSIF v_entity = 'budget_item' THEN
        v_deleted_ts := CASE WHEN v_op = 'delete' THEN COALESCE(pfos.parse_ts(v_data->'deleted_at'), v_now) ELSE pfos.parse_ts(v_data->'deleted_at') END;
        IF v_op = 'delete' AND NOT EXISTS (SELECT 1 FROM pfos.budget_items WHERE id = v_entity_id) THEN
          v_res := jsonb_build_object('status', 'applied', 'version', NULL, 'row', NULL, 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        ELSE
          INSERT INTO pfos.budget_items (
            id, ledger_id, budget_id, category_id, amount_minor, deleted_at,
            created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id
          ) VALUES (
            v_entity_id, v_scope_id, (v_data->>'budget_id')::uuid, (v_data->>'category_id')::uuid,
            pfos.parse_minor(v_data->'amount_minor'), v_deleted_ts,
            COALESCE(pfos.parse_ts(v_data->'created_at'), v_now),
            COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
            v_uid, v_uid, v_mut_id, v_device_id
          )
          ON CONFLICT (id) DO UPDATE SET
            amount_minor = CASE WHEN 'amount_minor' = ANY(v_changed_fields) THEN EXCLUDED.amount_minor ELSE pfos.budget_items.amount_minor END,
            deleted_at = CASE WHEN v_op = 'delete' THEN COALESCE(v_deleted_ts, v_now) WHEN 'deleted_at' = ANY(v_changed_fields) THEN EXCLUDED.deleted_at ELSE pfos.budget_items.deleted_at END,
            updated_at = COALESCE(EXCLUDED.updated_at, v_now),
            updated_by = v_uid, last_mutation_id = v_mut_id, origin_device_id = v_device_id
          RETURNING version INTO v_new_ver;
          v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('budget_item', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        END IF;
      ELSIF v_entity = 'budget_period_override' THEN
        v_deleted_ts := CASE WHEN v_op = 'delete' THEN COALESCE(pfos.parse_ts(v_data->'deleted_at'), v_now) ELSE pfos.parse_ts(v_data->'deleted_at') END;
        INSERT INTO pfos.budget_period_overrides (
          id, ledger_id, budget_item_id, period_start, amount_minor, deleted_at,
          created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id
        ) VALUES (
          v_entity_id, v_scope_id, (v_data->>'budget_item_id')::uuid, (v_data->>'period_start')::date,
          pfos.parse_minor(v_data->'amount_minor'), v_deleted_ts,
          COALESCE(pfos.parse_ts(v_data->'created_at'), v_now),
          COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
          v_uid, v_uid, v_mut_id, v_device_id
        )
        ON CONFLICT (id) DO UPDATE SET
          amount_minor = CASE WHEN 'amount_minor' = ANY(v_changed_fields) THEN EXCLUDED.amount_minor ELSE pfos.budget_period_overrides.amount_minor END,
          deleted_at = CASE WHEN v_op = 'delete' THEN COALESCE(v_deleted_ts, v_now) ELSE EXCLUDED.deleted_at END,
          updated_at = COALESCE(EXCLUDED.updated_at, v_now),
          updated_by = v_uid, last_mutation_id = v_mut_id, origin_device_id = v_device_id
        RETURNING version INTO v_new_ver;
        v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('budget_period_override', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
      ELSIF v_entity = 'savings_goal' THEN
        v_deleted_ts := CASE WHEN v_op = 'delete' THEN COALESCE(pfos.parse_ts(v_data->'deleted_at'), v_now) ELSE pfos.parse_ts(v_data->'deleted_at') END;
        IF v_op = 'delete' AND NOT EXISTS (SELECT 1 FROM pfos.savings_goals WHERE id = v_entity_id) THEN
          v_res := jsonb_build_object('status', 'applied', 'version', NULL, 'row', NULL, 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        ELSE
          INSERT INTO pfos.savings_goals (
            id, ledger_id, name, target_amount_minor, currency_code, target_date,
            tracking, linked_account_id, starting_amount_minor, status, achieved_at,
            icon, color, notes, sort_key, deleted_at,
            created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id
          ) VALUES (
            v_entity_id, v_scope_id, v_data->>'name',
            pfos.parse_minor(v_data->'target_amount_minor'),
            v_data->>'currency_code', NULLIF(v_data->>'target_date', '')::date,
            COALESCE(NULLIF(v_data->>'tracking', ''), 'contributions'),
            NULLIF(v_data->>'linked_account_id', '')::uuid,
            COALESCE(pfos.parse_minor(v_data->'starting_amount_minor', true), 0),
            COALESCE(NULLIF(v_data->>'status', ''), 'active'),
            pfos.parse_ts(v_data->'achieved_at'),
            NULLIF(v_data->>'icon', ''), NULLIF(v_data->>'color', ''), NULLIF(v_data->>'notes', ''),
            COALESCE(NULLIF(v_data->>'sort_key', ''), 'a0'),
            v_deleted_ts,
            COALESCE(pfos.parse_ts(v_data->'created_at'), v_now),
            COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
            v_uid, v_uid, v_mut_id, v_device_id
          )
          ON CONFLICT (id) DO UPDATE SET
            name = CASE WHEN 'name' = ANY(v_changed_fields) THEN EXCLUDED.name ELSE pfos.savings_goals.name END,
            target_amount_minor = CASE WHEN 'target_amount_minor' = ANY(v_changed_fields) THEN EXCLUDED.target_amount_minor ELSE pfos.savings_goals.target_amount_minor END,
            target_date = CASE WHEN 'target_date' = ANY(v_changed_fields) THEN EXCLUDED.target_date ELSE pfos.savings_goals.target_date END,
            status = CASE WHEN 'status' = ANY(v_changed_fields) THEN EXCLUDED.status ELSE pfos.savings_goals.status END,
            achieved_at = CASE WHEN 'status' = ANY(v_changed_fields) THEN EXCLUDED.achieved_at ELSE pfos.savings_goals.achieved_at END,
            icon = CASE WHEN 'icon' = ANY(v_changed_fields) THEN EXCLUDED.icon ELSE pfos.savings_goals.icon END,
            color = CASE WHEN 'color' = ANY(v_changed_fields) THEN EXCLUDED.color ELSE pfos.savings_goals.color END,
            notes = CASE WHEN 'notes' = ANY(v_changed_fields) THEN EXCLUDED.notes ELSE pfos.savings_goals.notes END,
            deleted_at = CASE WHEN v_op = 'delete' OR 'deleted_at' = ANY(v_changed_fields) THEN COALESCE(pfos.savings_goals.deleted_at, v_deleted_ts, v_now) ELSE pfos.savings_goals.deleted_at END,
            updated_at = COALESCE(EXCLUDED.updated_at, v_now),
            updated_by = v_uid, last_mutation_id = v_mut_id, origin_device_id = v_device_id
          RETURNING version INTO v_new_ver;
          v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('savings_goal', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        END IF;
      ELSIF v_entity = 'goal_contribution' THEN
        v_deleted_ts := CASE WHEN v_op = 'delete' THEN COALESCE(pfos.parse_ts(v_data->'deleted_at'), v_now) ELSE pfos.parse_ts(v_data->'deleted_at') END;
        IF v_op = 'delete' AND NOT EXISTS (SELECT 1 FROM pfos.goal_contributions WHERE id = v_entity_id) THEN
          v_res := jsonb_build_object('status', 'applied', 'version', NULL, 'row', NULL, 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        ELSE
          INSERT INTO pfos.goal_contributions (
            id, ledger_id, goal_id, amount_minor, currency_code, fx_rate_to_goal, goal_amount_minor,
            contributed_on, transaction_id, note, deleted_at,
            created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id
          ) VALUES (
            v_entity_id, v_scope_id, (v_data->>'goal_id')::uuid,
            pfos.parse_minor(v_data->'amount_minor'), v_data->>'currency_code',
            COALESCE(NULLIF(v_data->>'fx_rate_to_goal', ''), '1')::numeric(24,12),
            pfos.parse_minor(v_data->'goal_amount_minor'),
            (v_data->>'contributed_on')::date, NULLIF(v_data->>'transaction_id', '')::uuid,
            NULLIF(v_data->>'note', ''), v_deleted_ts,
            COALESCE(pfos.parse_ts(v_data->'created_at'), v_now),
            COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
            v_uid, v_uid, v_mut_id, v_device_id
          )
          ON CONFLICT (id) DO UPDATE SET
            note = CASE WHEN 'note' = ANY(v_changed_fields) THEN EXCLUDED.note ELSE pfos.goal_contributions.note END,
            transaction_id = CASE WHEN 'transaction_id' = ANY(v_changed_fields) THEN EXCLUDED.transaction_id ELSE pfos.goal_contributions.transaction_id END,
            deleted_at = CASE WHEN v_op = 'delete' OR 'deleted_at' = ANY(v_changed_fields) THEN COALESCE(pfos.goal_contributions.deleted_at, v_deleted_ts, v_now) ELSE pfos.goal_contributions.deleted_at END,
            updated_at = COALESCE(EXCLUDED.updated_at, v_now),
            updated_by = v_uid, last_mutation_id = v_mut_id, origin_device_id = v_device_id
          RETURNING version INTO v_new_ver;
          v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('goal_contribution', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        END IF;
      ELSIF v_entity = 'receipt' THEN
        v_deleted_ts := CASE WHEN v_op = 'delete' THEN COALESCE(pfos.parse_ts(v_data->'deleted_at'), v_now) ELSE pfos.parse_ts(v_data->'deleted_at') END;
        v_expected_prefix := 'users/' || lower(v_uid::text) || '/receipts/' || lower(v_entity_id::text) || '.';
        v_old_storage := NULLIF(btrim(v_data->>'storage_path'), '');
        IF v_old_storage IS NOT NULL AND left(v_old_storage, length(v_expected_prefix)) != v_expected_prefix THEN
          RAISE EXCEPTION 'Receipt storage_path must belong strictly to caller prefix %', v_expected_prefix USING ERRCODE = 'PF205';
        END IF;

        IF v_op = 'delete' AND NOT EXISTS (SELECT 1 FROM pfos.receipts WHERE id = v_entity_id) THEN
          v_res := jsonb_build_object('status', 'applied', 'version', NULL, 'row', NULL, 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        ELSE
          INSERT INTO pfos.receipts (
            id, ledger_id, transaction_id, content_hash, mime, byte_size, width, height,
            captured_at, ocr_engine, ocr_status, ocr_text, parsed, parse_version, storage_path,
            deleted_at, created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id
          ) VALUES (
            v_entity_id, v_scope_id, NULLIF(v_data->>'transaction_id', '')::uuid,
            lower(v_data->>'content_hash'), v_data->>'mime',
            (v_data->>'byte_size')::integer,
            COALESCE((v_data->>'width')::integer, 0),
            COALESCE((v_data->>'height')::integer, 0),
            COALESCE(pfos.parse_ts(v_data->'captured_at'), v_now),
            NULLIF(v_data->>'ocr_engine', ''),
            COALESCE(v_data->>'ocr_status', 'pending'),
            NULLIF(v_data->>'ocr_text', ''),
            CASE WHEN v_data->'parsed' IS NULL OR jsonb_typeof(v_data->'parsed') = 'null' THEN NULL
                 WHEN jsonb_typeof(v_data->'parsed') = 'string' THEN (v_data->>'parsed')::jsonb
                 ELSE v_data->'parsed' END,
            NULLIF(v_data->>'parse_version', '')::integer,
            v_old_storage,
            v_deleted_ts,
            COALESCE(pfos.parse_ts(v_data->'created_at'), v_now),
            COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
            v_uid, v_uid, v_mut_id, v_device_id
          )
          ON CONFLICT (id) DO UPDATE SET
            transaction_id = CASE WHEN 'transaction_id' = ANY(v_changed_fields) THEN EXCLUDED.transaction_id ELSE pfos.receipts.transaction_id END,
            ocr_engine = CASE WHEN 'ocr_engine' = ANY(v_changed_fields) THEN EXCLUDED.ocr_engine ELSE pfos.receipts.ocr_engine END,
            ocr_status = CASE WHEN 'ocr_status' = ANY(v_changed_fields) THEN EXCLUDED.ocr_status ELSE pfos.receipts.ocr_status END,
            ocr_text = CASE WHEN 'ocr_text' = ANY(v_changed_fields) THEN EXCLUDED.ocr_text ELSE pfos.receipts.ocr_text END,
            parsed = CASE WHEN 'parsed' = ANY(v_changed_fields) THEN EXCLUDED.parsed ELSE pfos.receipts.parsed END,
            parse_version = CASE WHEN 'parse_version' = ANY(v_changed_fields) THEN EXCLUDED.parse_version ELSE pfos.receipts.parse_version END,
            storage_path = CASE WHEN 'storage_path' = ANY(v_changed_fields) THEN EXCLUDED.storage_path ELSE pfos.receipts.storage_path END,
            deleted_at = CASE WHEN v_op = 'delete' OR 'deleted_at' = ANY(v_changed_fields) THEN COALESCE(pfos.receipts.deleted_at, v_deleted_ts, v_now) ELSE pfos.receipts.deleted_at END,
            updated_at = COALESCE(EXCLUDED.updated_at, v_now),
            updated_by = v_uid, last_mutation_id = v_mut_id, origin_device_id = v_device_id
          RETURNING version INTO v_new_ver;
          v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('receipt', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        END IF;
      ELSE
        -- Remaining simple ledger entities (merchant, tag, user_setting, sync_conflict)
        IF v_entity = 'sync_conflict' THEN
          UPDATE pfos.sync_conflicts SET
            status = CASE WHEN status = 'open' AND (v_data->>'status') IN ('resolved', 'dismissed') THEN v_data->>'status' ELSE status END,
            resolution = CASE WHEN status = 'open' THEN NULLIF(v_data->>'resolution', '') ELSE resolution END,
            resolved_by = CASE WHEN status = 'open' THEN v_uid ELSE resolved_by END,
            resolved_at = CASE WHEN status = 'open' THEN COALESCE(pfos.parse_ts(v_data->'resolved_at'), v_now) ELSE resolved_at END,
            updated_at = v_now, updated_by = v_uid, last_mutation_id = v_mut_id, origin_device_id = v_device_id
          WHERE id = v_entity_id AND ledger_id = v_scope_id
          RETURNING version INTO v_new_ver;
          v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('sync_conflict', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        ELSIF v_entity = 'user_setting' THEN
          INSERT INTO pfos.user_settings (
            id, user_id, key, value, deleted_at, created_at, updated_at, last_mutation_id, origin_device_id
          ) VALUES (
            v_entity_id, v_uid, v_data->>'key', COALESCE(v_data->'value', 'null'::jsonb),
            pfos.parse_ts(v_data->'deleted_at'),
            COALESCE(pfos.parse_ts(v_data->'created_at'), v_now),
            COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now),
            v_mut_id, v_device_id
          )
          ON CONFLICT (id) DO UPDATE SET
            value = EXCLUDED.value, deleted_at = EXCLUDED.deleted_at, updated_at = EXCLUDED.updated_at,
            last_mutation_id = v_mut_id, origin_device_id = v_device_id
          RETURNING version INTO v_new_ver;
          v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver, 'row', pfos.serialize_entity_row('user_setting', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        ELSE
          RAISE EXCEPTION 'Unhandled entity %', v_entity USING ERRCODE = 'PF207';
        END IF;
      END IF;

      -- Persist idempotency ledger entry
      INSERT INTO pfos.sync_mutations (
        mutation_id, user_id, device_id, scope_type, scope_id, entity, entity_id,
        status, result_version, conflict_id
      ) VALUES (
        v_mut_id, v_uid, v_device_id, v_scope_type, v_scope_id, v_entity, v_entity_id,
        v_res->>'status',
        CASE WHEN v_res->'version' IS NULL OR jsonb_typeof(v_res->'version') = 'null' THEN NULL ELSE (v_res->>'version')::bigint END,
        NULLIF(v_res->>'conflict_id', '')::uuid
      );

      v_results := v_results || (jsonb_build_object('mutation_id', v_mut_id, 'error', NULL) || v_res);
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
      v_retryable := v_sqlstate IN ('PF202', 'PF206', 'PF299', 'PF210', '40001', '40P01');
      IF NOT v_retryable AND v_sqlstate LIKE 'PF%' AND v_sqlstate NOT IN ('PF205', 'PF207') THEN
        INSERT INTO pfos.sync_mutations (
          mutation_id, user_id, device_id, scope_type, scope_id, entity, entity_id,
          status, error_code
        ) VALUES (
          v_mut_id, v_uid, v_device_id, v_scope_type, v_scope_id, v_entity, v_entity_id,
          'rejected', v_sqlstate
        ) ON CONFLICT (mutation_id) DO NOTHING;
      END IF;
      v_results := v_results || jsonb_build_object(
        'mutation_id', v_mut_id,
        'status', 'rejected',
        'version', NULL,
        'row', pfos.serialize_entity_row(v_entity, v_entity_id),
        'overridden_fields', '[]'::jsonb,
        'conflict_id', NULL,
        'error', jsonb_build_object('code', v_sqlstate, 'message', v_sqlerrm, 'retryable', v_retryable)
      );
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'protocol', 1,
    'server_hlc', pfos.server_hlc_now(),
    'results', v_results
  );
END;
$$;

ALTER FUNCTION api.sync_push_v1(jsonb) OWNER TO pfos_sync;
REVOKE ALL ON FUNCTION api.sync_push_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.sync_push_v1(jsonb) TO authenticated;

-- =============================================================================
-- 4. api.sync_pull_v1(req jsonb) — incremental cursor-based pull across scopes
-- =============================================================================

CREATE OR REPLACE FUNCTION api.sync_pull_v1(req jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pfos
AS $$
DECLARE
  v_uid uuid;
  v_device_id uuid;
  v_revoked timestamptz;
  v_limit integer;
  v_scope jsonb;
  v_scope_type text;
  v_scope_id uuid;
  v_cursor bigint;
  v_changes jsonb;
  v_next_cursor bigint;
  v_has_more boolean;
  v_count integer;
  v_remaining integer;
  v_out_scopes jsonb := '[]'::jsonb;
  v_now timestamptz := now();
BEGIN
  v_uid := pfos.current_user_id();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = 'PF205';
  END IF;
  IF req IS NULL OR jsonb_typeof(req) != 'object' THEN
    RAISE EXCEPTION 'Malformed pull request' USING ERRCODE = 'PF140';
  END IF;

  v_device_id := (req->>'device_id')::uuid;
  v_limit := LEAST(GREATEST(COALESCE((req->>'limit')::integer, 250), 1), 500);
  v_remaining := v_limit;

  PERFORM pg_catalog.pg_advisory_xact_lock(pfos.scope_lock_key('user', v_uid));

  SELECT revoked_at INTO v_revoked FROM pfos.devices WHERE id = v_device_id AND user_id = v_uid;
  IF NOT FOUND THEN RAISE EXCEPTION 'Device is not registered' USING ERRCODE = 'PF111'; END IF;
  IF v_revoked IS NOT NULL THEN RAISE EXCEPTION 'Device has been revoked' USING ERRCODE = 'PF110'; END IF;

  UPDATE pfos.devices SET last_pull_at = v_now, updated_at = v_now WHERE id = v_device_id AND user_id = v_uid;

  FOR v_scope IN SELECT value FROM jsonb_array_elements(COALESCE(req->'scopes', '[]'::jsonb)) LOOP
    v_scope_type := v_scope->>'type';
    v_scope_id := (v_scope->>'id')::uuid;
    v_cursor := COALESCE((v_scope->>'cursor')::bigint, 0);

    IF v_remaining <= 0 THEN
      v_out_scopes := v_out_scopes || jsonb_build_object(
        'type', v_scope_type, 'id', v_scope_id, 'changes', '[]'::jsonb, 'next_cursor', v_cursor, 'has_more', true
      );
      CONTINUE;
    END IF;

    IF v_scope_type = 'user' THEN
      IF v_scope_id != v_uid THEN
        RAISE EXCEPTION 'Forbidden user scope' USING ERRCODE = 'PF205';
      END IF;
      WITH all_changes AS (
        SELECT 'profile'::text AS entity, user_id AS entity_id, version, pfos.serialize_entity_row('profile', user_id) AS row
        FROM pfos.profiles WHERE user_id = v_uid AND version > v_cursor
        UNION ALL
        SELECT 'user_setting'::text, id, version, pfos.serialize_entity_row('user_setting', id)
        FROM pfos.user_settings WHERE user_id = v_uid AND version > v_cursor
        UNION ALL
        SELECT 'ledger_member'::text, ledger_id, version, jsonb_build_object('ledger_id', ledger_id, 'user_id', user_id, 'role', role, 'status', status, 'joined_at', pfos.fmt_utc(joined_at), 'version', version)
        FROM pfos.ledger_members WHERE user_id = v_uid AND version > v_cursor
      ),
      limited AS (
        SELECT * FROM all_changes ORDER BY version ASC LIMIT v_remaining + 1
      ),
      taken AS (
        SELECT * FROM limited ORDER BY version ASC LIMIT v_remaining
      )
      SELECT
        COALESCE(jsonb_agg(jsonb_build_object('entity', entity, 'entity_id', entity_id, 'version', version, 'row', row) ORDER BY version ASC), '[]'::jsonb),
        COALESCE(max(version), v_cursor),
        (SELECT count(*) > v_remaining FROM limited),
        count(*)::integer
      INTO v_changes, v_next_cursor, v_has_more, v_count
      FROM taken;

    ELSIF v_scope_type = 'ledger' THEN
      IF NOT pfos.is_member(v_scope_id, 'viewer') THEN
        RAISE EXCEPTION 'Forbidden ledger scope %', v_scope_id USING ERRCODE = 'PF205';
      END IF;
      WITH all_changes AS (
        SELECT 'ledger'::text AS entity, id AS entity_id, version, pfos.serialize_entity_row('ledger', id) AS row
        FROM pfos.ledgers WHERE id = v_scope_id AND version > v_cursor
        UNION ALL
        SELECT 'account'::text, id, version, pfos.serialize_entity_row('account', id)
        FROM pfos.accounts WHERE ledger_id = v_scope_id AND version > v_cursor
        UNION ALL
        SELECT 'category'::text, id, version, pfos.serialize_entity_row('category', id)
        FROM pfos.categories WHERE ledger_id = v_scope_id AND version > v_cursor
        UNION ALL
        SELECT 'budget'::text, id, version, pfos.serialize_entity_row('budget', id)
        FROM pfos.budgets WHERE ledger_id = v_scope_id AND version > v_cursor
        UNION ALL
        SELECT 'budget_item'::text, id, version, pfos.serialize_entity_row('budget_item', id)
        FROM pfos.budget_items WHERE ledger_id = v_scope_id AND version > v_cursor
        UNION ALL
        SELECT 'budget_period_override'::text, id, version, pfos.serialize_entity_row('budget_period_override', id)
        FROM pfos.budget_period_overrides WHERE ledger_id = v_scope_id AND version > v_cursor
        UNION ALL
        SELECT 'savings_goal'::text, id, version, pfos.serialize_entity_row('savings_goal', id)
        FROM pfos.savings_goals WHERE ledger_id = v_scope_id AND version > v_cursor
        UNION ALL
        SELECT 'goal_contribution'::text, id, version, pfos.serialize_entity_row('goal_contribution', id)
        FROM pfos.goal_contributions WHERE ledger_id = v_scope_id AND version > v_cursor
        UNION ALL
        SELECT 'transaction'::text, id, version, pfos.serialize_transaction_aggregate(id)
        FROM pfos.transactions WHERE ledger_id = v_scope_id AND version > v_cursor
        UNION ALL
        SELECT 'receipt'::text, id, version, pfos.serialize_entity_row('receipt', id)
        FROM pfos.receipts WHERE ledger_id = v_scope_id AND version > v_cursor
        UNION ALL
        SELECT 'sync_conflict'::text, id, version, pfos.serialize_entity_row('sync_conflict', id)
        FROM pfos.sync_conflicts WHERE ledger_id = v_scope_id AND version > v_cursor
      ),
      limited AS (
        SELECT * FROM all_changes ORDER BY version ASC LIMIT v_remaining + 1
      ),
      taken AS (
        SELECT * FROM limited ORDER BY version ASC LIMIT v_remaining
      )
      SELECT
        COALESCE(jsonb_agg(jsonb_build_object('entity', entity, 'entity_id', entity_id, 'version', version, 'row', row) ORDER BY version ASC), '[]'::jsonb),
        COALESCE(max(version), v_cursor),
        (SELECT count(*) > v_remaining FROM limited),
        count(*)::integer
      INTO v_changes, v_next_cursor, v_has_more, v_count
      FROM taken;
    ELSE
      RAISE EXCEPTION 'Invalid scope type %', v_scope_type USING ERRCODE = 'PF200';
    END IF;

    v_remaining := v_remaining - v_count;
    v_out_scopes := v_out_scopes || jsonb_build_object(
      'type', v_scope_type,
      'id', v_scope_id,
      'changes', v_changes,
      'next_cursor', v_next_cursor,
      'has_more', v_has_more
    );
  END LOOP;

  RETURN jsonb_build_object(
    'protocol', 1,
    'server_hlc', pfos.server_hlc_now(),
    'scopes', v_out_scopes
  );
END;
$$;

ALTER FUNCTION api.sync_pull_v1(jsonb) OWNER TO pfos_sync;
REVOKE ALL ON FUNCTION api.sync_pull_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.sync_pull_v1(jsonb) TO authenticated;

REVOKE CREATE ON SCHEMA api FROM pfos_sync;
