import { webcrypto } from 'node:crypto';
import { createJwksJwtVerifier } from '../../supabase/functions/delete-account/policy';
import {
  handleReceiptPresignRequest,
  isScopedReceiptObjectKey,
  type ReceiptPresignAdminClient,
} from '../../supabase/functions/receipt-presign/policy';
import { presignR2Url } from '../../supabase/functions/receipt-presign/sigv4';

const subtle = webcrypto.subtle as unknown as SubtleCrypto;
const SUPABASE_URL = 'https://omrmdsabjhrtoqehiofi.supabase.co';
const EXPECTED_ISS = `${SUPABASE_URL}/auth/v1`;
const USER_ID = '11111111-1111-7111-8111-111111111111';
const OTHER_USER_ID = '22222222-2222-7222-8222-222222222222';
const RECEIPT_ID = 'c0111111-1111-7111-8111-111111111111';
const NOW_SEC = 1_800_000_000;

const R2_CONFIG = {
  accountId: 'r2acct123456',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  bucketName: 'pfos-receipts-dev',
  expiresInSeconds: 120,
};

function toBase64Url(input: Uint8Array | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function generateEs256KeyPair(kid: string) {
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
      alg: 'ES256',
      use: 'sig',
    },
  };
}

async function signEs256Jwt(
  privateKey: CryptoKey,
  kid: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const headerB64 = toBase64Url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid }));
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const sig = new Uint8Array(
    await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, signingInput),
  );
  return `${headerB64}.${payloadB64}.${toBase64Url(sig)}`;
}

function makeDeps(
  jwks: Record<string, unknown>[],
  overrides?: Partial<{
    authUserId: string | null;
    rpcResult: Awaited<ReturnType<ReceiptPresignAdminClient['rpc']>>;
  }>,
) {
  const verifyJwt = createJwksJwtVerifier({
    supabaseUrl: SUPABASE_URL,
    subtle,
    nowMs: () => NOW_SEC * 1000,
    fetchImpl: (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ keys: jwks }),
    })) as unknown as typeof fetch,
  });

  const adminClient: ReceiptPresignAdminClient = {
    auth: {
      async getUser() {
        const id = overrides?.authUserId === undefined ? USER_ID : overrides.authUserId;
        return {
          data: { user: id ? { id } : null },
          error: id ? null : { message: 'session revoked' },
        };
      },
    },
    async rpc() {
      if (overrides?.rpcResult) {
        return overrides.rpcResult;
      }
      return {
        data: {
          authorized: true,
          ledger_id: 'aaaa1111-1111-7111-8111-111111111111',
          mime: 'image/jpeg',
          byte_size: 4096,
          content_hash: 'deadbeef',
          storage_path: `users/${USER_ID}/receipts/${RECEIPT_ID}.jpg`,
        },
        error: null,
      };
    },
  };

  return {
    adminClient,
    verifyJwt,
    r2Config: R2_CONFIG,
    presignUrl: (params: Parameters<typeof presignR2Url>[0]) => presignR2Url({ ...params, subtle }),
    nowSeconds: () => NOW_SEC,
  };
}

describe('receipt-presign Edge Function policy and SigV4 signing', () => {
  it('generates deterministic, short-lived AWS SigV4 URLs scoped to Cloudflare R2', async () => {
    const objectKey = `users/${USER_ID}/receipts/${RECEIPT_ID}.jpg`;
    const now = new Date(NOW_SEC * 1000);

    const putA = await presignR2Url({
      ...R2_CONFIG,
      objectKey,
      method: 'PUT',
      now,
      subtle,
    });
    const putB = await presignR2Url({
      ...R2_CONFIG,
      objectKey,
      method: 'PUT',
      now,
      subtle,
    });
    const getA = await presignR2Url({
      ...R2_CONFIG,
      objectKey,
      method: 'GET',
      now,
      subtle,
    });

    expect(putA.url).toBe(putB.url);
    expect(putA.url).not.toBe(getA.url);
    expect(putA.expiresInSeconds).toBe(120);

    const parsed = new URL(putA.url);
    expect(parsed.origin).toBe(`https://${R2_CONFIG.accountId}.r2.cloudflarestorage.com`);
    expect(parsed.pathname).toBe(`/${R2_CONFIG.bucketName}/${objectKey}`);
    expect(parsed.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('120');
    expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(parsed.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('enforces strict per-user receipt object key prefix', () => {
    expect(
      isScopedReceiptObjectKey(`users/${USER_ID}/receipts/${RECEIPT_ID}.jpg`, USER_ID, RECEIPT_ID),
    ).toBe(true);
    expect(
      isScopedReceiptObjectKey(
        `users/${OTHER_USER_ID}/receipts/${RECEIPT_ID}.jpg`,
        USER_ID,
        RECEIPT_ID,
      ),
    ).toBe(false);
    expect(
      isScopedReceiptObjectKey(
        `users/${USER_ID}/receipts/../${RECEIPT_ID}.jpg`,
        USER_ID,
        RECEIPT_ID,
      ),
    ).toBe(false);
    expect(
      isScopedReceiptObjectKey(`users/${USER_ID}/receipts/${RECEIPT_ID}.exe`, USER_ID, RECEIPT_ID),
    ).toBe(false);
  });

  it('issues presigned PUT and GET URLs for authenticated owner', async () => {
    const key = await generateEs256KeyPair('kid-r2-1');
    const token = await signEs256Jwt(key.privateKey, key.kid, {
      sub: USER_ID,
      iss: EXPECTED_ISS,
      aud: 'authenticated',
      role: 'authenticated',
      iat: NOW_SEC - 30,
      nbf: NOW_SEC - 30,
      exp: NOW_SEC + 300,
      auth_time: NOW_SEC - 30,
      aal: 'aal1',
      amr: [{ method: 'oauth', timestamp: NOW_SEC - 30 }],
      session_id: 'sess-r2-1',
    });

    const uploadRes = await handleReceiptPresignRequest(
      new Request('https://example.test/receipt-presign', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ receiptId: RECEIPT_ID, action: 'upload', ext: 'jpg' }),
      }),
      makeDeps([key.publicJwk]),
    );

    expect(uploadRes.status).toBe(200);
    const uploadJson = (await uploadRes.json()) as Record<string, unknown>;
    expect(uploadJson.method).toBe('PUT');
    expect(uploadJson.objectKey).toBe(`users/${USER_ID}/receipts/${RECEIPT_ID}.jpg`);
    expect(typeof uploadJson.url).toBe('string');

    const downloadRes = await handleReceiptPresignRequest(
      new Request('https://example.test/receipt-presign', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ receiptId: RECEIPT_ID, action: 'download' }),
      }),
      makeDeps([key.publicJwk]),
    );

    expect(downloadRes.status).toBe(200);
    const downloadJson = (await downloadRes.json()) as Record<string, unknown>;
    expect(downloadJson.method).toBe('GET');
  });

  it('rejects unauthenticated, revoked, non-owner, and cross-user storage paths', async () => {
    const key = await generateEs256KeyPair('kid-r2-2');
    const token = await signEs256Jwt(key.privateKey, key.kid, {
      sub: USER_ID,
      iss: EXPECTED_ISS,
      aud: 'authenticated',
      role: 'authenticated',
      iat: NOW_SEC - 30,
      nbf: NOW_SEC - 30,
      exp: NOW_SEC + 300,
      auth_time: NOW_SEC - 30,
      aal: 'aal1',
      amr: [{ method: 'oauth', timestamp: NOW_SEC - 30 }],
      session_id: 'sess-r2-1',
    });

    const missingAuth = await handleReceiptPresignRequest(
      new Request('https://example.test/receipt-presign', {
        method: 'POST',
        body: JSON.stringify({ receiptId: RECEIPT_ID, action: 'download' }),
      }),
      makeDeps([key.publicJwk]),
    );
    expect(missingAuth.status).toBe(401);

    const revokedSession = await handleReceiptPresignRequest(
      new Request('https://example.test/receipt-presign', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ receiptId: RECEIPT_ID, action: 'download' }),
      }),
      makeDeps([key.publicJwk], { authUserId: null }),
    );
    expect(revokedSession.status).toBe(401);

    const nonOwner = await handleReceiptPresignRequest(
      new Request('https://example.test/receipt-presign', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ receiptId: RECEIPT_ID, action: 'download' }),
      }),
      makeDeps([key.publicJwk], {
        rpcResult: { data: { authorized: false, reason: 'forbidden' }, error: null },
      }),
    );
    expect(nonOwner.status).toBe(403);

    const crossUserPath = await handleReceiptPresignRequest(
      new Request('https://example.test/receipt-presign', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ receiptId: RECEIPT_ID, action: 'download' }),
      }),
      makeDeps([key.publicJwk], {
        rpcResult: {
          data: {
            authorized: true,
            storage_path: `users/${OTHER_USER_ID}/receipts/${RECEIPT_ID}.jpg`,
          },
          error: null,
        },
      }),
    );
    expect(crossUserPath.status).toBe(403);
    expect((await crossUserPath.json()).error).toBe('forbidden_storage_path');
  });
});
