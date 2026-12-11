-- M4-A Migration 0003: Forced Row Level Security (RLS) Policies & Least-Privilege Grants.
-- Every table in `pfos` has ENABLE + FORCE ROW LEVEL SECURITY.
-- `anon` & `authenticated` have ZERO privileges on `pfos.*`.
-- `pfos_sync` has NOBYPASSRLS and owns NO tables, so all RLS policies apply inside `api.*` RPCs.
-- Refs: docs/specs/data-model.md §10, security-model.md §5.2, ADR-0016.

-- =============================================================================
-- 1. MEMBERSHIP HELPER (SECURITY DEFINER to avoid recursive RLS on ledger_members)
-- =============================================================================

CREATE OR REPLACE FUNCTION pfos.is_member(
  p_ledger_id uuid,
  p_min_role text DEFAULT 'viewer'
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pfos
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM pfos.ledger_members lm
    WHERE lm.ledger_id = p_ledger_id
      AND lm.user_id = (SELECT pfos.current_user_id())
      AND lm.status = 'active'
      AND (
        CASE lm.role
          WHEN 'owner'  THEN 3
          WHEN 'editor' THEN 2
          WHEN 'viewer' THEN 1
          ELSE 0
        END
      ) >= (
        CASE p_min_role
          WHEN 'owner'  THEN 3
          WHEN 'editor' THEN 2
          WHEN 'viewer' THEN 1
          ELSE 99
        END
      )
  );
$$;

REVOKE ALL ON FUNCTION pfos.is_member(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pfos.is_member(uuid, text) TO pfos_sync;

-- Minimal boolean helper used exclusively by `ledgers_select` to allow initial bootstrap
-- (`INSERT INTO pfos.ledgers ... RETURNING *`) BEFORE the first `ledger_members` row exists,
-- while guaranteeing that once ANY membership row exists, removed or detached creators
-- cannot read ledger metadata.
CREATE OR REPLACE FUNCTION pfos.ledger_has_any_member(p_ledger_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pfos
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM pfos.ledger_members lm
    WHERE lm.ledger_id = p_ledger_id
  );
$$;

REVOKE ALL ON FUNCTION pfos.ledger_has_any_member(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION pfos.ledger_has_any_member(uuid) TO pfos_sync;

-- =============================================================================
-- 2. REVOKE ALL FROM PUBLIC/ANON/AUTHENTICATED & GRANT MINIMAL PRIVS TO pfos_sync
-- =============================================================================

REVOKE ALL ON ALL TABLES IN SCHEMA pfos FROM PUBLIC, anon, authenticated, pfos_sync;

GRANT SELECT ON pfos.app_config, pfos.currencies TO pfos_sync;

GRANT SELECT, INSERT, UPDATE ON
  pfos.profiles,
  pfos.user_settings,
  pfos.devices,
  pfos.ledgers,
  pfos.ledger_members,
  pfos.accounts,
  pfos.categories,
  pfos.merchants,
  pfos.tags,
  pfos.transactions,
  pfos.sync_conflicts
TO pfos_sync;

-- Aggregate replacement requires DELETE on child link tables only.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  pfos.transaction_lines,
  pfos.transaction_tags
TO pfos_sync;

-- Append-only tables: NO UPDATE, NO DELETE for pfos_sync.
GRANT SELECT, INSERT ON
  pfos.transaction_revisions,
  pfos.sync_mutations
TO pfos_sync;

-- =============================================================================
-- 3. ENABLE + FORCE ROW LEVEL SECURITY ON EVERY `pfos` TABLE
-- =============================================================================

ALTER TABLE pfos.app_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.app_config FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.currencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.currencies FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.profiles FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.user_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.user_settings FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.devices FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.ledgers ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.ledgers FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.ledger_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.ledger_members FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.accounts FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.categories FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.merchants ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.merchants FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.tags ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.tags FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.transactions FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.transaction_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.transaction_lines FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.transaction_tags ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.transaction_tags FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.transaction_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.transaction_revisions FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.sync_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.sync_conflicts FORCE ROW LEVEL SECURITY;

ALTER TABLE pfos.sync_mutations ENABLE ROW LEVEL SECURITY;
ALTER TABLE pfos.sync_mutations FORCE ROW LEVEL SECURITY;

-- =============================================================================
-- 4. RLS POLICIES (TO pfos_sync — initplan-cached `(select auth.uid())`)
-- =============================================================================

-- Reference / config (read-only)
CREATE POLICY app_config_select ON pfos.app_config
  FOR SELECT TO pfos_sync USING (true);

CREATE POLICY currencies_select ON pfos.currencies
  FOR SELECT TO pfos_sync USING (true);

-- User-scoped tables
CREATE POLICY profiles_select ON pfos.profiles
  FOR SELECT TO pfos_sync USING (user_id = (SELECT pfos.current_user_id()));
CREATE POLICY profiles_insert ON pfos.profiles
  FOR INSERT TO pfos_sync WITH CHECK (user_id = (SELECT pfos.current_user_id()));
CREATE POLICY profiles_update ON pfos.profiles
  FOR UPDATE TO pfos_sync
  USING (user_id = (SELECT pfos.current_user_id()))
  WITH CHECK (user_id = (SELECT pfos.current_user_id()));

CREATE POLICY user_settings_select ON pfos.user_settings
  FOR SELECT TO pfos_sync USING (user_id = (SELECT pfos.current_user_id()));
CREATE POLICY user_settings_insert ON pfos.user_settings
  FOR INSERT TO pfos_sync WITH CHECK (user_id = (SELECT pfos.current_user_id()));
CREATE POLICY user_settings_update ON pfos.user_settings
  FOR UPDATE TO pfos_sync
  USING (user_id = (SELECT pfos.current_user_id()))
  WITH CHECK (user_id = (SELECT pfos.current_user_id()));

CREATE POLICY devices_select ON pfos.devices
  FOR SELECT TO pfos_sync USING (user_id = (SELECT pfos.current_user_id()));
CREATE POLICY devices_insert ON pfos.devices
  FOR INSERT TO pfos_sync WITH CHECK (user_id = (SELECT pfos.current_user_id()));
CREATE POLICY devices_update ON pfos.devices
  FOR UPDATE TO pfos_sync
  USING (user_id = (SELECT pfos.current_user_id()))
  WITH CHECK (user_id = (SELECT pfos.current_user_id()));

-- Ledgers & memberships
CREATE POLICY ledgers_select ON pfos.ledgers
  FOR SELECT TO pfos_sync
  USING (
    pfos.is_member(id, 'viewer')
    OR (created_by = (SELECT pfos.current_user_id()) AND NOT pfos.ledger_has_any_member(id))
  );
CREATE POLICY ledgers_insert ON pfos.ledgers
  FOR INSERT TO pfos_sync
  WITH CHECK (created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY ledgers_update ON pfos.ledgers
  FOR UPDATE TO pfos_sync
  USING (pfos.is_member(id, 'owner'))
  WITH CHECK (pfos.is_member(id, 'owner') AND updated_by = (SELECT pfos.current_user_id()));

CREATE POLICY ledger_members_select ON pfos.ledger_members
  FOR SELECT TO pfos_sync
  USING (user_id = (SELECT pfos.current_user_id()) OR pfos.is_member(ledger_id, 'owner'));
CREATE POLICY ledger_members_insert ON pfos.ledger_members
  FOR INSERT TO pfos_sync
  WITH CHECK (
    user_id = (SELECT pfos.current_user_id())
    AND role = 'owner'
    AND status = 'active'
    AND EXISTS (
      SELECT 1 FROM pfos.ledgers l
      WHERE l.id = ledger_id AND l.created_by = (SELECT pfos.current_user_id())
    )
  );

-- Ledger-scoped core entities
CREATE POLICY accounts_select ON pfos.accounts
  FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY accounts_insert ON pfos.accounts
  FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY accounts_update ON pfos.accounts
  FOR UPDATE TO pfos_sync
  USING (pfos.is_member(ledger_id, 'editor'))
  WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

CREATE POLICY categories_select ON pfos.categories
  FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY categories_insert ON pfos.categories
  FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY categories_update ON pfos.categories
  FOR UPDATE TO pfos_sync
  USING (pfos.is_member(ledger_id, 'editor'))
  WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

CREATE POLICY merchants_select ON pfos.merchants
  FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY merchants_insert ON pfos.merchants
  FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY merchants_update ON pfos.merchants
  FOR UPDATE TO pfos_sync
  USING (pfos.is_member(ledger_id, 'editor'))
  WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

CREATE POLICY tags_select ON pfos.tags
  FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY tags_insert ON pfos.tags
  FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY tags_update ON pfos.tags
  FOR UPDATE TO pfos_sync
  USING (pfos.is_member(ledger_id, 'editor'))
  WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

CREATE POLICY transactions_select ON pfos.transactions
  FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY transactions_insert ON pfos.transactions
  FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY transactions_update ON pfos.transactions
  FOR UPDATE TO pfos_sync
  USING (pfos.is_member(ledger_id, 'editor'))
  WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

CREATE POLICY transaction_lines_select ON pfos.transaction_lines
  FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY transaction_lines_insert ON pfos.transaction_lines
  FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor'));
CREATE POLICY transaction_lines_update ON pfos.transaction_lines
  FOR UPDATE TO pfos_sync
  USING (pfos.is_member(ledger_id, 'editor'))
  WITH CHECK (pfos.is_member(ledger_id, 'editor'));
CREATE POLICY transaction_lines_delete ON pfos.transaction_lines
  FOR DELETE TO pfos_sync USING (pfos.is_member(ledger_id, 'editor'));

CREATE POLICY transaction_tags_select ON pfos.transaction_tags
  FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY transaction_tags_insert ON pfos.transaction_tags
  FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor'));
CREATE POLICY transaction_tags_delete ON pfos.transaction_tags
  FOR DELETE TO pfos_sync USING (pfos.is_member(ledger_id, 'editor'));

-- Append-only revisions (SELECT + INSERT only; UPDATE/DELETE blocked by missing policies + trigger)
CREATE POLICY transaction_revisions_select ON pfos.transaction_revisions
  FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY transaction_revisions_insert ON pfos.transaction_revisions
  FOR INSERT TO pfos_sync
  WITH CHECK (pfos.is_member(ledger_id, 'editor') AND actor_user_id = (SELECT pfos.current_user_id()));

-- Sync conflicts
CREATE POLICY sync_conflicts_select ON pfos.sync_conflicts
  FOR SELECT TO pfos_sync USING (pfos.is_member(ledger_id, 'viewer'));
CREATE POLICY sync_conflicts_insert ON pfos.sync_conflicts
  FOR INSERT TO pfos_sync WITH CHECK (pfos.is_member(ledger_id, 'editor') AND created_by = (SELECT pfos.current_user_id()) AND updated_by = (SELECT pfos.current_user_id()));
CREATE POLICY sync_conflicts_update ON pfos.sync_conflicts
  FOR UPDATE TO pfos_sync
  USING (pfos.is_member(ledger_id, 'editor'))
  WITH CHECK (pfos.is_member(ledger_id, 'editor') AND updated_by = (SELECT pfos.current_user_id()));

-- Server-only idempotency ledger
CREATE POLICY sync_mutations_select ON pfos.sync_mutations
  FOR SELECT TO pfos_sync USING (user_id = (SELECT pfos.current_user_id()));
CREATE POLICY sync_mutations_insert ON pfos.sync_mutations
  FOR INSERT TO pfos_sync WITH CHECK (user_id = (SELECT pfos.current_user_id()));
