import {
  MAX_CLOCK_SKEW_SECONDS,
  REAUTH_MAX_AGE_SECONDS,
  decodeJwtPayload,
  evaluateAccountDeletionPolicy,
} from '../../supabase/functions/delete-account/policy';

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

describe('M4-A delete-account Edge Function policy (ADR-0020)', () => {
  const userId = '11111111-1111-7111-8111-111111111111';
  const userEmail = 'user@example.com';
  const nowSec = 1_800_000_000;

  it('decodes valid JWT claims including aal and amr entries', () => {
    const token = makeUnsignedJwt({
      sub: userId,
      aal: 'aal2',
      amr: [
        { method: 'oauth', timestamp: nowSec - 30 },
        { method: 'totp', timestamp: nowSec - 10 },
        { method: 'bad', timestamp: 'not-a-number' },
      ],
    });

    expect(decodeJwtPayload(token)).toEqual({
      sub: userId,
      aal: 'aal2',
      amr: [
        { method: 'oauth', timestamp: nowSec - 30 },
        { method: 'totp', timestamp: nowSec - 10 },
      ],
    });
  });

  it('returns null for malformed tokens or missing sub claim', () => {
    expect(decodeJwtPayload('not-a-jwt')).toBeNull();
    expect(decodeJwtPayload('a.!!!.c')).toBeNull();
    expect(decodeJwtPayload(makeUnsignedJwt({ aal: 'aal1' }))).toBeNull();
  });

  it('rejects missing claims or sub mismatch with 401 PF205_UNAUTHORIZED', () => {
    const missing = evaluateAccountDeletionPolicy({
      userId,
      userEmail,
      confirmEmail: userEmail,
      jwtClaims: null,
      mfaFactors: [],
      nowUnixSeconds: nowSec,
    });
    expect(missing).toMatchObject({ ok: false, status: 401, code: 'PF205_UNAUTHORIZED' });

    const mismatch = evaluateAccountDeletionPolicy({
      userId,
      userEmail,
      confirmEmail: userEmail,
      jwtClaims: { sub: '22222222-2222-7222-8222-222222222222', aal: 'aal1', amr: [] },
      mfaFactors: [],
      nowUnixSeconds: nowSec,
    });
    expect(mismatch).toMatchObject({ ok: false, status: 401, code: 'PF205_UNAUTHORIZED' });
  });

  it('rejects mismatched or missing confirmation email with 400 PF200_CONFIRMATION_MISMATCH', () => {
    const res = evaluateAccountDeletionPolicy({
      userId,
      userEmail,
      confirmEmail: 'wrong@example.com',
      jwtClaims: {
        sub: userId,
        aal: 'aal1',
        amr: [{ method: 'oauth', timestamp: nowSec - 10 }],
      },
      mfaFactors: [],
      nowUnixSeconds: nowSec,
    });
    expect(res).toMatchObject({ ok: false, status: 400, code: 'PF200_CONFIRMATION_MISMATCH' });
  });

  it('allows non-MFA user at aal1 with fresh OAuth amr (case-insensitive confirmation email)', () => {
    const res = evaluateAccountDeletionPolicy({
      userId,
      userEmail,
      confirmEmail: '  USER@EXAMPLE.COM  ',
      jwtClaims: {
        sub: userId,
        aal: 'aal1',
        amr: [{ method: 'oauth', timestamp: nowSec - REAUTH_MAX_AGE_SECONDS }],
      },
      mfaFactors: [],
      nowUnixSeconds: nowSec,
    });
    expect(res).toEqual({ ok: true, requiredAal: 'aal1' });
  });

  it('treats unverified/abandoned TOTP enrollment as non-MFA so user is never locked out', () => {
    const res = evaluateAccountDeletionPolicy({
      userId,
      userEmail,
      confirmEmail: userEmail,
      jwtClaims: {
        sub: userId,
        aal: 'aal1',
        amr: [{ method: 'oauth', timestamp: nowSec - 20 }],
      },
      mfaFactors: [{ id: 'f1', factor_type: 'totp', status: 'unverified' }],
      nowUnixSeconds: nowSec,
    });
    expect(res).toEqual({ ok: true, requiredAal: 'aal1' });
  });

  it('rejects stale or future-skewed OAuth amr with 403 PF300_REAUTH_REQUIRED', () => {
    const stale = evaluateAccountDeletionPolicy({
      userId,
      userEmail,
      confirmEmail: userEmail,
      jwtClaims: {
        sub: userId,
        aal: 'aal1',
        amr: [{ method: 'oauth', timestamp: nowSec - REAUTH_MAX_AGE_SECONDS - 1 }],
      },
      mfaFactors: [],
      nowUnixSeconds: nowSec,
    });
    expect(stale).toMatchObject({ ok: false, status: 403, code: 'PF300_REAUTH_REQUIRED' });

    const future = evaluateAccountDeletionPolicy({
      userId,
      userEmail,
      confirmEmail: userEmail,
      jwtClaims: {
        sub: userId,
        aal: 'aal1',
        amr: [{ method: 'oauth', timestamp: nowSec + MAX_CLOCK_SKEW_SECONDS + 1 }],
      },
      mfaFactors: [],
      nowUnixSeconds: nowSec,
    });
    expect(future).toMatchObject({ ok: false, status: 403, code: 'PF300_REAUTH_REQUIRED' });
  });

  it('requires aal2 AND fresh totp amr when user has a verified TOTP factor', () => {
    const verifiedFactors = [{ id: 'f1', factor_type: 'totp', status: 'verified' }];

    const aal1Rejected = evaluateAccountDeletionPolicy({
      userId,
      userEmail,
      confirmEmail: userEmail,
      jwtClaims: {
        sub: userId,
        aal: 'aal1',
        amr: [{ method: 'oauth', timestamp: nowSec - 15 }],
      },
      mfaFactors: verifiedFactors,
      nowUnixSeconds: nowSec,
    });
    expect(aal1Rejected).toMatchObject({ ok: false, status: 403, code: 'PF302_MFA_REQUIRED' });

    const staleTotpRejected = evaluateAccountDeletionPolicy({
      userId,
      userEmail,
      confirmEmail: userEmail,
      jwtClaims: {
        sub: userId,
        aal: 'aal2',
        amr: [
          { method: 'oauth', timestamp: nowSec - 15 },
          { method: 'totp', timestamp: nowSec - REAUTH_MAX_AGE_SECONDS - 5 },
        ],
      },
      mfaFactors: verifiedFactors,
      nowUnixSeconds: nowSec,
    });
    expect(staleTotpRejected).toMatchObject({ ok: false, status: 403, code: 'PF302_MFA_REQUIRED' });

    const freshAal2Allowed = evaluateAccountDeletionPolicy({
      userId,
      userEmail,
      confirmEmail: userEmail,
      jwtClaims: {
        sub: userId,
        aal: 'aal2',
        amr: [
          { method: 'oauth', timestamp: nowSec - 30 },
          { method: 'totp', timestamp: nowSec - 5 },
        ],
      },
      mfaFactors: verifiedFactors,
      nowUnixSeconds: nowSec,
    });
    expect(freshAal2Allowed).toEqual({ ok: true, requiredAal: 'aal2' });
  });
});
