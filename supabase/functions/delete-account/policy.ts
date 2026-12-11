/**
 * Pure policy evaluation for the `delete-account` Edge Function
 * (docs/specs/authentication-and-account-lifecycle.md §6.3, ADR-0020).
 *
 * Shared between Deno Edge runtime (`index.ts`) and Jest tests so every
 * re-authentication and conditional-MFA rule is cryptographically verifiable.
 */

export const REAUTH_MAX_AGE_SECONDS = 300; // 5 minutes
export const MAX_CLOCK_SKEW_SECONDS = 60;

export interface JwtAmrEntry {
  readonly method: string;
  readonly timestamp: number;
}

export interface VerifiedJwtClaims {
  readonly sub: string;
  readonly aal?: string;
  readonly amr?: readonly JwtAmrEntry[];
}

export interface UserMfaFactor {
  readonly id: string;
  readonly factor_type: string;
  readonly status: string;
}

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

export function decodeJwtPayload(token: string): VerifiedJwtClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = base64.length % 4 === 0 ? '' : '='.repeat(4 - (base64.length % 4));
    const json =
      typeof atob === 'function'
        ? atob(base64 + pad)
        : Buffer.from(base64 + pad, 'base64').toString('utf8');
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (typeof parsed.sub !== 'string' || parsed.sub.length === 0) {
      return null;
    }
    const amrRaw = Array.isArray(parsed.amr) ? parsed.amr : [];
    const amr: JwtAmrEntry[] = [];
    for (const item of amrRaw) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).method === 'string' &&
        typeof (item as Record<string, unknown>).timestamp === 'number'
      ) {
        amr.push({
          method: (item as { method: string }).method,
          timestamp: (item as { timestamp: number }).timestamp,
        });
      }
    }
    return {
      sub: parsed.sub,
      aal: typeof parsed.aal === 'string' ? parsed.aal : undefined,
      amr,
    };
  } catch {
    return null;
  }
}

function hasFreshAmrMethod(
  amr: readonly JwtAmrEntry[] | undefined,
  method: string,
  nowSec: number,
): boolean {
  if (!amr) {
    return false;
  }
  return amr.some(
    (entry) =>
      entry.method.toLowerCase() === method &&
      entry.timestamp >= nowSec - REAUTH_MAX_AGE_SECONDS &&
      entry.timestamp <= nowSec + MAX_CLOCK_SKEW_SECONDS,
  );
}

/**
 * Evaluates confirmation email, fresh interactive OAuth `amr` (≤ 5 min),
 * and conditional `aal2` + fresh `totp` `amr` ONLY when ≥ 1 verified TOTP factor exists.
 * Non-MFA users (or users with only unverified/abandoned enrollments) succeed at `aal1`.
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

  const hasFreshOAuth = hasFreshAmrMethod(params.jwtClaims.amr, 'oauth', params.nowUnixSeconds);
  if (!hasFreshOAuth) {
    return {
      ok: false,
      status: 403,
      code: 'PF300_REAUTH_REQUIRED',
      message: 'Recent interactive Google re-authentication (within 5 minutes) is required.',
    };
  }

  const verifiedTotpFactors = params.mfaFactors.filter(
    (f) => f.factor_type === 'totp' && f.status === 'verified',
  );

  if (verifiedTotpFactors.length === 0) {
    // Non-MFA user: aal1 with fresh OAuth amr is explicitly accepted (never block non-MFA users).
    return { ok: true, requiredAal: 'aal1' };
  }

  const hasFreshTotp = hasFreshAmrMethod(params.jwtClaims.amr, 'totp', params.nowUnixSeconds);
  if (params.jwtClaims.aal !== 'aal2' || !hasFreshTotp) {
    return {
      ok: false,
      status: 403,
      code: 'PF302_MFA_REQUIRED',
      message: 'Fresh TOTP MFA verification (aal2 within 5 minutes) is required.',
    };
  }

  return { ok: true, requiredAal: 'aal2' };
}
