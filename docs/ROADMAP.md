# Personal Finance OS — Implementation Roadmap

| | |
|---|---|
| **Status** | Finalized (Stage 2) — Ready for M1 approval |
| **Target** | V1 Android Release (signed APK via GitHub Releases, $0) · Cross-platform & iOS-ready codebase |
| **Related** | [specs/architecture-decisions.md](specs/architecture-decisions.md) · [specs/data-model.md](specs/data-model.md) · [specs/sync-protocol.md](specs/sync-protocol.md) · [specs/authentication-and-account-lifecycle.md](specs/authentication-and-account-lifecycle.md) · [specs/security-model.md](specs/security-model.md) · [specs/design-tokens.md](specs/design-tokens.md) |

---

## Release philosophy

1. **Correctness before UI.** Money arithmetic, local SQLite atomic writes, RLS isolation, and multi-device sync simulation are built and property-tested **before** building feature screens.
2. **Every milestone has an executable gate.** No milestone closes without automated tests (and, from M5 onward, on-emulator Android verification via `android-cli`).
3. **Zero-cost invariant enforced at every milestone.** No paid packages, no billing activation, no payment cards, no live cloud DB touched until M4 approval.

---

## Milestone plan

### M0 — Architecture & Specifications *(Finalized — Awaiting approval to start M1)*
- [x] Environment, toolchain, skills, and cost/license inspection
- [x] Final database model ([data-model.md](specs/data-model.md)) — reconciled with sync, security, and deletion specs
- [x] Synchronisation protocol v1 ([sync-protocol.md](specs/sync-protocol.md))
- [x] Architecture Decision Records & $0 policy ([architecture-decisions.md](specs/architecture-decisions.md))
- [x] $0 Auth & account lifecycle spec ([authentication-and-account-lifecycle.md](specs/authentication-and-account-lifecycle.md))
- [x] Security model & threat model ([security-model.md](specs/security-model.md))
- [x] AMOLED dark design tokens ([design-tokens.md](specs/design-tokens.md))
- [x] Implementation roadmap (this document)
- [x] All V1 architectural decisions locked (Local-only + Google OAuth PKCE via `pfos://auth/callback`, no GitHub OAuth, local scrubbed logs only / no Sentry, conditional `aal2` on account deletion)
- **Exit gate:** User authorizes start of Milestone M1.

---

### M1 — Project Scaffold, Toolchain & Design System Foundation
- Initialise Git repo, Expo TypeScript (strict) project with Expo Router and CNG (`app.config.ts`).
- Install OpenJDK 17 (free, OpenJDK) for Android Gradle compatibility; create Android AVD via `android emulator create`.
- Configure ESLint architectural boundaries (`eslint-plugin-boundaries`) + money float-ban lint rules (`no-restricted-syntax`).
- Configure custom Expo config plugin excluding SQLCipher DB and keys from Android Auto Backup (ADR-0017 / R19), and implement the local PII-scrubbing logger (no Sentry or third-party crash reporting).
- Bundle **Mona Sans** static fonts (SIL OFL 1.1) and implement `src/ui/tokens/` + core primitives (`Text`, `Surface`, `MoneyText`, `Button`, `ListRow`, `AmountKeypad`, `Sheet`).
- Set up Jest (`jest-expo`), React Native Testing Library, `fast-check`, and GitHub Actions CI (typecheck, lint, unit tests, license/audit check).
- **Exit gate:** Clean local Android Development Build boots on emulator (`npx expo run:android`), displays the design-system showcase screen, and passes CI.

---

### M2 — Pure Financial Core & Domain Logic (`src/core`, `src/domain`)
- `src/core/money`: `bigint` minor-unit `Money`, exact digit-string parser, banker's rounding (half-even), largest-remainder split allocator, deterministic formatter (international & South-Asian grouping).
- `src/core/currency`: ISO-4217 catalogue, exact decimal-string `FxRate`, cross-currency conversion.
- `src/core/hlc`: Hybrid Logical Clock tick/receive/serialization.
- `src/core/ids`: UUIDv7 + deterministic UUIDv5 catalogue (`PFOS_NS = 5efe0234-a7a8-454c-80d7-96a835404b35`).
- `src/core/time`: UTC instants + local dates, salary-cycle period boundaries, recurrence expansion (`clamp_to_last` / `skip`).
- `src/domain/*`: Transaction aggregate invariants (income, expense, refund, transfer, adjustment, opening balance), balance derivation, budget period rollover, goal progress, semantic duplicate detector, local categorization engine (rules → merchant memory → Naive Bayes), receipt text heuristic parser.
- **Exit gate:** 100% unit + `fast-check` property-test coverage on money math, FX conversion, HLC monotonicity, and aggregate invariants (zero RN/Expo imports verified by boundary lint).

---

### M3 — Local Encrypted Database, Repositories & Outbox (`src/data`)
- Configure `expo-sqlite` with `useSQLCipher: true`, per-identity encrypted DB bootstrap (`pfos_local.db`, `pfos_<slug(U)>.db`), and Hardware Keystore key generation (`expo-secure-store`).
- Define Drizzle ORM schema (`STRICT` tables + `CHECK` constraints) and bundled migrations matching [data-model.md](specs/data-model.md).
- Implement atomic `BEGIN IMMEDIATE` repositories: entity rows + provisional `transaction_revisions` + `sync_outbox` (with `parent_mutation_id` chaining) + HLC tick + cache-stale markers.
- Implement reactive `useLiveQuery` read models, derived `account_balance_cache` and `daily_totals_cache` recomputation, and startup crash recovery (`in_flight → pending`).
- Implement `LargeSecureStore` and encrypted local receipt storage + EXIF stripping (`@noble/ciphers`, `expo-image-manipulator`).
- **Exit gate:** Integration tests against real SQLite verify atomic rollback, crash recovery, per-user DB/key isolation, and zero unencrypted PII on disk.

---

### M4 — Supabase Backend, Forced RLS, Sync RPCs & Account Deletion (`supabase/`)
- Set up local Supabase stack via Podman (free) — no live cloud project touched until local tests pass.
- Author SQL migrations for private `pfos` schema, exposed `api` schema, `pfos_sync` role (no `BYPASSRLS`), forced RLS policies, immutability triggers, and advisory-lock version triggers.
- Implement the five versioned RPCs: `api.get_config_v1`, `api.register_device_v1`, `api.claim_ledger_v1`, `api.sync_push_v1` (with `parent_mutation_id` chaining, `MERGE`, conflict creation, `reporting_amount_minor` recomputation), `api.sync_pull_v1`.
- Implement `supabase/functions/delete-account` Edge Function (fresh interactive OAuth `amr ≤ 5 min`; conditional `aal2` + fresh `totp` `amr` **only** when a verified MFA factor is enrolled, never blocking non-MFA users; explicit sole-owner/shared-ledger Postgres transaction + `auth.admin.deleteUser`).
- **Exit gate:** pgTAP & Edge Function suite passes 100% (cross-tenant isolation, no direct `pfos` access, immutable revisions, concurrent cursor safety, `delete-account` shared-ledger safety, non-MFA `aal1` deletion success + MFA `aal2` enforcement, Supabase Security Advisor clean). Provision Supabase Free project + Google Cloud OAuth ($0, Production mode, non-sensitive scopes) with user approval.

---

### M5 — Sync Engine, Auth Lifecycle & Bootstrap (`src/sync`, `src/services/auth`)
- Implement single-flight sync scheduler, dependency-aware batch pusher (≤ 100 mutations / 512 KiB), per-entry backoff, crash-safe `sync_inbox` pull/apply, and HLC synchronization.
- Implement Google OAuth PKCE flow (`expo-web-browser` + `expo-auth-session` via `pfos://auth/callback`, no GitHub OAuth), optional TOTP MFA enrollment/step-up, sign-out without data deletion, remote device revocation (`PF110`), and explicit local wipe (with mandatory export prompt).
- Implement Account Claim (`claim_ledger_v1` preserving `local_ledger_id`) and the 3-choice Bootstrap Dialog (Merge via atomic 8-step topological Ledger Identity Migration / Replace with export offer / Cancel).
- **Exit gate:** `fast-check` multi-device simulation (2–4 devices, partitions, duplicates, clock skew, offline multi-edits, crashes) converges with zero lost financial edits; server-parity harness matches TS merge model against local Postgres; Ledger Identity Migration test asserts zero stale IDs across all columns and JSON payloads.

---

### M6 — Core Financial Product (MVP Usability)
- Onboarding (Local-only vs Sign in with Google, currency/PKR setup, App Lock opt-in).
- **Dashboard (`index.tsx`):** Hero balance, quick actions, accounts strip, monthly cash flow chart (Skia), recent activity, privacy toggle, sync status indicator.
- **Activity & Entry:** Fast one-handed custom numeric keypad (`Expense`, `Income`, `Transfer`, `Refund`, splits), transaction detail, revision history viewer, void/restore.
- **Accounts & Categories:** Multi-currency accounts/wallets, opening balance, reconciliation adjustments, 2-level categories with default Pakistani seed set, merchants & tags.
- **Review Inbox:** Sync conflict resolver (`Keep server` / `Keep mine` / `Edit`), rejected-draft fixer, semantic duplicate reviewer.
- **Exit gate:** Complete offline & online end-to-end flows verified on Android emulator via `android-cli` + Maestro CLI E2E suite.

---

### M7 — Planning, Intelligence, Multi-Currency & Analytics
- **Multi-Currency FX:** On-device rate fetcher (`open.er-api.com` + `fawazahmed0/currency-api` fallback + manual entry), immutable snapshots, valuation displays.
- **Budgets:** Monthly/weekly/yearly budgets, rollover modes, period overrides (never rewriting past periods), threshold alerts.
- **Savings Goals:** Contribution-tracked and linked-account goals, milestone tracking.
- **Recurring Payments:** Schedule builder, deterministic occurrence materialization (`auto_post` / `remind`), skip/post actions.
- **Smart Categorization:** Rules editor + merchant memory + on-device Naive Bayes training loop.
- **Receipt Scanning:** Modular `OcrEngine` with Android Google ML Kit v2 + Document Scanner, local heuristic parser, mandatory user-confirmed draft flow, encrypted local receipt viewer.
- **Analytics & Reports:** Skia interactive scrubbed charts (net worth trend, cash flow, category donut, account breakdown, merchant top spend).
- **Exit gate:** All features work 100% offline, verified with visual screenshot review on Android emulator and zero float-precision regressions.

---

### M8 — Platform Polish, Notifications, Widgets, Backup & V1 APK Release
- **Local Notifications (`expo-notifications`):** Rolling-window bill reminders, budget alerts, low-balance alerts, weekly summary (privacy-aware, cancelled on sign-out).
- **Android Home-Screen Widgets:** 2×2 Compact and 4×2 Summary via snapshot bridge (`expo-widgets` or `react-native-android-widget`), privacy-aware and cleared on sign-out.
- **Export & Encrypted Backup:** CSV export, JSON export, passphrase-encrypted `.pfosbackup` (Argon2id/scrypt + AES-256-GCM) export/restore, rotating local backups.
- **Security Hardening:** App Lock (biometrics/PIN), `FLAG_SECURE`, Devices management screen (remote revocation), `delete-account` flow end-to-end test, full dependency/license audit.
- **Release Engineering:** Signed release APK build, GitHub Releases publishing workflow + optional in-app GitHub Releases update check.
- **Exit gate:** Full Maestro E2E + security checklist + backup/restore drill + signed APK installed and verified on physical Android device.

---

## Post-V1 Backlog (Architected, Deferred)

| Milestone | Scope | Prerequisite |
|---|---|---|
| **V1.1 — iOS Enablement** | Build & test iOS targets, Apple Vision `OcrEngine` adapter, WidgetKit target, Sign in with Apple (Guideline 4.8) | macOS host or EAS Free iOS builds + Apple Developer Program ($99/yr) if distributing beyond 7-day sideload or using App Groups |
| **V1.2 — Shared / Household Ledgers** | Relax `ledgers.kind` / `ledger_members.role` CHECKs, add `ledger_invites` + invite RPCs, ledger switcher UI | Zero data re-keying required (ADR-0012) |
| **V1.3 — Enhanced Sync, Hardening & Portability** | Verified Android App Links (`.well-known/assetlinks.json`), Supabase Realtime broadcast "poke" hints, CSV/bank statement importer (using `external_id` fingerprinting), Urdu/RTL localization | V1 stable |
| **V2.0 — Optional Cloud Receipt Sync** | Supabase Storage private `receipts` bucket with per-ledger quota + client-side encryption before upload | Monitor 1 GB Storage / 5 GB Egress free limits (ADR-0026) |
