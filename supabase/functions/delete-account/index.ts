// Personal Finance OS — Account Deletion Edge Function (service_role)
// Refs: docs/specs/authentication-and-account-lifecycle.md §6, security-model.md §5.3, ADR-0020.
//
// Security defense-in-depth:
// 1. Gateway `verify_jwt = true` in `supabase/config.toml`.
// 2. Independent ES256 JWKS verification (`createJwksJwtVerifier`) checking `iss`, `aud`, `role`, `exp`, `nbf`, `sub`.
// 3. Live GoTrue session-revocation check (`supabaseAdmin.auth.getUser(token)`).
// 4. Server-side MFA factor lookup (`auth.admin.getUserById`) + strict `auth_time`, `amr`, and conditional `aal2`/`totp` checks.
// 5. Atomic Postgres `api.execute_account_deletion_v1` using strictly the verified JWT `sub`.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.120.0';
import {
  createJwksJwtVerifier,
  handleDeleteAccountRequest,
  jsonResponse,
  type DeleteAccountAdminClient,
  type JwtVerifier,
} from './policy.ts';

let cachedJwtVerifier: JwtVerifier | null = null;
let cachedSupabaseUrl: string | null = null;

function getOrCreateVerifier(supabaseUrl: string): JwtVerifier {
  if (!cachedJwtVerifier || cachedSupabaseUrl !== supabaseUrl) {
    cachedJwtVerifier = createJwksJwtVerifier({ supabaseUrl });
    cachedSupabaseUrl = supabaseUrl;
  }
  return cachedJwtVerifier;
}

Deno.serve(async (req: Request): Promise<Response> => {
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse(500, {
      code: 'PF299_MISCONFIGURED',
      message: 'Server environment is missing required Supabase configuration.',
    });
  }

  let jwtVerifier: JwtVerifier;
  try {
    jwtVerifier = getOrCreateVerifier(supabaseUrl);
  } catch {
    return jsonResponse(500, {
      code: 'PF299_MISCONFIGURED',
      message: 'Server SUPABASE_URL configuration is invalid.',
    });
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const adminClient: DeleteAccountAdminClient = {
    async getUser(token: string) {
      const { data, error } = await supabaseAdmin.auth.getUser(token);
      return {
        data: {
          user: data.user ? { id: data.user.id, email: data.user.email } : null,
        },
        error: error ? { message: error.message } : null,
      };
    },
    async getUserById(userId: string) {
      const { data, error } = await supabaseAdmin.auth.admin.getUserById(userId);
      return {
        data: {
          user: data.user
            ? {
                id: data.user.id,
                factors: (data.user.factors ?? []).map((f) => ({
                  id: f.id,
                  factor_type: f.factor_type,
                  status: f.status,
                })),
              }
            : null,
        },
        error: error ? { message: error.message } : null,
      };
    },
    async executeAccountDeletionRpc(targetUserId: string) {
      const { data, error } = await supabaseAdmin
        .schema('api')
        .rpc('execute_account_deletion_v1', { target_user_id: targetUserId });
      return {
        data,
        error: error ? { code: error.code, message: error.message } : null,
      };
    },
    async deleteUser(userId: string, shouldSoftDelete: boolean) {
      const { error } = await supabaseAdmin.auth.admin.deleteUser(userId, shouldSoftDelete);
      return {
        error: error ? { message: error.message } : null,
      };
    },
  };

  return handleDeleteAccountRequest(req, {
    jwtVerifier,
    adminClient,
  });
});
