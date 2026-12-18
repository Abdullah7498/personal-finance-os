-- Reservations participate in the existing ledger sync protocol.
CREATE TABLE pfos.reservations (
  id uuid PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES pfos.ledgers(id),
  account_id uuid NOT NULL REFERENCES pfos.accounts(id),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 1000000000000000),
  remind_on date,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0,
  field_clock jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_mutation_id uuid NOT NULL,
  origin_device_id uuid NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_reservations_ledger_version ON pfos.reservations(ledger_id, version);
CREATE TRIGGER trg_reservations_version BEFORE INSERT OR UPDATE ON pfos.reservations
  FOR EACH ROW EXECUTE FUNCTION pfos.trg_assign_ledger_scope_version();
REVOKE ALL ON pfos.reservations FROM PUBLIC, anon, authenticated, pfos_sync;
GRANT SELECT, INSERT, UPDATE ON pfos.reservations TO pfos_sync;
ALTER TABLE pfos.reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY reservations_select ON pfos.reservations FOR SELECT TO pfos_sync
  USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY reservations_insert ON pfos.reservations FOR INSERT TO pfos_sync
  WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY reservations_update ON pfos.reservations FOR UPDATE TO pfos_sync
  USING (pfos.is_member(ledger_id, 'editor'))
  WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

-- Use the same active transaction statuses as the on-device balance calculation.
CREATE FUNCTION pfos.reservation_balances(p_ledger_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, pfos AS $$
  SELECT COALESCE(jsonb_object_agg(r.account_id::text, jsonb_build_object(
    'reserved', r.amount, 'balance', COALESCE((
      SELECT sum(l.amount_minor) FROM pfos.transaction_lines l
      JOIN pfos.transactions t ON t.id = l.transaction_id
      WHERE l.account_id = r.account_id AND t.ledger_id = p_ledger_id
        AND t.deleted_at IS NULL AND t.status <> 'void'
    ), 0)
  )), '{}'::jsonb)
  FROM (
    SELECT account_id, sum(amount_minor) AS amount FROM pfos.reservations
    WHERE ledger_id = p_ledger_id AND deleted_at IS NULL GROUP BY account_id
  ) r;
$$;
REVOKE ALL ON FUNCTION pfos.reservation_balances(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pfos.reservation_balances(uuid) TO pfos_sync;

CREATE FUNCTION pfos.check_reservation_balances(p_ledger_id uuid, p_before jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pfos AS $$
DECLARE
  after_balances jsonb := pfos.reservation_balances(p_ledger_id);
  entry record;
BEGIN
  FOR entry IN SELECT * FROM jsonb_each(after_balances) LOOP
    IF (entry.value->>'balance')::numeric < (entry.value->>'reserved')::numeric
       AND (entry.value->>'balance')::numeric < COALESCE((p_before->entry.key->>'balance')::numeric, 0) THEN
      RAISE EXCEPTION 'Transaction would spend reserved money' USING ERRCODE = 'PF203';
    END IF;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION pfos.check_reservation_balances(uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pfos.check_reservation_balances(uuid,jsonb) TO pfos_sync;

-- Extend the installed RPCs while retaining their ownership and grants.
DO $migration$
DECLARE
  definition text;
  updated text;
BEGIN
  definition := pg_get_functiondef('pfos.serialize_entity_row(text,uuid)'::regprocedure);
  updated := replace(definition, $anchor$  ELSIF p_entity = 'savings_goal' THEN$anchor$,
    $patch$  ELSIF p_entity = 'reservation' THEN
    SELECT jsonb_build_object(
      'id', id, 'ledger_id', ledger_id, 'account_id', account_id, 'name', name,
      'amount_minor', amount_minor::text, 'remind_on', remind_on,
      'deleted_at', pfos.fmt_utc(deleted_at), 'created_at', pfos.fmt_utc(created_at),
      'updated_at', pfos.fmt_utc(updated_at), 'version', version
    ) INTO v_row FROM pfos.reservations WHERE id = p_entity_id;
$patch$ || $anchor$  ELSIF p_entity = 'savings_goal' THEN$anchor$);
  IF updated = definition THEN RAISE EXCEPTION 'Reservation serializer anchor missing'; END IF;
  EXECUTE updated;

  definition := pg_get_functiondef('api.sync_push_v1(jsonb)'::regprocedure);
  updated := replace(definition,
    $anchor$'budget','budget_item','budget_period_override','savings_goal',$anchor$,
    $patch$'budget','budget_item','budget_period_override','reservation','savings_goal',$patch$);
  IF updated = definition THEN RAISE EXCEPTION 'Reservation allowlist anchor missing'; END IF;
  definition := updated;
  updated := replace(definition, $anchor$  v_deleted_ts timestamptz;$anchor$,
    $patch$  v_deleted_ts timestamptz;
  v_res_before jsonb;$patch$);
  IF updated = definition THEN RAISE EXCEPTION 'Reservation declaration anchor missing'; END IF;
  definition := updated;
  updated := replace(definition, $anchor$        v_res := pfos.apply_transaction_mutation($anchor$,
    $patch$        v_res_before := pfos.reservation_balances(v_scope_id);
        v_res := pfos.apply_transaction_mutation($patch$);
  IF updated = definition THEN RAISE EXCEPTION 'Transaction dispatch anchor missing'; END IF;
  definition := updated;
  updated := replace(definition, $anchor$      ELSIF v_entity = 'profile' THEN$anchor$,
    $patch$        PERFORM pfos.check_reservation_balances(v_scope_id, v_res_before);
$patch$ || $anchor$      ELSIF v_entity = 'profile' THEN$anchor$);
  IF updated = definition THEN RAISE EXCEPTION 'Transaction dispatch end anchor missing'; END IF;
  definition := updated;
  updated := replace(definition, $anchor$      ELSIF v_entity = 'savings_goal' THEN$anchor$,
    $patch$      ELSIF v_entity = 'reservation' THEN
        IF EXISTS (SELECT 1 FROM pfos.reservations WHERE id = v_entity_id AND ledger_id <> v_scope_id) THEN
          RAISE EXCEPTION 'Reservation belongs to another ledger' USING ERRCODE = 'PF205';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pfos.accounts WHERE id = (v_data->>'account_id')::uuid AND ledger_id = v_scope_id) THEN
          RAISE EXCEPTION 'Reservation account not found in ledger' USING ERRCODE = '23503';
        END IF;
        IF v_op <> 'delete' AND NOT EXISTS (SELECT 1 FROM pfos.reservations WHERE id = v_entity_id) THEN
          IF NOT EXISTS (
            SELECT 1 FROM pfos.accounts a
            WHERE a.id = (v_data->>'account_id')::uuid AND a.ledger_id = v_scope_id
              AND a.kind IN ('cash','bank','mobile_wallet','savings')
              AND a.deleted_at IS NULL AND a.archived_at IS NULL
              AND COALESCE((
                SELECT sum(l.amount_minor) FROM pfos.transaction_lines l
                JOIN pfos.transactions t ON t.id = l.transaction_id
                WHERE l.account_id = a.id AND t.deleted_at IS NULL AND t.status <> 'void'
              ), 0) - COALESCE((
                SELECT sum(r.amount_minor) FROM pfos.reservations r
                WHERE r.account_id = a.id AND r.deleted_at IS NULL
              ), 0) >= pfos.parse_minor(v_data->'amount_minor')
          ) THEN RAISE EXCEPTION 'Insufficient unreserved balance' USING ERRCODE = 'PF203'; END IF;
        END IF;
        v_deleted_ts := CASE WHEN v_op = 'delete' THEN COALESCE(pfos.parse_ts(v_data->'deleted_at'), v_now) ELSE NULL END;
        IF v_op = 'delete' AND NOT EXISTS (SELECT 1 FROM pfos.reservations WHERE id = v_entity_id) THEN
          v_res := jsonb_build_object('status', 'applied', 'version', NULL, 'row', NULL, 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        ELSE
          INSERT INTO pfos.reservations (
            id, ledger_id, account_id, name, amount_minor, remind_on, deleted_at,
            created_at, updated_at, created_by, updated_by, last_mutation_id, origin_device_id
          ) VALUES (
            v_entity_id, v_scope_id, (v_data->>'account_id')::uuid, v_data->>'name',
            pfos.parse_minor(v_data->'amount_minor'), NULLIF(v_data->>'remind_on', '')::date, v_deleted_ts,
            COALESCE(pfos.parse_ts(v_data->'created_at'), v_now),
            COALESCE(pfos.parse_ts(v_data->'updated_at'), v_now), v_uid, v_uid, v_mut_id, v_device_id
          )
          ON CONFLICT (id) DO UPDATE SET
            deleted_at = COALESCE(pfos.reservations.deleted_at, EXCLUDED.deleted_at),
            updated_at = v_now, updated_by = v_uid, last_mutation_id = v_mut_id, origin_device_id = v_device_id
          RETURNING version INTO v_new_ver;
          v_res := jsonb_build_object('status', 'applied', 'version', v_new_ver,
            'row', pfos.serialize_entity_row('reservation', v_entity_id), 'overridden_fields', '[]'::jsonb, 'conflict_id', NULL);
        END IF;
$patch$ || $anchor$      ELSIF v_entity = 'savings_goal' THEN$anchor$);
  IF updated = definition THEN RAISE EXCEPTION 'Reservation push anchor missing'; END IF;
  EXECUTE updated;

  definition := pg_get_functiondef('api.sync_pull_v1(jsonb)'::regprocedure);
  updated := replace(definition,
    $anchor$        SELECT 'savings_goal'::text, id, version, pfos.serialize_entity_row('savings_goal', id)$anchor$,
    $patch$        SELECT 'reservation'::text, id, version, pfos.serialize_entity_row('reservation', id)
        FROM pfos.reservations WHERE ledger_id = v_scope_id AND version > v_cursor
        UNION ALL
$patch$ || $anchor$        SELECT 'savings_goal'::text, id, version, pfos.serialize_entity_row('savings_goal', id)$anchor$);
  IF updated = definition THEN RAISE EXCEPTION 'Reservation pull anchor missing'; END IF;
  EXECUTE updated;
END
$migration$;
