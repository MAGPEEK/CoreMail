/**
 * The user's side of S/MIME (docs/plans/smime-security.md 3 and 9.3), mounted at /api/v1/smime:
 * settings, the own certificate with its export, certificates of people outside, recipient states.
 * Private keys are made and stored by the server; only the export hands one out.
 */
import { Router, type Router as RouterType, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { X509Certificate } from 'node:crypto';
import multer from 'multer';
import { z } from 'zod';
import { prisma } from '@coremail/storage/prisma';
import {
  announceUserEvent, candidateFromSignedMessage, candidatesFromFile, certificateFingerprint, certificateForAddress, deleteContactCertificate, downloadBuffer,
  GAL_VISIBLE_WHERE, listContactCertificates, listOwnCertificates, loadKey, markExported, saveContactCertificate, SmimeContactError, writeP12,
  type ContactCandidate, type SmimeOwner,
} from '@coremail/storage';
import { getAuthFactors, verifyReauth } from '@coremail/storage/auth';
import { canonicalAddress } from '@coremail/storage/idn';
import { requireAuth } from '../middleware/auth.js';
import { findReadableAttachment, findReadableMessage } from '../lib/mailbox-access.js';
import { audit, auditContext, auditNow, type AuditEntry } from '../lib/audit.js';
import { certificateView, P12_MIN_PASSWORD, SmimeAdminError, smimeFailure, smimeSettings } from '../lib/smime-admin.js';
import { MAX_RECHECK_BYTES, openStored } from '../lib/smime-info.js';
import { countLookups, hasOwnCertificate, recipientStates } from '../lib/smime-send.js';
import { createUserRateLimiter } from '../lib/user-rate-limit.js';
import { resolveSender } from './mail.js';

export const smimeRouter: RouterType = Router();
smimeRouter.use(requireAuth);

const fail = (status: number, code: string, message: string) => new SmimeAdminError(status, code, message);
const guard = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
  fn(req, res).catch((err: unknown) => {
    const failure = smimeFailure(err);
    if (failure) res.status(failure.status).json({ error: failure.message, code: failure.code });
    else next(err);
  });
};
function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.output<T> {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) throw fail(400, 'INVALID_REQUEST', 'Invalid request'); // no details: they may quote a password
  return parsed.data as z.output<T>;
}
const ownerOf = (req: Request): SmimeOwner => ({ kind: 'user', id: req.apiUser!.userId });
const limiter = (scope: string, limit: number, windowSec: number) => createUserRateLimiter({ scope, limit, windowSec }).middleware;

function entry(req: Request, action: string, changes: Record<string, unknown>): AuditEntry {
  const { userId, email } = req.apiUser!;
  return { actorId: userId, actorEmail: email, action: `smime.${action}`, targetType: 'mailbox', targetId: userId, targetName: email, changes, ...auditContext(req) };
}

// ── settings ─────────────────────────────────────────────────────────────────

async function settingsOf(userId: string) {
  const [own, org] = await Promise.all([
    prisma.smimeSettings.findUnique({ where: { userId }, select: { sign: true, autoEncrypt: true, verifyIncoming: true } }), smimeSettings(),
  ]);
  return { sign: own?.sign ?? 'default', signDefault: org.signDefault, autoEncrypt: own?.autoEncrypt ?? false, verifyIncoming: own?.verifyIncoming ?? true };
}

smimeRouter.get('/settings', guard(async (req, res) => { res.json(await settingsOf(req.apiUser!.userId)); }));

const Settings = z.object({
  sign: z.enum(['default', 'off', 'internal', 'all']).optional(), autoEncrypt: z.boolean().optional(), verifyIncoming: z.boolean().optional(),
}).strict();

smimeRouter.put('/settings', guard(async (req, res) => {
  const { sign, autoEncrypt, verifyIncoming } = parse(Settings, req.body);
  const { userId } = req.apiUser!;
  const data = {
    ...(sign !== undefined ? { sign: sign === 'default' ? null : sign } : {}),
    ...(autoEncrypt !== undefined ? { autoEncrypt } : {}), ...(verifyIncoming !== undefined ? { verifyIncoming } : {}),
  };
  await prisma.smimeSettings.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  audit(entry(req, 'preferences.update', data));
  // 9.4 review: the user's other tabs and devices show the saved options at once
  announceUserEvent(userId, { type: 'settings', section: 'security', action: 'update' });
  res.json(await settingsOf(userId));
}));

// ── the own certificate ──────────────────────────────────────────────────────

const mailCa = async (): Promise<X509Certificate | null> => {
  const pem = (await prisma.smimeOrg.findUnique({ where: { id: 'singleton' }, select: { caCertPem: true } }))?.caCertPem;
  return pem ? new X509Certificate(pem) : null;
};

smimeRouter.get('/certificate', guard(async (req, res) => {
  const [certs, ca] = await Promise.all([listOwnCertificates(ownerOf(req)), mailCa()]);
  const active = certs.find((c) => c.status === 'ACTIVE');
  res.json({
    active: active ? certificateView(active) : null,
    earlier: certs.filter((c) => c !== active).map(certificateView),
    ca: ca && { fingerprint: certificateFingerprint(ca.raw), notAfter: new Date(ca.validTo) },
  });
}));

async function activeCertificate(req: Request) {
  const cert = (await listOwnCertificates(ownerOf(req))).find((c) => c.status === 'ACTIVE');
  if (!cert) throw fail(404, 'SMIME_NO_OWN_CERT', 'The mailbox has no certificate');
  return cert;
}

smimeRouter.get('/certificate.cer', guard(async (req, res) => {
  const { certDer } = await activeCertificate(req);
  res.setHeader('Content-Type', 'application/pkix-cert');
  res.setHeader('Content-Disposition', 'attachment; filename="mail-certificate.cer"');
  res.send(certDer);
}));

const Export = z.object({
  password: z.string().max(1024), currentPassword: z.string().max(1024).optional(), mfaCode: z.string().max(64).optional(),
  webauthnFlowId: z.string().max(256).optional(), webauthnResponse: z.unknown().optional(), // POST /auth/passkeys/reauth/options { action: 'smime-export:<certificate id>' }
});

/** A stolen session alone must not get the key: password, second factor or passkey once more. */
async function stepUp(userId: string, input: z.infer<typeof Export>, certId: string): Promise<void> {
  const result = await verifyReauth(userId, input, `smime-export:${certId}`);
  if (result === 'ok') return;
  if (result === 'locked') throw fail(429, 'REAUTH_LOCKED', 'Too many failed attempts');
  const [user, factors] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { authSource: true, passwordHash: true, passwordLoginDisabled: true } }), getAuthFactors(userId),
  ]);
  const possible = (user?.passwordLoginDisabled !== true && (!!user?.passwordHash || user?.authSource === 'LDAP')) || factors.totp || factors.backupCodes > 0 || factors.passkeys > 0;
  throw possible ? fail(403, 'STEP_UP_REQUIRED', 'Confirm with your password, a code or a passkey')
    : fail(409, 'STEP_UP_UNAVAILABLE', 'The account has no password, second factor or passkey; your administrator can export the certificate');
}

smimeRouter.post('/certificate/export', limiter('smime-export', 20, 3600), guard(async (req, res) => {
  const input = parse(Export, req.body);
  if ([...input.password].length < P12_MIN_PASSWORD) throw fail(400, 'WEAK_PASSWORD', `The password needs at least ${P12_MIN_PASSWORD} characters`);
  const cert = await activeCertificate(req);
  const audited = entry(req, 'key.export', { fingerprint: cert.fingerprint, addresses: cert.addresses });
  let file: Buffer;
  try {
    await stepUp(req.apiUser!.userId, input, cert.id);
    const ca = await mailCa();
    file = writeP12(await loadKey(cert.id), ca && new X509Certificate(cert.certDer).verify(ca.publicKey) ? [ca.raw] : [], input.password);
  } catch (err) {
    audit({ ...audited, success: false, errorMsg: smimeFailure(err)?.code ?? 'error' });
    throw err;
  }
  await auditNow(audited); // nothing leaves the server without its entry
  await markExported(cert.id);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/x-pkcs12');
  res.setHeader('Content-Disposition', 'attachment; filename="mail-certificate.p12"');
  res.send(file);
}));

// ── writing mail ─────────────────────────────────────────────────────────────

const Address = z.string().max(320).regex(/^[^\s@<>,;"]+@[^\s@<>,;"]+$/);
const Recipients = z.object({ addresses: z.array(Address).max(100), from: Address.optional() });

smimeRouter.post('/recipients', limiter('smime-recipients', 120, 60), guard(async (req, res) => {
  const { addresses, from } = parse(Recipients, req.body);
  const { userId, email } = req.apiUser!;
  const retryAfter = await countLookups(userId, addresses);
  if (retryAfter) {
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Too many recipients looked up', code: 'SMIME_LOOKUP_LIMIT', retryAfter });
    return;
  }
  const user = { id: userId, email, displayName: null };
  const shared = from && canonicalAddress(from) !== canonicalAddress(email) ? from : null;
  const as = await resolveSender(user, shared, null);
  const sender = as.ok ? as : await resolveSender(user, null, shared);
  const [own, recipients] = await Promise.all([sender.ok ? hasOwnCertificate(sender.owner, sender.fromEmail) : false, recipientStates(userId, addresses)]);
  res.json({ own, recipients });
}));

// ── certificates of people outside ───────────────────────────────────────────

const MAX_CERT_FILE = 64 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_CERT_FILE, files: 1, fields: 2, parts: 3, fieldSize: 1024 } }).single('file');
const certUpload = (req: Request, res: Response, next: NextFunction): void => {
  upload(req, res, (err?: unknown) => {
    if (!err) { next(); return; }
    res.setHeader('Connection', 'close');
    res.status(422).json({ error: 'The file has no certificate', code: 'NO_CERTIFICATE' });
  });
};
const Source = z.object({ messageId: z.string().max(100).optional(), attachmentId: z.string().max(100).optional() });

/** The certificates the user may take over, from what the user can read or sends. `from`: the sender of a mail. */
async function candidatesOf(req: Request): Promise<{ list: ContactCandidate[]; from: string | null }> {
  const { messageId, attachmentId } = parse(Source, req.body);
  const { userId } = req.apiUser!;
  let list: ContactCandidate[] = [];
  let from: string | null = null;
  if (req.file) {
    list = candidatesFromFile(req.file.buffer);
  } else if (messageId) {
    const msg = await findReadableMessage(messageId, userId);
    if (!msg) throw fail(404, 'NOT_FOUND', 'Message not found');
    from = canonicalAddress(msg.fromAddr);
    const opened = await openStored(msg, userId);
    if (opened && !opened.ok) throw fail(409, 'SMIME_NOT_OPEN', 'The message could not be opened');
    const raw = opened?.signed ?? (msg.storagePath && (msg.rawSize ?? Infinity) <= MAX_RECHECK_BYTES ? await downloadBuffer(msg.storagePath) : null);
    const candidate = raw && await candidateFromSignedMessage(raw);
    if (candidate) list = [candidate];
  } else if (attachmentId) {
    const file = await findReadableAttachment(attachmentId, userId);
    if (!file) throw fail(404, 'NOT_FOUND', 'Attachment not found');
    if (file.size <= MAX_CERT_FILE) list = candidatesFromFile(await downloadBuffer(file.storagePath));
  } else {
    throw fail(400, 'INVALID_REQUEST', 'Invalid request');
  }
  if (list.length === 0) throw fail(422, 'NO_CERTIFICATE', 'There is no usable certificate');
  return { list, from };
}

const contactView = ({ id, address, fingerprint, trust, notAfter, acceptedAt }: Awaited<ReturnType<typeof listContactCertificates>>[number]) =>
  ({ id, address, fingerprint, trust, notAfter, acceptedAt });

smimeRouter.get('/contacts', guard(async (req, res) => { res.json((await listContactCertificates(req.apiUser!.userId)).map(contactView)); }));

const contactLimit = limiter('smime-contacts', 60, 60);

smimeRouter.post('/contacts/inspect', contactLimit, certUpload, guard(async (req, res) => {
  const { list, from } = await candidatesOf(req);
  const contacts = await listContactCertificates(req.apiUser!.userId);
  res.json({
    candidates: list.map((c) => {
      const names = c.addresses.length ? c.addresses : [from];
      const current = contacts.find((r) => r.address === from && names.includes(from)) ?? contacts.find((r) => names.includes(r.address));
      const { fingerprint, addresses, subjectName, issuerName, selfSigned, notBefore, notAfter, problem } = c;
      return {
        fingerprint, addresses, subjectName, issuerName, selfSigned, notBefore, notAfter, problem,
        current: current ? { fingerprint: current.fingerprint, trust: current.trust } : null,
      };
    }),
  });
}));

const Accept = z.object({ fingerprint: z.string().max(200), address: Address });

smimeRouter.post('/contacts', contactLimit, certUpload, guard(async (req, res) => {
  const { userId } = req.apiUser!;
  const input = parse(Accept, req.body);
  const address = canonicalAddress(input.address);
  const { list } = await candidatesOf(req);
  // what the user compared must be what is stored
  const chosen = list.find((c) => c.fingerprint === input.fingerprint);
  if (!chosen) throw fail(409, 'FINGERPRINT_MISMATCH', 'This is not the certificate that was shown');
  const stored = async () => (await listContactCertificates(userId)).find((c) => c.address === address);
  const before = await stored();
  if (!(before?.trust === 'VERIFIED' && before.fingerprint === chosen.fingerprint)) { // confirmed already: accepting is worth less
    try {
      await saveContactCertificate(userId, address, chosen, 'ACCEPTED');
    } catch (err) {
      if (!(err instanceof SmimeContactError)) throw err;
      res.status(422).json(err.code === 'not-usable'
        ? { error: 'The certificate cannot be used for encryption', code: 'CERT_NOT_USABLE', problem: chosen.problem }
        : { error: 'The certificate belongs to another address', code: 'ADDRESS_MISMATCH' });
      return;
    }
    // without the address: whom a user writes to is not for the administrators
    audit(entry(req, 'contact.accept', { fingerprint: chosen.fingerprint, ...(before ? { replaced: before.fingerprint } : {}) }));
  }
  res.json(contactView((await stored())!));
}));

smimeRouter.delete('/contacts/:id', guard(async (req, res) => {
  const id = String(req.params['id']);
  if (!await deleteContactCertificate(req.apiUser!.userId, id)) throw fail(404, 'NOT_FOUND', 'Certificate not found');
  audit(entry(req, 'contact.delete', { id }));
  res.status(204).end();
}));

// ── kept from before 12.8 ────────────────────────────────────────────────────

smimeRouter.get('/certificates', guard(async (req, res) => { res.json((await listOwnCertificates(ownerOf(req))).map(certificateView)); }));

const managed = guard(async () => { throw fail(409, 'SMIME_MANAGED_BY_SERVER', 'Certificates are issued by the server or imported by an administrator'); });
smimeRouter.post('/certificates', managed);
smimeRouter.put('/certificates/:id', managed);
smimeRouter.delete('/certificates/:id', managed);

/**
 * The certificate of an address of this server. 12.8.0: only for the caller and the listed
 * users of the caller's domain, like the address list (GET /contacts/gal); any other address
 * answers like an unknown one.
 */
smimeRouter.get('/public-key/:email', guard(async (req, res) => {
  const email = String(req.params['email']);
  const { userId } = req.apiUser!;
  const caller = await prisma.user.findUnique({ where: { id: userId }, select: { domainId: true } });
  const user = caller && await prisma.user.findFirst({
    where: { email: email.toLowerCase(), domainId: caller.domainId, active: true, OR: [{ id: userId }, GAL_VISIBLE_WHERE] },
    select: { id: true },
  });
  const cert = user && await certificateForAddress(email);
  if (!cert) throw fail(404, 'NOT_FOUND', 'No certificate found for this address');
  const { subject, issuer } = new X509Certificate(cert.certDer);
  res.json({ email, fingerprint: cert.fingerprint, subject, issuer, notBefore: cert.notBefore, notAfter: cert.notAfter, certificate: cert.certDer.toString('base64') });
}));

/**
 * GET /api/v1/smime/devices (admin)
 * List all ActiveSync devices — needed for the BCP mobile device management panel
 */
smimeRouter.get('/devices', async (req: Request, res: Response) => {
  const devices = await prisma.activeSyncDevice.findMany({
    where: { userId: req.apiUser!.userId },
    select: {
      id: true, deviceId: true, deviceType: true, deviceFriendlyName: true,
      status: true, lastSyncAt: true, createdAt: true,
    },
    orderBy: { lastSyncAt: 'desc' },
  });
  res.json(devices);
});

/**
 * DELETE /api/v1/smime/devices/:id
 * Remove an ActiveSync device registration (wipe / deregister)
 */
smimeRouter.delete('/devices/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const device = await prisma.activeSyncDevice.findFirst({
    where: { id, userId: req.apiUser!.userId },
  });
  if (!device) {
    res.status(404).json({ error: 'Device not found' });
    return;
  }
  // A blocked device or one with a pending remote wipe must not escape the admin's
  // decision by re-registering as a new device (it would provision again as OK).
  if (['BLOCKED', 'PENDING', 'WIPED'].includes(device.status)) {
    res.status(409).json({ error: 'This device is blocked or being wiped by an administrator', code: 'DEVICE_MANAGED' });
    return;
  }
  await prisma.activeSyncDevice.delete({ where: { id } });
  res.json({ ok: true });
});
