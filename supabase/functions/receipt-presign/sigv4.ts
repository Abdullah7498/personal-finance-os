const TEXT_ENCODER = new TextEncoder();

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < view.length; i += 1) {
    out += (view[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

async function sha256Hex(input: string, subtle: SubtleCrypto): Promise<string> {
  const digest = await subtle.digest('SHA-256', TEXT_ENCODER.encode(input));
  return toHex(digest);
}

async function hmacSha256(
  key: string | Uint8Array | ArrayBuffer,
  message: string,
  subtle: SubtleCrypto,
): Promise<ArrayBuffer> {
  const rawKey =
    typeof key === 'string'
      ? TEXT_ENCODER.encode(key)
      : key instanceof Uint8Array
        ? new Uint8Array(key)
        : new Uint8Array(key);
  const cryptoKey = await subtle.importKey(
    'raw',
    rawKey.buffer.slice(rawKey.byteOffset, rawKey.byteOffset + rawKey.byteLength),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return subtle.sign('HMAC', cryptoKey, TEXT_ENCODER.encode(message));
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  };
}

export interface PresignR2UrlParams {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  objectKey: string;
  method: 'PUT' | 'GET';
  expiresInSeconds?: number;
  now?: Date;
  subtle?: SubtleCrypto;
}

export interface PresignR2UrlResult {
  url: string;
  expiresAt: string;
  expiresInSeconds: number;
}

/**
 * Generates a short-lived AWS SigV4 presigned URL for Cloudflare R2 (S3-compatible)
 * using pure WebCrypto so zero third-party SDK dependencies are needed.
 */
export async function presignR2Url(params: PresignR2UrlParams): Promise<PresignR2UrlResult> {
  const subtle = params.subtle ?? globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('WebCrypto SubtleCrypto is required to presign R2 URLs');
  }
  const expiresInSeconds = Math.max(30, Math.min(300, Math.floor(params.expiresInSeconds ?? 120)));
  const now = params.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);

  const host = `${params.accountId}.r2.cloudflarestorage.com`;
  const encodedKey = params.objectKey
    .split('/')
    .filter((segment) => segment.length > 0)
    .map(encodeRfc3986)
    .join('/');
  const canonicalUri = `/${encodeRfc3986(params.bucketName)}/${encodedKey}`;
  const credentialScope = `${dateStamp}/auto/s3/aws4_request`;

  const queryParams: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${params.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expiresInSeconds)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  queryParams.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const canonicalQueryString = queryParams
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');
  const canonicalHeaders = `host:${host}\n`;
  const signedHeaders = 'host';
  const payloadHash = 'UNSIGNED-PAYLOAD';

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const canonicalRequestHash = await sha256Hex(canonicalRequest, subtle);
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, canonicalRequestHash].join(
    '\n',
  );

  const kDate = await hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp, subtle);
  const kRegion = await hmacSha256(kDate, 'auto', subtle);
  const kService = await hmacSha256(kRegion, 's3', subtle);
  const kSigning = await hmacSha256(kService, 'aws4_request', subtle);
  const signature = toHex(await hmacSha256(kSigning, stringToSign, subtle));

  const url = `https://${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
  const expiresAt = new Date(now.getTime() + expiresInSeconds * 1000).toISOString();

  return {
    url,
    expiresAt,
    expiresInSeconds,
  };
}
