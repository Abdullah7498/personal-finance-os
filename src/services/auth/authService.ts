import type { Session, SupabaseClient, User } from '@supabase/supabase-js';
import * as SecureStore from 'expo-secure-store';

import { createMonotonicUuidv7Generator } from '@/core/ids';
import { logger } from '@/lib/logger';
import { expoRandomBytes } from '@/services/security';
import { getSupabaseClient, getSupabaseEnvConfig } from './supabaseClient';

const ACTIVE_IDENTITY_KEY = 'pfos.auth.active_identity';
const DEVICE_ID_KEY = 'pfos.device_id';
const CLAIM_PROMPT_PREFIX = 'pfos.claim_prompted.';
export const AUTH_CALLBACK_URL = 'pfos://auth/callback';
export const EMAIL_VERIFICATION_REDIRECT_URL =
  'https://landing-liart-six-33.vercel.app/auth/verified.html';

export interface StoredAuthIdentity {
  readonly userId: string;
  readonly email: string | null;
  readonly displayName: string | null;
}

export interface AuthProviderCapabilities {
  readonly googleEnabled: boolean;
  readonly emailEnabled: boolean;
  readonly mailerAutoconfirm: boolean;
}

export interface AuthActionResult {
  readonly ok: boolean;
  readonly session?: Session | null;
  readonly user?: User | null;
  readonly needsEmailConfirmation?: boolean;
  readonly errorMessage?: string;
}

export interface DeleteAccountResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
}

export type SecureStoreLike = Pick<
  typeof SecureStore,
  'getItemAsync' | 'setItemAsync' | 'deleteItemAsync'
>;

export function extractAuthIdentity(user: User | null | undefined): StoredAuthIdentity | null {
  if (!user || !user.id) {
    return null;
  }
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
  const rawName =
    typeof meta.display_name === 'string'
      ? meta.display_name
      : typeof meta.full_name === 'string'
        ? meta.full_name
        : typeof meta.name === 'string'
          ? meta.name
          : null;
  return {
    userId: user.id,
    email: user.email ?? null,
    displayName: rawName ? rawName.trim() : null,
  };
}

export async function loadStoredAuthIdentity(
  store: SecureStoreLike = SecureStore,
): Promise<StoredAuthIdentity | null> {
  try {
    const raw = await store.getItemAsync(ACTIVE_IDENTITY_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<StoredAuthIdentity>;
    if (!parsed || typeof parsed.userId !== 'string' || parsed.userId.length === 0) {
      return null;
    }
    return {
      userId: parsed.userId,
      email: typeof parsed.email === 'string' ? parsed.email : null,
      displayName: typeof parsed.displayName === 'string' ? parsed.displayName : null,
    };
  } catch {
    return null;
  }
}

export async function saveStoredAuthIdentity(
  identity: StoredAuthIdentity,
  store: SecureStoreLike = SecureStore,
): Promise<void> {
  await store.setItemAsync(ACTIVE_IDENTITY_KEY, JSON.stringify(identity));
}

export async function clearStoredAuthIdentity(store: SecureStoreLike = SecureStore): Promise<void> {
  await store.deleteItemAsync(ACTIVE_IDENTITY_KEY);
}

export async function getOrCreateStableDeviceId(
  store: SecureStoreLike = SecureStore,
  randomBytes: (size: number) => Uint8Array = expoRandomBytes,
): Promise<string> {
  const existing = await store.getItemAsync(DEVICE_ID_KEY);
  if (existing && /^[0-9a-f-]{36}$/i.test(existing)) {
    return existing.toLowerCase();
  }
  const created = createMonotonicUuidv7Generator(randomBytes)().toLowerCase();
  await store.setItemAsync(DEVICE_ID_KEY, created);
  return created;
}

export async function hasHandledClaimPrompt(
  userId: string,
  store: SecureStoreLike = SecureStore,
): Promise<boolean> {
  const value = await store.getItemAsync(`${CLAIM_PROMPT_PREFIX}${userId}`);
  return value === 'claimed' || value === 'dismissed';
}

export async function markClaimPromptHandled(
  userId: string,
  status: 'claimed' | 'dismissed',
  store: SecureStoreLike = SecureStore,
): Promise<void> {
  await store.setItemAsync(`${CLAIM_PROMPT_PREFIX}${userId}`, status);
}

export async function fetchAuthProviderCapabilities(
  fetchImpl: typeof fetch = fetch,
): Promise<AuthProviderCapabilities> {
  const env = getSupabaseEnvConfig();
  if (!env) {
    return { googleEnabled: false, emailEnabled: true, mailerAutoconfirm: false };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetchImpl(`${env.url}/auth/v1/settings`, {
      method: 'GET',
      headers: { apikey: env.key },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { googleEnabled: false, emailEnabled: true, mailerAutoconfirm: false };
    }
    const json = (await res.json()) as {
      external?: { google?: boolean; email?: boolean };
      mailer_autoconfirm?: boolean;
    };
    return {
      googleEnabled: Boolean(json.external?.google),
      emailEnabled: json.external?.email ?? true,
      mailerAutoconfirm: Boolean(json.mailer_autoconfirm),
    };
  } catch {
    return { googleEnabled: false, emailEnabled: true, mailerAutoconfirm: false };
  } finally {
    clearTimeout(timer);
  }
}

export async function signInWithEmail(
  email: string,
  password: string,
  client: SupabaseClient | null = getSupabaseClient(),
): Promise<AuthActionResult> {
  if (!client) {
    return { ok: false, errorMessage: 'Supabase is not configured in this build.' };
  }
  const trimmedEmail = email.trim();
  if (!trimmedEmail || !password) {
    return { ok: false, errorMessage: 'Email and password are required.' };
  }
  try {
    const { data, error } = await client.auth.signInWithPassword({
      email: trimmedEmail,
      password,
    });
    if (error) {
      return { ok: false, errorMessage: error.message };
    }
    const identity = extractAuthIdentity(data.user);
    if (identity) {
      await saveStoredAuthIdentity(identity);
    }
    return {
      ok: true,
      session: data.session ?? null,
      user: data.user ?? null,
    };
  } catch (err) {
    logger.warn('auth.service', 'sign_in_email_failed', {
      message: err instanceof Error ? err.message : 'unknown',
    });
    return {
      ok: false,
      errorMessage: 'Unable to reach authentication server. You can continue offline.',
    };
  }
}

export async function signUpWithEmail(
  email: string,
  password: string,
  displayName?: string,
  client: SupabaseClient | null = getSupabaseClient(),
): Promise<AuthActionResult> {
  if (!client) {
    return { ok: false, errorMessage: 'Supabase is not configured in this build.' };
  }
  const trimmedEmail = email.trim();
  if (!trimmedEmail || password.length < 8) {
    return {
      ok: false,
      errorMessage: 'Enter a valid email and a password of at least 8 characters.',
    };
  }
  try {
    const trimmedName = displayName?.trim();
    const { data, error } = await client.auth.signUp({
      email: trimmedEmail,
      password,
      options: {
        emailRedirectTo: EMAIL_VERIFICATION_REDIRECT_URL,
        ...(trimmedName ? { data: { display_name: trimmedName } } : {}),
      },
    });
    if (error) {
      return { ok: false, errorMessage: error.message };
    }
    if (!data.session && data.user) {
      return {
        ok: true,
        session: null,
        user: data.user,
        needsEmailConfirmation: true,
      };
    }
    const identity = extractAuthIdentity(data.user);
    if (identity) {
      await saveStoredAuthIdentity(identity);
    }
    return {
      ok: true,
      session: data.session ?? null,
      user: data.user ?? null,
      needsEmailConfirmation: false,
    };
  } catch (err) {
    logger.warn('auth.service', 'sign_up_email_failed', {
      message: err instanceof Error ? err.message : 'unknown',
    });
    return {
      ok: false,
      errorMessage: 'Unable to reach authentication server. Try again when online.',
    };
  }
}

export async function startGoogleOAuthPkce(
  redirectTo: string = AUTH_CALLBACK_URL,
  client: SupabaseClient | null = getSupabaseClient(),
): Promise<{ ok: boolean; url?: string; errorMessage?: string }> {
  if (!client) {
    return { ok: false, errorMessage: 'Supabase is not configured in this build.' };
  }
  try {
    const { data, error } = await client.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo,
        skipBrowserRedirect: true,
      },
    });
    if (error || !data?.url) {
      return { ok: false, errorMessage: error?.message ?? 'Unable to start Google sign-in.' };
    }
    return { ok: true, url: data.url };
  } catch (err) {
    logger.warn('auth.service', 'google_oauth_start_failed', {
      message: err instanceof Error ? err.message : 'unknown',
    });
    return { ok: false, errorMessage: 'Unable to start Google sign-in.' };
  }
}

export async function completeOAuthCallback(
  callbackUrl: string,
  client: SupabaseClient | null = getSupabaseClient(),
): Promise<AuthActionResult> {
  if (!client) {
    return { ok: false, errorMessage: 'Supabase is not configured in this build.' };
  }
  try {
    const parsed = new URL(callbackUrl);
    const code = parsed.searchParams.get('code');
    if (!code) {
      return { ok: false, errorMessage: 'Missing authorization code in callback URL.' };
    }
    const { data, error } = await client.auth.exchangeCodeForSession(code);
    if (error) {
      return { ok: false, errorMessage: error.message };
    }
    if (!data.session || !data.user) {
      return { ok: false, errorMessage: 'Sign-in could not be completed. Please sign in again.' };
    }
    const identity = extractAuthIdentity(data.user);
    if (identity) {
      await saveStoredAuthIdentity(identity);
    }
    return {
      ok: true,
      session: data.session ?? null,
      user: data.user ?? null,
    };
  } catch (err) {
    logger.warn('auth.service', 'oauth_callback_failed', {
      message: err instanceof Error ? err.message : 'unknown',
    });
    return { ok: false, errorMessage: 'Failed to complete sign-in callback.' };
  }
}

/**
 * Signs out of the Supabase session and clears the active identity pointer,
 * while intentionally preserving the user's encrypted SQLCipher database and receipts.
 */
export async function signOutPreservingLocalData(
  client: SupabaseClient | null = getSupabaseClient(),
): Promise<void> {
  try {
    if (client) {
      await client.auth.signOut({ scope: 'local' });
    }
  } catch (err) {
    logger.warn('auth.service', 'sign_out_local_fallback', {
      message: err instanceof Error ? err.message : 'unknown',
    });
  }
  await clearStoredAuthIdentity();
}

export async function callDeleteAccountEdgeFunction(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DeleteAccountResult> {
  const env = getSupabaseEnvConfig();
  if (!env) {
    return { ok: false, code: 'NOT_CONFIGURED', message: 'Supabase is not configured.' };
  }
  try {
    const res = await fetchImpl(`${env.url}/functions/v1/delete-account`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        apikey: env.key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ confirmation: 'DELETE' }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      code?: string;
      error?: string;
      message?: string;
    };
    if (!res.ok) {
      return {
        ok: false,
        code: body.code ?? body.error ?? `HTTP_${res.status}`,
        message: body.message ?? `Account deletion failed (${res.status}).`,
      };
    }
    return { ok: true };
  } catch (err) {
    logger.warn('auth.service', 'delete_account_network_error', {
      message: err instanceof Error ? err.message : 'unknown',
    });
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      message: 'Network connection required to delete your cloud account.',
    };
  }
}
