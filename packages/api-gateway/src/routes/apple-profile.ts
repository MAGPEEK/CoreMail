/**
 * Apple configuration profile (.mobileconfig) for iPhone / iPad / Mac (v8.1).
 *
 *   GET /api/v1/user/apple-profile            → IMAP + SMTP (com.apple.mail.managed),
 *                                               CalDAV (com.apple.caldav.account),
 *                                               CardDAV (com.apple.carddav.account)
 *   GET /api/v1/user/apple-profile?type=eas   → ActiveSync (com.apple.eas.account):
 *                                               mail, calendar and contacts in one account
 *
 * Authenticated (MWA session, Bearer header — the MWA downloads it via fetch, never with
 * a token in the URL) or, since 9.1, with a single-use ticket: POST /api/v1/user/apple-profile/ticket
 * → GET ?ticket=… (60 s, one redemption, bound to the user + session; iOS Safari opens the
 * profile installer only on a plain navigation, its blob downloads are unreliable). The profile carries the account address but NO password: the
 * device asks for it on install. With MFA on, that must be an app password (mentioned in
 * the profile description). Payload UUIDs and identifiers are stable per user, so
 * installing a newer download replaces the earlier profile instead of adding a second
 * account. The profile is unsigned; signing it with the server certificate (CMS / PKCS#7)
 * is possible later and would only change how iOS labels it ("Verified").
 */
import { Router, type Router as RouterType, type Request, type Response, type NextFunction } from 'express';
import { createHash } from 'node:crypto';
import {
  prisma, getProductName, brandDisplayName, effectiveProtocolAccess, DEFAULT_PRODUCT_NAME, type ProtocolAccess,
} from '@coremail/storage';
import { getAuthFactors, protocolDisabledBody } from '@coremail/storage/auth';
import { protocolSubject, requireAuth, requireTicketAuth } from '../middleware/auth.js';
import { issueEventTicket } from '../lib/event-tickets.js';
import { clientMailHost, clientWebHost, mailboxDomain } from '../lib/client-mail-hosts.js';

export const appleProfileRouter: RouterType = Router();

// ── Minimal property-list (XML plist 1.0) writer ──────────────────────────────

export type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };

function plistEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '');
}

function plistNode(v: PlistValue, indent: string): string {
  const next = `${indent}\t`;
  if (typeof v === 'string') return `${indent}<string>${plistEscape(v)}</string>`;
  if (typeof v === 'boolean') return `${indent}<${v ? 'true' : 'false'}/>`;
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) throw new Error('plist: only integers are supported');
    return `${indent}<integer>${v}</integer>`;
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return `${indent}<array/>`;
    return [`${indent}<array>`, ...v.map((x) => plistNode(x, next)), `${indent}</array>`].join('\n');
  }
  const keys = Object.keys(v);
  if (keys.length === 0) return `${indent}<dict/>`;
  return [
    `${indent}<dict>`,
    ...keys.flatMap((k) => [`${next}<key>${plistEscape(k)}</key>`, plistNode(v[k]!, next)]),
    `${indent}</dict>`,
  ].join('\n');
}

export function toPlist(root: PlistValue): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    plistNode(root, ''),
    '</plist>',
    '',
  ].join('\n');
}

// ── Profile builder ───────────────────────────────────────────────────────────

/** Deterministic UUID (name-based, version 5 layout over SHA-256) — stable per user + payload. */
export function stableUuid(...parts: string[]): string {
  const h = createHash('sha256').update(`coremail-apple-profile\0${parts.join('\0')}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex').toUpperCase();
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export interface AppleProfileInput {
  userId: string;
  email: string;
  displayName: string;
  orgName: string;
  /** 9.3 branding product name (account / profile labels once branded). */
  productName?: string;
  publicHostname: string;
  /** 10.9.9: host name of the CalDAV / CardDAV URLs (default: publicHostname; identifiers always use publicHostname). */
  webHost?: string;
  useHttps: boolean;
  httpPort: number;
  imap: { host: string; port: number; ssl: boolean };
  pop3: { host: string; port: number; ssl: boolean };
  smtp: { host: string; port: number; tls: boolean };
  easUrl: string;
  requiresAppPassword: boolean;
  /**
   * 9.4: the account's protocol switches — only enabled protocols are set up
   * (mail via IMAP, else POP3; CalDAV/CardDAV; ActiveSync for the EAS variant).
   */
  access: Pick<ProtocolAccess, 'imap' | 'pop3' | 'dav' | 'activesync'>;
}

export type AppleProfileType = 'imap' | 'eas';

/** 9.4: does a profile of `type` have anything to set up for these protocol switches? */
export function appleProfileAvailable(access: AppleProfileInput['access'], type: AppleProfileType): boolean {
  return type === 'eas' ? access.activesync : access.imap || access.pop3 || access.dav;
}

/** "A", "A and B", "A, B and C". */
function listParts(parts: string[]): string {
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] ?? '';
}

/** Reverse-DNS prefix from the public hostname (mail.example.com → com.example.mail). */
function reverseDns(host: string): string {
  const labels = host.toLowerCase().split('.').map((l) => l.replace(/[^a-z0-9-]/g, '')).filter(Boolean);
  return labels.length ? labels.reverse().join('.') : 'local.coremail';
}

export function buildAppleProfile(p: AppleProfileInput, type: AppleProfileType = 'imap'): string {
  const idBase = `${reverseDns(p.publicHostname)}.coremail.${p.userId.replace(/[^A-Za-z0-9-]/g, '')}`;
  // 9.3: PayloadOrganization = the organisation; account and profile labels = the
  // branded product name (unbranded: the organisation name, as before 9.3).
  const product = p.productName?.trim() || DEFAULT_PRODUCT_NAME;
  const org = p.orgName.trim() || product;
  const label = brandDisplayName(product, p.orgName);
  const name = p.displayName.trim() || p.email;
  const davSsl = p.useHttps;
  const davPort = p.httpPort > 0 ? p.httpPort : (davSsl ? 443 : 80);
  const std = (davSsl && davPort === 443) || (!davSsl && davPort === 80);
  const webHost = p.webHost ?? p.publicHostname;
  const webBase = `${davSsl ? 'https' : 'http'}://${webHost}${std ? '' : `:${davPort}`}`;
  const passwordHint = p.requiresAppPassword
    ? 'Multi-factor authentication is on for this account: when the device asks for a password, enter an app password (webmail → Settings → App passwords), not your login password.'
    : 'The device asks for your password when you install the profile. If you turn on multi-factor authentication later, use an app password instead.';

  const payload = (kind: string, type: string, display: string, body: Record<string, PlistValue>): Record<string, PlistValue> => ({
    PayloadType: type,
    PayloadVersion: 1,
    PayloadIdentifier: `${idBase}.${kind}`,
    PayloadUUID: stableUuid(p.userId, kind),
    PayloadDisplayName: display,
    PayloadDescription: `${display} for ${p.email}`,
    PayloadOrganization: org,
    ...body,
  });

  let content: Record<string, PlistValue>[];
  let description: string;
  if (type === 'eas') {
    let host = p.publicHostname;
    let ssl = davSsl;
    try {
      const u = new URL(p.easUrl);
      host = u.host;
      ssl = u.protocol === 'https:';
    } catch { /* keep the public hostname */ }
    content = [payload('eas', 'com.apple.eas.account', `${label} (ActiveSync)`, {
      EmailAddress: p.email,
      UserName: p.email,
      Host: host,
      SSL: ssl,
      MailNumberOfPastDaysToSync: 30,
    })];
    description = `Sets up ${p.email} with ActiveSync (mail, calendar, contacts). `;
  } else {
    // 9.4: the payload format requires the outgoing server, so it is part of the
    // mail payload whenever an incoming protocol is on.
    const incoming = p.access.imap ? { kind: 'IMAP', type: 'EmailTypeIMAP', ...p.imap }
      : p.access.pop3 ? { kind: 'POP3', type: 'EmailTypePOP', ...p.pop3 } : null;
    content = [
      ...(incoming ? [payload('mail', 'com.apple.mail.managed', `${label} Mail`, {
        EmailAccountType: incoming.type,
        EmailAccountDescription: `${label} (${p.email})`,
        EmailAccountName: name,
        EmailAddress: p.email,
        IncomingMailServerHostName: incoming.host,
        IncomingMailServerPortNumber: incoming.port,
        IncomingMailServerUseSSL: incoming.ssl,
        IncomingMailServerAuthentication: 'EmailAuthPassword',
        IncomingMailServerUsername: p.email,
        OutgoingMailServerHostName: p.smtp.host,
        OutgoingMailServerPortNumber: p.smtp.port,
        // Apple: true = TLS (implicit on 465, STARTTLS otherwise)
        OutgoingMailServerUseSSL: p.smtp.tls || p.smtp.port === 465,
        OutgoingMailServerAuthentication: 'EmailAuthPassword',
        OutgoingMailServerUsername: p.email,
        OutgoingPasswordSameAsIncomingPassword: true,
      })] : []),
      ...(p.access.dav ? [
        payload('caldav', 'com.apple.caldav.account', `${label} Calendar`, {
          CalDAVAccountDescription: `${label} Calendar`,
          CalDAVHostName: webHost,
          CalDAVPort: davPort,
          CalDAVUseSSL: davSsl,
          CalDAVPrincipalURL: `${webBase}/dav/principals/${encodeURIComponent(p.userId)}/`,
          CalDAVUsername: p.email,
        }),
        payload('carddav', 'com.apple.carddav.account', `${label} Contacts`, {
          CardDAVAccountDescription: `${label} Contacts`,
          CardDAVHostName: webHost,
          CardDAVPort: davPort,
          CardDAVUseSSL: davSsl,
          CardDAVPrincipalURL: `${webBase}/dav/principals/${encodeURIComponent(p.userId)}/`,
          CardDAVUsername: p.email,
        }),
      ] : []),
    ];
    description = `Sets up ${p.email} for ${listParts([
      ...(incoming ? [`Mail (${incoming.kind}/SMTP)`] : []),
      ...(p.access.dav ? ['Calendar (CalDAV)', 'Contacts (CardDAV)'] : []),
    ])}. `;
  }

  const profileKind = type === 'eas' ? 'profile-eas' : 'profile';
  return toPlist({
    PayloadType: 'Configuration',
    PayloadVersion: 1,
    PayloadIdentifier: `${idBase}.${profileKind}`,
    PayloadUUID: stableUuid(p.userId, profileKind),
    PayloadDisplayName: type === 'eas' ? `${label} — ${p.email} (ActiveSync)` : `${label} — ${p.email}`,
    PayloadDescription: description + passwordHint,
    PayloadOrganization: org,
    PayloadRemovalDisallowed: false,
    PayloadContent: content,
  });
}

/** Safe file name for Content-Disposition. */
function fileName(email: string, type: AppleProfileType): string {
  const domain = (email.split('@')[1] ?? 'coremail').replace(/[^A-Za-z0-9.-]/g, '_') || 'coremail';
  return `${domain}${type === 'eas' ? '-activesync' : ''}.mobileconfig`;
}

// ── Route ─────────────────────────────────────────────────────────────────────

// 9.1: POST /ticket → { ticket, expiresIn } (Bearer). A single-use, 60-second ticket bound
// to the user and session; GET /?ticket=…[&type=eas] then works by plain navigation, which
// iOS Safari needs to hand the profile to its installer (blob downloads are unreliable there).
appleProfileRouter.post('/ticket', requireAuth, async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json(await issueEventTicket(req.apiUser!, 'apple-profile'));
  } catch {
    res.status(503).json({ error: 'Ticket service temporarily unavailable' });
  }
});

/** `?type=` is imap (default) or eas. */
function validProfileType(raw: unknown): boolean {
  return raw === undefined || raw === 'eas' || raw === 'imap';
}

// 9.1: `type` is validated BEFORE the single-use ticket is redeemed — a bad link
// must not burn the ticket.
appleProfileRouter.get('/', (req: Request, res: Response, next: NextFunction) => {
  if (!validProfileType(req.query['type'])) { res.status(400).json({ error: 'type must be imap or eas' }); return; }
  next();
}, requireTicketAuth('apple-profile'), async (req: Request, res: Response) => {
  const userId = req.apiUser!.userId;
  const type: AppleProfileType = req.query['type'] === 'eas' ? 'eas' : 'imap';

  // 9.4: only protocols that are switched on for the account are set up.
  const access = await effectiveProtocolAccess(protocolSubject(req.apiUser!));
  if (!appleProfileAvailable(access, type)) {
    res.status(403).json(protocolDisabledBody(type === 'eas' ? 'activesync' : 'imap'));
    return;
  }

  const [settings, user, mfa] = await Promise.all([
    prisma.serverSettings.findUnique({
      where: { id: 'singleton' },
      select: {
        publicHostname: true, useHttps: true, httpPort: true, orgName: true, easUrl: true,
        imapHost: true, imapPort: true, imapSsl: true,
        pop3Host: true, pop3Port: true, pop3Ssl: true,
        smtpHost: true, smtpPort: true, smtpTls: true,
      },
    }),
    prisma.user.findUnique({ where: { id: userId }, select: { email: true, displayName: true, domain: { select: { name: true } } } }),
    // 10.6: central factor helper (TOTP, passkeys, security keys)
    getAuthFactors(userId).catch(() => null),
  ]);
  if (!user) { res.status(404).json({ error: 'User not found' }); return; }

  // Same rule as GET /user/client-config and the mail-protocol login (hasMfa)
  const requiresAppPassword = mfa?.enrolled === true;
  const hostname = settings?.publicHostname ?? 'mail.local';
  const useHttps = settings ? settings.useHttps : true;
  // 10.8.3: same host names as GET /user/client-config (lib/client-mail-hosts.ts)
  const mailDomain = mailboxDomain(user.domain?.name, user.email);
  // 10.9.9: pop.<domain> and the login host under the mailbox's domain, as GET /user/client-config
  const loginHost = req.get('host') ?? null;
  const [imapHost, smtpHost, pop3Host, webHost] = await Promise.all([
    clientMailHost('imap', mailDomain, settings?.imapHost ?? hostname, loginHost),
    clientMailHost('smtp', mailDomain, settings?.smtpHost ?? hostname, loginHost),
    clientMailHost('pop3', mailDomain, settings?.pop3Host ?? hostname, loginHost),
    clientWebHost(mailDomain, hostname, loginHost),
  ]);

  const body = buildAppleProfile({
    userId,
    email: user.email,
    displayName: user.displayName,
    orgName: settings?.orgName ?? 'CoreMail',
    productName: await getProductName(),
    publicHostname: hostname,
    webHost,
    useHttps,
    httpPort: settings?.httpPort ?? (useHttps ? 443 : 80),
    imap: { host: imapHost, port: settings?.imapPort ?? 993, ssl: settings?.imapSsl ?? true },
    pop3: { host: pop3Host, port: settings?.pop3Port ?? 995, ssl: settings?.pop3Ssl ?? true },
    smtp: { host: smtpHost, port: settings?.smtpPort ?? 587, tls: settings?.smtpTls ?? true },
    easUrl: settings?.easUrl ?? `https://${webHost}/Microsoft-Server-ActiveSync`,
    requiresAppPassword,
    access,
  }, type);

  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Disposition', `attachment; filename="${fileName(user.email, type)}"`);
  res.type('application/x-apple-aspen-config').send(body);
});
