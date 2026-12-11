// Personal Finance OS — Account Deletion Edge Function (service_role)
// Refs: docs/specs/authentication-and-account-lifecycle.md §6, security-model.md §5.3, ADR-0020.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.120.0';
import { decodeJwtPayload, evaluateAccountDeletionPolicy } from './policy.ts';

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

Deno.serve(async (req: Request): Promise<Response> => {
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
    return jsonResponse(401, { code: 'PF205_UNAUTHORIZED', message: 'Empty authorization token.' });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse(500, {
      code: 'PF299_MISCONFIGURED',
      message: 'Server environment is missing required Supabase configuration.',
    });
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse(400, { code: 'PF140_MALFORMED', message: 'Expected JSON object body.' });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { code: 'PF140_MALFORMED', message: 'Invalid JSON request body.' });
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // 1. Cryptographically verify JWT against GoTrue Auth server.
  const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
  if (userErr || !userData.user) {
    return jsonResponse(401, {
      code: 'PF205_UNAUTHORIZED',
      message: 'Invalid or expired access token.',
    });
  }

  const user = userData.user;
  const jwtClaims = decodeJwtPayload(token);

  // 2. Fetch authoritative MFA factor status via Admin API (never trust client assertions).
  const { data: adminUserData, error: adminErr } = await supabaseAdmin.auth.admin.getUserById(
    user.id,
  );
  if (adminErr || !adminUserData.user) {
    return jsonResponse(500, {
      code: 'PF299_ADMIN_LOOKUP_FAILED',
      message: 'Failed to inspect account MFA factors.',
    });
  }

  const verdict = evaluateAccountDeletionPolicy({
    userId: user.id,
    userEmail: user.email,
    confirmEmail: body.confirm_email,
    jwtClaims,
    mfaFactors: (adminUserData.user.factors ?? []).map((f) => ({
      id: f.id,
      factor_type: f.factor_type,
      status: f.status,
    })),
    nowUnixSeconds: Math.floor(Date.now() / 1000),
  });

  if (!verdict.ok) {
    return jsonResponse(verdict.status, { code: verdict.code, message: verdict.message });
  }

  // 3. Execute atomic Postgres ledger-ownership & user-data deletion transaction.
  const { data: deletionSummary, error: rpcErr } = await supabaseAdmin
    .schema('api')
    .rpc('execute_account_deletion_v1', { target_user_id: user.id });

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

  // 4. Hard-delete auth.users record (idempotent if retried after DB commit).
  const { error: deleteUserErr } = await supabaseAdmin.auth.admin.deleteUser(user.id, false);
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
});
