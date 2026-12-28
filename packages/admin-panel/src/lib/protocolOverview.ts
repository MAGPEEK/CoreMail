/**
 * w2b: the combined protocol page "Protokolle" (BCP → Dienste) — the model of
 * GET /admin/protocol-access/overview and its pure helpers. Ports decide whether a connection is possible,
 * access switches decide after the login whether an account may use the protocol.
 */
import type { Protocol } from './protocolAccess.ts';

export type ListenerService = 'SMTP_RECEIVE' | 'IMAP' | 'POP3';

export interface OverviewPort {
  id: string;
  service: ListenerService;
  address: string;
  port: number;
  ssl: boolean;
  tlsMode: 'tls' | 'starttls';
  active: boolean;
  allowLegacyTls: boolean;
}

export interface OverrideEntry { id: string; name: string; setting: 'on' | 'off'; differs: boolean }
/** `namesHidden`: the role may not read these domains / mailboxes — counts only, `entries` empty. */
export interface OverrideGroup { total: number; differing: number; entries: OverrideEntry[]; namesHidden?: true }

export type OverviewWarningCode = 'no-active-port' | 'port-open-access-off' | 'mapi-https';
export interface OverviewWarning { code: OverviewWarningCode; protocol: Protocol; ports?: number[] }

/** Softer than a warning: port open, server-wide off, on for some domains / mailboxes. */
export type OverviewNoticeCode = 'port-open-access-limited';
export interface OverviewNotice { code: OverviewNoticeCode; protocol: Protocol; ports: number[] }

export interface HttpsState {
  /** The integrated HTTPS server listens (also without a certificate marked isActiveHttps). */
  active: boolean;
  port: number;
  cert: { id: string; name: string; trusted: boolean } | null;
}

export interface ProtocolOverviewRow {
  protocol: Protocol;
  transport: 'listener' | 'http';
  listenerService: ListenerService | null;
  server: 'on' | 'off';
  ports: OverviewPort[];
  activePorts: number[];
  overrides: { domains: OverrideGroup; users: OverrideGroup };
  enabledAnywhere: boolean;
  warnings: OverviewWarning[];
  notices: OverviewNotice[];
}

export interface ProtocolOverview {
  protocols: ProtocolOverviewRow[];
  smtpInbound: { ports: OverviewPort[]; activePorts: number[] };
  https: HttpsState;
  warnings: OverviewWarning[];
  notices: OverviewNotice[];
}

/** The rows of the page: programs with ports of their own, then what runs over HTTPS. */
export const MAIL_PROTOCOLS: readonly Protocol[] = ['smtp', 'imap', 'pop3'];
export const HTTPS_PROTOCOLS: readonly Protocol[] = ['webmail', 'activesync', 'dav', 'mapi', 'jmap'];

/** GET /admin/services/listening: does the active port really listen? */
export type ListenState = 'ok' | 'closed' | 'fallback';

/** Encryption programs expect on a well-known port (true = TLS from the start), null = no convention. */
export function usualTls(port: number): boolean | null {
  if ([465, 993, 995].includes(port)) return true;
  return [25, 110, 143, 587].includes(port) ? false : null;
}

/** API slug of a listener service (/admin/services/listeners/:service). */
export function listenerSlug(service: ListenerService): string {
  return service.toLowerCase().replace(/_/g, '-');
}

/** Link to an overriding domain / mailbox: the list page, filtered to that name. */
export function overrideLink(level: 'domains' | 'users', name: string): string {
  return `${level === 'domains' ? '/domains' : '/mailboxes'}?q=${encodeURIComponent(name)}`;
}

/** Element id of a protocol card (anchor target, e.g. /services#protocol-imap). */
export function protocolAnchorId(p: Protocol): string {
  return `protocol-${p}`;
}

/** Element id of the SMTP-Empfang (transport) card. */
export const SMTP_INBOUND_ANCHOR = 'smtp-inbound';

/**
 * Before w2b the Services page had sub-pages per listener service (SMTP Inbound,
 * IMAP, POP3) and the server-level "Protokollzugriff" editor. Old links
 * /services/<slug> land on the combined page at the matching card.
 */
const LEGACY_SERVICE_ANCHORS: Record<string, string> = {
  'smtp-receive': protocolAnchorId('smtp'),
  smtp: protocolAnchorId('smtp'),
  'smtp-inbound': SMTP_INBOUND_ANCHOR,
  imap: protocolAnchorId('imap'),
  pop3: protocolAnchorId('pop3'),
};

/** Target of an old /services/<sub> link: the combined page, anchored to the card when known. */
export function legacyServicesTarget(sub: string | undefined): string {
  const anchor = sub ? LEGACY_SERVICE_ANCHORS[sub.toLowerCase()] : undefined;
  return anchor ? `/services#${anchor}` : '/services';
}
