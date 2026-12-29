import { Router, type Router as RouterType, type Request, type Response } from 'express';
import { prisma } from '@coremail/storage/prisma';
import { announceUserEvent, GAL_VISIBLE_WHERE } from '@coremail/storage';
import { requireAuth } from '../middleware/auth.js';

export const smimeRouter: RouterType = Router();
smimeRouter.use(requireAuth);

/**
 * GET /api/v1/smime/certificates
 * List all S/MIME certificates for the current user
 */
smimeRouter.get('/certificates', async (req: Request, res: Response) => {
  const certs = await prisma.userCertificate.findMany({
    where: { userId: req.apiUser!.userId },
    select: {
      id: true,
      label: true,
      fingerprint: true,
      subject: true,
      issuer: true,
      notBefore: true,
      notAfter: true,
      signingDefault: true,
      encryptDefault: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' },
  });
  res.json(certs);
});

/**
 * POST /api/v1/smime/certificates
 * Upload a PKCS#12 certificate (.p12 / .pfx)
 * Body: multipart/form-data with field "certificate" (binary) and "password" + "label"
 */
smimeRouter.post('/certificates', async (req: Request, res: Response) => {
  // In a full implementation this would parse the PKCS#12 via node-forge or @peculiar/x509
  // Here we accept JSON metadata for the prototype and store the fingerprint
  const { label, fingerprint: rawFingerprint, subject, issuer, notBefore, notAfter } = req.body as {
    label?: string;
    fingerprint?: string;
    subject?: string;
    issuer?: string;
    notBefore?: string;
    notAfter?: string;
  };

  if (!rawFingerprint || !subject || !issuer || !notBefore || !notAfter) {
    res.status(400).json({ error: 'Missing required certificate fields' });
    return;
  }
  // 10.10.6: the fingerprint becomes part of the storage path — hex only (no "../"); "AB:CD:…" is fine
  const fingerprint = rawFingerprint.replace(/:/g, '').toLowerCase();
  if (!/^[0-9a-f]{40,128}$/.test(fingerprint)) {
    res.status(400).json({ error: 'Invalid certificate fingerprint' });
    return;
  }

  // Check for duplicate
  const existing = await prisma.userCertificate.findFirst({ where: { userId: req.apiUser!.userId, fingerprint: { equals: fingerprint, mode: 'insensitive' } } });
  if (existing) {
    res.status(409).json({ error: 'Certificate already imported' });
    return;
  }

  const cert = await prisma.userCertificate.create({
    data: {
      userId: req.apiUser!.userId,
      label: label ?? 'My Certificate',
      fingerprint,
      subject,
      issuer,
      notBefore: new Date(notBefore),
      notAfter: new Date(notAfter),
      storagePath: `smime/${req.apiUser!.userId}/${fingerprint}.p12`,
    },
    select: {
      id: true, label: true, fingerprint: true, subject: true,
      issuer: true, notBefore: true, notAfter: true,
      signingDefault: true, encryptDefault: true, createdAt: true,
    },
  });

  res.status(201).json(cert);
});

/**
 * PUT /api/v1/smime/certificates/:id
 * Update certificate settings (label, set as default)
 */
smimeRouter.put('/certificates/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };
  const { label, signingDefault, encryptDefault } = req.body as {
    label?: string;
    signingDefault?: boolean;
    encryptDefault?: boolean;
  };

  const cert = await prisma.userCertificate.findFirst({
    where: { id, userId: req.apiUser!.userId },
  });
  if (!cert) {
    res.status(404).json({ error: 'Certificate not found' });
    return;
  }

  // If setting as default signing cert, clear other defaults first
  if (signingDefault === true) {
    await prisma.userCertificate.updateMany({
      where: { userId: req.apiUser!.userId },
      data: { signingDefault: false },
    });
  }
  if (encryptDefault === true) {
    await prisma.userCertificate.updateMany({
      where: { userId: req.apiUser!.userId },
      data: { encryptDefault: false },
    });
  }

  const updated = await prisma.userCertificate.update({
    where: { id },
    data: {
      ...(label !== undefined ? { label } : {}),
      ...(signingDefault !== undefined ? { signingDefault } : {}),
      ...(encryptDefault !== undefined ? { encryptDefault } : {}),
    },
    select: {
      id: true, label: true, fingerprint: true, subject: true,
      issuer: true, notBefore: true, notAfter: true,
      signingDefault: true, encryptDefault: true, createdAt: true,
    },
  });

  res.json(updated);
});

/**
 * DELETE /api/v1/smime/certificates/:id
 * Remove a certificate
 */
smimeRouter.delete('/certificates/:id', async (req: Request, res: Response) => {
  const { id } = req.params as { id: string };

  const cert = await prisma.userCertificate.findFirst({
    where: { id, userId: req.apiUser!.userId },
  });
  if (!cert) {
    res.status(404).json({ error: 'Certificate not found' });
    return;
  }

  await prisma.userCertificate.delete({ where: { id } });
  res.json({ ok: true });
});

/**
 * GET /api/v1/smime/public-key/:email
 * Certificate metadata of an address (no certificate, no key is stored). 12.8.0: only for
 * the caller and the listed users of the caller's domain, like the address list (GET /contacts/gal);
 * any other address answers like an unknown one.
 */
smimeRouter.get('/public-key/:email', async (req: Request, res: Response) => {
  const { email } = req.params as { email: string };

  const { userId } = req.apiUser!;
  const caller = await prisma.user.findUnique({ where: { id: userId }, select: { domainId: true } });
  const user = caller && await prisma.user.findFirst({
    where: { email: email.toLowerCase(), domainId: caller.domainId, active: true, OR: [{ id: userId }, GAL_VISIBLE_WHERE] },
    select: { id: true },
  });
  if (!user) {
    res.status(404).json({ error: 'No certificate found for this address' });
    return;
  }

  const cert = await prisma.userCertificate.findFirst({
    where: { userId: user.id, encryptDefault: true },
    select: { fingerprint: true, subject: true, issuer: true, notBefore: true, notAfter: true },
  });

  if (!cert) {
    res.status(404).json({ error: 'No certificate found for this address' });
    return;
  }

  res.json({ email, ...cert });
});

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

// ── Phase 9: S/MIME Inline Settings ──────────────────────────────────────────

/**
 * GET /api/v1/smime/settings
 * Get the current user's S/MIME inline processing preferences.
 */
smimeRouter.get('/settings', async (req: Request, res: Response) => {
  const settings = await prisma.smimeSettings.findUnique({
    where: { userId: req.apiUser!.userId },
    select: { autoSign: true, autoEncrypt: true, verifyIncoming: true, decryptIncoming: true },
  });

  // Return defaults if not yet configured
  res.json(settings ?? {
    autoSign: false,
    autoEncrypt: false,
    verifyIncoming: true,
    decryptIncoming: false,   // 10.10.7: no key is stored — decryption cannot work
  });
});

/**
 * PUT /api/v1/smime/settings
 * Update the current user's S/MIME inline processing preferences.
 * Body: { autoSign?, autoEncrypt?, verifyIncoming?, decryptIncoming? }
 */
smimeRouter.put('/settings', async (req: Request, res: Response) => {
  const { autoSign, autoEncrypt, verifyIncoming, decryptIncoming } = req.body as {
    autoSign?: boolean;
    autoEncrypt?: boolean;
    verifyIncoming?: boolean;
    decryptIncoming?: boolean;
  };

  // 10.10.6: certificate upload stores metadata only, so signing/encrypting on the server
  // could never run — refuse to switch it on rather than claim protection (switching off works)
  // 10.10.7: the same for decryption (verification needs no key and stays available)
  if (autoSign === true || autoEncrypt === true || decryptIncoming === true) {
    res.status(409).json({ error: 'Server-side S/MIME signing, encryption and decryption are not available: CoreMail does not store certificate keys yet. Use your mail program.', code: 'SMIME_SERVER_SIDE_UNAVAILABLE' });
    return;
  }

  const settings = await prisma.smimeSettings.upsert({
    where: { userId: req.apiUser!.userId },
    create: {
      userId: req.apiUser!.userId,
      ...(autoSign !== undefined ? { autoSign } : {}),
      ...(autoEncrypt !== undefined ? { autoEncrypt } : {}),
      ...(verifyIncoming !== undefined ? { verifyIncoming } : {}),
      ...(decryptIncoming !== undefined ? { decryptIncoming } : {}),
    },
    update: {
      ...(autoSign !== undefined ? { autoSign } : {}),
      ...(autoEncrypt !== undefined ? { autoEncrypt } : {}),
      ...(verifyIncoming !== undefined ? { verifyIncoming } : {}),
      ...(decryptIncoming !== undefined ? { decryptIncoming } : {}),
    },
    select: { autoSign: true, autoEncrypt: true, verifyIncoming: true, decryptIncoming: true },
  });

  // 9.4 review: the user's other tabs and devices show the saved options at once
  announceUserEvent(req.apiUser!.userId, { type: 'settings', section: 'security', action: 'update' });
  res.json(settings);
});
