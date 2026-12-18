import { createHash } from 'node:crypto';
import * as OTPAuth from 'otpauth';
import QRCode from 'qrcode';
import { prisma } from '@coremail/storage';
import { decryptMfaSecret, encryptMfaSecret, publishUserAuthChange, revokeAllSessions, verifyUserTotp } from '@coremail/storage/auth';
import { createLogger } from '@coremail/core';

const log = createLogger('auth:totp');

/**
 * Generates a new (pending, not yet enabled) TOTP secret. v7.0.0: the secret
 * is stored AES-256-GCM encrypted (see @coremail/storage/auth mfa-crypto).
 * Callers must refuse this while TOTP is enabled (no silent overwrite).
 */
export async function setupTotp(
  userId: string,
  issuer: string,
  accountName: string,
): Promise<{ secret: string; otpauthUrl: string; qrCodeDataUrl: string; setupId: string; replacedPending: boolean }> {
  // 10.8.2: a setup that was started earlier and never confirmed is replaced — an
  // authenticator entry scanned from its QR code no longer works. The client is
  // told (replacedPending) so it can ask the user to delete that entry.
  const before = await prisma.userMfa.findUnique({ where: { userId }, select: { totpSecret: true, totpEnabled: true } });
  const replacedPending = !!before?.totpSecret && !before.totpEnabled;
  const totp = new OTPAuth.TOTP({
    issuer,
    label: accountName,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: new OTPAuth.Secret({ size: 20 }),
  });

  const secret = totp.secret.base32;
  const otpauthUrl = totp.toString();
  const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl);

  const stored = encryptMfaSecret(secret);
  await prisma.userMfa.upsert({
    where: { userId },
    create: { userId, totpSecret: stored, totpEnabled: false, totpLastUsedStep: null },
    update: { totpSecret: stored, totpEnabled: false, totpLastUsedStep: null },
  });

  // No 'mfa-change' event here (8.0.0): a pending secret changes no credential —
  // the account password stays valid on the mail protocols until TOTP is
  // confirmed, and verifyUserTotp() publishes the event when it enables TOTP.
  // Publishing here ended every live mail connection of a user who merely
  // opened (and possibly cancelled) the setup dialog.
  log.info({ userId, replacedPending }, 'TOTP secret generated (not yet confirmed)');
  return { secret, otpauthUrl, qrCodeDataUrl, setupId: totpSetupId(secret), replacedPending };
}

/**
 * 10.8.2: identifies one setup (one secret) without revealing it — the client
 * sends it back with the confirmation, so a QR code that was replaced by a newer
 * setup (another window, a second start) is reported as such instead of as a
 * wrong code.
 */
export function totpSetupId(secretBase32: string): string {
  return createHash('sha256').update(`coremail-totp-setup:${secretBase32}`).digest('hex').slice(0, 16);
}

export type ConfirmTotpResult = 'ok' | 'invalid' | 'replaced' | 'no-setup';

/**
 * Confirms the pending secret with a code from the authenticator app and enables TOTP.
 * `setupId` (optional, from the setup response): the setup the user scanned — when
 * the pending secret is another one, the answer is 'replaced'.
 */
export async function confirmTotp(userId: string, code: string, setupId?: string): Promise<ConfirmTotpResult> {
  const mfa = await prisma.userMfa.findUnique({ where: { userId }, select: { totpSecret: true, totpEnabled: true } });
  if (!mfa?.totpSecret) return 'no-setup';
  if (setupId && !mfa.totpEnabled) {
    const dec = decryptMfaSecret(mfa.totpSecret);
    if (dec && totpSetupId(dec.secret) !== setupId) {
      log.warn({ userId }, 'TOTP confirmation for a setup that was replaced by a newer one');
      return 'replaced';
    }
  }
  const ok = await verifyUserTotp(userId, code, { requireEnabled: false });
  if (ok) log.info({ userId }, 'TOTP confirmed and enabled');
  return ok ? 'ok' : 'invalid';
}

/** Verifies a code of the enabled TOTP (with replay protection). */
export async function verifyTotp(userId: string, code: string): Promise<boolean> {
  return verifyUserTotp(userId, code);
}

/**
 * Turns TOTP off. 10.14.0: like a removed passkey, the factor may have been abused
 * elsewhere — every OTHER session of the user ends (`keepSessionId` = the caller's).
 */
export async function disableTotp(userId: string, keepSessionId?: string | null): Promise<void> {
  await prisma.userMfa.updateMany({
    where: { userId },
    data: { totpSecret: null, totpEnabled: false, totpLastUsedStep: null },
  });
  await publishUserAuthChange(userId, 'mfa-change');
  await revokeAllSessions(userId, { ...(keepSessionId ? { exceptSessionId: keepSessionId } : {}), reason: 'totp-disabled' })
    .catch((err: unknown) => log.error({ err, userId }, 'Revoking the other sessions after disabling TOTP failed'));
}
