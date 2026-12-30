import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  base64UrlDecode,
  base64UrlEncode,
  buildVapidHeaders,
  createVapidJwt,
  decryptWebPushPayload,
  encryptWebPushPayload,
  isAllowedPushEndpoint,
} from '../../src/push/webpush-crypto.js';

describe('isAllowedPushEndpoint (SSRF allow-list)', () => {
  it('allows known browser push service endpoints over HTTPS', () => {
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc123')).toBe(true);
    expect(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/xyz')).toBe(
      true,
    );
    expect(isAllowedPushEndpoint('https://web.push.apple.com/QABCD123')).toBe(true);
    expect(isAllowedPushEndpoint('https://wns2-bl2p.notify.windows.com/w/?token=123')).toBe(true);
    expect(isAllowedPushEndpoint('https://updates.push.opera.com/wpush/v1/abc')).toBe(true);
  });

  it('blocks insecure protocols, arbitrary hosts, IPs, credentials, and non-443 ports', () => {
    expect(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint('https://evil.example.com/push')).toBe(false);
    expect(isAllowedPushEndpoint('https://127.0.0.1/push')).toBe(false);
    expect(isAllowedPushEndpoint('https://fcm.googleapis.com:8443/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint('https://user:pass@fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(isAllowedPushEndpoint('https://fake-fcm.googleapis.com/push')).toBe(false);
    expect(isAllowedPushEndpoint('not-a-url')).toBe(false);
  });
});

describe('encryptWebPushPayload / decryptWebPushPayload (RFC 8291 aes128gcm)', () => {
  it('round-trips a Ukrainian UTF-8 JSON payload identically', async () => {
    const uaKeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ]);
    const uaPublicRaw = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey));
    const authSecret = crypto.getRandomValues(new Uint8Array(16));

    const payloadObj = {
      v: 1,
      id: '0b7e4f9c-2f3d-4a51-9a2e-1d0c6b3f7a10',
      kind: 'off_warning',
      title: 'Дім: відключення через 15 хв',
      body: 'Підчерга 3.1 · 18:30–24:00',
      url: '/?view=location&id=0b7e4f9c-2f3d-4a51-9a2e-1d0c6b3f7a10',
      tag: 'svitlosk:loc:0b7e4f9c',
      ts: '2026-12-29T18:15:00.000Z',
    };
    const payloadJson = JSON.stringify(payloadObj);

    const encrypted = await encryptWebPushPayload(
      payloadJson,
      base64UrlEncode(uaPublicRaw),
      base64UrlEncode(authSecret),
    );

    // Header: salt(16) + rs(4) + idlen(1=65) + as_pub(65) = 86 bytes
    expect(encrypted[20]).toBe(65);
    expect(encrypted[21]).toBe(0x04);
    expect(
      new DataView(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength).getUint32(
        16,
        false,
      ),
    ).toBe(4096);

    const decrypted = await decryptWebPushPayload(
      encrypted,
      uaKeyPair.privateKey,
      uaPublicRaw,
      authSecret,
    );
    expect(decrypted).toBe(payloadJson);
    expect(JSON.parse(decrypted)).toEqual(payloadObj);
  });

  it('produces different ciphertext for identical inputs (random salt and ephemeral key)', async () => {
    const uaKeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ]);
    const uaPublicB64 = base64UrlEncode(
      new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey)),
    );
    const authB64 = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));

    const c1 = await encryptWebPushPayload('Тест', uaPublicB64, authB64);
    const c2 = await encryptWebPushPayload('Тест', uaPublicB64, authB64);
    expect(base64UrlEncode(c1)).not.toBe(base64UrlEncode(c2));
  });

  it('rejects invalid p256dh or auth lengths', async () => {
    await expect(
      encryptWebPushPayload(
        'hi',
        base64UrlEncode(new Uint8Array(10)),
        base64UrlEncode(new Uint8Array(16)),
      ),
    ).rejects.toThrow('INVALID_P256DH_KEY');
    await expect(
      encryptWebPushPayload(
        'hi',
        base64UrlEncode(new Uint8Array(65).fill(4)),
        base64UrlEncode(new Uint8Array(8)),
      ),
    ).rejects.toThrow('INVALID_AUTH_SECRET');
  });
});

describe('createVapidJwt / buildVapidHeaders (RFC 8292 ES256)', () => {
  it('signs a valid ES256 JWT verifiable with the corresponding P-256 public key', async () => {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]);
    const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const privJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const pubB64 = base64UrlEncode(pubRaw);
    const privB64 = privJwk.d!;

    const nowSec = 1798500000;
    const jwt = await createVapidJwt(
      'https://fcm.googleapis.com',
      'mailto:SvitloSk@proton.me',
      pubB64,
      privB64,
      3600,
      nowSec,
    );

    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);

    const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0]!))) as {
      typ: string;
      alg: string;
    };
    const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1]!))) as {
      aud: string;
      exp: number;
      sub: string;
    };

    expect(header).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(claims).toEqual({
      aud: 'https://fcm.googleapis.com',
      exp: nowSec + 3600,
      sub: 'mailto:SvitloSk@proton.me',
    });

    const sigBytes = base64UrlDecode(parts[2]!);
    expect(sigBytes.length).toBe(64);
    const sigCopy = new Uint8Array(sigBytes.byteLength);
    sigCopy.set(sigBytes);
    const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      kp.publicKey,
      sigCopy.buffer,
      signingInput,
    );
    expect(valid).toBe(true);

    const headers = await buildVapidHeaders(
      'https://fcm.googleapis.com/fcm/send/token123',
      'mailto:SvitloSk@proton.me',
      pubB64,
      privB64,
    );
    expect(headers.authorization).toMatch(new RegExp(`^vapid t=[^,]+, k=${pubB64}$`));
  });
});

describe('Edge Function webpush-crypto copy sync', () => {
  it('keeps supabase/functions/_shared/webpush-crypto.ts identical to src/push/webpush-crypto.ts', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/push/webpush-crypto.ts'), 'utf8');
    const edgeCopy = readFileSync(
      resolve(process.cwd(), 'supabase/functions/_shared/webpush-crypto.ts'),
      'utf8',
    );
    expect(edgeCopy).toBe(src);
  });
});
