/**
 * VAPID key pair for Web Push (RFC 8292), shared by the webmail push (api-gateway) and JMAP.
 *
 * `VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY` win. Without both, the pair is derived from
 * `JWT_SECRET` + `PEPPER`, so push works on every installation without configuration, and all
 * services and restarts agree on the same key. When the key changes (one of these variables
 * is rotated), browsers have to turn notifications off and on again.
 */
import { createECDH, hkdfSync } from 'node:crypto';

/** Order of the P-256 group. */
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

export interface VapidKeys { publicKey: string; privateKey: string }

/** null: only half of the configured pair is set, or there is no secret to derive from. */
export function vapidKeys(env: NodeJS.ProcessEnv = process.env): VapidKeys | null {
  const publicKey = env['VAPID_PUBLIC_KEY']?.trim();
  const privateKey = env['VAPID_PRIVATE_KEY']?.trim();
  if (publicKey && privateKey) return { publicKey, privateKey };
  if (publicKey || privateKey) return null;

  const secret = env['JWT_SECRET'];
  const pepper = env['PEPPER'];
  if (!secret || !pepper) return null;
  // 48 bytes reduced mod n-1, plus 1: a uniform scalar in 1..n-1 (FIPS 186-5, A.2.1)
  const seed = Buffer.from(hkdfSync('sha256', `${secret}\0${pepper}`, 'coremail-vapid', 'web-push-p256-v1', 48));
  const scalar = BigInt(`0x${seed.toString('hex')}`) % (P256_N - 1n) + 1n;
  const priv = Buffer.from(scalar.toString(16).padStart(64, '0'), 'hex');
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(priv);
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: priv.toString('base64url') };
}
