/**
 * Independent ES256 JWKS JWT verification, deletion policy evaluation, and
 * testable HTTP request handler for the `delete-account` Edge Function
 * (docs/specs/authentication-and-account-lifecycle.md §6.3, security-model.md §5.3, ADR-0020).
 *
 * Uses only Web Standard APIs (`crypto.subtle`, `fetch`, `TextDecoder`, `Response`)
 * so it runs identically in Deno Edge Runtime and Node/Jest tests with zero extra
 * external dependencies.
 */

export const REAUTH_MAX_AGE_SECONDS = 300; // 5 minutes
export const MAX_CLOCK_SKEW_SECONDS = 60;
export const DEFAULT_JWKS_CACHE_TTL_MS = 300_000; // 5 minutes
export const DEFAULT_JWKS_REFRESH_COOLDOWN_MS = 30_000; // 30 seconds
export const DEFAULT_JWKS_FETCH_TIMEOUT_MS = 5_000; // 5 seconds
const MAX_JWT_LENGTH = 16_384;
const ES256_RAW_SIG_BYTES = 64;
const BASE64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface JwtAmrEntry {
  readonly method: string;
  readonly timestamp: number;
}

export interface VerifiedJwtClaims {
  readonly sub: string;
  readonly iss: string;
  readonly aud: string | readonly string[];
  readonly role: string;
  readonly exp: number;
  readonly nbf?: number;
  readonly iat?: number;
  readonly auth_time?: number;
  readonly aal?: string;
  readonly amr?: readonly JwtAmrEntry[];
  readonly session_id?: string;
}

export interface UserMfaFactor {
  readonly id: string;
  readonly factor_type: string;
  readonly status: string;
}

export type JwtVerificationResult =
  | { readonly ok: true; readonly claims: VerifiedJwtClaims }
  | {
      readonly ok: false;
      readonly status: 401 | 503;
      readonly code: 'PF205_UNAUTHORIZED' | 'PF299_JWKS_UNAVAILABLE';
      readonly message: string;
    };

export type DeletionPolicyVerdict =
  | { readonly ok: true; readonly requiredAal: 'aal1' | 'aal2' }
  | {
      readonly ok: false;
      readonly status: 400 | 401 | 403;
      readonly code:
        | 'PF200_CONFIRMATION_MISMATCH'
        | 'PF205_UNAUTHORIZED'
        | 'PF300_REAUTH_REQUIRED'
        | 'PF302_MFA_REQUIRED';
      readonly message: string;
    };

export interface EcP256PublicJwk {
  readonly kty: 'EC';
  readonly crv: 'P-256';
  readonly x: string;
  readonly y: string;
  readonly kid?: string;
  readonly use?: string;
  readonly alg?: string;
}

export interface JwksVerifierOptions {
  readonly supabaseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly subtle?: SubtleCrypto;
  readonly cacheTtlMs?: number;
  readonly refreshCooldownMs?: number;
  readonly fetchTimeoutMs?: number;
  readonly nowMs?: () => number;
}

export interface JwtVerifier {
  verify(token: string, nowUnixSeconds?: number): Promise<JwtVerificationResult>;
}

export interface DeleteAccountAdminClient {
  getUser(token: string): Promise<{
    readonly data: {
      readonly user: { readonly id: string; readonly email?: string | null } | null;
    };
    readonly error: { readonly message: string } | null;
  }>;
  getUserById(userId: string): Promise<{
    readonly data: {
      readonly user: {
        readonly id: string;
        readonly factors?: readonly UserMfaFactor[] | null;
      } | null;
    };
    readonly error: { readonly message: string } | null;
  }>;
  executeAccountDeletionRpc(targetUserId: string): Promise<{
    readonly data: unknown;
    readonly error: { readonly code?: string; readonly message: string } | null;
  }>;
  deleteUser(
    userId: string,
    shouldSoftDelete: boolean,
  ): Promise<{
    readonly error: { readonly message: string } | null;
  }>;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Encoder = new TextEncoder();

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function decodeBase64UrlToBytes(segment: string): Uint8Array | null {
  if (segment.length === 0 || !BASE64URL_SEGMENT_RE.test(segment)) {
    return null;
  }
  const mod = segment.length % 4;
  if (mod === 1) {
    return null;
  }
  const base64 =
    segment.replace(/-/g, '+').replace(/_/g, '/') + (mod === 0 ? '' : '='.repeat(4 - mod));
  try {
    if (typeof atob === 'function') {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    }
    const buf = Buffer.from(base64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch {
    return null;
  }
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  const bytes = decodeBase64UrlToBytes(segment);
  if (!bytes) {
    return null;
  }
  try {
    const text = utf8Decoder.decode(bytes);
    const parsed: unknown = JSON.parse(text);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeSupabaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('SUPABASE_URL must use https://');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function parsePublicEcP256Jwk(raw: unknown): EcP256PublicJwk | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  // Never accept private key material in a public JWKS document.
  if (hasOwn(raw, 'd')) {
    return null;
  }
  if (raw.kty !== 'EC' || raw.crv !== 'P-256') {
    return null;
  }
  if (hasOwn(raw, 'use') && raw.use !== undefined && raw.use !== 'sig') {
    return null;
  }
  if (hasOwn(raw, 'alg') && raw.alg !== undefined && raw.alg !== 'ES256') {
    return null;
  }
  if (hasOwn(raw, 'key_ops') && raw.key_ops !== undefined) {
    if (!Array.isArray(raw.key_ops) || !raw.key_ops.includes('verify')) {
      return null;
    }
  }
  if (typeof raw.x !== 'string' || raw.x.length === 0 || !BASE64URL_SEGMENT_RE.test(raw.x)) {
    return null;
  }
  if (typeof raw.y !== 'string' || raw.y.length === 0 || !BASE64URL_SEGMENT_RE.test(raw.y)) {
    return null;
  }
  if (hasOwn(raw, 'kid') && raw.kid !== undefined) {
    if (typeof raw.kid !== 'string' || raw.kid.length === 0 || raw.kid.length > 128) {
      return null;
    }
  }
  return {
    kty: 'EC',
    crv: 'P-256',
    x: raw.x,
    y: raw.y,
    kid: typeof raw.kid === 'string' ? raw.kid : undefined,
    use: typeof raw.use === 'string' ? raw.use : undefined,
    alg: typeof raw.alg === 'string' ? raw.alg : undefined,
  };
}

interface ParsedJwtHeader {
  readonly alg: 'ES256';
  readonly kid?: string;
}

function parseAndValidateHeader(headerB64: string): ParsedJwtHeader | null {
  const header = decodeBase64UrlJson(headerB64);
  if (!header) {
    return null;
  }
  // Pin strictly to ES256; reject HS256, RS256, none, etc.
  if (header.alg !== 'ES256') {
    return null;
  }
  // Reject header key-injection and unsupported critical extensions (RFC 7515).
  for (const forbidden of ['crit', 'jwk', 'jku', 'x5u', 'x5c']) {
    if (hasOwn(header, forbidden)) {
      return null;
    }
  }
  if (hasOwn(header, 'typ') && header.typ !== undefined) {
    if (typeof header.typ !== 'string') {
      return null;
    }
    const lowerTyp = header.typ.toLowerCase();
    if (lowerTyp !== 'jwt' && lowerTyp !== 'at+jwt') {
      return null;
    }
  }
  let kid: string | undefined;
  if (hasOwn(header, 'kid') && header.kid !== undefined) {
    if (typeof header.kid !== 'string' || header.kid.length === 0 || header.kid.length > 128) {
      return null;
    }
    kid = header.kid;
  }
  return { alg: 'ES256', kid };
}

function audienceMatches(aud: unknown, expected: string): aud is string | readonly string[] {
  if (typeof aud === 'string') {
    return aud === expected;
  }
  if (Array.isArray(aud)) {
    return aud.every((entry) => typeof entry === 'string') && aud.includes(expected);
  }
  return false;
}

function parseAndValidateClaims(
  payload: Record<string, unknown>,
  expectedIssuer: string,
  nowUnixSeconds: number,
): VerifiedJwtClaims | null {
  const sub = hasOwn(payload, 'sub') ? payload.sub : undefined;
  if (typeof sub !== 'string' || !UUID_RE.test(sub)) {
    return null;
  }

  const iss = hasOwn(payload, 'iss') ? payload.iss : undefined;
  if (typeof iss !== 'string' || iss !== expectedIssuer) {
    return null;
  }

  const aud = hasOwn(payload, 'aud') ? payload.aud : undefined;
  if (!audienceMatches(aud, 'authenticated')) {
    return null;
  }

  const role = hasOwn(payload, 'role') ? payload.role : undefined;
  if (role !== 'authenticated') {
    return null;
  }

  // exp is mandatory and strictly enforced (fail closed on expired or missing exp).
  const exp = hasOwn(payload, 'exp') ? payload.exp : undefined;
  if (!isFiniteNumber(exp) || nowUnixSeconds >= exp) {
    return null;
  }

  // nbf, if present, must be numeric and already active.
  let nbf: number | undefined;
  if (hasOwn(payload, 'nbf') && payload.nbf !== undefined) {
    if (!isFiniteNumber(payload.nbf) || nowUnixSeconds < payload.nbf) {
      return null;
    }
    nbf = payload.nbf;
  }

  // iat, if present, must be numeric and not implausibly far in the future.
  let iat: number | undefined;
  if (hasOwn(payload, 'iat') && payload.iat !== undefined) {
    if (!isFiniteNumber(payload.iat) || payload.iat > nowUnixSeconds + MAX_CLOCK_SKEW_SECONDS) {
      return null;
    }
    iat = payload.iat;
  }

  // auth_time, if present, must be numeric (freshness enforced in evaluateAccountDeletionPolicy).
  let authTime: number | undefined;
  if (hasOwn(payload, 'auth_time') && payload.auth_time !== undefined) {
    if (!isFiniteNumber(payload.auth_time)) {
      return null;
    }
    authTime = payload.auth_time;
  }

  // Parse timestamped amr entries strictly.
  let amr: JwtAmrEntry[] | undefined;
  if (hasOwn(payload, 'amr') && payload.amr !== undefined) {
    if (!Array.isArray(payload.amr)) {
      return null;
    }
    amr = [];
    for (const item of payload.amr) {
      if (
        isPlainRecord(item) &&
        typeof item.method === 'string' &&
        item.method.length > 0 &&
        isFiniteNumber(item.timestamp)
      ) {
        amr.push({ method: item.method, timestamp: item.timestamp });
      }
    }
  }

  const aal = hasOwn(payload, 'aal') && typeof payload.aal === 'string' ? payload.aal : undefined;
  const sessionId =
    hasOwn(payload, 'session_id') && typeof payload.session_id === 'string'
      ? payload.session_id
      : undefined;

  return {
    sub,
    iss,
    aud,
    role,
    exp,
    nbf,
    iat,
    auth_time: authTime,
    aal,
    amr,
    session_id: sessionId,
  };
}

interface CachedJwksKey {
  readonly jwk: EcP256PublicJwk;
  readonly cryptoKey: CryptoKey;
}

/**
 * Creates a fail-closed ES256 JWT verifier backed by Supabase's public JWKS endpoint
 * (`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`).
 */
export function createJwksJwtVerifier(options: JwksVerifierOptions): JwtVerifier {
  const normalizedUrl = normalizeSupabaseUrl(options.supabaseUrl);
  const jwksUrl = `${normalizedUrl}/auth/v1/.well-known/jwks.json`;
  const expectedIssuer = `${normalizedUrl}/auth/v1`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const subtle = options.subtle ?? globalThis.crypto?.subtle;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_JWKS_CACHE_TTL_MS;
  const refreshCooldownMs = options.refreshCooldownMs ?? DEFAULT_JWKS_REFRESH_COOLDOWN_MS;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_JWKS_FETCH_TIMEOUT_MS;
  const nowMs = options.nowMs ?? (() => Date.now());

  if (!subtle) {
    throw new Error('Web Crypto SubtleCrypto is unavailable in this runtime.');
  }

  let cachedKeys: readonly CachedJwksKey[] | null = null;
  let cacheExpiresAtMs = 0;
  let lastFetchAtMs = 0;

  async function fetchJwksKeys(): Promise<readonly CachedJwksKey[] | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
    try {
      const response = await fetchImpl(jwksUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      const doc: unknown = await response.json();
      if (!isPlainRecord(doc) || !Array.isArray(doc.keys)) {
        return null;
      }
      const imported: CachedJwksKey[] = [];
      for (const rawKey of doc.keys) {
        const jwk = parsePublicEcP256Jwk(rawKey);
        if (!jwk) {
          continue;
        }
        try {
          const cryptoKey = await subtle.importKey(
            'jwk',
            { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['verify'],
          );
          imported.push({ jwk, cryptoKey });
        } catch {
          // Ignore malformed individual key entry; fail closed if none remain.
        }
      }
      if (imported.length === 0) {
        return null;
      }
      const fetchedAt = nowMs();
      cachedKeys = imported;
      cacheExpiresAtMs = fetchedAt + cacheTtlMs;
      lastFetchAtMs = fetchedAt;
      return imported;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function selectKey(
    keys: readonly CachedJwksKey[],
    kid: string | undefined,
  ): CachedJwksKey | null {
    if (kid !== undefined) {
      const matches = keys.filter((entry) => entry.jwk.kid === kid);
      return matches.length === 1 ? (matches[0] ?? null) : null;
    }
    return keys.length === 1 ? (keys[0] ?? null) : null;
  }

  return {
    async verify(token: string, nowUnixSeconds?: number): Promise<JwtVerificationResult> {
      if (typeof token !== 'string' || token.length === 0 || token.length > MAX_JWT_LENGTH) {
        return {
          ok: false,
          status: 401,
          code: 'PF205_UNAUTHORIZED',
          message: 'Invalid access token format.',
        };
      }

      const parts = token.split('.');
      if (parts.length !== 3) {
        return {
          ok: false,
          status: 401,
          code: 'PF205_UNAUTHORIZED',
          message: 'Malformed JWT structure.',
        };
      }

      const headerB64 = parts[0] ?? '';
      const payloadB64 = parts[1] ?? '';
      const sigB64 = parts[2] ?? '';

      const header = parseAndValidateHeader(headerB64);
      if (!header) {
        return {
          ok: false,
          status: 401,
          code: 'PF205_UNAUTHORIZED',
          message: 'Unsupported or invalid JWT header.',
        };
      }

      const sigBytes = decodeBase64UrlToBytes(sigB64);
      if (!sigBytes || sigBytes.byteLength !== ES256_RAW_SIG_BYTES) {
        return {
          ok: false,
          status: 401,
          code: 'PF205_UNAUTHORIZED',
          message: 'Invalid ES256 signature encoding.',
        };
      }

      const currentMs = nowMs();
      let keys = cachedKeys && currentMs < cacheExpiresAtMs ? cachedKeys : null;
      if (!keys) {
        keys = await fetchJwksKeys();
        if (!keys) {
          return {
            ok: false,
            status: 503,
            code: 'PF299_JWKS_UNAVAILABLE',
            message: 'Unable to retrieve token verification keys.',
          };
        }
      }

      let selected = selectKey(keys, header.kid);
      // Bounded single refresh on kid miss to handle key rotation without JWKS DoS amplification.
      if (!selected && header.kid !== undefined && currentMs - lastFetchAtMs >= refreshCooldownMs) {
        const refreshed = await fetchJwksKeys();
        if (!refreshed) {
          return {
            ok: false,
            status: 503,
            code: 'PF299_JWKS_UNAVAILABLE',
            message: 'Unable to refresh token verification keys.',
          };
        }
        selected = selectKey(refreshed, header.kid);
      }

      if (!selected) {
        return {
          ok: false,
          status: 401,
          code: 'PF205_UNAUTHORIZED',
          message: 'No matching ES256 verification key found.',
        };
      }

      const signingInput = utf8Encoder.encode(`${headerB64}.${payloadB64}`);
      let signatureValid = false;
      try {
        signatureValid = await subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          selected.cryptoKey,
          sigBytes as unknown as BufferSource,
          signingInput as unknown as BufferSource,
        );
      } catch {
        signatureValid = false;
      }

      if (!signatureValid) {
        return {
          ok: false,
          status: 401,
          code: 'PF205_UNAUTHORIZED',
          message: 'JWT signature verification failed.',
        };
      }

      const payloadObj = decodeBase64UrlJson(payloadB64);
      if (!payloadObj) {
        return {
          ok: false,
          status: 401,
          code: 'PF205_UNAUTHORIZED',
          message: 'Malformed JWT payload.',
        };
      }

      const effectiveNowSec = nowUnixSeconds ?? Math.floor(nowMs() / 1000);
      const claims = parseAndValidateClaims(payloadObj, expectedIssuer, effectiveNowSec);
      if (!claims) {
        return {
          ok: false,
          status: 401,
          code: 'PF205_UNAUTHORIZED',
          message: 'JWT claims failed strict iss, aud, role, exp, nbf, or sub validation.',
        };
      }

      return { ok: true, claims };
    },
  };
}

function isFreshTimestamp(timestamp: number | undefined, nowSec: number): boolean {
  return (
    isFiniteNumber(timestamp) &&
    timestamp >= nowSec - REAUTH_MAX_AGE_SECONDS &&
    timestamp <= nowSec + MAX_CLOCK_SKEW_SECONDS
  );
}

function hasFreshAmrMethod(
  amr: readonly JwtAmrEntry[] | undefined,
  method: string,
  nowSec: number,
): boolean {
  if (!amr || amr.length === 0) {
    return false;
  }
  return amr.some(
    (entry) => entry.method.toLowerCase() === method && isFreshTimestamp(entry.timestamp, nowSec),
  );
}

/**
 * Evaluates confirmation email, mandatory recent `auth_time` (<= 5 min),
 * mandatory fresh interactive OAuth `amr` (<= 5 min), and conditional
 * `aal2` + fresh `totp` `amr` ONLY when >= 1 verified TOTP factor exists.
 * Fails closed on any missing, stale, or future-skewed freshness claim.
 */
export function evaluateAccountDeletionPolicy(params: {
  readonly userId: string;
  readonly userEmail: string | null | undefined;
  readonly confirmEmail: unknown;
  readonly jwtClaims: VerifiedJwtClaims | null;
  readonly mfaFactors: readonly UserMfaFactor[];
  readonly nowUnixSeconds: number;
}): DeletionPolicyVerdict {
  if (!params.jwtClaims || params.jwtClaims.sub !== params.userId) {
    return {
      ok: false,
      status: 401,
      code: 'PF205_UNAUTHORIZED',
      message: 'Valid authenticated session is required.',
    };
  }

  if (
    typeof params.confirmEmail !== 'string' ||
    !params.userEmail ||
    params.confirmEmail.trim().toLowerCase() !== params.userEmail.trim().toLowerCase()
  ) {
    return {
      ok: false,
      status: 400,
      code: 'PF200_CONFIRMATION_MISMATCH',
      message: 'Confirmation email does not match the authenticated account.',
    };
  }

  // Strictly require BOTH recent `auth_time` AND timestamp-validated interactive OAuth `amr`.
  // Never fall back to `user.last_sign_in_at` alone; fail closed if either is absent or stale.
  const hasFreshAuthTime = isFreshTimestamp(params.jwtClaims.auth_time, params.nowUnixSeconds);
  const hasFreshOAuth = hasFreshAmrMethod(params.jwtClaims.amr, 'oauth', params.nowUnixSeconds);
  if (!hasFreshAuthTime || !hasFreshOAuth) {
    return {
      ok: false,
      status: 403,
      code: 'PF300_REAUTH_REQUIRED',
      message:
        'Recent interactive Google re-authentication (fresh auth_time and oauth amr within 5 minutes) is required.',
    };
  }

  const verifiedTotpFactors = params.mfaFactors.filter(
    (f) => f.factor_type === 'totp' && f.status === 'verified',
  );

  if (verifiedTotpFactors.length === 0) {
    // Non-MFA user (or only unverified/abandoned enrollment): aal1 with fresh auth_time + oauth amr succeeds.
    return { ok: true, requiredAal: 'aal1' };
  }

  const hasFreshTotp = hasFreshAmrMethod(params.jwtClaims.amr, 'totp', params.nowUnixSeconds);
  if (params.jwtClaims.aal !== 'aal2' || !hasFreshTotp) {
    return {
      ok: false,
      status: 403,
      code: 'PF302_MFA_REQUIRED',
      message: 'Fresh TOTP MFA verification (aal2 and totp amr within 5 minutes) is required.',
    };
  }

  return { ok: true, requiredAal: 'aal2' };
}

export function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * Full request handler for `delete-account` with dependency injection so every
 * security invariant (ES256 JWKS verification, revoked-session check via getUser,
 * server-side MFA factor lookup, auth_time/amr/aal policy, and atomic deletion RPC)
 * is verified end-to-end in automated tests and in Deno runtime.
 */
export async function handleDeleteAccountRequest(
  req: Request,
  deps: {
    readonly jwtVerifier: JwtVerifier;
    readonly adminClient: DeleteAccountAdminClient;
    readonly nowUnixSeconds?: () => number;
  },
): Promise<Response> {
  if (req.method !== 'POST') {
    return jsonResponse(405, { code: 'PF140_METHOD_NOT_ALLOWED', message: 'Use POST.' });
  }

  const authHeader = req.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    return jsonResponse(401, {
      code: 'PF205_UNAUTHORIZED',
      message: 'Missing Bearer authorization header.',
    });
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return jsonResponse(401, {
      code: 'PF205_UNAUTHORIZED',
      message: 'Empty authorization token.',
    });
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await req.json();
    if (!isPlainRecord(parsed)) {
      return jsonResponse(400, { code: 'PF140_MALFORMED', message: 'Expected JSON object body.' });
    }
    body = parsed;
  } catch {
    return jsonResponse(400, { code: 'PF140_MALFORMED', message: 'Invalid JSON request body.' });
  }

  const nowSec = deps.nowUnixSeconds ? deps.nowUnixSeconds() : Math.floor(Date.now() / 1000);

  // 1. Independent ES256 JWKS cryptographic verification + strict iss/aud/role/exp/nbf/sub validation.
  const jwtResult = await deps.jwtVerifier.verify(token, nowSec);
  if (!jwtResult.ok) {
    return jsonResponse(jwtResult.status, {
      code: jwtResult.code,
      message: jwtResult.message,
    });
  }

  // 2. Live GoTrue session check to reject revoked/signed-out sessions before exp.
  const { data: userData, error: userErr } = await deps.adminClient.getUser(token);
  if (userErr || !userData.user || userData.user.id !== jwtResult.claims.sub) {
    return jsonResponse(401, {
      code: 'PF205_UNAUTHORIZED',
      message: 'Session is invalid, expired, or revoked.',
    });
  }

  const verifiedUserId = jwtResult.claims.sub;
  const verifiedUserEmail = userData.user.email;

  // 3. Authoritative server-side MFA factor lookup (never trust client assertions).
  const { data: adminUserData, error: adminErr } =
    await deps.adminClient.getUserById(verifiedUserId);
  if (adminErr || !adminUserData.user || adminUserData.user.id !== verifiedUserId) {
    return jsonResponse(500, {
      code: 'PF299_ADMIN_LOOKUP_FAILED',
      message: 'Failed to inspect account MFA factors.',
    });
  }

  const verdict = evaluateAccountDeletionPolicy({
    userId: verifiedUserId,
    userEmail: verifiedUserEmail,
    confirmEmail: body.confirm_email,
    jwtClaims: jwtResult.claims,
    mfaFactors: (adminUserData.user.factors ?? []).map((f) => ({
      id: f.id,
      factor_type: f.factor_type,
      status: f.status,
    })),
    nowUnixSeconds: nowSec,
  });

  if (!verdict.ok) {
    return jsonResponse(verdict.status, { code: verdict.code, message: verdict.message });
  }

  // 4. Execute atomic Postgres deletion transaction using strictly verified JWT `sub`.
  const { data: deletionSummary, error: rpcErr } =
    await deps.adminClient.executeAccountDeletionRpc(verifiedUserId);

  if (rpcErr) {
    if (rpcErr.code === 'PF301') {
      return jsonResponse(409, {
        code: 'PF301_SOLE_OWNER_OF_SHARED_LEDGER',
        message: rpcErr.message,
      });
    }
    return jsonResponse(500, {
      code: 'PF299_DB_DELETE_FAILED',
      message: 'Failed to delete ledger and user records.',
    });
  }

  // 5. Hard-delete auth.users record (idempotent if retried after DB commit).
  const { error: deleteUserErr } = await deps.adminClient.deleteUser(verifiedUserId, false);
  if (deleteUserErr) {
    return jsonResponse(500, {
      code: 'PF299_AUTH_DELETE_FAILED',
      message: 'Database records were purged, but auth account deletion failed; safe to retry.',
    });
  }

  return jsonResponse(200, {
    deleted: true,
    required_aal: verdict.requiredAal,
    summary: deletionSummary,
  });
}
