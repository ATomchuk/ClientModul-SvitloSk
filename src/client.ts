import type {
  AccessSnapshot,
  FeedbackInput,
  InitInfo,
  Location,
  LocationInput,
  LocationPatch,
  Profile,
  ProfilePatch,
  PushStatus,
  Result,
  Sdk,
  SdkConfig,
  Subqueue,
} from './public/types.js';
import { err, ok } from './public/errors.js';
import {
  validateFeedbackInput,
  validateLocationInput,
  validateLocationName,
  validateQuietHours,
  validateRedirectTo,
} from './validation/index.js';
import {
  createBrowserPushEnvironment,
  detectPlatform,
  disableBrowserPush,
  enableBrowserPush,
  extractSubscriptionData,
  resolvePushStatus,
  type PushEnvironment,
} from './push/browser.js';
import { createSupabaseTransport, type Transport } from './transport/supabase.js';

export const SDK_VERSION = '0.1.0';
export const SUPPORTED_SCHEMA_MIN = 1;
export const SUPPORTED_SCHEMA_MAX = 1;

interface PublicConfigResponse {
  schemaVersion: number;
  consentVersion: string;
  limits: {
    maxLocations: number;
    leadOptions: number[];
    locationNameMax: number;
    feedbackTextMax: number;
  };
  serverTime: string;
}

export interface InitDependencies {
  transport?: Transport;
  pushEnv?: PushEnvironment;
}

let activeInstance: { configKey: string; sdk: Sdk } | null = null;
let pendingInit: { configKey: string; promise: Promise<Result<Sdk>> } | null = null;

function buildConfigKey(config: SdkConfig): string {
  return JSON.stringify({
    url: config.supabaseUrl.replace(/\/+$/, ''),
    anon: config.supabaseAnonKey,
    vapid: config.vapidPublicKey,
    appOrigin: config.appOrigin ?? null,
    redirectPath: config.redirectPath ?? null,
    requestTimeoutMs: config.requestTimeoutMs ?? 15000,
    locale: config.locale ?? 'uk',
  });
}

export async function init(config: SdkConfig, deps?: InitDependencies): Promise<Result<Sdk>> {
  if (!config || !config.supabaseUrl || !config.supabaseAnonKey || !config.vapidPublicKey) {
    return err({
      code: 'VALIDATION_ERROR',
      details: { field: 'config', reason: 'missing_required_fields' },
    });
  }

  try {
    const parsed = new URL(config.supabaseUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return err({
        code: 'VALIDATION_ERROR',
        details: { field: 'supabaseUrl', reason: 'invalid_url' },
      });
    }
  } catch {
    return err({
      code: 'VALIDATION_ERROR',
      details: { field: 'supabaseUrl', reason: 'invalid_url' },
    });
  }

  const configKey = buildConfigKey(config);
  if (activeInstance && !deps) {
    if (activeInstance.configKey === configKey) {
      return ok(activeInstance.sdk);
    }
    return err({
      code: 'INVALID_STATE',
      details: { reason: 'sdk_already_initialized_with_different_config' },
    });
  }

  if (pendingInit && !deps) {
    if (pendingInit.configKey === configKey) {
      return pendingInit.promise;
    }
    return err({
      code: 'INVALID_STATE',
      details: { reason: 'sdk_initialization_in_progress_with_different_config' },
    });
  }

  const runInit = async (): Promise<Result<Sdk>> => {
    let transport: Transport;
    try {
      transport =
        deps?.transport ??
        createSupabaseTransport(
          config.supabaseUrl,
          config.supabaseAnonKey,
          config.requestTimeoutMs ?? 15000,
        );
    } catch {
      return err({
        code: 'VALIDATION_ERROR',
        details: { field: 'config', reason: 'transport_init_failed' },
      });
    }
    const pushEnv = deps?.pushEnv ?? createBrowserPushEnvironment();

    const publicCfgRes = await transport.callRpc<PublicConfigResponse>('get_public_config');
    if (!publicCfgRes.ok) {
      transport.dispose?.();
      return publicCfgRes;
    }

    const cfg = publicCfgRes.data;
    if (
      !cfg ||
      typeof cfg.schemaVersion !== 'number' ||
      typeof cfg.consentVersion !== 'string' ||
      !cfg.limits ||
      !Array.isArray(cfg.limits.leadOptions)
    ) {
      transport.dispose?.();
      return err({ code: 'INTERNAL', details: { reason: 'invalid_public_config' } });
    }

    if (cfg.schemaVersion < SUPPORTED_SCHEMA_MIN || cfg.schemaVersion > SUPPORTED_SCHEMA_MAX) {
      transport.dispose?.();
      return err({
        code: 'SCHEMA_INCOMPATIBLE',
        details: { sdkVersion: SDK_VERSION, schemaVersion: cfg.schemaVersion },
      });
    }

    const info: InitInfo = {
      sdkVersion: SDK_VERSION,
      schemaVersion: cfg.schemaVersion,
      consentVersion: cfg.consentVersion,
      limits: cfg.limits,
      serverTime: cfg.serverTime,
    };

    let disposed = false;
    let lastAccessKey: string | null = null;
    let lastPushStatus: PushStatus | null = null;

    const accessListeners = new Set<(snapshot: AccessSnapshot) => void>();
    const pushListeners = new Set<(status: PushStatus) => void>();
    const locationsListeners = new Set<(locations: Location[]) => void>();

    function emitAccess(snapshot: AccessSnapshot) {
      if (disposed) return;
      const key = JSON.stringify(snapshot);
      if (key === lastAccessKey) return;
      lastAccessKey = key;
      for (const cb of accessListeners) {
        try {
          cb(snapshot);
        } catch {
          // Isolate throwing listeners so remaining subscribers still run.
        }
      }
    }

    function emitPush(status: PushStatus) {
      if (disposed) return;
      if (status === lastPushStatus) return;
      lastPushStatus = status;
      for (const cb of pushListeners) {
        try {
          cb(status);
        } catch {
          // Isolate throwing listeners.
        }
      }
    }

    function emitLocations(locations: Location[]) {
      if (disposed) return;
      for (const cb of locationsListeners) {
        try {
          cb(locations);
        } catch {
          // Isolate throwing listeners.
        }
      }
    }

    function ensureAlive<T>(): Result<T> | null {
      if (disposed) {
        return err({ code: 'NOT_INITIALIZED' });
      }
      return null;
    }

    const unsubAuth = transport.onAuthStateChange(() => {
      if (disposed) return;
      void sdk.getAccessState();
    });

    async function refreshLocationsAndEmit() {
      const listRes = await transport.callRpc<Location[]>('list_locations');
      if (listRes.ok) {
        emitLocations(listRes.data);
      }
    }

    const sdk: Sdk = {
      info,

      async getAccessState(): Promise<Result<AccessSnapshot>> {
        const dead = ensureAlive<AccessSnapshot>();
        if (dead) return dead;
        const res = await transport.callRpc<AccessSnapshot>('get_access_snapshot');
        if (res.ok) emitAccess(res.data);
        return res;
      },

      onAccessStateChange(cb) {
        accessListeners.add(cb);
        return () => accessListeners.delete(cb);
      },

      async signInWithGoogle(redirectTo?: string): Promise<Result<{ redirecting: true }>> {
        const dead = ensureAlive<{ redirecting: true }>();
        if (dead) return dead;
        let target = redirectTo;
        if (target === undefined && config.appOrigin && config.redirectPath) {
          try {
            target = new URL(config.redirectPath, config.appOrigin).toString();
          } catch {
            return err({
              code: 'VALIDATION_ERROR',
              details: { field: 'appOrigin', reason: 'invalid_url' },
            });
          }
        }
        const valid = validateRedirectTo(target, config.appOrigin);
        if (!valid.ok) return valid;
        return transport.signInWithOAuth(valid.data);
      },

      async signOut(): Promise<Result<{ signedOut: true }>> {
        const dead = ensureAlive<{ signedOut: true }>();
        if (dead) return dead;
        if (pushEnv.hasSupport) {
          const sub = await pushEnv.getSubscription().catch(() => null);
          if (sub) {
            const detachRes = await transport
              .callRpc('detach_subscription', { p_endpoint: sub.endpoint })
              .catch(() => err({ code: 'NETWORK_ERROR' as const }));
            if (!detachRes.ok) {
              await sub.unsubscribe().catch(() => undefined);
            }
          }
        }
        const res = await transport.signOut();
        if (res.ok) {
          if (lastPushStatus === 'subscribed') {
            emitPush(pushEnv.isDisabledMarked() ? 'disabled' : 'default');
          }
          emitAccess({
            state: 'guest',
            currentConsentVersion: info.consentVersion,
            acceptedConsentVersion: null,
            isConsentUpdate: false,
            inactivityWarningActive: false,
            inactivityDeletionAt: null,
          });
        }
        return res;
      },

      async acceptConsent(version: string): Promise<Result<AccessSnapshot>> {
        const dead = ensureAlive<AccessSnapshot>();
        if (dead) return dead;
        const res = await transport.callRpc<AccessSnapshot>('accept_consent', {
          p_version: version,
        });
        if (res.ok) emitAccess(res.data);
        return res;
      },

      async declineConsent(): Promise<Result<{ accountDeleted: boolean }>> {
        const dead = ensureAlive<{ accountDeleted: boolean }>();
        if (dead) return dead;
        const res = await transport.callEdge<{ accountDeleted: boolean }>('decline-consent');
        if (!res.ok) return res;
        await transport.signOut().catch(() => undefined);
        emitAccess({
          state: 'guest',
          currentConsentVersion: info.consentVersion,
          acceptedConsentVersion: null,
          isConsentUpdate: false,
          inactivityWarningActive: false,
          inactivityDeletionAt: null,
        });
        return res;
      },

      async getProfile(): Promise<Result<Profile>> {
        const dead = ensureAlive<Profile>();
        if (dead) return dead;
        return transport.callRpc<Profile>('get_profile');
      },

      async updateProfile(patch: ProfilePatch): Promise<Result<Profile>> {
        const dead = ensureAlive<Profile>();
        if (dead) return dead;
        if (!patch || Object.keys(patch).length === 0) {
          return err({
            code: 'VALIDATION_ERROR',
            details: { field: 'patch', reason: 'empty' },
          });
        }
        return transport.callRpc<Profile>('update_profile', { p_patch: patch });
      },

      async listSubqueues(): Promise<Result<Subqueue[]>> {
        const dead = ensureAlive<Subqueue[]>();
        if (dead) return dead;
        return transport.callRpc<Subqueue[]>('list_subqueues');
      },

      async getLeadOptions(): Promise<Result<number[]>> {
        const dead = ensureAlive<number[]>();
        if (dead) return dead;
        return transport.callRpc<number[]>('get_lead_options');
      },

      async listLocations(): Promise<Result<Location[]>> {
        const dead = ensureAlive<Location[]>();
        if (dead) return dead;
        const res = await transport.callRpc<Location[]>('list_locations');
        if (res.ok) emitLocations(res.data);
        return res;
      },

      async createLocation(input: LocationInput): Promise<Result<Location>> {
        const dead = ensureAlive<Location>();
        if (dead) return dead;
        const valid = validateLocationInput(input, {
          maxNameLength: info.limits.locationNameMax,
          allowedLeads: info.limits.leadOptions,
        });
        if (!valid.ok) return valid;
        const res = await transport.callRpc<Location>('create_location', { p_input: valid.data });
        if (res.ok) await refreshLocationsAndEmit();
        return res;
      },

      async updateLocation(id: string, patch: LocationPatch): Promise<Result<Location>> {
        const dead = ensureAlive<Location>();
        if (dead) return dead;
        if (!patch || Object.keys(patch).length === 0) {
          return err({
            code: 'VALIDATION_ERROR',
            details: { field: 'patch', reason: 'empty' },
          });
        }
        const cleanPatch: LocationPatch = { ...patch };
        if (cleanPatch.name !== undefined) {
          const nameRes = validateLocationName(cleanPatch.name, info.limits.locationNameMax);
          if (!nameRes.ok) return nameRes;
          cleanPatch.name = nameRes.data;
        }
        if (cleanPatch.quietHours !== undefined) {
          const qRes = validateQuietHours(cleanPatch.quietHours);
          if (!qRes.ok) return qRes;
          cleanPatch.quietHours = qRes.data;
        }
        if (
          cleanPatch.leadMinutes !== undefined &&
          !info.limits.leadOptions.includes(cleanPatch.leadMinutes)
        ) {
          return err({
            code: 'LEAD_OPTION_INVALID',
            details: { allowed: info.limits.leadOptions },
          });
        }
        if (cleanPatch.isActive !== undefined && typeof cleanPatch.isActive !== 'boolean') {
          return err({
            code: 'VALIDATION_ERROR',
            details: { field: 'isActive', reason: 'must_be_boolean' },
          });
        }
        const res = await transport.callRpc<Location>('update_location', {
          p_id: id,
          p_patch: cleanPatch,
        });
        if (res.ok) await refreshLocationsAndEmit();
        return res;
      },

      async deleteLocation(id: string): Promise<Result<{ deleted: true }>> {
        const dead = ensureAlive<{ deleted: true }>();
        if (dead) return dead;
        const res = await transport.callRpc<{ deleted: true }>('delete_location', { p_id: id });
        if (res.ok) await refreshLocationsAndEmit();
        return res;
      },

      onLocationsChange(cb) {
        locationsListeners.add(cb);
        return () => locationsListeners.delete(cb);
      },

      async getPushStatus(): Promise<Result<PushStatus>> {
        const dead = ensureAlive<PushStatus>();
        if (dead) return dead;
        const res = await resolvePushStatus(pushEnv, (endpoint) =>
          transport.callRpc<'subscribed' | 'lost' | 'unknown'>('get_push_state', {
            p_endpoint: endpoint,
          }),
        );
        if (res.ok) emitPush(res.data);
        return res;
      },

      onPushStatusChange(cb) {
        pushListeners.add(cb);
        return () => pushListeners.delete(cb);
      },

      async enablePush(): Promise<Result<PushStatus>> {
        const dead = ensureAlive<PushStatus>();
        if (dead) return dead;
        const res = await enableBrowserPush(pushEnv, config.vapidPublicKey, (data, platform) =>
          transport.callRpc<{ status: string }>('register_subscription', {
            p_subscription: data,
            p_platform: platform,
          }),
        );
        if (res.ok) emitPush(res.data);
        return res;
      },

      async disablePush(): Promise<Result<PushStatus>> {
        const dead = ensureAlive<PushStatus>();
        if (dead) return dead;
        const res = await disableBrowserPush(pushEnv, (endpoint) =>
          transport.callRpc('detach_subscription', { p_endpoint: endpoint }),
        );
        if (res.ok) emitPush(res.data);
        return res;
      },

      async syncPush(): Promise<Result<PushStatus>> {
        const dead = ensureAlive<PushStatus>();
        if (dead) return dead;
        if (!pushEnv.hasSupport) {
          const status: PushStatus =
            pushEnv.isIos && !pushEnv.isStandalone ? 'needs_ios_install' : 'unsupported';
          emitPush(status);
          return ok(status);
        }
        if (pushEnv.isIos && !pushEnv.isStandalone) {
          emitPush('needs_ios_install');
          return ok('needs_ios_install');
        }
        if (pushEnv.getPermission() === 'denied') {
          emitPush('denied');
          return ok('denied');
        }
        if (pushEnv.isDisabledMarked()) {
          emitPush('disabled');
          return ok('disabled');
        }
        if (pushEnv.getPermission() !== 'granted') {
          emitPush('default');
          return ok('default');
        }
        let sub;
        try {
          sub = await pushEnv.getSubscription();
        } catch (e) {
          const isTimeout = e instanceof Error && e.name === 'AbortError';
          return err({ code: isTimeout ? 'TIMEOUT' : 'INTERNAL', retryable: isTimeout });
        }
        if (!sub) {
          emitPush('lost');
          return ok('lost');
        }
        const stateRes = await transport.callRpc<'subscribed' | 'lost' | 'unknown'>(
          'get_push_state',
          { p_endpoint: sub.endpoint },
        );
        if (!stateRes.ok) return stateRes;
        if (stateRes.data === 'subscribed') {
          emitPush('subscribed');
          return ok('subscribed');
        }
        const regRes = await transport.callRpc<{ status: string }>('register_subscription', {
          p_subscription: extractSubscriptionData(sub, pushEnv),
          p_platform: detectPlatform(pushEnv.userAgent),
        });
        if (!regRes.ok) return regRes;
        emitPush('subscribed');
        return ok('subscribed');
      },

      async sendTestPush(): Promise<Result<{ accepted: true; cooldownSeconds: number }>> {
        const dead = ensureAlive<{ accepted: true; cooldownSeconds: number }>();
        if (dead) return dead;
        if (!pushEnv.hasSupport) return err({ code: 'PUSH_UNSUPPORTED' });
        let sub;
        try {
          sub = await pushEnv.getSubscription();
        } catch (e) {
          const isTimeout = e instanceof Error && e.name === 'AbortError';
          return err({ code: isTimeout ? 'TIMEOUT' : 'INTERNAL', retryable: isTimeout });
        }
        if (!sub) return err({ code: 'PUSH_SUBSCRIPTION_MISSING' });
        return transport.callEdge<{ accepted: true; cooldownSeconds: number }>('test-push', {
          endpoint: sub.endpoint,
        });
      },

      async deleteAccount(): Promise<Result<{ deleted: true }>> {
        const dead = ensureAlive<{ deleted: true }>();
        if (dead) return dead;
        const res = await transport.callEdge<{ deleted: true }>('delete-account');
        if (!res.ok) return res;
        if (pushEnv.hasSupport) {
          const sub = await pushEnv.getSubscription().catch(() => null);
          if (sub) await sub.unsubscribe().catch(() => undefined);
        }
        await transport.signOut().catch(() => undefined);
        if (lastPushStatus === 'subscribed') {
          emitPush(pushEnv.isDisabledMarked() ? 'disabled' : 'default');
        }
        emitAccess({
          state: 'guest',
          currentConsentVersion: info.consentVersion,
          acceptedConsentVersion: null,
          isConsentUpdate: false,
          inactivityWarningActive: false,
          inactivityDeletionAt: null,
        });
        return res;
      },

      async confirmStay(): Promise<Result<{ stayConfirmedAt: string }>> {
        const dead = ensureAlive<{ stayConfirmedAt: string }>();
        if (dead) return dead;
        const res = await transport.callRpc<{ stayConfirmedAt: string }>('confirm_stay');
        if (res.ok) {
          void sdk.getAccessState();
        }
        return res;
      },

      async submitFeedback(
        input: FeedbackInput,
      ): Promise<Result<{ id: string; createdAt: string }>> {
        const dead = ensureAlive<{ id: string; createdAt: string }>();
        if (dead) return dead;
        const valid = validateFeedbackInput(input, info.limits.feedbackTextMax);
        if (!valid.ok) return valid;
        return transport.callRpc<{ id: string; createdAt: string }>('submit_feedback', {
          p_category: valid.data.category,
          p_text: valid.data.text,
        });
      },

      async getServerTime(): Promise<Result<{ now: string }>> {
        const dead = ensureAlive<{ now: string }>();
        if (dead) return dead;
        const res = await transport.callRpc<PublicConfigResponse>('get_public_config');
        if (!res.ok) return res;
        return ok({ now: res.data.serverTime });
      },

      dispose(): void {
        disposed = true;
        unsubAuth();
        accessListeners.clear();
        pushListeners.clear();
        locationsListeners.clear();
        transport.dispose?.();
        if (activeInstance?.sdk === sdk) {
          activeInstance = null;
        }
      },
    };

    if (!deps) {
      activeInstance = { configKey, sdk };
    }

    return ok(sdk);
  };

  if (deps) {
    return runInit();
  }

  const promise = runInit().finally(() => {
    if (pendingInit?.promise === promise) {
      pendingInit = null;
    }
  });
  pendingInit = { configKey, promise };
  return promise;
}
