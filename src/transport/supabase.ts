import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { ApiError, Result } from '../public/types.js';
import { err, normalizeRpcError, ok } from '../public/errors.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SvitloskSupabaseClient = SupabaseClient<any, 'public', 'svitlosk2'>;

export interface Transport {
  readonly supabase: SvitloskSupabaseClient;
  callRpc<T>(fn: string, params?: Record<string, unknown>): Promise<Result<T>>;
  callEdge<T>(fn: string, body?: Record<string, unknown>): Promise<Result<T>>;
  getSessionAccessToken(): Promise<string | null>;
  signInWithOAuth(redirectTo?: string): Promise<Result<{ redirecting: true }>>;
  signOut(): Promise<Result<{ signedOut: true }>>;
  onAuthStateChange(cb: () => void): () => void;
  dispose?(): void;
}

export function createSupabaseTransport(
  supabaseUrl: string,
  supabaseAnonKey: string,
  requestTimeoutMs = 15000,
): Transport {
  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    db: { schema: 'svitlosk2' },
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  });

  async function withTimeout<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            const abortErr = new Error('TIMEOUT');
            abortErr.name = 'AbortError';
            reject(abortErr);
          }, requestTimeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function callRpc<T>(fn: string, params?: Record<string, unknown>): Promise<Result<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const builder = supabase.rpc(fn, params ?? {});
      const abortable = builder as { abortSignal?: (signal: AbortSignal) => typeof builder };
      const query =
        typeof abortable.abortSignal === 'function'
          ? abortable.abortSignal(controller.signal)
          : builder;
      const response = await withTimeout(Promise.resolve(query));
      if (response.error) {
        return err(normalizeRpcError(response.error));
      }
      return ok(response.data as T);
    } catch (e) {
      return err(normalizeRpcError(e));
    } finally {
      clearTimeout(timer);
    }
  }

  async function getSessionAccessToken(): Promise<string | null> {
    try {
      const { data } = await supabase.auth.getSession();
      return data.session?.access_token ?? null;
    } catch {
      return null;
    }
  }

  async function callEdge<T>(fn: string, body?: Record<string, unknown>): Promise<Result<T>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const token = await getSessionAccessToken();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        apikey: supabaseAnonKey,
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }

      const url = `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/${fn}`;
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body ?? {}),
        signal: controller.signal,
      });

      const json = (await res.json().catch(() => null)) as
        { ok: true; data: T } | { ok: false; error: ApiError } | null;

      if (json && json.ok === true) {
        return ok(json.data);
      }
      if (json && json.ok === false && json.error) {
        return err(json.error);
      }
      return err(normalizeRpcError({ status: res.status }));
    } catch (e) {
      return err(normalizeRpcError(e));
    } finally {
      clearTimeout(timer);
    }
  }

  async function signInWithOAuth(redirectTo?: string): Promise<Result<{ redirecting: true }>> {
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: redirectTo ? { redirectTo } : undefined,
      });
      if (error) {
        return err(normalizeRpcError(error));
      }
      return ok({ redirecting: true });
    } catch (e) {
      return err(normalizeRpcError(e));
    }
  }

  async function signOut(): Promise<Result<{ signedOut: true }>> {
    try {
      const { error } = await supabase.auth.signOut({ scope: 'local' });
      if (error) {
        return err(normalizeRpcError(error));
      }
      return ok({ signedOut: true });
    } catch (e) {
      return err(normalizeRpcError(e));
    }
  }

  function onAuthStateChange(cb: () => void): () => void {
    const { data } = supabase.auth.onAuthStateChange(() => cb());
    return () => data.subscription.unsubscribe();
  }

  function dispose(): void {
    try {
      void supabase.auth.stopAutoRefresh();
    } catch {
      // Ignore cleanup errors.
    }
    try {
      void supabase.removeAllChannels();
    } catch {
      // Ignore cleanup errors.
    }
  }

  return {
    supabase,
    callRpc,
    callEdge,
    getSessionAccessToken,
    signInWithOAuth,
    signOut,
    onAuthStateChange,
    dispose,
  };
}
