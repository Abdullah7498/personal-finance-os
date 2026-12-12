import type { JwtVerifier } from '../delete-account/policy';
import type { PresignR2UrlParams, PresignR2UrlResult } from './sigv4';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp']);

export type ReceiptPresignAction = 'upload' | 'download';

export interface AuthorizeReceiptAccessResult {
  readonly authorized: boolean;
  readonly reason?: string;
  readonly ledger_id?: string;
  readonly mime?: string;
  readonly byte_size?: number;
  readonly content_hash?: string;
  readonly storage_path?: string | null;
}

export interface ReceiptPresignAdminClient {
  auth: {
    getUser(jwt: string): Promise<{
      data: { user: { id: string } | null };
      error: { message: string } | null;
    }>;
  };
  rpc(
    fn: 'authorize_receipt_access_v1',
    args: { p_user_id: string; p_receipt_id: string; p_action: 'put' | 'get' },
  ): Promise<{
    data: AuthorizeReceiptAccessResult | null;
    error: { message: string } | null;
  }>;
}

export interface R2PresignConfig {
  readonly accountId: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucketName: string;
  readonly expiresInSeconds?: number;
}

export interface HandleReceiptPresignDeps {
  readonly adminClient: ReceiptPresignAdminClient;
  readonly verifyJwt: JwtVerifier;
  readonly r2Config: R2PresignConfig;
  readonly presignUrl: (params: PresignR2UrlParams) => Promise<PresignR2UrlResult>;
  readonly nowSeconds?: () => number;
}

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

function extractBearerToken(request: Request): string | null {
  const auth = request.headers.get('Authorization') ?? request.headers.get('authorization');
  if (!auth) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() ?? null;
}

export function isScopedReceiptObjectKey(
  objectKey: string,
  userId: string,
  receiptId: string,
): boolean {
  if (
    objectKey.length === 0 ||
    objectKey.includes('..') ||
    objectKey.includes('//') ||
    /\s/.test(objectKey)
  ) {
    return false;
  }
  const expectedPrefix = `users/${userId.toLowerCase()}/receipts/${receiptId.toLowerCase()}.`;
  if (!objectKey.startsWith(expectedPrefix)) {
    return false;
  }
  const ext = objectKey.slice(expectedPrefix.length);
  return ALLOWED_EXTS.has(ext);
}

export async function handleReceiptPresignRequest(
  request: Request,
  deps: HandleReceiptPresignDeps,
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse(405, { error: 'method_not_allowed' });
  }

  const jwt = extractBearerToken(request);
  if (!jwt) {
    return jsonResponse(401, { error: 'missing_authorization' });
  }

  const nowSec = deps.nowSeconds ? deps.nowSeconds() : Math.floor(Date.now() / 1000);
  const verified = await deps.verifyJwt.verify(jwt, nowSec);
  if (!verified.ok) {
    return jsonResponse(verified.status, { error: verified.code, message: verified.message });
  }

  const userRes = await deps.adminClient.auth.getUser(jwt);
  if (userRes.error || !userRes.data.user || userRes.data.user.id !== verified.claims.sub) {
    return jsonResponse(401, { error: 'session_revoked' });
  }

  let parsedBody: unknown;
  try {
    parsedBody = await request.json();
  } catch {
    return jsonResponse(400, { error: 'invalid_json' });
  }

  if (!parsedBody || typeof parsedBody !== 'object') {
    return jsonResponse(400, { error: 'invalid_body' });
  }

  const body = parsedBody as Record<string, unknown>;
  const rawReceiptId = typeof body.receiptId === 'string' ? body.receiptId.trim() : '';
  const rawAction = typeof body.action === 'string' ? body.action.trim() : '';
  const rawExt = typeof body.ext === 'string' ? body.ext.trim().toLowerCase() : 'jpg';

  if (!UUID_REGEX.test(rawReceiptId)) {
    return jsonResponse(400, { error: 'invalid_receipt_id' });
  }
  if (rawAction !== 'upload' && rawAction !== 'download') {
    return jsonResponse(400, { error: 'invalid_action' });
  }
  if (!ALLOWED_EXTS.has(rawExt)) {
    return jsonResponse(400, { error: 'invalid_extension' });
  }

  const userId = verified.claims.sub.toLowerCase();
  const receiptId = rawReceiptId.toLowerCase();
  const action: ReceiptPresignAction = rawAction;

  const rpcAction: 'put' | 'get' = action === 'upload' ? 'put' : 'get';
  const authz = await deps.adminClient.rpc('authorize_receipt_access_v1', {
    p_user_id: userId,
    p_receipt_id: receiptId,
    p_action: rpcAction,
  });

  if (authz.error) {
    return jsonResponse(500, { error: 'authorization_rpc_failed', message: authz.error.message });
  }
  if (!authz.data || !authz.data.authorized) {
    return jsonResponse(403, { error: authz.data?.reason ?? 'forbidden' });
  }

  const objectKey =
    action === 'download'
      ? (authz.data.storage_path ?? '')
      : (authz.data.storage_path ?? `users/${userId}/receipts/${receiptId}.${rawExt}`);

  if (!isScopedReceiptObjectKey(objectKey, userId, receiptId)) {
    return jsonResponse(403, { error: 'forbidden_storage_path' });
  }

  const method: 'PUT' | 'GET' = action === 'upload' ? 'PUT' : 'GET';
  const signed = await deps.presignUrl({
    accountId: deps.r2Config.accountId,
    accessKeyId: deps.r2Config.accessKeyId,
    secretAccessKey: deps.r2Config.secretAccessKey,
    bucketName: deps.r2Config.bucketName,
    objectKey,
    method,
    expiresInSeconds: deps.r2Config.expiresInSeconds ?? 120,
    now: new Date(nowSec * 1000),
  });

  return jsonResponse(200, {
    url: signed.url,
    method,
    objectKey,
    expiresAt: signed.expiresAt,
    expiresInSeconds: signed.expiresInSeconds,
    receiptId,
    mime: authz.data.mime ?? null,
    contentHash: authz.data.content_hash ?? null,
  });
}
