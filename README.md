# Local Ledger

Local-first, privacy-first personal finance mobile app built with React Native, Expo, TypeScript, encrypted SQLCipher SQLite, Supabase Free, and Cloudflare R2 at **$0** infrastructure cost.

## Architecture

- **Pure Financial Core (`src/core/`, `src/domain/`):** Exact `bigint` minor-unit money arithmetic, banker's rounding, FX rate snapshots, largest-remainder allocation, Hybrid Logical Clock (`HLC`), RFC UUIDv5/UUIDv7, split-tender payments, and credit-card liability tracking with zero floating-point math.
- **Encrypted Local Persistence (`src/data/`):** Per-user isolated SQLCipher (`4.17.0`) SQLite databases (`pfos_local.db` offline, `pfos_<hash>.db` per authenticated user) with keys stored in Expo SecureStore, versioned migrations, immutable transaction revisions, `.pfosbackup` AES-256-GCM export/restore, and an atomic local mutation outbox.
- **Cloud Sync & Receipt Storage (`src/sync/`, `supabase/`):** Idempotent bidirectional outbox sync via Supabase `api` RPCs (`register_device_v1`, `claim_ledger_v1`, `sync_push_v1`, `sync_pull_v1`), forced Row Level Security (`pfos.*`), and short-lived user-scoped Cloudflare R2 presigned URLs via Edge Functions (`receipt-presign`, `delete-account`).
- **On-Device Intelligence & Native Integrations (`src/services/`, `plugins/`):** On-device Google ML Kit receipt OCR, Android Home-Screen Balance Widget (`withAndroidBalanceWidget`), Android Auto Backup exclusion (`withAndroidBackupExclusion`), and persistent release signing (`withAndroidReleaseSigning`).
- **UI & Navigation (`app/`, `src/features/`, `src/ui/`):** Expo Router screens with selectable light, dark, and system themes, Mona Sans typography, a shared Lucide icon family, privacy masking, and `KeyboardAwareScrollView`.

See [`docs/ROADMAP.md`](docs/ROADMAP.md) and [`docs/specs/`](docs/specs/) for full specifications and ADRs.

## Reserved money, alerts, and assistant

- Open **Reserved money** on the overview to set aside an amount in an account. Recorded expenses and transfers cannot reduce the balance below its reservations. Release a reservation to use those funds. This does not lock money at your bank. Reservations are device-local and included in encrypted backups.
- The overview bell shows budget, goal, reservation, balance, and credit-card alerts. Enable device reminders in Alerts for local notifications. New alerts are notified while the app is open, with daily and scheduled reminders delivered by the device.
- Sign in and open **Home → Money assistant**. Enable it once to share the ledger summary and recent chat with Groq. The last 20 messages are stored on the device per ledger, with the latest 12 sent for context. Clear chat history in the assistant. Proposed expenses, budgets, goals, and reservations require confirmation.
- The project owner adds a rotated `GROQ_API_KEY` under Supabase **Edge Functions → Secrets**. Never put it in the mobile app or commit it. The `finance-assistant` function uses this server-side key and limits usage to 20 requests per user per UTC day and 500 per project per day. Stay on Groq Free for no paid usage plan.
- The assistant routes routine requests to GPT-OSS 20B and complex planning requests to GPT-OSS 120B. It tries the other model once if the first is rate-limited or temporarily unavailable before streaming starts. Shared Groq limits can still block both. Requests use the standard on-demand tier and never upgrade the account automatically. Each request can make up to two Groq calls.
- The microphone uses the device speech service, which may require internet access. Read-aloud uses the device speech engine. Voice availability depends on language support and device settings.

## Latest Android Release

**Local Ledger 2.0.2** is available from the [v2.0.2 GitHub release](https://github.com/Abdullah7498/personal-finance-os-releases/releases/tag/v2.0.2). The app was previously named Personal Finance OS; the Android application ID remains unchanged so existing installs can update.

- Landing page: https://landing-liart-six-33.vercel.app/

- Android version code: `4`
- APK: [Local-Ledger-v2.0.2.apk](https://github.com/Abdullah7498/personal-finance-os-releases/releases/download/v2.0.2/Local-Ledger-v2.0.2.apk)
- SHA-256: `6fb226808c30cecfc42ba2adf5a088273d9f000b4f5cb091a8c499af591c3b42`
- Signing certificate SHA-256: `a148d0432e332b5dc258066eaf9e07ea8e4188629ac6e57aa785063552bba3c5`

## Repository Structure

```text
app/                 Expo Router routes
src/core/            Pure bigint money, FX, HLC, UUIDs, time helpers
src/domain/          Pure transaction, planning, analytics, receipt domain rules
src/data/            SQLCipher driver, migrations, repositories, runtime, backup bridge
src/sync/            Outbox push/pull engine, ledger claim, R2 receipt sync
src/services/        Auth, backup crypto, OCR, security adapters, widget bridge
src/features/        Feature screens and FinanceProvider state
src/ui/              Design tokens and UI primitives
plugins/             Expo config plugins (SQLCipher, backup exclusion, OCR, widget, signing)
supabase/            PostgreSQL migrations (000001-000006), pgTAP RLS tests, Edge Functions
landing/             Static Local Ledger product and download page (Vercel)
tests/               Unit, property-based (fast-check), and SQLite integration tests
```

## Local Development Setup

### Prerequisites

- Node.js 22+ & npm
- OpenJDK 17 (for Android Gradle builds)
- Android SDK & `adb` (physical device or emulator)

### Environment & Run

1. Copy `.env.example` to `.env` and populate only client-safe `EXPO_PUBLIC_*` values (`EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `EXPO_PUBLIC_SUPABASE_ANON_KEY`). Never place service-role or R2 secrets in `.env`.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Build and install the Android development client:
   ```bash
   npm run android
   ```
4. Start Metro for the development client:
   ```bash
   npm start
   ```

### Quality Checks & Tests

```bash
npm run typecheck
npm run lint
npm run format:check
node scripts/check-zero-cost.js
npm test
```

## Supabase Migrations & Edge Functions

Target your Supabase Free project (`personal-finance-os-dev`):

```bash
npx supabase link --project-ref <project-ref>
npx supabase db push
```

Set Edge Function secrets (never committed or bundled into the mobile app):

```bash
npx supabase secrets set \
  R2_ACCOUNT_ID=<account-id> \
  R2_ACCESS_KEY_ID=<access-key-id> \
  R2_SECRET_ACCESS_KEY=<secret-access-key> \
  R2_BUCKET_NAME=pfos-receipts
```

Deploy Edge Functions:

```bash
npx supabase functions deploy delete-account --no-verify-jwt
npx supabase functions deploy receipt-presign --no-verify-jwt
```

Both functions enforce ES256 JWKS JWT verification internally via `createJwksJwtVerifier`.

## Release APK Build & Signing

Release signing is wired through [`plugins/withAndroidReleaseSigning.js`](plugins/withAndroidReleaseSigning.js) and reads credentials from `~/.gradle/gradle.properties` (or environment variables) so no keystore or password is ever committed.

1. Generate a persistent RSA-2048 keystore outside the repository (once):
   ```bash
   keytool -genkeypair -v -storetype PKCS12 \
     -keystore ~/.android/pfos-release.keystore \
     -alias pfos-release -keyalg RSA -keysize 2048 -validity 10000
   ```
2. Add the signing properties to `~/.gradle/gradle.properties` (`chmod 600`):
   ```properties
   PFOS_RELEASE_STORE_FILE=/home/<user>/.android/pfos-release.keystore
   PFOS_RELEASE_STORE_PASSWORD=<store-password>
   PFOS_RELEASE_KEY_ALIAS=pfos-release
   PFOS_RELEASE_KEY_PASSWORD=<key-password>
   ```
3. Regenerate native Android config if needed and build the release APK:
   ```bash
   npm run prebuild:android
   cd android && ./gradlew assembleRelease --max-workers=2
   ```
4. Verify the signature and checksum:
   ```bash
   apksigner verify --print-certs android/app/build/outputs/apk/release/app-release.apk
   sha256sum android/app/build/outputs/apk/release/app-release.apk
   ```
5. Publish each version to the separate releases-only repository [`Abdullah7498/personal-finance-os-releases`](https://github.com/Abdullah7498/personal-finance-os-releases), with a matching tag and versioned APK filename. Version 2.0.2 is at [v2.0.2](https://github.com/Abdullah7498/personal-finance-os-releases/releases/tag/v2.0.2).
