# Personal Finance OS

Local-first, privacy-first personal finance mobile app built with React Native, Expo, TypeScript, encrypted SQLCipher SQLite, Supabase Free, and Cloudflare R2 at **$0** infrastructure cost.

## Architecture

- **Pure Financial Core (`src/core/`, `src/domain/`):** Exact `bigint` minor-unit money arithmetic, banker's rounding, FX rate snapshots, largest-remainder allocation, Hybrid Logical Clock (`HLC`), RFC UUIDv5/UUIDv7, split-tender payments, and credit-card liability tracking with zero floating-point math.
- **Encrypted Local Persistence (`src/data/`):** Per-user isolated SQLCipher (`4.17.0`) SQLite databases (`pfos_local.db` offline, `pfos_<hash>.db` per authenticated user) with keys stored in Expo SecureStore, versioned migrations, immutable transaction revisions, `.pfosbackup` AES-256-GCM export/restore, and an atomic local mutation outbox.
- **Cloud Sync & Receipt Storage (`src/sync/`, `supabase/`):** Idempotent bidirectional outbox sync via Supabase `api` RPCs (`register_device_v1`, `claim_ledger_v1`, `sync_push_v1`, `sync_pull_v1`), forced Row Level Security (`pfos.*`), and short-lived user-scoped Cloudflare R2 presigned URLs via Edge Functions (`receipt-presign`, `delete-account`).
- **On-Device Intelligence & Native Integrations (`src/services/`, `plugins/`):** On-device Google ML Kit receipt OCR, Android Home-Screen Balance Widget (`withAndroidBalanceWidget`), Android Auto Backup exclusion (`withAndroidBackupExclusion`), and persistent release signing (`withAndroidReleaseSigning`).
- **UI & Navigation (`app/`, `src/features/`, `src/ui/`):** Expo Router screens with an `#000000` AMOLED dark design system, Mona Sans typography, privacy masking, and `KeyboardAwareScrollView`.

See [`docs/ROADMAP.md`](docs/ROADMAP.md) and [`docs/specs/`](docs/specs/) for full specifications and ADRs.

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
5. Public APK binaries are published to the separate releases-only repository [`Abdullah7498/personal-finance-os-releases`](https://github.com/Abdullah7498/personal-finance-os-releases) via `gh release create`.
