import { webcrypto } from 'node:crypto';
import {
  MAX_CLOCK_SKEW_SECONDS,
  REAUTH_MAX_AGE_SECONDS,
  createJwksJwtVerifier,
  evaluateAccountDeletionPolicy,
  handleDeleteAccountRequest,
  type DeleteAccountAdminClient,
  type VerifiedJwtClaims,
} from '../../supabase/functions/delete-account/policy';

const subtle = webcrypto.subtle as unknown as SubtleCrypto;
const SUPABASE_URL = 'https://omrmdsabjhrtoqehiofi.supabase.co';
const EXPECTED_ISS = `${SUPABASE_URL}/auth/v1`;
const USER_ID = '11111111-1111-7111-8111-111111111111';
const OTHER_USER_ID = '22222222-2222-7222-8222-222222222222';
const USER_EMAIL = 'user@example.com';
const NOW_SEC = 1_800_000_000;

interface TestEcKeyPair {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly publicJwk: Record<string, unknown>;
}

function toBase64Url(input: Uint8Array | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function generateEs256KeyPair(kid: string): Promise<TestEcKeyPair> {
  const pair = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const exported = (await subtle.exportKey('jwk', pair.publicKey)) as Record<string, unknown>;
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: {
      kty: 'EC',
      crv: 'P-256',
      x: exported.x,
      y: exported.y,
      kid,
      use: 'sig',
      alg: 'ES256',
    },
  };
}

async function signEs256Jwt(
  keyPair: TestEcKeyPair,
  payload: Record<string, unknown>,
  headerOverrides?: Record<string, unknown>,
): Promise<string> {
  const header: Record<string, unknown> = {
    alg: 'ES256',
    typ: 'JWT',
    kid: keyPair.kid,
    ...headerOverrides,
  };
  if (headerOverrides && 'kid' in headerOverrides && headerOverrides.kid === undefined) {
    delete header.kid;
  }
  const headerB64 = toBase64Url(JSON.stringify(header));
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const sig = new Uint8Array(
    await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, signingInput),
  );
  return `${headerB64}.${payloadB64}.${toBase64Url(sig)}`;
}

function makeValidPayload(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    sub: USER_ID,
    iss: EXPECTED_ISS,
    aud: 'authenticated',
    role: 'authenticated',
    iat: NOW_SEC - 20,
    nbf: NOW_SEC - 20,
    exp: NOW_SEC + 3600,
    auth_time: NOW_SEC - 20,
    aal: 'aal1',
    amr: [{ method: 'oauth', timestamp: NOW_SEC - 20 }],
    session_id: 'sess-123',
    ...overrides,
  };
}

function makeValidClaims(overrides?: Partial<VerifiedJwtClaims>): VerifiedJwtClaims {
  return {
    sub: USER_ID,
    iss: EXPECTED_ISS,
    aud: 'authenticated',
    role: 'authenticated',
    exp: NOW_SEC + 3600,
    nbf: NOW_SEC - 20,
    iat: NOW_SEC - 20,
    auth_time: NOW_SEC - 20,
    aal: 'aal1',
    amr: [{ method: 'oauth', timestamp: NOW_SEC - 20 }],
    session_id: 'sess-123',
    ...overrides,
  };
}

function makeJwksFetch(keys: readonly Record<string, unknown>[], status = 200): jest.Mock {
  return jest.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ keys }),
  })) as unknown as jest.Mock;
}

function makeMockRequest(options: {
  method?: string;
  authorization?: string;
  rawBody?: string;
  jsonBody?: unknown;
}): Request {
  const headers = new Map<string, string>();
  if (options.authorization !== undefined) {
    headers.set('authorization', options.authorization);
  }
  return {
    method: options.method ?? 'POST',
    headers: {
      get(name: string) {
        return headers.get(name.toLowerCase()) ?? null;
      },
    },
    async json() {
      if (options.rawBody !== undefined) {
        return JSON.parse(options.rawBody);
      }
      return options.jsonBody;
    },
  } as unknown as Request;
}

async function readResponseJson(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

describe('M5-A delete-account independent ES256 JWKS verification', () => {
  let primaryKey: TestEcKeyPair;
  let rotatedKey: TestEcKeyPair;
  let attackerKey: TestEcKeyPair;

  beforeAll(async () => {
    primaryKey = await generateEs256KeyPair('kid-primary-1');
    rotatedKey = await generateEs256KeyPair('kid-rotated-2');
    attackerKey = await generateEs256KeyPair('kid-attacker-x');
  });

  it('verifies a valid ES256 JWT against JWKS and extracts strict claims', async () => {
    const fetchMock = makeJwksFetch([primaryKey.publicJwk]);
    const verifier = createJwksJwtVerifier({
      supabaseUrl: SUPABASE_URL,
      fetchImpl: fetchMock as unknown as typeof fetch,
      subtle,
      nowMs: () => NOW_SEC * 1000,
    });

    const token = await signEs256Jwt(
      primaryKey,
      makeValidPayload({
        aal: 'aal2',
        amr: [
          { method: 'oauth', timestamp: NOW_SEC - 30 },
          { method: 'totp', timestamp: NOW_SEC - 10 },
          { method: 'ignored', timestamp: 'not-a-number' },
        ],
      }),
    );

    const res = await verifier.verify(token, NOW_SEC);
    expect(res).toEqual({
      ok: true,
      claims: {
        sub: USER_ID,
        iss: EXPECTED_ISS,
        aud: 'authenticated',
        role: 'authenticated',
        exp: NOW_SEC + 3600,
        nbf: NOW_SEC - 20,
        iat: NOW_SEC - 20,
        auth_time: NOW_SEC - 20,
        aal: 'aal2',
        amr: [
          { method: 'oauth', timestamp: NOW_SEC - 30 },
          { method: 'totp', timestamp: NOW_SEC - 10 },
        ],
        session_id: 'sess-123',
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`);
  });

  it('rejects tampered payload, tampered signature, and wrong signing key', async () => {
    const verifier = createJwksJwtVerifier({
      supabaseUrl: SUPABASE_URL,
      fetchImpl: makeJwksFetch([primaryKey.publicJwk]) as unknown as typeof fetch,
      subtle,
      nowMs: () => NOW_SEC * 1000,
    });

    const validToken = await signEs256Jwt(primaryKey, makeValidPayload());
    const [h, p, s] = validToken.split('.') as [string, string, string];

    // 1. Tampered payload
    const tamperedPayload = toBase64Url(JSON.stringify(makeValidPayload({ sub: OTHER_USER_ID })));
    expect(await verifier.verify(`${h}.${tamperedPayload}.${s}`, NOW_SEC)).toMatchObject({
      ok: false,
      status: 401,
      code: 'PF205_UNAUTHORIZED',
    });

    // 2. Tampered signature byte (flip first char to avoid unused base64url trailing pad bits)
    const flippedSig = `${s.startsWith('A') ? 'B' : 'A'}${s.slice(1)}`;
    expect(await verifier.verify(`${h}.${p}.${flippedSig}`, NOW_SEC)).toMatchObject({
      ok: false,
      status: 401,
      code: 'PF205_UNAUTHORIZED',
    });

    // 3. Signed by an attacker EC P-256 key claiming primary kid
    const wrongKeyToken = await signEs256Jwt(attackerKey, makeValidPayload(), {
      kid: primaryKey.kid,
    });
    expect(await verifier.verify(wrongKeyToken, NOW_SEC)).toMatchObject({
      ok: false,
      status: 401,
      code: 'PF205_UNAUTHORIZED',
    });
  });

  it('rejects algorithm downgrade (none, HS256, RS256) and embedded key headers (jwk, jku, crit)', async () => {
    const verifier = createJwksJwtVerifier({
      supabaseUrl: SUPABASE_URL,
      fetchImpl: makeJwksFetch([primaryKey.publicJwk]) as unknown as typeof fetch,
      subtle,
      nowMs: () => NOW_SEC * 1000,
    });

    for (const badHeader of [
      { alg: 'none' },
      { alg: 'HS256' },
      { alg: 'RS256' },
      { alg: 'ES256', jwk: attackerKey.publicJwk },
      { alg: 'ES256', jku: 'https://evil.example/jwks.json' },
      { alg: 'ES256', x5u: 'https://evil.example/cert.pem' },
      { alg: 'ES256', x5c: ['MIIB'] },
      { alg: 'ES256', crit: ['exp'] },
    ]) {
      const token = await signEs256Jwt(primaryKey, makeValidPayload(), badHeader);
      expect(await verifier.verify(token, NOW_SEC)).toMatchObject({
        ok: false,
        status: 401,
        code: 'PF205_UNAUTHORIZED',
      });
    }
  });

  it('strictly validates iss, aud, role, exp, nbf, iat, and sub claims', async () => {
    const verifier = createJwksJwtVerifier({
      supabaseUrl: SUPABASE_URL,
      fetchImpl: makeJwksFetch([primaryKey.publicJwk]) as unknown as typeof fetch,
      subtle,
      nowMs: () => NOW_SEC * 1000,
    });

    const invalidPayloads: Record<string, unknown>[] = [
      makeValidPayload({ iss: 'https://other-project.supabase.co/auth/v1' }),
      makeValidPayload({ aud: 'anon' }),
      makeValidPayload({ aud: ['anon', 'service_role'] }),
      makeValidPayload({ role: 'anon' }),
      makeValidPayload({ role: 'service_role' }),
      makeValidPayload({ exp: NOW_SEC }), // expired at boundary
      makeValidPayload({ exp: NOW_SEC - 1 }),
      makeValidPayload({ exp: undefined }),
      makeValidPayload({ nbf: NOW_SEC + 1 }),
      makeValidPayload({ nbf: 'invalid' }),
      makeValidPayload({ iat: NOW_SEC + MAX_CLOCK_SKEW_SECONDS + 1 }),
      makeValidPayload({ sub: '' }),
      makeValidPayload({ sub: 'not-a-uuid' }),
      makeValidPayload({ auth_time: 'yesterday' }),
      makeValidPayload({ amr: 'oauth' }),
    ];

    for (const payload of invalidPayloads) {
      const token = await signEs256Jwt(primaryKey, payload);
      expect(await verifier.verify(token, NOW_SEC)).toMatchObject({
        ok: false,
        status: 401,
        code: 'PF205_UNAUTHORIZED',
      });
    }

    // Valid array audience containing 'authenticated' is accepted.
    const arrayAudToken = await signEs256Jwt(
      primaryKey,
      makeValidPayload({ aud: ['authenticated', 'pfos-mobile'] }),
    );
    expect(await verifier.verify(arrayAudToken, NOW_SEC)).toMatchObject({ ok: true });
  });

  it('supports bounded JWKS refresh on key rotation and rejects unknown kid', async () => {
    let clockMs = NOW_SEC * 1000;
    let currentKeys: Record<string, unknown>[] = [primaryKey.publicJwk];
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ keys: currentKeys }),
    }));

    const verifier = createJwksJwtVerifier({
      supabaseUrl: SUPABASE_URL,
      fetchImpl: fetchMock as unknown as typeof fetch,
      subtle,
      nowMs: () => clockMs,
      refreshCooldownMs: 30_000,
    });

    // Populate cache with primaryKey.
    const t1 = await signEs256Jwt(primaryKey, makeValidPayload());
    expect(await verifier.verify(t1, NOW_SEC)).toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Rotate key on server and advance clock past cooldown.
    currentKeys = [primaryKey.publicJwk, rotatedKey.publicJwk];
    clockMs += 31_000;
    const t2 = await signEs256Jwt(rotatedKey, makeValidPayload());
    expect(await verifier.verify(t2, NOW_SEC)).toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Missing kid in header is rejected when multiple keys exist.
    const noKidToken = await signEs256Jwt(rotatedKey, makeValidPayload(), { kid: undefined });
    expect(await verifier.verify(noKidToken, NOW_SEC)).toMatchObject({
      ok: false,
      status: 401,
      code: 'PF205_UNAUTHORIZED',
    });
  });

  it('fails closed with 503 PF299_JWKS_UNAVAILABLE when JWKS retrieval fails or contains invalid/private keys', async () => {
    const token = await signEs256Jwt(primaryKey, makeValidPayload());

    const failingFetchers: (typeof fetch)[] = [
      makeJwksFetch([], 500) as unknown as typeof fetch,
      jest.fn(async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch,
      makeJwksFetch([]) as unknown as typeof fetch,
      makeJwksFetch([
        { ...primaryKey.publicJwk, d: 'leaked-private-scalar' },
      ]) as unknown as typeof fetch,
    ];

    for (const fetchImpl of failingFetchers) {
      const verifier = createJwksJwtVerifier({
        supabaseUrl: SUPABASE_URL,
        fetchImpl,
        subtle,
        nowMs: () => NOW_SEC * 1000,
      });
      expect(await verifier.verify(token, NOW_SEC)).toMatchObject({
        ok: false,
        status: 503,
        code: 'PF299_JWKS_UNAVAILABLE',
      });
    }
  });

  it('rejects non-HTTPS SUPABASE_URL configuration', () => {
    expect(() =>
      createJwksJwtVerifier({
        supabaseUrl: 'http://omrmdsabjhrtoqehiofi.supabase.co',
        subtle,
      }),
    ).toThrow('SUPABASE_URL must use https://');
  });
});

describe('M5-A delete-account policy evaluation (auth_time, amr, and conditional MFA)', () => {
  it('rejects missing claims or sub mismatch with 401 PF205_UNAUTHORIZED', () => {
    expect(
      evaluateAccountDeletionPolicy({
        userId: USER_ID,
        userEmail: USER_EMAIL,
        confirmEmail: USER_EMAIL,
        jwtClaims: null,
        mfaFactors: [],
        nowUnixSeconds: NOW_SEC,
      }),
    ).toMatchObject({ ok: false, status: 401, code: 'PF205_UNAUTHORIZED' });

    expect(
      evaluateAccountDeletionPolicy({
        userId: USER_ID,
        userEmail: USER_EMAIL,
        confirmEmail: USER_EMAIL,
        jwtClaims: makeValidClaims({ sub: OTHER_USER_ID }),
        mfaFactors: [],
        nowUnixSeconds: NOW_SEC,
      }),
    ).toMatchObject({ ok: false, status: 401, code: 'PF205_UNAUTHORIZED' });
  });

  it('rejects mismatched or missing confirmation email with 400 PF200_CONFIRMATION_MISMATCH', () => {
    expect(
      evaluateAccountDeletionPolicy({
        userId: USER_ID,
        userEmail: USER_EMAIL,
        confirmEmail: 'wrong@example.com',
        jwtClaims: makeValidClaims(),
        mfaFactors: [],
        nowUnixSeconds: NOW_SEC,
      }),
    ).toMatchObject({ ok: false, status: 400, code: 'PF200_CONFIRMATION_MISMATCH' });
  });

  it('allows non-MFA user at aal1 with fresh auth_time and fresh OAuth amr (case-insensitive email)', () => {
    expect(
      evaluateAccountDeletionPolicy({
        userId: USER_ID,
        userEmail: USER_EMAIL,
        confirmEmail: '  USER@EXAMPLE.COM  ',
        jwtClaims: makeValidClaims({
          auth_time: NOW_SEC - REAUTH_MAX_AGE_SECONDS,
          amr: [{ method: 'oauth', timestamp: NOW_SEC - REAUTH_MAX_AGE_SECONDS }],
        }),
        mfaFactors: [],
        nowUnixSeconds: NOW_SEC,
      }),
    ).toEqual({ ok: true, requiredAal: 'aal1' });
  });

  it('treats unverified/abandoned TOTP enrollment as non-MFA so user is never locked out', () => {
    expect(
      evaluateAccountDeletionPolicy({
        userId: USER_ID,
        userEmail: USER_EMAIL,
        confirmEmail: USER_EMAIL,
        jwtClaims: makeValidClaims(),
        mfaFactors: [{ id: 'f1', factor_type: 'totp', status: 'unverified' }],
        nowUnixSeconds: NOW_SEC,
      }),
    ).toEqual({ ok: true, requiredAal: 'aal1' });
  });

  it('fails closed with 403 PF300_REAUTH_REQUIRED when auth_time is missing, stale, or future-skewed', () => {
    const cases: Partial<VerifiedJwtClaims>[] = [
      { auth_time: undefined },
      { auth_time: NOW_SEC - REAUTH_MAX_AGE_SECONDS - 1 },
      { auth_time: NOW_SEC + MAX_CLOCK_SKEW_SECONDS + 1 },
    ];

    for (const override of cases) {
      expect(
        evaluateAccountDeletionPolicy({
          userId: USER_ID,
          userEmail: USER_EMAIL,
          confirmEmail: USER_EMAIL,
          jwtClaims: makeValidClaims(override),
          mfaFactors: [],
          nowUnixSeconds: NOW_SEC,
        }),
      ).toMatchObject({ ok: false, status: 403, code: 'PF300_REAUTH_REQUIRED' });
    }
  });

  it('fails closed with 403 PF300_REAUTH_REQUIRED when oauth amr is missing, stale, or future-skewed', () => {
    const cases: Partial<VerifiedJwtClaims>[] = [
      { amr: undefined },
      { amr: [] },
      { amr: [{ method: 'password', timestamp: NOW_SEC - 10 }] },
      { amr: [{ method: 'oauth', timestamp: NOW_SEC - REAUTH_MAX_AGE_SECONDS - 1 }] },
      { amr: [{ method: 'oauth', timestamp: NOW_SEC + MAX_CLOCK_SKEW_SECONDS + 1 }] },
    ];

    for (const override of cases) {
      expect(
        evaluateAccountDeletionPolicy({
          userId: USER_ID,
          userEmail: USER_EMAIL,
          confirmEmail: USER_EMAIL,
          jwtClaims: makeValidClaims(override),
          mfaFactors: [],
          nowUnixSeconds: NOW_SEC,
        }),
      ).toMatchObject({ ok: false, status: 403, code: 'PF300_REAUTH_REQUIRED' });
    }
  });

  it('requires aal2 AND fresh totp amr when user has a verified TOTP factor', () => {
    const verifiedFactors = [{ id: 'f1', factor_type: 'totp', status: 'verified' }];

    expect(
      evaluateAccountDeletionPolicy({
        userId: USER_ID,
        userEmail: USER_EMAIL,
        confirmEmail: USER_EMAIL,
        jwtClaims: makeValidClaims({ aal: 'aal1' }),
        mfaFactors: verifiedFactors,
        nowUnixSeconds: NOW_SEC,
      }),
    ).toMatchObject({ ok: false, status: 403, code: 'PF302_MFA_REQUIRED' });

    expect(
      evaluateAccountDeletionPolicy({
        userId: USER_ID,
        userEmail: USER_EMAIL,
        confirmEmail: USER_EMAIL,
        jwtClaims: makeValidClaims({
          aal: 'aal2',
          amr: [
            { method: 'oauth', timestamp: NOW_SEC - 15 },
            { method: 'totp', timestamp: NOW_SEC - REAUTH_MAX_AGE_SECONDS - 5 },
          ],
        }),
        mfaFactors: verifiedFactors,
        nowUnixSeconds: NOW_SEC,
      }),
    ).toMatchObject({ ok: false, status: 403, code: 'PF302_MFA_REQUIRED' });

    expect(
      evaluateAccountDeletionPolicy({
        userId: USER_ID,
        userEmail: USER_EMAIL,
        confirmEmail: USER_EMAIL,
        jwtClaims: makeValidClaims({
          aal: 'aal2',
          amr: [
            { method: 'oauth', timestamp: NOW_SEC - 30 },
            { method: 'totp', timestamp: NOW_SEC - 5 },
          ],
        }),
        mfaFactors: verifiedFactors,
        nowUnixSeconds: NOW_SEC,
      }),
    ).toEqual({ ok: true, requiredAal: 'aal2' });
  });
});

describe('M5-A delete-account end-to-end HTTP handler security integration', () => {
  let primaryKey: TestEcKeyPair;

  beforeAll(async () => {
    primaryKey = await generateEs256KeyPair('kid-handler-1');
  });

  function makeAdminClient(overrides?: Partial<DeleteAccountAdminClient>): {
    client: DeleteAccountAdminClient;
    mocks: {
      getUser: jest.Mock;
      getUserById: jest.Mock;
      executeAccountDeletionRpc: jest.Mock;
      deleteUser: jest.Mock;
    };
  } {
    const mocks = {
      getUser: jest.fn(async () => ({
        data: { user: { id: USER_ID, email: USER_EMAIL } },
        error: null,
      })),
      getUserById: jest.fn(async () => ({
        data: { user: { id: USER_ID, factors: [] } },
        error: null,
      })),
      executeAccountDeletionRpc: jest.fn(async () => ({
        data: {
          deleted_ledger_ids: ['aaaa1111-1111-7111-8111-111111111111'],
          detached_ledger_ids: [],
        },
        error: null,
      })),
      deleteUser: jest.fn(async () => ({ error: null })),
    };

    const client: DeleteAccountAdminClient = {
      getUser: overrides?.getUser ?? mocks.getUser,
      getUserById: overrides?.getUserById ?? mocks.getUserById,
      executeAccountDeletionRpc:
        overrides?.executeAccountDeletionRpc ?? mocks.executeAccountDeletionRpc,
      deleteUser: overrides?.deleteUser ?? mocks.deleteUser,
    };

    return { client, mocks };
  }

  function makeVerifier(fetchImpl?: typeof fetch) {
    return createJwksJwtVerifier({
      supabaseUrl: SUPABASE_URL,
      fetchImpl: (fetchImpl ?? makeJwksFetch([primaryKey.publicJwk])) as typeof fetch,
      subtle,
      nowMs: () => NOW_SEC * 1000,
    });
  }

  it('rejects non-POST methods, missing/empty Bearer tokens, and malformed JSON bodies', async () => {
    const { client, mocks } = makeAdminClient();
    const jwtVerifier = makeVerifier();

    const getRes = await handleDeleteAccountRequest(makeMockRequest({ method: 'GET' }), {
      jwtVerifier,
      adminClient: client,
      nowUnixSeconds: () => NOW_SEC,
    });
    expect(getRes.status).toBe(405);

    const noAuthRes = await handleDeleteAccountRequest(
      makeMockRequest({ jsonBody: { confirm_email: USER_EMAIL } }),
      { jwtVerifier, adminClient: client, nowUnixSeconds: () => NOW_SEC },
    );
    expect(noAuthRes.status).toBe(401);

    const badJsonRes = await handleDeleteAccountRequest(
      makeMockRequest({ authorization: 'Bearer some.jwt.token', rawBody: '{not-json' }),
      { jwtVerifier, adminClient: client, nowUnixSeconds: () => NOW_SEC },
    );
    expect(badJsonRes.status).toBe(400);

    expect(mocks.getUser).not.toHaveBeenCalled();
    expect(mocks.executeAccountDeletionRpc).not.toHaveBeenCalled();
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('rejects a cryptographically valid ES256 JWT whose session has been revoked in GoTrue', async () => {
    const token = await signEs256Jwt(primaryKey, makeValidPayload());
    const { client, mocks } = makeAdminClient({
      getUser: jest.fn(async () => ({
        data: { user: null },
        error: { message: 'Session from session_id claim in JWT does not exist' },
      })),
    });

    const res = await handleDeleteAccountRequest(
      makeMockRequest({
        authorization: `Bearer ${token}`,
        jsonBody: { confirm_email: USER_EMAIL },
      }),
      { jwtVerifier: makeVerifier(), adminClient: client, nowUnixSeconds: () => NOW_SEC },
    );

    expect(res.status).toBe(401);
    expect(await readResponseJson(res)).toMatchObject({ code: 'PF205_UNAUTHORIZED' });
    expect(mocks.getUserById).not.toHaveBeenCalled();
    expect(mocks.executeAccountDeletionRpc).not.toHaveBeenCalled();
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('ignores forged target_user_id and client MFA claims in request body and deletes strictly JWT sub', async () => {
    const token = await signEs256Jwt(primaryKey, makeValidPayload());
    const { client, mocks } = makeAdminClient();

    const res = await handleDeleteAccountRequest(
      makeMockRequest({
        authorization: `Bearer ${token}`,
        jsonBody: {
          confirm_email: USER_EMAIL,
          target_user_id: OTHER_USER_ID,
          user_id: OTHER_USER_ID,
          aal: 'aal2',
        },
      }),
      { jwtVerifier: makeVerifier(), adminClient: client, nowUnixSeconds: () => NOW_SEC },
    );

    expect(res.status).toBe(200);
    expect(await readResponseJson(res)).toMatchObject({
      deleted: true,
      required_aal: 'aal1',
    });
    expect(mocks.executeAccountDeletionRpc).toHaveBeenCalledTimes(1);
    expect(mocks.executeAccountDeletionRpc).toHaveBeenCalledWith(USER_ID);
    expect(mocks.deleteUser).toHaveBeenCalledTimes(1);
    expect(mocks.deleteUser).toHaveBeenCalledWith(USER_ID, false);
  });

  it('blocks deletion with 403 PF302_MFA_REQUIRED when server has verified TOTP and JWT is aal1', async () => {
    const token = await signEs256Jwt(primaryKey, makeValidPayload({ aal: 'aal1' }));
    const { client, mocks } = makeAdminClient({
      getUserById: jest.fn(async () => ({
        data: {
          user: {
            id: USER_ID,
            factors: [{ id: 'totp-1', factor_type: 'totp', status: 'verified' }],
          },
        },
        error: null,
      })),
    });

    const res = await handleDeleteAccountRequest(
      makeMockRequest({
        authorization: `Bearer ${token}`,
        jsonBody: { confirm_email: USER_EMAIL },
      }),
      { jwtVerifier: makeVerifier(), adminClient: client, nowUnixSeconds: () => NOW_SEC },
    );

    expect(res.status).toBe(403);
    expect(await readResponseJson(res)).toMatchObject({ code: 'PF302_MFA_REQUIRED' });
    expect(mocks.executeAccountDeletionRpc).not.toHaveBeenCalled();
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('returns 409 PF301_SOLE_OWNER_OF_SHARED_LEDGER without deleting auth user on Case 2 conflict', async () => {
    const token = await signEs256Jwt(primaryKey, makeValidPayload());
    const { client, mocks } = makeAdminClient({
      executeAccountDeletionRpc: jest.fn(async () => ({
        data: null,
        error: {
          code: 'PF301',
          message: 'Cannot delete account while sole owner of shared ledger(s)',
        },
      })),
    });

    const res = await handleDeleteAccountRequest(
      makeMockRequest({
        authorization: `Bearer ${token}`,
        jsonBody: { confirm_email: USER_EMAIL },
      }),
      { jwtVerifier: makeVerifier(), adminClient: client, nowUnixSeconds: () => NOW_SEC },
    );

    expect(res.status).toBe(409);
    expect(await readResponseJson(res)).toMatchObject({
      code: 'PF301_SOLE_OWNER_OF_SHARED_LEDGER',
    });
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('returns 500 PF299_AUTH_DELETE_FAILED if DB purge succeeds but auth.admin.deleteUser fails', async () => {
    const token = await signEs256Jwt(primaryKey, makeValidPayload());
    const { client } = makeAdminClient({
      deleteUser: jest.fn(async () => ({ error: { message: 'transient auth error' } })),
    });

    const res = await handleDeleteAccountRequest(
      makeMockRequest({
        authorization: `Bearer ${token}`,
        jsonBody: { confirm_email: USER_EMAIL },
      }),
      { jwtVerifier: makeVerifier(), adminClient: client, nowUnixSeconds: () => NOW_SEC },
    );

    expect(res.status).toBe(500);
    expect(await readResponseJson(res)).toMatchObject({ code: 'PF299_AUTH_DELETE_FAILED' });
  });
});
