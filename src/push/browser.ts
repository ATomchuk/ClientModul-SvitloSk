import type { PushStatus, Result } from '../public/types.js';
import { err, ok } from '../public/errors.js';

export const PUSH_DISABLED_KEY = 'svitlosk2:push_disabled';

export interface PushSubscriptionData {
  endpoint: string;
  p256dh: string;
  auth: string;
  origin: string;
  userAgent: string;
}

export interface BrowserPushSubscription {
  readonly endpoint: string;
  toJSON(): { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  unsubscribe(): Promise<boolean>;
}

export interface PushEnvironment {
  isSecureContext: boolean;
  userAgent: string;
  isIos: boolean;
  isStandalone: boolean;
  hasSupport: boolean;
  getPermission(): NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  getSubscription(): Promise<BrowserPushSubscription | null>;
  subscribe(vapidPublicKey: string): Promise<BrowserPushSubscription>;
  getOrigin(): string;
  isDisabledMarked(): boolean;
  setDisabledMarked(disabled: boolean): void;
}

export function base64urlToUint8Array(base64url: string): Uint8Array {
  const padding = '='.repeat((4 - (base64url.length % 4)) % 4);
  const base64 = (base64url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

export function detectPlatform(userAgent: string): 'android' | 'ios' | 'desktop' | 'other' {
  const ua = userAgent.toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/android/.test(ua)) return 'android';
  if (/windows|macintosh|linux/.test(ua)) return 'desktop';
  return 'other';
}

export function extractSubscriptionData(
  sub: BrowserPushSubscription,
  env: PushEnvironment,
): PushSubscriptionData {
  const json = sub.toJSON();
  return {
    endpoint: json.endpoint ?? sub.endpoint,
    p256dh: json.keys?.p256dh ?? '',
    auth: json.keys?.auth ?? '',
    origin: env.getOrigin(),
    userAgent: env.userAgent.slice(0, 512),
  };
}

async function getReadyRegistration(timeoutMs = 5000): Promise<ServiceWorkerRegistration | null> {
  const existing = await navigator.serviceWorker.getRegistration();
  if (!existing) {
    return null;
  }
  if (existing.active) {
    return existing;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error('TIMEOUT');
          timeoutErr.name = 'AbortError';
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createBrowserPushEnvironment(): PushEnvironment {
  const hasWindow = typeof window !== 'undefined' && typeof navigator !== 'undefined';
  const ua = hasWindow ? navigator.userAgent : '';
  const isIos =
    hasWindow &&
    (/iPad|iPhone|iPod/.test(ua) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
  const isStandalone =
    hasWindow &&
    (window.matchMedia?.('(display-mode: standalone)').matches === true ||
      (navigator as unknown as { standalone?: boolean }).standalone === true);
  const hasSupport =
    hasWindow &&
    window.isSecureContext &&
    'Notification' in window &&
    'serviceWorker' in navigator &&
    'PushManager' in window;

  return {
    isSecureContext: hasWindow ? window.isSecureContext : false,
    userAgent: ua,
    isIos,
    isStandalone,
    hasSupport,
    getPermission: () =>
      hasWindow && 'Notification' in window ? Notification.permission : 'denied',
    requestPermission: async () => Notification.requestPermission(),
    getSubscription: async () => {
      const reg = await getReadyRegistration();
      if (!reg) return null;
      return reg.pushManager.getSubscription();
    },
    subscribe: async (vapidPublicKey: string) => {
      const reg = await getReadyRegistration();
      if (!reg) {
        throw new Error('SW_NOT_REGISTERED');
      }
      const key = base64urlToUint8Array(vapidPublicKey);
      return reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key as BufferSource,
      });
    },
    getOrigin: () => (hasWindow ? window.location.origin : ''),
    isDisabledMarked: () => {
      try {
        return hasWindow && window.localStorage.getItem(PUSH_DISABLED_KEY) === '1';
      } catch {
        return false;
      }
    },
    setDisabledMarked: (disabled: boolean) => {
      try {
        if (!hasWindow) return;
        if (disabled) window.localStorage.setItem(PUSH_DISABLED_KEY, '1');
        else window.localStorage.removeItem(PUSH_DISABLED_KEY);
      } catch {
        // Ignore storage errors (private browsing).
      }
    },
  };
}

export async function resolvePushStatus(
  env: PushEnvironment,
  checkServer: (endpoint: string) => Promise<Result<'subscribed' | 'lost' | 'unknown'>>,
): Promise<Result<PushStatus>> {
  if (!env.hasSupport) {
    if (env.isIos && !env.isStandalone) return ok('needs_ios_install');
    return ok('unsupported');
  }
  if (env.isIos && !env.isStandalone) {
    return ok('needs_ios_install');
  }
  const permission = env.getPermission();
  if (permission === 'denied') {
    return ok('denied');
  }
  if (env.isDisabledMarked()) {
    return ok('disabled');
  }
  if (permission !== 'granted') {
    return ok('default');
  }
  let sub: BrowserPushSubscription | null;
  try {
    sub = await env.getSubscription();
  } catch (e) {
    const isTimeout = e instanceof Error && e.name === 'AbortError';
    return err({ code: isTimeout ? 'TIMEOUT' : 'INTERNAL', retryable: isTimeout });
  }
  if (!sub) {
    return ok('lost');
  }
  const serverRes = await checkServer(sub.endpoint);
  if (!serverRes.ok) {
    return serverRes;
  }
  return ok(serverRes.data === 'subscribed' ? 'subscribed' : 'lost');
}

export async function enableBrowserPush(
  env: PushEnvironment,
  vapidPublicKey: string,
  register: (
    data: PushSubscriptionData,
    platform: 'android' | 'ios' | 'desktop' | 'other',
  ) => Promise<Result<{ status: string }>>,
): Promise<Result<PushStatus>> {
  if (env.isIos && !env.isStandalone) {
    return err({ code: 'PUSH_IOS_INSTALL_REQUIRED' });
  }
  if (!env.hasSupport) {
    return err({ code: 'PUSH_UNSUPPORTED' });
  }
  if (env.getPermission() === 'denied') {
    return err({ code: 'PUSH_PERMISSION_DENIED', details: { reason: 'denied' } });
  }
  let permission: NotificationPermission;
  try {
    permission = await env.requestPermission();
  } catch {
    return err({ code: 'PUSH_PERMISSION_DENIED', details: { reason: 'dismissed' } });
  }
  if (permission !== 'granted') {
    return err({
      code: 'PUSH_PERMISSION_DENIED',
      details: { reason: permission === 'denied' ? 'denied' : 'dismissed' },
    });
  }

  let sub: BrowserPushSubscription | null;
  try {
    sub = await env.getSubscription();
    if (!sub) {
      sub = await env.subscribe(vapidPublicKey);
    }
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      return err({ code: 'TIMEOUT', retryable: true });
    }
    if (e instanceof Error && e.message === 'SW_NOT_REGISTERED') {
      return err({ code: 'PUSH_UNSUPPORTED', details: { reason: 'sw_not_registered' } });
    }
    return err({ code: 'INTERNAL' });
  }
  const regRes = await register(extractSubscriptionData(sub, env), detectPlatform(env.userAgent));
  if (!regRes.ok) {
    return regRes;
  }
  env.setDisabledMarked(false);
  return ok('subscribed');
}

export async function disableBrowserPush(
  env: PushEnvironment,
  detach: (endpoint: string) => Promise<Result<unknown>>,
): Promise<Result<PushStatus>> {
  env.setDisabledMarked(true);
  if (env.hasSupport) {
    const sub = await env.getSubscription().catch(() => null);
    if (sub) {
      // Best-effort server detach; always unsubscribe locally even if network fails.
      await detach(sub.endpoint).catch(() => undefined);
      await sub.unsubscribe().catch(() => undefined);
    }
  }
  return ok('disabled');
}
