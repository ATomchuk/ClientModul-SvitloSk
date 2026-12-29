// Zero-dependency VAPID P-256 keypair generator using Node's built-in node:crypto.
// Usage: node scripts/generate-vapid.mjs
// Store VAPID_PRIVATE_KEY ONLY in Supabase Edge Function secrets — NEVER commit it to Git!
import { generateKeyPairSync } from 'node:crypto';

const { publicKey, privateKey } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
});

const pubJwk = publicKey.export({ format: 'jwk' });
const privJwk = privateKey.export({ format: 'jwk' });

if (!pubJwk.x || !pubJwk.y || !privJwk.d) {
  throw new Error('Failed to export P-256 JWK coordinates');
}

const xBytes = Buffer.from(pubJwk.x, 'base64url');
const yBytes = Buffer.from(pubJwk.y, 'base64url');
const uncompressedPublic = Buffer.concat([Buffer.from([0x04]), xBytes, yBytes]);

const vapidPublicKey = uncompressedPublic.toString('base64url');
const vapidPrivateKey = privJwk.d;

console.log(`VAPID_PUBLIC_KEY=${vapidPublicKey}`);
console.log(`VAPID_PRIVATE_KEY=${vapidPrivateKey}`);
console.log('VAPID_SUBJECT=mailto:SvitloSk@proton.me');
