// Zero-dependency secret generator for SvitloSk Client Module (Node 24 built-in node:crypto).
// Usage: run `node scripts/generate-secrets.mjs` in YOUR OWN local terminal.
// IMPORTANT: Never commit these values to Git and never paste private secrets into chat!
import { generateKeyPairSync, randomBytes } from 'node:crypto';

const { publicKey, privateKey } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
});

const pubJwk = publicKey.export({ format: 'jwk' });
const privJwk = privateKey.export({ format: 'jwk' });

if (!pubJwk.x || !pubJwk.y || !privJwk.d) {
  throw new Error('Failed to export P-256 JWK coordinates');
}

const uncompressedPublic = Buffer.concat([
  Buffer.from([0x04]),
  Buffer.from(pubJwk.x, 'base64url'),
  Buffer.from(pubJwk.y, 'base64url'),
]);

const vapidPublicKey = uncompressedPublic.toString('base64url');
const vapidPrivateKey = privJwk.d;
const randomSecret = () => randomBytes(32).toString('base64url');

console.log(`VAPID_PUBLIC_KEY=${vapidPublicKey}`);
console.log(`VAPID_PRIVATE_KEY=${vapidPrivateKey}`);
console.log('VAPID_SUBJECT=mailto:SvitloSk@proton.me');
console.log(`INGEST_SECRET=${randomSecret()}`);
console.log(`DISPATCH_SECRET=${randomSecret()}`);
console.log(`CLEANUP_SECRET=${randomSecret()}`);
console.log('PUSH_ALLOWED_ORIGINS=http://localhost:5173');
