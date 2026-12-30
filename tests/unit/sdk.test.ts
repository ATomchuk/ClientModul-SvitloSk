import { describe, expect, it, vi } from 'vitest';
import { init, SDK_VERSION } from '../../src/index.js';
import { err, ok } from '../../src/public/errors.js';
import type { Transport } from '../../src/transport/supabase.js';
import type { PushEnvironment } from '../../src/push/browser.js';
import type { AccessSnapshot, Location } from '../../src/public/types.js';

function createFakeTransport(overrides: Partial<Transport> = {}): Transport {
  return {
    supabase: {} as Transport['supabase'],
    callRpc: vi.fn(async (fn: string) => {
      if (fn === 'get_public_config') {
        return ok({
          schemaVersion: 1,
          consentVersion: '2026-12-29',
          limits: {
            maxLocations: 2,
            leadOptions: [10, 15, 20],
            locationNameMax: 30,
            feedbackTextMax: 2000,
          },
          serverTime: '2026-12-29T12:00:00.000Z',
        });
      }
      return ok(null);
    }) as Transport['callRpc'],
    callEdge: vi.fn(async () => ok(null)) as Transport['callEdge'],
    getSessionAccessToken: vi.fn(async () => 'fake-token'),
    signInWithOAuth: vi.fn(async () => ok({ redirecting: true as const })),
    signOut: vi.fn(async () => ok({ signedOut: true as const })),
    onAuthStateChange: vi.fn(() => () => undefined),
    ...overrides,
  };
}

function createFakePushEnv(overrides: Partial<PushEnvironment> = {}): PushEnvironment {
  let disabled = false;
  return {
    isSecureContext: true,
    userAgent: 'Chrome/130',
    isIos: false,
    isStandalone: false,
    hasSupport: true,
    getPermission: () => 'default',
    requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
    getSubscription: vi.fn(async () => null),
    subscribe: vi.fn(async () => ({
      endpoint: 'https://fcm.googleapis.com/fcm/send/1',
      toJSON: () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/1',
        keys: { p256dh: 'p', auth: 'a' },
      }),
      unsubscribe: async () => true,
    })),
    getOrigin: () => 'https://svitlosk.pages.dev',
    isDisabledMarked: () => disabled,
    setDisabledMarked: (v) => {
      disabled = v;
    },
    ...overrides,
  };
}

const config = {
  supabaseUrl: 'https://dimwhfvawforcvbzzvev.supabase.co',
  supabaseAnonKey: 'anon-key',
  vapidPublicKey: 'BEl6',
  appOrigin: 'https://svitlosk.pages.dev',
  redirectPath: '/account',
};

describe('SDK lifecycle & v0.2 contract', () => {
  it('exposes sdk.info after init and rejects incompatible schemaVersion', async () => {
    const t = createFakeTransport();
    const res = await init(config, { transport: t, pushEnv: createFakePushEnv() });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.info.sdkVersion).toBe(SDK_VERSION);
      expect(res.data.info.schemaVersion).toBe(1);
      expect(res.data.info.consentVersion).toBe('2026-12-29');
      expect(res.data.info.limits.maxLocations).toBe(2);
    }

    const incompatible = createFakeTransport({
      callRpc: vi.fn(async () =>
        ok({
          schemaVersion: 99,
          consentVersion: '2026-12-29',
          limits: {
            maxLocations: 2,
            leadOptions: [10, 15, 20],
            locationNameMax: 30,
            feedbackTextMax: 2000,
          },
          serverTime: '2026-12-29T12:00:00.000Z',
        }),
      ) as Transport['callRpc'],
    });
    const badRes = await init(config, { transport: incompatible, pushEnv: createFakePushEnv() });
    expect(badRes).toMatchObject({ ok: false, error: { code: 'SCHEMA_INCOMPATIBLE' } });
  });

  it('returns NETWORK_ERROR on getAccessState instead of guest', async () => {
    const t = createFakeTransport({
      callRpc: vi.fn(async (fn: string) => {
        if (fn === 'get_public_config') {
          return ok({
            schemaVersion: 1,
            consentVersion: '2026-12-29',
            limits: {
              maxLocations: 2,
              leadOptions: [10, 15, 20],
              locationNameMax: 30,
              feedbackTextMax: 2000,
            },
            serverTime: '2026-12-29T12:00:00.000Z',
          });
        }
        return err({ code: 'NETWORK_ERROR', retryable: true });
      }) as Transport['callRpc'],
    });

    const res = await init(config, { transport: t, pushEnv: createFakePushEnv() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const access = await res.data.getAccessState();
    expect(access).toEqual(err({ code: 'NETWORK_ERROR', retryable: true }));
  });

  it('supports instant deleteAccount and emits guest snapshot', async () => {
    const activeSnapshot: AccessSnapshot = {
      state: 'active',
      currentConsentVersion: '2026-12-29',
      acceptedConsentVersion: '2026-12-29',
      isConsentUpdate: false,
      inactivityWarningActive: true,
      inactivityDeletionAt: '2027-01-10T00:00:00.000Z',
    };
    const t = createFakeTransport({
      callRpc: vi.fn(async (fn: string) => {
        if (fn === 'get_public_config') {
          return ok({
            schemaVersion: 1,
            consentVersion: '2026-12-29',
            limits: {
              maxLocations: 2,
              leadOptions: [10, 15, 20],
              locationNameMax: 30,
              feedbackTextMax: 2000,
            },
            serverTime: '2026-12-29T12:00:00.000Z',
          });
        }
        if (fn === 'get_access_snapshot') return ok(activeSnapshot);
        return ok(null);
      }) as Transport['callRpc'],
      callEdge: vi.fn(async (fn: string) => {
        if (fn === 'delete-account') return ok({ deleted: true });
        return ok(null);
      }) as Transport['callEdge'],
    });

    const initRes = await init(config, { transport: t, pushEnv: createFakePushEnv() });
    expect(initRes.ok).toBe(true);
    if (!initRes.ok) return;
    const sdk = initRes.data;

    const events: AccessSnapshot[] = [];
    sdk.onAccessStateChange((s) => events.push(s));

    const snap = await sdk.getAccessState();
    expect(snap).toEqual(ok(activeSnapshot));

    const del = await sdk.deleteAccount();
    expect(del).toEqual(ok({ deleted: true }));
    expect(t.callEdge).toHaveBeenCalledWith('delete-account');
    expect(events[events.length - 1]?.state).toBe('guest');
  });

  it('emits onLocationsChange on createLocation and blocks calls after dispose()', async () => {
    const sampleLoc: Location = {
      id: 'loc-1',
      name: 'Дім',
      subqueue: '3.1',
      leadMinutes: 15,
      quietHours: null,
      isActive: true,
      createdAt: '2026-12-29T12:00:00.000Z',
      updatedAt: '2026-12-29T12:00:00.000Z',
    };
    const t = createFakeTransport({
      callRpc: vi.fn(async (fn: string) => {
        if (fn === 'get_public_config') {
          return ok({
            schemaVersion: 1,
            consentVersion: '2026-12-29',
            limits: {
              maxLocations: 2,
              leadOptions: [10, 15, 20],
              locationNameMax: 30,
              feedbackTextMax: 2000,
            },
            serverTime: '2026-12-29T12:00:00.000Z',
          });
        }
        if (fn === 'create_location') return ok(sampleLoc);
        if (fn === 'list_locations') return ok([sampleLoc]);
        return ok(null);
      }) as Transport['callRpc'],
    });

    const initRes = await init(config, { transport: t, pushEnv: createFakePushEnv() });
    expect(initRes.ok).toBe(true);
    if (!initRes.ok) return;
    const sdk = initRes.data;

    const emitted: Location[][] = [];
    sdk.onLocationsChange((locs) => emitted.push(locs));

    const created = await sdk.createLocation({
      name: ' Дім ',
      subqueue: '3.1',
      leadMinutes: 15,
      quietHours: null,
    });
    expect(created).toEqual(ok(sampleLoc));
    expect(emitted).toEqual([[sampleLoc]]);

    sdk.dispose();
    const afterDispose = await sdk.getAccessState();
    expect(afterDispose).toMatchObject({ ok: false, error: { code: 'NOT_INITIALIZED' } });
  });

  it('syncPush respects disabled marker without contacting server', async () => {
    const pushEnv = createFakePushEnv({ getPermission: () => 'granted' });
    pushEnv.setDisabledMarked(true);
    const callRpc = vi.fn(async (fn: string) => {
      if (fn === 'get_public_config') {
        return ok({
          schemaVersion: 1,
          consentVersion: '2026-12-29',
          limits: {
            maxLocations: 2,
            leadOptions: [10, 15, 20],
            locationNameMax: 30,
            feedbackTextMax: 2000,
          },
          serverTime: '2026-12-29T12:00:00.000Z',
        });
      }
      return ok(null);
    }) as Transport['callRpc'];
    const t = createFakeTransport({ callRpc });

    const initRes = await init(config, { transport: t, pushEnv });
    expect(initRes.ok).toBe(true);
    if (!initRes.ok) return;

    const status = await initRes.data.syncPush();
    expect(status).toEqual(ok('disabled'));
    expect(callRpc).toHaveBeenCalledTimes(1); // only get_public_config
  });

  it('isolates throwing listeners and calls transport.dispose() on dispose()', async () => {
    const disposeSpy = vi.fn();
    const activeSnapshot: AccessSnapshot = {
      state: 'active',
      currentConsentVersion: '2026-12-29',
      acceptedConsentVersion: '2026-12-29',
      isConsentUpdate: false,
      inactivityWarningActive: false,
      inactivityDeletionAt: null,
    };
    const t = createFakeTransport({
      callRpc: vi.fn(async (fn: string) => {
        if (fn === 'get_public_config') {
          return ok({
            schemaVersion: 1,
            consentVersion: '2026-12-29',
            limits: {
              maxLocations: 2,
              leadOptions: [10, 15, 20],
              locationNameMax: 30,
              feedbackTextMax: 2000,
            },
            serverTime: '2026-12-29T12:00:00.000Z',
          });
        }
        return ok(activeSnapshot);
      }) as Transport['callRpc'],
      dispose: disposeSpy,
    });

    const initRes = await init(config, { transport: t, pushEnv: createFakePushEnv() });
    expect(initRes.ok).toBe(true);
    if (!initRes.ok) return;

    const healthy = vi.fn();
    initRes.data.onAccessStateChange(() => {
      throw new Error('listener boom');
    });
    initRes.data.onAccessStateChange(healthy);

    const access = await initRes.data.getAccessState();
    expect(access).toEqual(ok(activeSnapshot));
    expect(healthy).toHaveBeenCalledWith(activeSnapshot);

    initRes.data.dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('returns VALIDATION_ERROR for invalid supabaseUrl or appOrigin and accepts { accepted: true } on sendTestPush', async () => {
    const badUrlRes = await init({ ...config, supabaseUrl: 'not-a-url' });
    expect(badUrlRes).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });

    const pushEnv = createFakePushEnv({
      getPermission: () => 'granted',
      getSubscription: vi.fn(async () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/1',
        toJSON: () => ({
          endpoint: 'https://fcm.googleapis.com/fcm/send/1',
          keys: { p256dh: 'p', auth: 'a' },
        }),
        unsubscribe: async () => true,
      })),
    });
    const t = createFakeTransport({
      callEdge: vi.fn(async (fn: string) => {
        if (fn === 'test-push') return ok({ accepted: true, cooldownSeconds: 300 });
        return ok(null);
      }) as Transport['callEdge'],
    });
    const initRes = await init({ ...config, appOrigin: 'bad-origin' }, { transport: t, pushEnv });
    expect(initRes.ok).toBe(true);
    if (!initRes.ok) return;

    const signInRes = await initRes.data.signInWithGoogle();
    expect(signInRes).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });

    const testRes = await initRes.data.sendTestPush();
    expect(testRes).toEqual(ok({ accepted: true, cooldownSeconds: 300 }));
  });
});
