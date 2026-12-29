// Zero-dependency Web Crypto implementation of RFC 8291 (aes128gcm) and RFC 8292 (VAPID ES256).
// Internal module — NOT exported from src/index.ts so the browser SDK bundle stays minimal.

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const ALLOWED_EXACT_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
  'updates.push.opera.com',
]);

const ALLOWED_SUFFIX_HOSTS = [
  '.push.services.mozilla.com',
  '.push.apple.com',
  '.notify.windows.com',
];

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;

  const host = url.hostname.toLowerCase();
  if (ALLOWED_EXACT_HOSTS.has(host)) return true;
  return ALLOWED_SUFFIX_HOSTS.some((suffix) => host.endsWith(suffix));
}

export function getEndpointOrigin(endpoint: string): string {
  return new URL(endpoint).origin;
}

async function hkdfDerive(
  ikmBytes: Uint8Array,
  saltBytes: Uint8Array,
  infoBytes: Uint8Array,
  lengthBytes: number,
): Promise<Uint8Array> {
  const hkdfKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(ikmBytes),
    { name: 'HKDF' },
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(saltBytes),
      info: toArrayBuffer(infoBytes),
    },
    hkdfKey,
    lengthBytes * 8,
  );
  return new Uint8Array(bits);
}

/**
 * Encrypts a UTF-8 Web Push payload using RFC 8291 (`aes128gcm` content encoding).
 */
export async function encryptWebPushPayload(
  payload: string,
  p256dhBase64Url: string,
  authBase64Url: string,
): Promise<Uint8Array> {
  const uaPublicBytes = base64UrlDecode(p256dhBase64Url);
  const authSecret = base64UrlDecode(authBase64Url);

  if (uaPublicBytes.length !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error('INVALID_P256DH_KEY');
  }
  if (authSecret.length !== 16) {
    throw new Error('INVALID_AUTH_SECRET');
  }

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(uaPublicBytes),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );

  const asKeyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );

  const asPublicRaw = new Uint8Array(
    await crypto.subtle.exportKey('raw', asKeyPair.publicKey),
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaPublicKey },
      asKeyPair.privateKey,
      256,
    ),
  );

  // RFC 8291 §3.3: IKM derivation
  const keyInfo = concatBytes(
    textEncoder.encode('WebPush: info\0'),
    uaPublicBytes,
    asPublicRaw,
  );
  const ikm = await hkdfDerive(sharedSecret, authSecret, keyInfo, 32);

  // RFC 8291 §3.4 / RFC 8188 §2.2: CEK and nonce derivation
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdfDerive(
    ikm,
    salt,
    textEncoder.encode('Content-Encoding: aes128gcm\0'),
    16,
  );
  const nonce = await hkdfDerive(
    ikm,
    salt,
    textEncoder.encode('Content-Encoding: nonce\0'),
    12,
  );

  // Single final record delimiter (0x02) with no trailing zero padding.
  const plaintextBytes = textEncoder.encode(payload);
  const padded = concatBytes(plaintextBytes, new Uint8Array([0x02]));

  const aesKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(cek),
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  );

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(nonce), tagLength: 128 },
      aesKey,
      toArrayBuffer(padded),
    ),
  );

  // RFC 8188 header: salt(16) || rs(4 BE) || idlen(1) || keyid(65)
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, 4096, false);
  const idLen = new Uint8Array([asPublicRaw.length]);

  return concatBytes(salt, recordSize, idLen, asPublicRaw, ciphertext);
}

/**
 * Decrypts an RFC 8291 (`aes128gcm`) encrypted Web Push message (used by unit tests to verify round-trip).
 */
export async function decryptWebPushPayload(
  encrypted: Uint8Array,
  uaPrivateKey: CryptoKey,
  uaPublicBytes: Uint8Array,
  authSecret: Uint8Array,
): Promise<string> {
  if (encrypted.length < 16 + 4 + 1 + 65 + 17) {
    throw new Error('INVALID_ENCRYPTED_LENGTH');
  }
  const salt = encrypted.slice(0, 16);
  const idLen = encrypted[20]!;
  const asPublicRaw = encrypted.slice(21, 21 + idLen);
  const ciphertext = encrypted.slice(21 + idLen);

  const asPublicKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(asPublicRaw),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );

  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: asPublicKey },
      uaPrivateKey,
      256,
    ),
  );

  const keyInfo = concatBytes(
    textEncoder.encode('WebPush: info\0'),
    uaPublicBytes,
    asPublicRaw,
  );
  const ikm = await hkdfDerive(sharedSecret, authSecret, keyInfo, 32);
  const cek = await hkdfDerive(
    ikm,
    salt,
    textEncoder.encode('Content-Encoding: aes128gcm\0'),
    16,
  );
  const nonce = await hkdfDerive(
    ikm,
    salt,
    textEncoder.encode('Content-Encoding: nonce\0'),
    12,
  );

  const aesKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(cek),
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  );

  const padded = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(nonce), tagLength: 128 },
      aesKey,
      toArrayBuffer(ciphertext),
    ),
  );

  // Strip RFC 8188 trailing 0x00 padding bytes and final 0x02 delimiter.
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end--;
  if (end < 0 || padded[end] !== 0x02) {
    throw new Error('INVALID_RECORD_DELIMITER');
  }
  return textDecoder.decode(padded.slice(0, end));
}

/**
 * Signs an RFC 8292 VAPID ES256 JWT using Web Crypto ECDSA P-256.
 */
export async function createVapidJwt(
  audienceOrigin: string,
  subject: string,
  vapidPublicKeyB64: string,
  vapidPrivateKeyB64: string,
  expirationSeconds = 12 * 3600,
  nowUnixSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const pubRaw = base64UrlDecode(vapidPublicKeyB64);
  if (pubRaw.length !== 65 || pubRaw[0] !== 0x04) {
    throw new Error('INVALID_VAPID_PUBLIC_KEY');
  }

  const x = base64UrlEncode(pubRaw.slice(1, 33));
  const y = base64UrlEncode(pubRaw.slice(33, 65));

  const jwk: JsonWebKey = {
    kty: 'EC',
    crv: 'P-256',
    x,
    y,
    d: vapidPrivateKeyB64,
    key_ops: ['sign'],
    ext: true,
  };

  const privateKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );

  const headerB64 = base64UrlEncode(textEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claimsB64 = base64UrlEncode(
    textEncoder.encode(
      JSON.stringify({
        aud: audienceOrigin,
        exp: nowUnixSeconds + expirationSeconds,
        sub: subject,
      }),
    ),
  );

  const signingInput = `${headerB64}.${claimsB64}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      privateKey,
      toArrayBuffer(textEncoder.encode(signingInput)),
    ),
  );

  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export async function buildVapidHeaders(
  endpoint: string,
  subject: string,
  vapidPublicKeyB64: string,
  vapidPrivateKeyB64: string,
): Promise<{ authorization: string; cryptoKey?: string }> {
  const aud = getEndpointOrigin(endpoint);
  const jwt = await createVapidJwt(aud, subject, vapidPublicKeyB64, vapidPrivateKeyB64);
  return {
    authorization: `vapid t=${jwt}, k=${vapidPublicKeyB64}`,
  };
}
