import { describe, expect, it, vi } from 'vitest';
import {
  disableBrowserPush,
  enableBrowserPush,
  resolvePushStatus,
  type BrowserPushSubscription,
  type PushEnvironment,
} from '../../src/push/browser.js';
import { err, ok } from '../../src/public/errors.js';

function createFakeSub(
  endpoint = 'https://fcm.googleapis.com/fcm/send/abc',
): BrowserPushSubscription {
  return {
    endpoint,
    toJSON: () => ({ endpoint, keys: { p256dh: 'p256dh-key-value-123456', auth: 'auth-key-123' } }),
    unsubscribe: vi.fn(async () => true),
  };
}

function createFakeEnv(overrides: Partial<PushEnvironment> = {}): PushEnvironment {
  let disabled = false;
  return {
    isSecureContext: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130',
    isIos: false,
    isStandalone: false,
    hasSupport: true,
    getPermission: () => 'default',
    requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
    getSubscription: vi.fn(async () => null),
    subscribe: vi.fn(async () => createFakeSub()),
    getOrigin: () => 'https://svitlosk.pages.dev',
    isDisabledMarked: () => disabled,
    setDisabledMarked: (v) => {
      disabled = v;
    },
    ...overrides,
  };
}

describe('resolvePushStatus', () => {
  it('covers unsupported, needs_ios_install, denied, disabled, default, lost, subscribed', async () => {
    const check = vi.fn(async () => ok<'subscribed' | 'lost' | 'unknown'>('subscribed'));

    expect(await resolvePushStatus(createFakeEnv({ hasSupport: false }), check)).toEqual(
      ok('unsupported'),
    );
    expect(
      await resolvePushStatus(createFakeEnv({ isIos: true, isStandalone: false }), check),
    ).toEqual(ok('needs_ios_install'));
    expect(
      await resolvePushStatus(createFakeEnv({ getPermission: () => 'denied' }), check),
    ).toEqual(ok('denied'));
    expect(
      await resolvePushStatus(
        createFakeEnv({ getPermission: () => 'granted', isDisabledMarked: () => true }),
        check,
      ),
    ).toEqual(ok('disabled'));
    expect(
      await resolvePushStatus(createFakeEnv({ getPermission: () => 'default' }), check),
    ).toEqual(ok('default'));
    expect(
      await resolvePushStatus(
        createFakeEnv({ getPermission: () => 'granted', getSubscription: async () => null }),
        check,
      ),
    ).toEqual(ok('lost'));

    const sub = createFakeSub();
    expect(
      await resolvePushStatus(
        createFakeEnv({ getPermission: () => 'granted', getSubscription: async () => sub }),
        check,
      ),
    ).toEqual(ok('subscribed'));
  });
});

describe('enableBrowserPush / disableBrowserPush', () => {
  it('blocks iOS non-standalone without requesting permission', async () => {
    const reqPerm = vi.fn(async () => 'granted' as NotificationPermission);
    const env = createFakeEnv({ isIos: true, isStandalone: false, requestPermission: reqPerm });
    const res = await enableBrowserPush(env, 'BEl6', vi.fn());
    expect(res).toMatchObject({ ok: false, error: { code: 'PUSH_IOS_INSTALL_REQUIRED' } });
    expect(reqPerm).not.toHaveBeenCalled();
  });

  it('registers subscription and clears disabled marker on success', async () => {
    const env = createFakeEnv();
    env.setDisabledMarked(true);
    const register = vi.fn(async () => ok({ status: 'subscribed' }));

    const res = await enableBrowserPush(env, 'BEl6', register);
    expect(res).toEqual(ok('subscribed'));
    expect(env.isDisabledMarked()).toBe(false);
    expect(register).toHaveBeenCalledOnce();
  });

  it('disablePush unsubscribes locally and sets disabled even if network detach fails', async () => {
    const sub = createFakeSub();
    const env = createFakeEnv({ getPermission: () => 'granted', getSubscription: async () => sub });
    const detach = vi.fn(async () => err({ code: 'NETWORK_ERROR' as const }));

    const res = await disableBrowserPush(env, detach);
    expect(res).toEqual(ok('disabled'));
    expect(env.isDisabledMarked()).toBe(true);
    expect(sub.unsubscribe).toHaveBeenCalledOnce();
  });
});
