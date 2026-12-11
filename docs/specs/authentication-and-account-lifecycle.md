# Authentication & Account Lifecycle Specification

| | |
|---|---|
| **Status** | Finalized (Stage 2) |
| **Budget constraint** | **$0** — no custom SMTP assumed free, no billing accounts, no paid auth SDKs |
| **Related** | [architecture-decisions.md](architecture-decisions.md) (ADR-0007, 0017–0021) · [sync-protocol.md](sync-protocol.md) · [security-model.md](security-model.md) · [data-model.md](data-model.md) |

---

## 1. Zero-cost Supabase Auth investigation

Every Supabase Auth method was audited against four requirements: **(a) $0 with zero payment info**, **(b) no custom SMTP dependency**, **(c) safe for external beta users**, and **(d) zero-friction offline support**.

| Method | Cost / Card | Needs SMTP? | Security & free-tier verdict | V1 decision |
|---|---|---|---|---|
| **Local-only mode (on-device SQLite)** | $0 / None | No | Works 100% offline, uses 0 Supabase MAUs & 0 DB quota | **Included (default entry)** |
| **Google OAuth (PKCE via system browser)** | $0 / None | No | Google verifies email (`email_verified: true`). Non-sensitive scopes (`openid`, `email`, `profile`) publish to Production **without Google security review** and without 100-user testing cap. No paid native SDK needed | **Primary cloud auth** |
| **TOTP MFA (Authenticator app)** | $0 (Free tier) | No | Included on Supabase Free; adds phishing-resistant `aal2` step-up for sensitive actions | **Optional V1 (Settings)** |
| **GitHub OAuth (PKCE via system browser)** | $0 / None | No | Same PKCE flow as Google; excluded to keep V1 auth surface focused and minimal | **Excluded from V1** |
| **Email + Password (with Confirm Email ON)** | Blocked | **Yes** | Supabase built-in SMTP only emails org team members (2/hr). Cannot assume third-party SMTP or custom domain is free | **Excluded from V1** |
| **Email OTP / Magic Link** | Blocked | **Yes** | Same SMTP blocker as above | **Excluded from V1** |
| **Email + Password (with Confirm Email OFF)** | $0 | No | **Rejected — critical security flaw:** enables Pre-Account Takeover (Pre-ATO) via email collision with Google OAuth and provides **zero password-reset path** | **Rejected** |
| **Supabase Anonymous Sign-Ins (`signInAnonymously`)** | $0 (consumes MAUs) | No | Requires network on first launch, consumes 50k MAU and 500 MB DB quota for abandoned installs, requires CAPTCHA bot protection. Strictly inferior to true local-only SQLite | **Rejected** |
| **Native `@react-native-google-signin` Universal** | **$79+/yr** | No | Commercial license required for modern Android Credential Manager; free version uses deprecated legacy Android SDK | **Excluded** |
| **Phone / SMS Auth & Phone MFA** | **Paid** ($75/mo add-on + SMS gateway) | No | Violates $0 policy | **Excluded** |
| **Sign in with Apple** | **$99/yr** (Apple Developer Program) | No | Required by App Store Guideline 4.8 once iOS ships with Google OAuth; blocked by $0 policy in V1 | **Deferred (iOS stage)** |
| **Passkeys / WebAuthn** | $0 (experimental) | No | Experimental in `supabase-js` v2.105+; requires native RN bridge + verified RP domain | **Deferred (post-V1)** |

### Supabase project Auth settings (normative)

- **Email provider:** Disabled (prevents unverified pre-account takeover and avoids built-in SMTP errors).
- **Google provider:** Enabled (Web Client ID + Client Secret configured in Supabase Dashboard).
- **Manual identity linking:** Enabled (`Allow Manual Linking = ON`) so future providers (e.g., Sign in with Apple on iOS) link only after explicit authenticated user action, never via blind email matching.
- **PKCE flow:** Mandatory (`flowType: 'pkce'`, `detectSessionInUrl: false` in `supabase-js`).
- **TOTP MFA:** Enabled (optional enrollment by user). Phone MFA disabled.
- **Anonymous sign-ins:** Disabled.
- **JWT expiry:** 3600 s (1 hour), refresh token rotation enabled with reuse detection.

---

## 2. Identity modes & account state machine

```mermaid
stateDiagram-v2
    [*] --> local_only: First launch (no account)
    [*] --> signed_in: Returning signed-in session (offline-capable)
    local_only --> authenticating: User taps "Back up & sync with Google"
    authenticating --> local_only: User cancels / OAuth error
    authenticating --> claiming: Cloud has 0 ledgers
    authenticating --> bootstrap_choice: Cloud has ledger AND local has data
    authenticating --> signed_in: Cloud has ledger AND local is empty
    claiming --> signed_in: claim_ledger_v1 + promote DB + drain outbox
    bootstrap_choice --> signed_in: Merge (migrate L_local -> L_cloud)
    bootstrap_choice --> signed_in: Replace (offer export -> wipe local -> pull)
    bootstrap_choice --> local_only: Cancel (sign out, keep local untouched)
    signed_in --> signed_in: Offline mode (never logged out)
    signed_in --> signed_out: Explicit Sign Out (local DB preserved)
    signed_in --> revoked: Server returns PF110 (remote revocation)
    signed_in --> deleted: delete-account Edge Function succeeds
    signed_out --> signed_in: Same user re-signs in (reopens pfos_<U>.db)
    signed_out --> local_only: Continue without account (opens pfos_local.db)
    revoked --> signed_out: Offer export -> optional wipe
    deleted --> local_only: Offer export -> wipe or detach local DB
```

---

## 3. Google OAuth (PKCE) sign-in flow

### 3.1 Google Cloud Console setup ($0, zero billing)
1. Create a Google Cloud project (no billing account attached, no payment card).
2. Configure OAuth Consent Screen → External → add **only** non-sensitive scopes: `openid`, `email`, `profile`.
3. Click **Publish App** to move from Testing to **In Production**. Because only non-sensitive scopes are requested, Google does **not** require security verification, and the 100-test-user limit is lifted. (Brand/logo verification is optional and skipped unless desired.)
4. Create a single **Web Application** OAuth 2.0 Client ID with Authorized Redirect URI `https://<project-ref>.supabase.co/auth/v1/callback`. Enter Client ID and Secret in Supabase Dashboard.

### 3.2 Mobile client flow (Android & iOS identical)
1. Build redirect URI via `AuthSession.makeRedirectUri({ scheme: 'pfos', path: 'auth/callback' })` (registered in Supabase Auth Redirect URLs). V1 uses the custom scheme `pfos://auth/callback` secured by PKCE (`code_verifier` bound to `LargeSecureStore`). Verified Android App Links (`.well-known/assetlinks.json`) are deferred to Post-V1.
2. Call `supabase.auth.signInWithOAuth({ provider: 'google', options: { redirectTo, skipBrowserRedirect: true } })`. Supabase generates and stores the PKCE `code_verifier` in `LargeSecureStore` ([security-model.md](security-model.md) §3).
3. Launch the OS system browser (`WebBrowser.openAuthSessionAsync(data.url, redirectTo)` — Chrome Custom Tabs on Android, `ASWebAuthenticationSession` on iOS). Never use an embedded WebView (blocked by Google OAuth policy and insecure).
4. On redirect back to `pfos://auth/callback?code=…`, call `supabase.auth.exchangeCodeForSession(code)`. Also register an Expo Router deep-link listener (`app/(auth)/callback.tsx`) to handle cold-start redirects if the OS killed the app while the browser was open.
5. Call `api.register_device_v1` to retrieve `{config, memberships, server_time, server_hlc, revoked}` and enter bootstrap (§4).

---

## 4. Local-to-cloud bootstrap & multi-user switching

After OAuth succeeds for user `U`, the app checks two facts: **(1) Does `U` already have a cloud ledger in `memberships`?** and **(2) Does `pfos_local.db` have user-created data (beyond untouched seeded defaults)?**

| `U` cloud ledger | `pfos_local.db` has data? | `pfos_<U>.db` exists on disk? | Action |
|---|---|---|---|
| None | Yes or No | No | **Account claim:** promote `pfos_local.db` → `pfos_<U>.db`, call `api.claim_ledger_v1` preserving `local_ledger_id`, wipe `pfos_local.db`, drain outbox in batches of 100 ([sync-protocol.md](sync-protocol.md) §11.1) |
| Exists (`L_cloud`) | **No** | **Yes** (returning user `U`) | Reopen `pfos_<U>.db` directly and resume push → pull |
| Exists (`L_cloud`) | **No** | No | Create `pfos_<U>.db` with fresh key and run initial pull from cursor 0 |
| Exists (`L_cloud`) | **Yes** | Yes or No | **Mandatory 3-choice dialog** (never silent merge or overwrite):<br>1. **Merge local and cloud data** → atomic Ledger Identity Migration (`L_local → L_cloud`) into `pfos_<U>.db` ([sync-protocol.md](sync-protocol.md) §11.3), drain outbox (batches of 100), pull, run duplicate detector.<br>2. **Replace local data with cloud data** → **offer encrypted `.pfosbackup` / CSV export first** → require explicit confirmation → wipe `pfos_local.db` & key → open/create `pfos_<U>.db` → pull.<br>3. **Cancel and keep local data unchanged** → sign out Supabase session immediately, clear auth tokens, remain in local-only mode with `pfos_local.db` untouched. |

**Multi-user isolation rule:** If User A previously signed out on this phone (leaving `pfos_<A>.db` intact per §5) and User B signs in, the app opens `pfos_<B>.db` with key `pfos.dbkey.<B>`. User B's bootstrap never reads, merges, or displays `pfos_<A>.db`.

---

## 5. Session lifecycle, sign-out & explicit local data wipe

### 5.1 Active session & offline behaviour
- Session JSON is persisted via `LargeSecureStore` ([security-model.md](security-model.md) §3).
- `supabase.auth.startAutoRefresh()` runs only while `AppState === 'active'` and stops on background.
- **Offline resilience:** Expired access tokens or failed refreshes due to network unavailability **never sign the user out**. The app remains fully usable against `pfos_<U>.db` and writes to `sync_outbox`. Only an explicit server invalidation (`invalid_grant` / revoked refresh token) transitions sync to `needs_sign_in` with a non-blocking banner ("Sign in again to resume cloud sync"); local data remains readable and editable.

### 5.2 Sign-out (never deletes local financial data)
When the user taps **Sign out**:
1. Check `sync_outbox` for pending/rejected mutations. If count > 0, display a clear confirmation dialog: *"You have N unsynced changes. They will stay safely encrypted on this device and sync the next time you sign in to this account."*
2. Revoke the active session on Supabase (`supabase.auth.signOut({ scope: 'local' })`, best-effort if offline) and clear `LargeSecureStore` active session.
3. **Close** the SQLite connection to `pfos_<U>.db`, drop the key handle from JS memory, and reset all Zustand/in-memory stores.
4. **Clear the home-screen widget snapshot** (neutral signed-out state) and **cancel all scheduled OS notifications** belonging to `U`.
5. **Do NOT delete** `pfos_<U>.db`, `pfos.dbkey.<U>`, or `receipts/<U>/` (Decision 7 / ADR-0021).
6. Return to the Welcome / Sign-in screen (with option to sign back in or use Local-only mode).

### 5.3 Explicit local data wipe (separate action — always offers export)
Found under **Settings → Data & Backup → Remove data from this device** (and offered during Replace local / Remote revocation / Post-account-deletion):
1. **Mandatory Export Step:** Present a primary action **"Export encrypted backup (.pfosbackup) first"** (and CSV option) before the wipe confirmation button becomes enabled (or require an explicit checkbox: *"I already have a backup or accept losing unsynced local data"*).
2. Require local App Lock / biometric confirmation if enabled.
3. Close DB, delete `pfos_<slug>.db` (plus `-wal`/`-shm` sidecars), delete `pfos.dbkey.<slug>` and `pfos.rcptkey.<slug>` from SecureStore, delete `receipts/<slug>/`, clear widget snapshot, cancel notifications.

### 5.4 Device registration & remote device revocation
- Each local DB identity generates its own `device_id` (UUIDv7) stored in `sync_state` (never shared across two users on the same phone).
- On sign-in and at most once per app session, the app calls `api.register_device_v1({ device_id, platform, os_version, model, app_version, protocol, schema })`. The RPC upserts `pfos.devices` and returns `{ config, memberships, server_time, server_hlc, revoked }`.
- From **Settings → Devices**, a user can revoke another lost/stolen device (`devices.revoked_at = now()`).
- On its next RPC call, the revoked device receives **`PF110` (`device_revoked`)**: it halts sync immediately, clears the Supabase session, displays a notice, **offers an encrypted export** (Decision 10) in case unsynced local edits exist, and prompts to wipe local data on that device.

---

## 6. Account deletion (`delete-account` Edge Function)

Account deletion is irreversible and executes strictly server-side via a dedicated Supabase Edge Function (`supabase/functions/delete-account/index.ts`) using `service_role`.

### 6.1 Pre-flight & export offer (client)
1. Display the consequences clearly (cloud data permanently erased; shared-ledger rules if applicable).
2. **Offer encrypted `.pfosbackup` / CSV export first** (Decision 10).
3. Warn if local outbox has unsynced items.

### 6.2 Recent re-authentication (OAuth-native + conditional TOTP MFA)
Because V1 uses Google OAuth (no password), re-authentication uses fresh interactive OAuth, applying `aal2` **only when the user has enrolled a verified MFA factor** so non-MFA users are never blocked:
1. Launch a fresh Google OAuth PKCE flow with `queryParams: { prompt: 'login' }` (forces interactive re-verification by Google instead of silently reusing browser cookies) and exchange for a new session JWT.
2. Check the user's enrolled MFA factors via `supabase.auth.mfa.listFactors()`. **Only if** the user has at least one `verified` TOTP factor, require a TOTP step-up (`supabase.auth.mfa.challengeAndVerify`) so the session reaches `aal2`. Users without enrolled MFA (or with only abandoned `unverified` factors) proceed directly at `aal1` with their fresh OAuth session.
3. Require the user to type their account email address (or `"DELETE"`) in the confirmation modal.

### 6.3 Server-side verification & atomic execution (`delete-account`)
The Edge Function validates every condition **before** mutating anything:
1. **Verify JWT** using `supabase.auth.getUser(token)` → extract `target_user_id` and `email`.
2. **Verify confirmation:** `body.confirm_email.toLowerCase() === user.email.toLowerCase()`.
3. **Verify re-authentication freshness & conditional `aal2` (cryptographically, not via refreshable `iat`):**
   - Inspect JWT `amr` (Authentication Methods Reference) claims **and** `auth.users.last_sign_in_at` (via `service_role`).
   - Query `auth.mfa_factors` for `target_user_id` where `status = 'verified'` (ignore `unverified`/abandoned enrollments):

| User MFA enrollment state | Server-side requirement | Failure response |
|---|---|---|
| **No verified MFA factor enrolled** *(default for most users)* | Interactive OAuth entry in `amr` (`method = 'oauth'`) with `timestamp >= now() - 300s` (≤ 5 min). **`aal1` is accepted — never block on `aal2`** | `403 { code: 'PF300_REAUTH_REQUIRED' }` |
| **≥ 1 verified TOTP factor enrolled** | Interactive OAuth entry in `amr` (`timestamp >= now() - 300s`) **AND** `jwt.aal === 'aal2'` **AND** `totp` entry in `amr` (`timestamp >= now() - 300s`) | `403 { code: 'PF300_REAUTH_REQUIRED' }` or `403 { code: 'PF302_MFA_REQUIRED' }` |
4. **Explicit ledger ownership handling** (single Postgres transaction via `service_role`-only function `pfos.execute_account_deletion(target_user_id)`):
   - Lock all `ledger_members` rows for `target_user_id` (`FOR UPDATE`) and lock every referenced `ledgers` row (`FOR UPDATE`, ordered by `ledger_id` to prevent deadlocks).
   - For each ledger where `target_user_id` has `status = 'active'`:

| Ledger state | Behaviour | Rationale |
|---|---|---|
| **Case 1: Sole active owner, zero other active members** *(all V1 personal ledgers)* | Explicitly delete all ledger-scoped data (`sync_conflicts`, `sync_mutations`, `transaction_revisions`, `transaction_tags`, `transaction_lines`, `transactions`, `receipts`, `categorization_rules`, `recurring_occurrences`, `recurring_rules`, `goal_contributions`, `savings_goals`, `budget_period_overrides`, `budget_items`, `budgets`, `tags`, `merchants`, `categories`, `accounts`, `ledger_members`, `ledgers`) | Complete erasure; prevents orphaned data wasting Supabase Free's 500 MB limit |
| **Case 2: Sole active owner, ≥ 1 other active `editor`/`viewer` member exists** *(future shared ledgers)* | **ABORT & ROLLBACK** with `409 { code: 'PF301_SOLE_OWNER_OF_SHARED_LEDGER', ledgers: [...] }` | **Never silently cascade-delete another member's shared data and never orphan a shared ledger.** User must first transfer ownership or explicitly remove members |
| **Case 3: Co-owner (≥ 1 other active `owner`) OR non-owner (`editor`/`viewer`)** *(future shared ledgers)* | Delete ONLY `target_user_id`'s `ledger_members` row. **Leave all ledger financial data and revisions intact.** Preserve non-PII `actor_user_id` UUID (or set to deleted-actor sentinel) | **Never cascade-delete another owner's financial data** |

   - Delete all user-scoped records: `pfos.devices`, `pfos.user_settings`, `pfos.profiles`, and user-scope `pfos.sync_mutations`.
   - Commit the Postgres transaction.
5. **Hard-delete Auth user:** call `supabase.auth.admin.deleteUser(target_user_id)` (hard delete, not soft delete). If `deleteUser` fails after DB commit, log an alert and return `500` (retrying `delete-account` is idempotent because the user's `pfos` rows are already gone).

> [!NOTE]
> **Schema alignment (`data-model.md`):** `created_by`, `updated_by`, `actor_user_id`, and `resolved_by` on all ledger-scoped tables are specified as plain `uuid` columns with **no FK / no `ON DELETE CASCADE` to `auth.users`**, ensuring Case 3 never fails or cascades another owner's data.

### 6.4 Post-deletion client cleanup
After `200 OK`:
1. Clear Supabase session from `LargeSecureStore`.
2. Cancel notifications and clear widget snapshot.
3. Ask the user to choose:
   - **Wipe this device's local copy** (default, since export was offered in §6.1), OR
   - **Keep a detached local-only copy** (moves `pfos_<U>.db` to `pfos_local.db`, resets sync cursors and `owner_user_id = null`, keeps data usable offline).
