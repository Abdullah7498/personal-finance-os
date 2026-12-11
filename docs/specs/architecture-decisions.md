# Architecture Decision Records (ADRs)

| | |
|---|---|
| **Status** | Finalized (Stage 2) |
| **Budget constraint** | **$0 absolute** — no paid APIs, no paid subscriptions, no billing accounts, no payment cards |
| **Related** | [data-model.md](data-model.md) · [sync-protocol.md](sync-protocol.md) · [authentication-and-account-lifecycle.md](authentication-and-account-lifecycle.md) · [security-model.md](security-model.md) · [design-tokens.md](design-tokens.md) · [../ROADMAP.md](../ROADMAP.md) |

---

## 0. Zero-cost policy (binding constraint)

Every dependency, cloud service, build tool, and distribution channel must satisfy all six rules:

1. **$0 monetary spend** — including one-time developer console fees ($25 Play Console, $99/yr Apple Developer Program) until explicitly re-evaluated by the owner.
2. **No payment instrument** — no credit/debit card on file, no billing account activation, no usage-based overage risk.
3. **No paid sync or AI services** — no PowerSync Cloud, no paid OCR/LLM APIs, no paid SMS/phone MFA, no Maestro Cloud.
4. **No assumed-free SMTP** — never rely on a third-party email provider that requires a paid domain, billing verification, or breaks under strict quotas.
5. **Local-first resilience** — free-tier cloud outages or 7-day Supabase Free inactivity pauses must never block core offline functionality.
6. **Lockfile & license audit** — every npm package added during implementation must carry an open-source license (MIT, Apache-2.0, BSD, ISC, OFL-1.1) except where explicitly approved below (ML Kit v2 on-device SDK).

---

## 1. Platform, build & distribution

### ADR-0001: Expo Development Builds (CNG) — Android-first, iOS-ready
- **Status:** Accepted
- **Decision:** Build with React Native, Expo, TypeScript (strict), and Expo Router using **Continuous Native Generation (`expo prebuild`)** and **Development Builds**. Target **Android first** for local builds, testing, and release, while keeping all shared TypeScript (`core`, `domain`, `data`, `sync`, `features`, `ui`) and platform adapters strictly cross-platform and iOS-ready.
- **Rationale:** SQLCipher, on-device ML Kit OCR, and native home-screen widgets require custom native code and **cannot run in Expo Go**. The development host is Fedora Linux (no macOS/Xcode), and Apple's $99/yr Developer Program conflicts with our $0 budget (free Apple IDs expire after 7 days and lack App Groups needed for iOS widgets). Local Android builds via the installed Android SDK avoid EAS Free's 15-build/month cap.
- **Consequences:** All platform-specific capabilities (OCR, widgets, biometrics, file paths, notifications) sit behind TypeScript interfaces in `src/services/`. iOS can be enabled later without rewriting business logic or UI. Requires installing OpenJDK 17 (free) alongside the host's JDK 25 at scaffold stage.

### ADR-0002: Custom local-first sync engine over Supabase Free (no PowerSync)
- **Status:** Accepted
- **Decision:** Implement a narrow, deterministic, versioned sync engine ([sync-protocol.md](sync-protocol.md)) backed by SQLite on device and Supabase Free PostgreSQL RPCs. Do not use PowerSync Cloud, ElectricSQL, RxDB SQLite (paid plugin), cr-sqlite (LWW-CRDT unsuitable for money), or WatermelonDB.
- **Rationale:** PowerSync Cloud is excluded; other managed sync layers either cost money, require hosting another server, or impose CRDT merge semantics that silently resolve financial conflicts.
- **Consequences:** Sync correctness is the #1 engineering risk and must be gated by property-based multi-device simulation tests (`fast-check`) and server-parity pgTAP tests before UI features ship.

### ADR-0003: Free signed APK distribution via GitHub Releases
- **Status:** Accepted
- **Decision:** Distribute Android releases as signed APKs published on **GitHub Releases** ($0), with an optional lightweight in-app version check against the public GitHub Releases API (no token required). Do not pay the $25 Google Play Console registration fee.
- **Rationale:** Satisfies the $0 policy. F-Droid is ruled out because ML Kit is a proprietary binary.
- **Consequences:** Users install via sideloading ("Install unknown apps"). The release signing keystore must be backed up securely offline by the project owner (losing it prevents in-place APK upgrades).

### ADR-0004: Single-package repository with enforced layer boundaries
- **Status:** Accepted
- **Decision:** Use a single npm/Expo package (`app/`, `src/core/`, `src/domain/`, `src/data/`, `src/sync/`, `src/services/`, `src/features/`, `src/ui/`, `supabase/`) with strict architectural boundaries enforced by lint rules (`eslint-plugin-boundaries`) rather than a multi-package monorepo.
- **Rationale:** Server sync logic runs in PL/pgSQL, not TypeScript, so a monorepo adds Metro/EAS complexity for minimal benefit. Keeping `src/core` and `src/domain` free of React Native imports lets us extract packages later if needed.
- **Consequences:** Import rules (`core` imports nothing; `domain` imports only `core`; `features` never import SQLite directly) are verified in CI.

### ADR-0005: On-device notifications only (no remote push)
- **Status:** Accepted
- **Decision:** Use local scheduled notifications (`expo-notifications`) computed on-device for budget threshold alerts, recurring bill reminders, low-balance warnings, and weekly summaries. Do not integrate FCM/APNs remote push in V1.
- **Rationale:** All notification triggers are derivable from local SQLite state; APNs requires the paid Apple Developer Program; eliminating push removes a server dependency and preserves privacy.
- **Consequences:** Notifications schedule within a rolling window (respecting iOS's 64-notification cap and Android's inexact-alarm rules) and reschedule idempotently on app foreground and after sync.

### ADR-0006: Home-screen widgets via snapshot bridge
- **Status:** Accepted
- **Decision:** Push a compact, pre-formatted JSON snapshot (net worth / primary balance, month spend, optional privacy mask) from the app to native widgets after each relevant write or sync. Prefer official `expo-widgets` if Android support is stable on the pinned Expo SDK; otherwise use `react-native-android-widget` (MIT) for Android and reserve `@bacons/apple-targets` (MIT) for iOS when Apple provisioning is available.
- **Rationale:** OS home-screen widgets cannot boot the full React Native runtime or open SQLCipher on render. Pushing a pre-computed snapshot keeps widgets fast, battery-safe, and privacy-respecting (cleared immediately on sign-out).
- **Consequences:** Widget data is eventually fresh (updated on app write/sync and opportunistic background task).

### ADR-0007: Zero-cost authentication — Local-only + Google OAuth (PKCE), no custom SMTP
- **Status:** Accepted *(revises Stage 1 proposal)*
- **Decision:** Offer two identity modes in V1: **(1) Local-only mode** (no account, no network) and **(2) Google OAuth via Supabase Auth using system-browser PKCE** (`expo-web-browser` + `expo-auth-session` with redirect `pfos://auth/callback`), plus optional **TOTP MFA** (free on Supabase Free). Exclude GitHub OAuth, email/password, email OTP, magic links, phone/SMS auth, Supabase Anonymous Sign-Ins, and Sign in with Apple from V1. Verified Android App Links are deferred to Post-V1.
- **Rationale:** Supabase's default SMTP only emails organization team members (2/hr), and we must not assume custom SMTP is free. Disabling email confirmation causes Pre-Account Takeover vulnerabilities and leaves no password-reset path. Google OAuth with non-sensitive scopes (`openid`, `email`, `profile`) requires no Google billing account, no card, no security verification for Production mode, and no paid native Google Sign-In license. Full analysis in [authentication-and-account-lifecycle.md](authentication-and-account-lifecycle.md).
- **Consequences:** Users without a Google account can use the complete app in Local-only mode with encrypted backups. PKCE protects `pfos://auth/callback` without needing hosted domain verification in V1.

---

## 2. Data, financial integrity & sync

### ADR-0008: Local-first SQLite (SQLCipher + direct typed SQL driver) with always-on outbox
- **Status:** Accepted *(refined during M3 audit — replaces Drizzle ORM with direct typed `SqlDriver`)*
- **Decision:** Store all app data locally in an encrypted SQLite database (`expo-sqlite` with `useSQLCipher: true`, `useNewConnection: true`, `enableChangeListener: true`, `STRICT` tables, `CHECK` constraints) accessed through a lightweight, strictly typed **`SqlDriver` + versioned SQL migration runner + typed repositories** (with reactive UI reads driven by `expo-sqlite`'s `addDatabaseChangeListener` in UI milestones). Do not introduce Drizzle ORM. Every mutation commits domain rows, provisional revisions, HLC ticks, cache staleness flags, and an outbox entry in one `BEGIN IMMEDIATE` transaction — **including in local-only mode**. The outbox does not drain until the user signs in.
- **Rationale:** Instant offline UX, encrypted financial data at rest, full explicit control over SQLCipher `PRAGMA key` ordering, `STRICT` DDL, `CHECK` constraints, triggers, and `BEGIN IMMEDIATE` / `SAVEPOINT` semantics, plus direct Node 22 `node:sqlite` integration testability with zero ORM codegen overhead or extra dependencies.
- **Consequences:** Local DB grows a compact outbox while local-only (coalesced for non-financial entities; preserved per-edit for financial entities). Schema changes are authored as explicit, checksum-verified TypeScript/SQL migrations in `src/data/migrations/`.

### ADR-0009: Client-side free FX providers with immutable per-line snapshots
- **Status:** Accepted *(refines Stage 1 proposal)*
- **Decision:** Fetch daily exchange rates on-device (cached in local-only `exchange_rates`) from **`open.er-api.com`** (primary; keyless, daily, supports PKR, attribution shown in Settings → About) with **`fawazahmed0/currency-api`** via jsDelivr CDN (CC0, keyless, supports PKR) as fallback, plus **always-available manual rate entry**. Do not use Frankfurter/ECB (no PKR) and do not run a server-side FX Edge Function in V1. Store the exact FX snapshot on every `transaction_lines` row at creation time.
- **Rationale:** Moving FX fetching to the device works identically in local-only mode, survives a 7-day paused Supabase project, and keeps the server footprint minimal.
- **Consequences:** Changing the reporting currency later never rewrites historical rows; re-reporting uses historical rates from the local cache with clear UI labelling.

### ADR-0010: Exact integer minor-unit money arithmetic
- **Status:** Accepted
- **Decision:** Represent all monetary values as integer minor units (`bigint` in TypeScript domain, `INTEGER` in SQLite, `BIGINT` in Postgres, decimal-digit strings on the sync wire) bounded by `|amount_minor| ≤ 10^15`. Represent FX rates as exact decimal strings (≤ 12 integer + ≤ 12 fractional digits) converted via `bigint` rational math. Use **banker's rounding (half-even)** for FX conversion and **largest-remainder allocation** for splits. Build a small, zero-dependency, property-tested `src/core/money` module rather than relying on floating-point or alpha libraries.
- **Rationale:** Guarantees zero floating-point drift across currencies (PKR 2, USD 2, JPY 0, KWD 3 minor digits). ESLint `no-restricted-syntax` bans `Number()`, `parseFloat()`, `toFixed()`, and `Math.round()` inside money/domain modules.
- **Consequences:** Wire payloads serialize money as strings to stay safe across JSON parsers; server recomputes `reporting_amount_minor` and rejects mismatches (`PF208`).

### ADR-0011: Immutable revision history and manual resolution of monetary conflicts
- **Status:** Accepted
- **Decision:** Never silently modify historical financial values. Every explicit edit or void/delete of a transaction writes an append-only `transaction_revisions` snapshot (enforced server-side by absent UPDATE/DELETE policies + a blocking trigger). Concurrent edits to **protected financial fields** (`type`, `status`, `occurred_at`, `lines.money`, `deleted_at`) never auto-resolve via LWW — they create a synced `sync_conflicts` record for the user's Review inbox. Sequential offline edits on the same device chain via `parent_mutation_id` to prevent false self-conflicts.
- **Rationale:** Financial integrity outweighs silent convergence. Derived balances (opening-balance transaction + sum of lines) ensure accounts always reconcile with history.
- **Consequences:** Users may occasionally resolve a conflict in the Review inbox if they edit the same transaction's amount on two offline devices simultaneously.

### ADR-0012: Personal-only V1 scoped by `ledgers` and `ledger_members`
- **Status:** Accepted
- **Decision:** Scope all financial and planning tables by `ledger_id` (not `user_id`), backed by `ledgers` (`kind = 'personal'` in V1) and `ledger_members` (`role = 'owner'` in V1). Keep personal settings, devices, categoriser model, and app lock in user/device scope.
- **Rationale:** Satisfies Decision 4: V1 ships strictly personal finances with zero shared-budget UI complexity, yet adding household/shared ledgers later requires **no data re-keying and no sync protocol redesign** (only relaxing CHECK constraints and adding invite RPCs).
- **Consequences:** Slightly more schema structure upfront (2 extra small tables), repaid completely by clean RLS, scoped sync cursors, and safe future sharing.

### ADR-0013: Client-generated UUIDv7 + deterministic UUIDv5 IDs
- **Status:** Accepted
- **Decision:** Generate primary keys on-device using **UUIDv7** (time-ordered, index-friendly) for user-created records, and **deterministic UUIDv5** under fixed namespace `5efe0234-a7a8-454c-80d7-96a835404b35` for system/natural-keyed entities (default categories, merchants, tags, budget items, budget overrides, recurring occurrences/transactions, receipts, user settings; catalogue in [data-model.md](data-model.md) §8).
- **Rationale:** Offline devices can create entities independently without server round-trips and without generating duplicate bills, merchants, tags, or default categories on sync.
- **Consequences:** Re-keying a local-only ledger into an existing cloud ledger requires a topological deterministic-ID rewrite ([sync-protocol.md](sync-protocol.md) §11.3).

### ADR-0014: Transfers as single two-leg aggregates excluded from income/expense
- **Status:** Accepted
- **Decision:** Model account transfers (including credit-card and loan payments) as a single `transaction` (`type = 'transfer'`) containing exactly two lines (`transfer_out < 0`, `transfer_in > 0`) on distinct accounts with `category_id = NULL`. Exclude `transfer`, `opening_balance`, and `adjustment` from income/expense analytics; include `refund` as spending reduction in its expense category.
- **Rationale:** Prevents double-counting transfers as income or expenses and keeps cross-currency transfers atomic with an exact `implied_transfer` FX rate.
- **Consequences:** Transfer fees are recorded as a separate expense transaction (optionally linked via notes/tags) so fee spend is categorized accurately.

### ADR-0015: Hybrid Logical Clocks (HLC) for LWW tie-breaking; server version for ordering
- **Status:** Accepted
- **Decision:** Use server-assigned `version` (under per-scope `pg_advisory_xact_lock`) as the sole ordering and pull-cursor authority. Use persisted Hybrid Logical Clocks (`TTTTTTTTTTTTTTT-CCCCC-NNNNNNNNNNNNNNNN`) strictly to resolve concurrent field-level LWW merges on non-protected fields, with server-side rejection of HLCs > 5 minutes in the future (`PF206`).
- **Rationale:** Eliminates cursor-skipping sequence gaps under concurrent commits and prevents skewed device clocks from corrupting history.
- **Consequences:** Clients must persist HLC state inside the write transaction and update it on every server response.

---

## 3. Security, privacy & account lifecycle

### ADR-0016: Private `pfos` schema + RPC-only `api` schema with forced RLS
- **Status:** Accepted
- **Decision:** Place all application tables in private schema `pfos` (not exposed via PostgREST). Expose only versioned RPCs in schema `api`, executed as `SECURITY DEFINER` role `pfos_sync` (`NOLOGIN`, **no `BYPASSRLS`**, not table owner) with `ENABLE` + `FORCE ROW LEVEL SECURITY` on every table and explicit `auth.uid()` / membership checks inside every RPC.
- **Rationale:** Prevents direct table mutations that could bypass financial invariants, revision logging, version triggers, or per-scope locking, while retaining full defence-in-depth RLS even inside RPCs.
- **Consequences:** Every client read/write goes through a documented, tested RPC contract verified by pgTAP isolation tests.

### ADR-0017: Per-user isolated encrypted SQLite databases, keys & local-only diagnostics
- **Status:** Accepted
- **Decision:** Isolate each identity on a physical device in its own SQLCipher database (`pfos_local.db` for local-only; `pfos_<sha256("pfos-db:" + user_id)[0..16]>.db` for each signed-in user), with its own 256-bit DB key, its own 256-bit receipt-file encryption key, its own encrypted receipt directory, and its own `device_id`. Store keys in OS Keychain/Keystore (`expo-secure-store`, `WHEN_UNLOCKED_THIS_DEVICE_ONLY`) and exclude DB/key files from Android Auto Backup. Use **local, PII-scrubbed logs only** — no Sentry or third-party crash/analytics SDKs in V1.
- **Rationale:** Guarantees different users on the same device can never access each other's financial data, keys, outbox entries, or pending mutations, while keeping diagnostics strictly $0 and zero-telemetry ([security-model.md](security-model.md) §2, §4.3).
- **Consequences:** Switching users cleanly closes the active DB, clears Zustand/memory caches, clears the widget snapshot, and cancels scheduled notifications.

### ADR-0018: LargeSecureStore session storage (offline-resilient)
- **Status:** Accepted
- **Decision:** Persist Supabase Auth sessions using the `LargeSecureStore` pattern (AES-256-GCM encrypted session payload on disk with the 256-bit key in `expo-secure-store`). Network loss or token expiry while offline **never logs the user out**; sync simply pauses in `needs_sign_in` or `offline` state.
- **Rationale:** Avoids SecureStore's 2 KiB Android/iOS value limits while keeping refresh tokens hardware-backed and preserving offline usability.
- **Consequences:** Requires `@noble/ciphers` (MIT, audited) for pure-JS AES-256-GCM encryption.

### ADR-0019: Account claim preserves `local_ledger_id` via `claim_ledger_v1`
- **Status:** Accepted
- **Decision:** When a local-only user signs into an account with zero cloud ledgers, preserve `local_ledger_id` verbatim via `api.claim_ledger_v1`, promote `pfos_local.db` to `pfos_<slug(U)>.db`, and drain pending outbox mutations in batches of ≤ 100.
- **Rationale:** Avoids unnecessary ID rewrites on the happy path while uploading complete offline history.
- **Consequences:** When the cloud account *already* has a ledger, the user must explicitly choose **Merge**, **Replace** (with mandatory export offer), or **Cancel** ([sync-protocol.md](sync-protocol.md) §11.2–11.3).

### ADR-0020: Explicit server-side account deletion via Edge Function (shared-ledger safe)
- **Status:** Accepted
- **Decision:** Implement account deletion in a dedicated Supabase Edge Function (`delete-account`, running `service_role`) gated by **recent interactive OAuth re-authentication (≤ 5 min `amr` proof)**. Require `aal2` + fresh `totp` `amr` **only when the user has a verified TOTP MFA factor enrolled**; accept `aal1` with fresh OAuth re-authentication for non-MFA users so they are never blocked. Explicitly delete sole-owner personal ledgers, **block** deletion (`409 PF301`) if the user is the sole owner of a ledger with other active members, and only remove membership (never cascade-delete data) on co-owned/non-owned ledgers.
- **Rationale:** Protects against accidental or hijacked deletion without locking out non-MFA users, prevents orphaned data on Supabase Free, and guarantees another owner's financial data can never be cascade-deleted ([authentication-and-account-lifecycle.md](authentication-and-account-lifecycle.md) §6).
- **Consequences:** Audit columns (`created_by`, `updated_by`, `actor_user_id`, `resolved_by`) are plain `uuid` columns with no `ON DELETE CASCADE` to `auth.users` ([data-model.md](data-model.md) §3.1, §5.5, §5.8).

### ADR-0021: Sign-out preserves local financial data; explicit wipe offers export
- **Status:** Accepted *(revises Stage 1 proposal / early sync draft)*
- **Decision:** Signing out **never deletes** the user's local encrypted database (`pfos_<slug(U)>.db`). Any flow that *does* wipe local financial data (Replace local on sign-in, explicit "Wipe local device data", remote device revocation cleanup, post-account-deletion cleanup) **must offer an encrypted `.pfosbackup` / CSV export first**.
- **Rationale:** Prevents irreversible loss of unsynced offline transactions and honors the user's ownership of their financial records when Supabase Free has no server backups.
- **Consequences:** Device storage retains signed-out user DBs until explicitly wiped; widgets and notifications are cleared on sign-out to preserve privacy.

### ADR-0022: User-controlled encrypted backups & exports (compensating for zero Supabase backups)
- **Status:** Accepted
- **Decision:** Provide on-device CSV export (filtered transactions), plain JSON export, and **passphrase-encrypted `.pfosbackup`** archives (compressed versioned JSON encrypted with AES-256-GCM + scrypt/Argon2id via `@noble/ciphers` & `@noble/hashes`) shared via OS Files/Drive (`expo-file-system` + `expo-sharing`), plus rotating local backups.
- **Rationale:** Supabase Free includes zero automated backups or PITR. Encrypted user backups ensure zero-cost disaster recovery and full data portability.
- **Consequences:** Restore preserves entity IDs and merges safely without duplicating existing records.

---

## 4. On-device intelligence, UI & receipts

### ADR-0023: Modular on-device OCR — Google ML Kit v2 behind `OcrEngine` interface
- **Status:** Accepted
- **Decision:** Use **Google ML Kit Text Recognition v2** (and ML Kit Document Scanner) on Android, and reserve **Apple Vision / VisionKit** on iOS, encapsulated strictly behind a domain interface `OcrEngine` (`recognize(imageUri) → OcrDocument`). OCR feeds a deterministic local receipt parser that **always produces a user-confirmed draft** (never auto-commits transactions).
- **Rationale:** ML Kit v2 is 100% free, fully on-device, offline, fast, and far more accurate on receipts than Tesseract. Although ML Kit is proprietary, abstracting behind `OcrEngine` allows swapping in an open-source engine (e.g., Tesseract) later with zero impact on parser or UI code.
- **Consequences:** Latin-script receipts (dominant in Pakistan) work out-of-the-box; Urdu-script OCR is not supported in V1.

### ADR-0024: Local-only smart categorization
- **Status:** Accepted
- **Decision:** Categorize transactions locally in three deterministic stages: **(1) user `categorization_rules`** (priority order) → **(2) exact/normalized merchant memory** (`merchants.default_category_id` + bundled Pakistani merchant seed dictionary) → **(3) on-device Naive Bayes token classifier** trained solely on the user's synced history (`categorizer_tokens` local table). Zero cloud AI calls.
- **Rationale:** $0 cost, 100% private, works offline, improves automatically with user corrections.
- **Consequences:** Cold-start accuracy relies on the curated seed dictionary (Pakistani banks/wallets, supermarkets, telecoms, utilities, fuel, ride-hailing, food delivery) until the user logs ~20–30 transactions.

### ADR-0025: Skia-powered charts & disciplined AMOLED dark design system
- **Status:** Accepted
- **Decision:** Render financial charts with `@shopify/react-native-skia` + `victory-native` (MIT). Use a bespoke AMOLED `#000000` + warm-neutral charcoal + restrained jewel emerald design system paired with **Mona Sans** (SIL OFL 1.1) using tabular lining figures (`tnum`) for all monetary amounts ([design-tokens.md](design-tokens.md)).
- **Rationale:** 60/120fps native rendering, zero licensing cost, and deliberate visual restraint that avoids generic dark-mode clichés.
- **Consequences:** Requires custom font bundling via `expo-font` and native Skia compilation (already covered by Development Builds).

### ADR-0026: Receipt images stored locally encrypted in V1 (cloud storage deferred)
- **Status:** Accepted
- **Decision:** Resize/strip EXIF from captured receipt photos, encrypt them at rest with AES-256-GCM inside the user's sandboxed directory, and sync **only receipt metadata + OCR text + SHA-256 hash** via Postgres (`storage_path = NULL` in V1). Defer cloud binary upload to Supabase Storage until post-V1.
- **Rationale:** Protects Supabase Free's 1 GB Storage and 5 GB/month egress limits and keeps sensitive receipt imagery on-device by default.
- **Consequences:** A second device sees the receipt's OCR text, parsed fields, and "Stored on original device" badge rather than the image file; encrypted `.pfosbackup` offers an optional "include receipt images" toggle.

---

## 5. Summary of revisions from Stage 1 proposal

| Area | Stage 1 proposal | Final Stage 2 ADR | Why changed |
|---|---|---|---|
| Email/OTP auth | Secondary login via free SMTP | **Removed from V1** (ADR-0007) | Do not assume custom SMTP is free; zero billing policy |
| Ledger scoping | `user_id` on all tables | **`ledger_id` + `ledger_members`** (ADR-0012) | Keep future shared/household budgets feasible without data re-keying |
| FX fetching | Server Edge Function (`pg_cron` + `pg_net`) | **Client-side cached FX** (ADR-0009) | Works in local-only mode and survives 7-day Supabase pauses |
| Sign-out data | Offer "keep or wipe" on sign-out | **Never wipe on sign-out** (ADR-0021) | Explicit Decision 7; wiping is a separate flow with mandatory export offer |
| Receipt storage | Opt-in cloud upload in V1 | **Local-only encrypted in V1** (ADR-0026) | Protects 1 GB/5 GB free limits; `storage_path` reserved for V2 |
| Multi-edit offline sync | Flat `base_version` only | **`parent_mutation_id` chaining** (sync-protocol §8.2) | Prevents false self-conflicts on sequential offline transaction edits |
