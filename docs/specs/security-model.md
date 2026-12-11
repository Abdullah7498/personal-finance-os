# Security Model Specification

| | |
|---|---|
| **Status** | Finalized (Stage 2) |
| **Budget constraint** | **$0** — native OS hardware security + audited open-source cryptography + Postgres RLS |
| **Related** | [architecture-decisions.md](architecture-decisions.md) (ADR-0016–0022) · [data-model.md](data-model.md) · [sync-protocol.md](sync-protocol.md) · [authentication-and-account-lifecycle.md](authentication-and-account-lifecycle.md) |

---

## 1. Security principles & trust boundaries

1. **The server never trusts the client.** Every RPC validates authentication, ledger membership, payload schema, bounds, financial invariants, and `reporting_amount_minor` arithmetic independently.
2. **Encryption at rest on device is always on.** Financial records, outbox queues, receipt images, and auth sessions are never written in plaintext to shared storage or unencrypted SQLite.
3. **Strict per-user isolation on shared devices.** Two users signing in sequentially on the same phone share zero database files, zero keys, zero outbox entries, zero receipt directories, and zero widget state.
4. **Minimal cloud attack surface.** Only metadata and ledger records reach Supabase (no raw receipt images in V1); no tables are directly exposed via PostgREST.
5. **Privacy by default.** Zero third-party analytics, zero ad SDKs, zero cloud AI/OCR transmission, and PII-scrubbing logs.

---

## 2. Account & local data isolation

Every identity on a physical device is confined to an isolated storage namespace derived from `db_slug`:
- **Local-only mode:** `db_slug = "local"`
- **Signed-in user `U`:** `db_slug = sha256("pfos-db:" || lowercase(U))[0..16]` (16 hex chars, opaque on filesystem)

| Asset | Location / Key | Isolation guarantee |
|---|---|---|
| SQLite database | `<app_private_dir>/db/pfos_<db_slug>.db` | Separate SQLCipher file per identity |
| SQLCipher DB key | SecureStore `pfos.dbkey.<db_slug>` | Dedicated 256-bit random key per DB; never reused across users |
| Receipt file key | SecureStore `pfos.rcptkey.<db_slug>` | Dedicated 256-bit random key per identity |
| Receipt images | `<app_private_dir>/receipts/<db_slug>/<receipt_id>.enc` | Separate directory per identity; AES-256-GCM encrypted |
| Sync outbox & inbox | Tables inside `pfos_<db_slug>.db` | **Never** in a shared queue or global AsyncStorage; User B cannot read or push User A's pending mutations |
| Device ID | `sync_state['device_id']` inside `pfos_<db_slug>.db` | Unique UUIDv7 per identity on the device; prevents cross-account correlation and `devices` PK collisions |
| Owner invariant | `sync_state['owner_user_id']` inside `pfos_<db_slug>.db` | Verified against `session.user.id` before **every** foreground or background sync run; mismatch aborts sync immediately |
| Active session | `LargeSecureStore` slot `pfos.auth.session` | Single active slot; cleared immediately on sign-out |
| Widget snapshot | Shared widget store (minimal pre-formatted display JSON only) | Overwritten with neutral signed-out placeholder immediately on sign-out |
| OS notifications | Scheduled local notifications | All cancelled on sign-out; rescheduled from active user's DB on sign-in |

### Runtime isolation invariants
- **Sign-out teardown:** Close SQLite handle → zero/drop in-memory key references → reset Zustand stores → clear widget snapshot → cancel notifications → clear active session. `pfos_<db_slug>.db` stays encrypted at rest for when that same user signs back in (ADR-0021).
- **Background sync guard:** Background tasks (`expo-background-task`) first check for an active authenticated session. If signed out (or in local-only mode), the task exits without touching any DB or network. If signed in as `U`, it opens *only* `pfos_<slug(U)>.db`, verifies `sync_state.owner_user_id === U`, and aborts on mismatch.

---

## 3. Cryptographic architecture

All cryptographic primitives use OS hardware-backed storage (`expo-secure-store`), SQLCipher Community Edition (via `expo-sqlite`), `expo-crypto` CSPRNG, and audited MIT-licensed pure-JS `@noble/ciphers` + `@noble/hashes`.

| Asset | Algorithm | Key derivation / storage | Notes |
|---|---|---|---|
| **Local SQLite DB** | SQLCipher (AES-256-CBC + HMAC-SHA512, 256,000 PBKDF2-HMAC-SHA512 iterations default or raw 64-hex key `x'...'`) | 32-byte CSPRNG key in `expo-secure-store` (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`) | Passing a 256-bit raw hex key (`PRAGMA key = "x'...'"`) avoids PBKDF2 startup lag while maintaining full 256-bit entropy |
| **Supabase Auth session** (`LargeSecureStore`) | AES-256-GCM (12-byte random nonce per write, 16-byte auth tag) | 32-byte random key in `expo-secure-store` (`pfos.auth.key`); ciphertext in app private storage | Overcomes SecureStore's 2 KiB value limit without storing refresh tokens in plaintext |
| **Local receipt images** | AES-256-GCM (random 12-byte nonce prepended to ciphertext; AAD = `receipt_id`) | 32-byte key in `expo-secure-store` (`pfos.rcptkey.<db_slug>`) | Decrypted to an in-memory buffer or short-lived cache cleared on screen unmount; EXIF/GPS metadata stripped via `expo-image-manipulator` **before** encryption and hashing |
| **Encrypted backups (`.pfosbackup`)** | Gzip JSON + AES-256-GCM (random 12-byte nonce, versioned JSON header as AAD) | **Argon2id** (or scrypt if memory-constrained on low-RAM Android; e.g. `N=2^15, r=8, p=1`, random 16-byte salt) via `@noble/hashes` from user passphrase (min 12 chars enforced in UI) | Header stores format version, KDF parameters, salt, nonce, and plaintext SHA-256 checksum inside ciphertext for tamper detection |

---

## 4. Device & runtime security

### 4.1 App lock & screen privacy
- **App Lock (opt-in, prompted during onboarding):** Uses `expo-local-authentication` (biometrics with device PIN/pattern/passcode fallback). Locks on cold start and after a configurable background grace period (`Immediate`, `30s`, `1m`, `5m`).
- **App switcher privacy cover:** On Android, enable `FLAG_SECURE` when App Lock or Screen Privacy is active (prevents recent-apps thumbnail capture and unauthorized screenshots). On iOS, overlay a solid `#000000` privacy screen on `AppState` transition to `inactive`/`background`.
- **Hide amounts mode:** One-tap privacy toggle masks all balances and transaction values (`••••••`) across the app and propagates immediately to the home-screen widget snapshot.

### 4.2 Android Auto Backup exclusion (R19 mitigation)
Android's OS Auto Backup can restore an app's SQLite file to a new device **without** restoring hardware-backed Android Keystore keys, rendering the restored SQLCipher DB permanently unreadable.
- **Control:** A custom Expo config plugin sets `android:allowBackup="false"` (and explicit `dataExtractionRules` / `fullBackupContent` excluding `db/`, `receipts/`, and SecureStore prefs). Disaster recovery uses our passphrase-encrypted `.pfosbackup` flow (ADR-0022).

### 4.3 Logging & telemetry
- **Zero third-party analytics** (no Firebase Analytics, Mixpanel, Amplitude, PostHog).
- **PII-scrubbing logger:** Every log call passes through a central sanitizer that strips/redacts `amount_minor`, `description`, `notes`, `ocr_text`, `email`, `access_token`, `refresh_token`, `code`, and `PRAGMA key`. In production builds, only scrubbed diagnostic events (sync status codes, entity counts, error codes) are written to the rolling 500-entry local `sync_log`.
- **Crash reporting:** **Local, scrubbed logs only.** No Sentry, Crashlytics, or third-party crash reporting SDKs in V1 (ADR-0017).

---

## 5. Backend, transport & RLS security

### 5.1 Transport & keys
- All network traffic uses HTTPS (TLS 1.2+). No cleartext HTTP traffic permitted (`usesCleartextTraffic: false` in Android manifest).
- Only the Supabase **publishable/anon key** ships in the mobile app (public by design, strictly gated by RLS).
- The **`service_role` key** never enters the repo or mobile app; it exists solely in Supabase Edge Function runtime secrets for `delete-account`.

### 5.2 Database privilege boundary (ADR-0016)
- **Private schema `pfos`:** Holds all tables and sequences. **Not** listed in PostgREST exposed schemas. `anon` and `authenticated` roles have zero privileges on `pfos.*`.
- **Public RPC schema `api`:** Exposed via PostgREST. Contains only the five versioned RPCs (`get_config_v1`, `register_device_v1`, `claim_ledger_v1`, `sync_push_v1`, `sync_pull_v1`).
- **`pfos_sync` execution role:** `NOLOGIN`, **no `BYPASSRLS`**, does **not** own any `pfos` tables. Every `api.*` RPC runs `SECURITY DEFINER` owned by `pfos_sync` with fixed `SET search_path = pg_catalog, pfos`.
- **Forced RLS:** `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` on every table in `pfos`. Policies use `(select auth.uid())` (initplan-cached) and `pfos.is_member(ledger_id, min_role)`.
- **Explicit RPC guards:** Every RPC independently checks `auth.uid() IS NOT NULL`, device revocation status, ledger membership, payload limits (≤ 100 mutations, ≤ 512 KiB batch, ≤ 64 KiB entity, ≤ 50 lines/tx), and recomputes `reporting_amount_minor` (`PF208`).
- **Immutability triggers:** `pfos.transaction_revisions` blocks `UPDATE`/`DELETE` via trigger; synced tables block writes unless the scope's `pg_advisory_xact_lock` is held.

### 5.3 Mandatory security verification (CI / pre-release)
- **pgTAP & Edge Function security suite:** Proves (1) User A cannot read, push, or claim User B's ledger or user-scope rows; (2) `authenticated` cannot directly `SELECT/INSERT/UPDATE/DELETE` any `pfos.*` table; (3) `transaction_revisions` cannot be updated or deleted; (4) revoked devices are rejected with `PF110`; (5) `execute_account_deletion` deletes sole-owner personal ledgers, blocks sole-owner shared ledgers (`409 PF301`), and never deletes a co-owned ledger; (6) `delete-account` succeeds at `aal1` with fresh OAuth `amr ≤ 5 min` for non-MFA users (never blocking them) and enforces `aal2` + fresh `totp` `amr` **only** when a verified MFA factor is enrolled.
- **Supabase Database Linter / Security Advisor:** Zero unresolved ERROR/WARN findings before release.
- **Dependency & license audit:** `npm audit` + license check in GitHub Actions CI.

---

## 6. Threat model summary

| Threat | Attack vector | Primary controls | Residual risk |
|---|---|---|---|
| **Lost or stolen phone** | Physical access to device storage or unlocked screen | SQLCipher + Keystore key (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`), App Lock (biometrics/PIN), `FLAG_SECURE`, remote device revocation (`PF110`) | An attacker who already knows the device PIN while App Lock is off can open the app |
| **Multi-user shared phone** | User B tries to inspect User A's local data or push User A's outbox | Separate encrypted DBs, keys, receipt dirs, `device_id`s, and `owner_user_id` sync guard; sign-out clears widgets, notifications, and memory | None at the app boundary |
| **Cross-tenant cloud access (IDOR)** | Crafted PostgREST call passing another user's `ledger_id` or `entity_id` | Private `pfos` schema, forced RLS, `pfos_sync` without `BYPASSRLS`, explicit RPC membership checks, pgTAP tests | Low |
| **Tampered / malicious client** | Sending negative splits, float-corrupted reporting amounts, forged `created_by`, or out-of-order versions | Server-side invariant validation, `reporting_amount_minor` recomputation (`PF208`), server-assigned `version`/`created_by`/`revision`, advisory lock trigger | Low |
| **Pre-Account Takeover (Pre-ATO)** | Registering victim's email before they sign in with Google | Email/password auth disabled in V1; Google OAuth returns `email_verified: true`; manual identity linking only | Eliminated in V1 |
| **OAuth redirect hijacking** | Malicious app on Android registers custom scheme `pfos://` | V1 uses `pfos://auth/callback` secured by PKCE (`code_verifier` bound to our app's `LargeSecureStore`, so an intercepted `code` is useless without the verifier). Verified Android App Links deferred to Post-V1 | Token exchange blocked by PKCE; App Links deferred |
| **Account deletion hijack** | Attacker with stale session token calls `delete-account` | Fresh interactive OAuth re-auth (`prompt: 'login'`, `amr ≤ 5 min`), conditional `aal2` + fresh `totp` `amr` **only** when a verified MFA factor is enrolled (never blocking non-MFA users), plus email confirmation | Low |
| **Sensitive data on lock screen / widgets** | Shoulder surfing home-screen widget or notifications | Privacy mode masks amounts; notifications omit exact balances/merchant names when privacy mode is on; sign-out wipes widget | User-configurable |
| **Rooted / jailbroken device** | Attacker with root dumps process memory while app is unlocked | Hardware Keystore still protects keys at rest; optional non-blocking warning banner on rooted devices | Accepted residual risk (hardware attestation APIs / Play Integrity require Play Store or paid infrastructure) |
| **Supply-chain / malicious npm package** | Compromised transitive dependency exfiltrating financial data | Minimal dependency set, pinned lockfile, CI audit, zero analytics SDKs, offline-capable core | Ongoing hygiene |
