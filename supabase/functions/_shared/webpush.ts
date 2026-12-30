// Shared Web Push sender for Supabase Edge Functions (zero external deps).
import {
  buildVapidHeaders,
  encryptWebPushPayload,
  isAllowedPushEndpoint,
} from './webpush-crypto.ts';

export interface PushTarget {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type PushDeliveryErrorCode =
  | 'network'
  | 'timeout'
  | 'gone'
  | 'retryable'
  | 'too_large'
  | 'auth_error'
  | 'other';

export interface PushDeliveryResult {
  subscriptionId: string;
  ok: boolean;
  httpStatus: number | null;
  errorCode: PushDeliveryErrorCode | null;
  latencyMs: number;
  retryAfterSeconds?: number;
}

export interface SendPushOptions {
  ttlSeconds: number;
  urgency: 'very-low' | 'low' | 'normal' | 'high';
  topic?: string;
  timeoutMs?: number;
}

export function getVapidConfig(): {
  publicKey: string;
  privateKey: string;
  subject: string;
} | null {
  const publicKey = (Deno.env.get('VAPID_PUBLIC_KEY') ?? '').trim();
  const privateKey = (Deno.env.get('VAPID_PRIVATE_KEY') ?? '').trim();
  const subject = (Deno.env.get('VAPID_SUBJECT') ?? 'mailto:SvitloSk@proton.me').trim();
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject };
}

export async function sendWebPush(
  target: PushTarget,
  payloadObj: Record<string, unknown>,
  options: SendPushOptions,
): Promise<PushDeliveryResult> {
  const started = Date.now();
  const vapid = getVapidConfig();
  if (!vapid) {
    return {
      subscriptionId: target.id,
      ok: false,
      httpStatus: null,
      errorCode: 'auth_error',
      latencyMs: Date.now() - started,
    };
  }

  if (!isAllowedPushEndpoint(target.endpoint)) {
    return {
      subscriptionId: target.id,
      ok: false,
      httpStatus: null,
      errorCode: 'other',
      latencyMs: Date.now() - started,
    };
  }

  const payloadStr = JSON.stringify(payloadObj);
  if (new TextEncoder().encode(payloadStr).length > 2048) {
    return {
      subscriptionId: target.id,
      ok: false,
      httpStatus: null,
      errorCode: 'too_large',
      latencyMs: Date.now() - started,
    };
  }

  let bodyBytes: Uint8Array;
  let authHeaders: { authorization: string };
  try {
    bodyBytes = await encryptWebPushPayload(payloadStr, target.p256dh, target.auth);
    authHeaders = await buildVapidHeaders(
      target.endpoint,
      vapid.subject,
      vapid.publicKey,
      vapid.privateKey,
    );
  } catch {
    return {
      subscriptionId: target.id,
      ok: false,
      httpStatus: null,
      errorCode: 'other',
      latencyMs: Date.now() - started,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      TTL: String(Math.max(0, Math.floor(options.ttlSeconds))),
      Urgency: options.urgency,
      Authorization: authHeaders.authorization,
    };
    if (options.topic) {
      headers.Topic = options.topic.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    }

    const bodyCopy = new Uint8Array(bodyBytes.byteLength);
    bodyCopy.set(bodyBytes);

    const res = await fetch(target.endpoint, {
      method: 'POST',
      headers,
      body: bodyCopy.buffer,
      signal: controller.signal,
    });

    const latencyMs = Date.now() - started;
    if (res.status >= 200 && res.status < 300) {
      return { subscriptionId: target.id, ok: true, httpStatus: res.status, errorCode: null, latencyMs };
    }
    if (res.status === 404 || res.status === 410) {
      return { subscriptionId: target.id, ok: false, httpStatus: res.status, errorCode: 'gone', latencyMs };
    }
    if (res.status === 401 || res.status === 403) {
      return { subscriptionId: target.id, ok: false, httpStatus: res.status, errorCode: 'auth_error', latencyMs };
    }
    if (res.status === 413) {
      return { subscriptionId: target.id, ok: false, httpStatus: res.status, errorCode: 'too_large', latencyMs };
    }
    if (res.status === 429 || res.status >= 500) {
      let retryAfterSeconds: number | undefined;
      if (res.status === 429) {
        const ra = res.headers.get('retry-after')?.trim();
        if (ra && /^\d+$/.test(ra)) {
          retryAfterSeconds = Math.max(1, Math.min(3600, Number(ra)));
        }
      }
      return {
        subscriptionId: target.id,
        ok: false,
        httpStatus: res.status,
        errorCode: 'retryable',
        latencyMs,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      };
    }
    return { subscriptionId: target.id, ok: false, httpStatus: res.status, errorCode: 'other', latencyMs };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      subscriptionId: target.id,
      ok: false,
      httpStatus: null,
      errorCode: isAbort ? 'timeout' : 'network',
      latencyMs,
    };
  } finally {
    clearTimeout(timer);
  }
}
