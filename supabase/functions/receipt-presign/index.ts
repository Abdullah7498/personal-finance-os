import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';
import { createJwksJwtVerifier } from '../delete-account/policy.ts';
import { handleReceiptPresignRequest, type ReceiptPresignAdminClient } from './policy.ts';
import { presignR2Url } from './sigv4.ts';

function readRequiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim() ?? '';
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

const supabaseUrl = readRequiredEnv('SUPABASE_URL').replace(/\/+$/, '');
const serviceRoleKey = readRequiredEnv('SUPABASE_SERVICE_ROLE_KEY');
const r2AccountId = readRequiredEnv('R2_ACCOUNT_ID');
const r2AccessKeyId = readRequiredEnv('R2_ACCESS_KEY_ID');
const r2SecretAccessKey = readRequiredEnv('R2_SECRET_ACCESS_KEY');
const r2BucketName = readRequiredEnv('R2_BUCKET_NAME');

const verifyJwt = createJwksJwtVerifier({
  supabaseUrl,
});

const rawAdminClient = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const adminClient: ReceiptPresignAdminClient = {
  auth: {
    async getUser(jwt: string) {
      const res = await rawAdminClient.auth.getUser(jwt);
      return {
        data: { user: res.data.user ? { id: res.data.user.id } : null },
        error: res.error ? { message: res.error.message } : null,
      };
    },
  },
  async rpc(fn, args) {
    const res = await rawAdminClient.schema('api').rpc(fn, args);
    return {
      data: (res.data ?? null) as ReceiptPresignAdminClient['rpc'] extends (
        ...args: never[]
      ) => Promise<{ data: infer D }>
        ? D
        : never,
      error: res.error ? { message: res.error.message } : null,
    };
  },
};

Deno.serve((request: Request) =>
  handleReceiptPresignRequest(request, {
    adminClient,
    verifyJwt,
    r2Config: {
      accountId: r2AccountId,
      accessKeyId: r2AccessKeyId,
      secretAccessKey: r2SecretAccessKey,
      bucketName: r2BucketName,
      expiresInSeconds: 120,
    },
    presignUrl: presignR2Url,
  }),
);
