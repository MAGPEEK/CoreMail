/**
 * Public, without sign-in, over HTTP and HTTPS (docs/plans/smime-security.md 2.3; exempt in
 * lib/https-redirect.ts): certificate and revocation list of the mail CA. Every mailbox
 * certificate names the address of the list. Nothing is signed here.
 */
import { X509Certificate } from 'node:crypto';
import { Router, type Router as RouterType, type NextFunction, type Response } from 'express';
import { prisma } from '@coremail/storage';

export const pkiRouter: RouterType = Router();

const send = (res: Response, type: string, body: Buffer | null | undefined): void => {
  if (!body) { res.status(404).set('Cache-Control', 'no-store').json({ error: 'Not found' }); return; }
  res.set({ 'Content-Type': type, 'Cache-Control': 'max-age=3600' }).send(body);
};
const org = <T extends object>(select: T) => prisma.smimeOrg.findUnique({ where: { id: 'singleton' }, select });

pkiRouter.get('/mail-ca.crt', (_req, res, next: NextFunction) => {
  org({ caCertPem: true }).then((o) => send(res, 'application/pkix-cert', o?.caCertPem ? new X509Certificate(o.caCertPem).raw : null)).catch(next);
});

pkiRouter.get('/mail-ca.crl', (_req, res, next: NextFunction) => {
  org({ caCertPem: true, crlDer: true }).then((o) => send(res, 'application/pkix-crl', o?.caCertPem ? o.crlDer : null)).catch(next);
});
