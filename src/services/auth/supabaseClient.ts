import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import * as SecureStore from 'expo-secure-store';

const SESSION_KEY = 'pfos.auth.session';
const CHUNK_COUNT_SUFFIX = '.__chunks';
const CHUNK_SIZE = 1800;

export interface SecureKeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/**
 * Creates a SecureStore-backed storage adapter that chunks values >1800 bytes
 * so Supabase PKCE sessions fit safely within Android Keystore per-item limits.
 */
export function createSecureStoreStorage(
  adapter: Pick<
    typeof SecureStore,
    'getItemAsync' | 'setItemAsync' | 'deleteItemAsync'
  > = SecureStore,
): SecureKeyValueStorage {
  return {
    async getItem(key: string): Promise<string | null> {
      const countRaw = await adapter.getItemAsync(`${key}${CHUNK_COUNT_SUFFIX}`);
      if (countRaw) {
        const count = Number.parseInt(countRaw, 10);
        if (Number.isFinite(count) && count > 0) {
          const parts: string[] = [];
          for (let i = 0; i < count; i += 1) {
            const chunk = await adapter.getItemAsync(`${key}.${i}`);
            if (chunk === null) {
              return null;
            }
            parts.push(chunk);
          }
          return parts.join('');
        }
      }
      return adapter.getItemAsync(key);
    },

    async setItem(key: string, value: string): Promise<void> {
      // Clear any previous chunks first to avoid stale tail chunks on shrink
      const prevCountRaw = await adapter.getItemAsync(`${key}${CHUNK_COUNT_SUFFIX}`);
      const prevCount = prevCountRaw ? Number.parseInt(prevCountRaw, 10) : 0;

      if (value.length <= CHUNK_SIZE) {
        await adapter.setItemAsync(key, value);
        if (prevCount > 0) {
          await adapter.deleteItemAsync(`${key}${CHUNK_COUNT_SUFFIX}`);
          for (let i = 0; i < prevCount; i += 1) {
            await adapter.deleteItemAsync(`${key}.${i}`);
          }
        }
        return;
      }

      const chunks: string[] = [];
      for (let offset = 0; offset < value.length; offset += CHUNK_SIZE) {
        chunks.push(value.slice(offset, offset + CHUNK_SIZE));
      }
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        if (chunk !== undefined) {
          await adapter.setItemAsync(`${key}.${i}`, chunk);
        }
      }
      await adapter.setItemAsync(`${key}${CHUNK_COUNT_SUFFIX}`, String(chunks.length));
      await adapter.deleteItemAsync(key);
      for (let i = chunks.length; i < prevCount; i += 1) {
        await adapter.deleteItemAsync(`${key}.${i}`);
      }
    },

    async removeItem(key: string): Promise<void> {
      const countRaw = await adapter.getItemAsync(`${key}${CHUNK_COUNT_SUFFIX}`);
      const count = countRaw ? Number.parseInt(countRaw, 10) : 0;
      await adapter.deleteItemAsync(key);
      await adapter.deleteItemAsync(`${key}${CHUNK_COUNT_SUFFIX}`);
      for (let i = 0; i < count; i += 1) {
        await adapter.deleteItemAsync(`${key}.${i}`);
      }
    },
  };
}

export interface SupabaseEnvConfig {
  readonly url: string;
  readonly key: string;
}

export function getSupabaseEnvConfig(): SupabaseEnvConfig | null {
  const url = (process.env.EXPO_PUBLIC_SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
  const key = (
    process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
    process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ??
    ''
  ).trim();
  if (!url || !key) {
    return null;
  }
  return { url, key };
}

let cachedClient: SupabaseClient | null = null;
let cachedConfigKey: string | null = null;

export function getSupabaseClient(): SupabaseClient | null {
  const env = getSupabaseEnvConfig();
  if (!env) {
    return null;
  }
  const cacheKey = `${env.url}|${env.key}`;
  if (cachedClient && cachedConfigKey === cacheKey) {
    return cachedClient;
  }

  const storage = createSecureStoreStorage();
  cachedClient = createClient(env.url, env.key, {
    auth: {
      storage,
      storageKey: SESSION_KEY,
      flowType: 'pkce',
      detectSessionInUrl: false,
      persistSession: true,
      // Explicitly gated on AppState + connectivity so offline launches never log out
      autoRefreshToken: false,
    },
  });
  cachedConfigKey = cacheKey;
  return cachedClient;
}
