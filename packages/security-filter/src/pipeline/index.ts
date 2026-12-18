import { BlockList, isIP } from 'node:net';
import { createLogger } from '@coremail/core';
import {
  parseRawMessage, parseSpoofAllowEntry, resolveSpoofSettings, type LocalSpoofAction, type SpoofSettings,
} from '@coremail/storage';
import { checkDnsbl, dnsblScoreFor, type DnsblScore } from '../dnsbl/index.js';
import { checkGreylist } from '../greylisting/index.js';
import { checkCountry, type CountryConfig } from '../geoip/index.js';
import { prisma } from '@coremail/storage';
import {
  authenticateMail, authErrorResult, dmarcDisposition, applyDmarcPct, isDomainAuthenticated, addressDomain, type AuthResult,
} from '../spf-dkim/index.js';
import { scanBuffer as clamavScan, classifySignature, type ClamavResult, type ScanOptions } from '../clamav/index.js';
import { scanMessage as rspamdScan, type RspamdResult } from '../rspamd/index.js';
import { checkBlacklist } from '../blacklist/index.js';
import { checkAttachments } from '../attachment/index.js';

const log = createLogger('security-filter:pipeline');

export type PipelineAction = 'accept' | 'defer' | 'reject' | 'quarantine';

/**
 * Effective filter configuration. Built from the BCP settings by
 * settings.ts `buildPipelineConfig()`; defaults equal the schema defaults.
 */
export interface PipelineConfig {
  /** @deprecated DNSBL zones are now loaded from the DB (DnsblZone table) */
  dnsblZones?: string[];
  /** SmtpSettings.greylistingEnabled (default: true) */
  greylistingEnabled?: boolean;
  /** SecuritySettings.dnsblEnabled (default: true) */
  dnsblEnabled?: boolean;
  /** SecuritySettings.geoipMode/geoipCountries — null = no country filter */
  countryFilter?: CountryConfig | null;
  /** score threshold → junk folder (SecuritySettings.rspamdSpamScore, default 6.0) */
  spamScoreJunk?: number;
  /** score threshold → reject (SecuritySettings.rspamdRejectScore, default 15.0) */
  spamScoreReject?: number;
  /** SecuritySettings.attachmentEnabled (default: true) */
  attachmentEnabled?: boolean;
  /** SecuritySettings.attachmentMaxSizeMb in bytes (default 50 MB) */
  maxAttachmentBytes?: number;
  /** SecuritySettings.attachmentBlockedExt — extensions without dot */
  blockedExtensions?: readonly string[];
  hostname?: string;
  /** Whether rspamd anti-spam scanning is enabled (default: true) */
  rspamdEnabled?: boolean;
  /** SecuritySettings.rspamdBlockOnFailure — rspamd down/timeout → defer (451) instead of delivering unscanned (default false) */
  rspamdBlockOnFailure?: boolean;
  /** SecuritySettings.rspamdAddSpamHeader — X-Spam-Status / X-Spam-Score on delivered port-25 mail (default true) */
  rspamdAddSpamHeader?: boolean;
  /** SecuritySettings.rspamdExtendedHeaders — also X-Rspamd-Action / X-Rspamd-Symbols (default true) */
  rspamdExtendedHeaders?: boolean;
  /** Whether ClamAV antivirus scanning is enabled (default: true) */
  clamavEnabled?: boolean;
  /** SecuritySettings.clamavAction — infected message: quarantine | reject | pass (default quarantine) */
  clamavAction?: 'quarantine' | 'reject' | 'pass';
  /** SecuritySettings.clamavBlockOnFailure — scan error → defer (4xx) instead of accept (default false) */
  clamavBlockOnFailure?: boolean;
  /** SecuritySettings.clamavTimeoutSec in ms (default 20 000) */
  clamavTimeoutMs?: number;
  /** SecuritySettings.clamavScanLimitMb in bytes — larger messages are not sent to clamd (default 50 MB) */
  clamavScanLimitBytes?: number;
  /** SecuritySettings.clamavOversizeAction — not scanned because of size: accept (tagged) | reject (default accept) */
  clamavOversizeAction?: 'accept' | 'reject';
  /** Treat Heuristics.* results as a virus (default true); false → deliver, tagged "suspicious" */
  clamavHeuristicsAsVirus?: boolean;
  /** Treat PUA.* results as a virus (default true) */
  clamavPuaAsVirus?: boolean;
  /** Treat Heuristics.Encrypted.* results as a virus (default true) */
  clamavEncryptedAsVirus?: boolean;
  /**
   * Local-domain anti-spoofing (SecuritySettings.localSpoof* with the LOCAL_SPOOF_* /
   * ARC_TRUSTED_SEALERS environment override). Unset: environment variables only.
   */
  localSpoof?: SpoofSettings;
}

/**
 * Virus-scan note for a message that is delivered or quarantined without a
 * clean scan. smtp-server writes it as the `X-CoreMail-Virus-Scan` header.
 */
export interface VirusScanNote {
  status: 'infected' | 'suspicious' | 'unscanned';
  signature?: string;
  reason?: 'too-large' | 'scanner-error';
}

/**
 * Spam verdict for the X-Spam-* headers smtp-server writes on delivered
 * port-25 mail (only when rspamdAddSpamHeader is on). `unscanned`: rspamd failed.
 */
export interface SpamReport {
  status: 'yes' | 'no' | 'unscanned';
  score?: number;
  required?: number;
  /** Extended headers only (rspamdExtendedHeaders). */
  action?: string;
  symbols?: string[];
}

export interface PipelineResult {
  action: PipelineAction;
  reason: string;
  spamScore?: number;
  virusName?: string;
  authSummary?: string;
  junkFolder?: boolean;
  /**
   * `Received-SPF` + `Authentication-Results` lines (RFC 8601) the SMTP server
   * prepends to the delivered message.
   */
  authHeaders?: string;
  /** Domains the message is authenticated for (DMARC/SPF/DKIM pass) — used by iTIP. */
  verifiedDomains?: string[];
  /** Set when the message was not scanned clean (see VirusScanNote). */
  virusScan?: VirusScanNote;
  /** Spam verdict for the X-Spam-* headers (see SpamReport). */
  spamReport?: SpamReport;
  /**
   * 10.2: per-stage summary of the content checks for the message trace
   * (smtp-server records it in the MAIL_FLOW row). Only facts the stages
   * computed anyway — never message content.
   */
  checks?: ContentChecks;
}

/** Per-stage summary of runContentChecks (10.2 message trace). Absent field = stage did not run. */
export interface ContentChecks {
  /** SPF / DKIM / DMARC / ARC verdicts with the evaluated domains. */
  auth?: {
    spf: string; spfDomain?: string; dkim: string; dkimDomains?: string[];
    dmarc: string; dmarcPolicy?: string; headerFrom?: string; arc: string; arcSealer?: string;
    /** Delivered to Junk because of the DMARC policy or a local-domain spoofing suspicion. */
    junk?: 'dmarc' | 'local-spoof';
    ms?: number;
  };
  /** Sender lists over every recipient: allow-listed (authenticated) sender, no verdict, or blocked. */
  senderList?: 'allow' | 'none' | 'block';
  /** Attachment filter: passed, blocked or switched off. */
  attachments?: 'ok' | 'blocked' | 'disabled';
  /** ClamAV: clean, a VirusScanNote status, or switched off. */
  virus?: { status: 'clean' | 'disabled' | VirusScanNote['status']; signature?: string; reason?: string; ms?: number };
  /** rspamd (+ SCORE_ONLY DNSBL weights): verdict and score, switched off, or `error` (rspamd failed — unscanned). */
  spam?: { verdict: 'inbox' | 'junk' | 'reject' | 'allowlisted' | 'disabled' | 'error'; score?: number; dnsblZones?: string[]; ms?: number };
}

export interface ConnectionContext {
  senderIp: string;
  mailFrom: string;
  rcptTo: string;
  /** EHLO/HELO name of the SMTP session (content stage). */
  helo?: string;
  /** Our host name — authserv-id of the Authentication-Results header. */
  hostname?: string;
  /**
   * Envelope recipients (content stage; rcptTo is the first). smtp-server
   * sends at most the first 100 (X-Filter-Context header size), see rcptCount.
   */
  rcpts?: string[];
  /** Total number of envelope recipients when `rcpts` was capped. */
  rcptCount?: number;
  /** SMTP AUTH user of the session, when authenticated. */
  authUser?: string;
  /** 10.13: correlation id of the message (logged with the verdict; message trace). */
  traceId?: string;
}

/** Injectable stage implementations (tests replace them; production uses the real modules). */
export interface PipelineDeps {
  dnsbl: typeof checkDnsbl;
  country: typeof checkCountry;
  greylist: typeof checkGreylist;
  authenticate: typeof authenticateMail;
  blacklist: typeof checkBlacklist;
  parse: typeof parseRawMessage;
  clamav: (raw: Buffer, opts?: ScanOptions) => Promise<ClamavResult>;
  rspamd: typeof rspamdScan;
  /** Is the domain one of ours (active Domain row)? */
  isLocalDomain: (domain: string) => Promise<boolean>;
  /** Local anti-spoofing options (default: compiled from config.localSpoof / the environment). */
  spoofOptions?: SpoofPolicyOptions;
  /** Spam-score contribution of SCORE_ONLY DNSBL zones (default: cached DNSBL lookup). */
  dnsblScore?: (senderIp: string) => Promise<DnsblScore>;
}

const defaultDeps: PipelineDeps = {
  dnsbl: checkDnsbl,
  dnsblScore: dnsblScoreFor,
  country: checkCountry,
  greylist: checkGreylist,
  authenticate: authenticateMail,
  blacklist: checkBlacklist,
  parse: parseRawMessage,
  clamav: clamavScan,
  rspamd: rspamdScan,
  isLocalDomain: async (domain) =>
    !!(await prisma.domain.findFirst({ where: { name: domain.toLowerCase(), active: true }, select: { id: true } })),
};

/**
 * Pure: pipeline decision for a ClamAV result.
 * Returns null when the pipeline should continue with the next stage.
 *  - infected + quarantine → quarantine, + reject → reject, + pass → continue (logged)
 *  - scan error            → defer (451) when clamavBlockOnFailure, else continue
 */
export function decideClamav(result: ClamavResult, config: PipelineConfig): PipelineResult | null {
  return evaluateClamav(result, config).decision;
}

/** Is a FOUND result with this signature treated as a virus under the config? */
export function clamavCountsAsVirus(signature: string | undefined, config: PipelineConfig): boolean {
  switch (classifySignature(signature)) {
    case 'encrypted': return config.clamavEncryptedAsVirus !== false;
    case 'pua':       return config.clamavPuaAsVirus !== false;
    case 'heuristic': return config.clamavHeuristicsAsVirus !== false;
    default:          return true;
  }
}

/**
 * Pure: full ClamAV policy. `decision` stops the pipeline (null = continue);
 * `note` travels with a message that continues or is quarantined without a
 * clean scan (X-CoreMail-Virus-Scan header).
 *  - infected, counted as virus → clamavAction (quarantine | reject | pass = deliver, tagged)
 *  - infected, category not counted (Heuristics/PUA/Encrypted switched off) → deliver, tagged "suspicious"
 *  - oversize → clamavOversizeAction (reject = 552-class reject | accept = deliver, tagged)
 *  - error    → defer (451) when clamavBlockOnFailure, else deliver, tagged
 */
export function evaluateClamav(
  result: ClamavResult,
  config: PipelineConfig,
): { decision: PipelineResult | null; note?: VirusScanNote } {
  const sig = result.virusName ? { signature: result.virusName } : {};
  if (result.status === 'infected') {
    if (!clamavCountsAsVirus(result.virusName, config)) {
      return { decision: null, note: { status: 'suspicious', ...sig } };
    }
    const virus = result.virusName ?? 'unknown';
    const action = config.clamavAction ?? 'quarantine';
    const note: VirusScanNote = { status: 'infected', ...sig };
    if (action === 'pass') return { decision: null, note };
    return {
      decision: {
        action: action === 'reject' ? 'reject' : 'quarantine',
        reason: `Virus detected: ${virus}`,
        ...(result.virusName ? { virusName: result.virusName } : {}),
        ...(action === 'quarantine' ? { virusScan: note } : {}),
      },
      note,
    };
  }
  if (result.status === 'oversize') {
    const note: VirusScanNote = { status: 'unscanned', reason: 'too-large' };
    return config.clamavOversizeAction === 'reject'
      ? { decision: { action: 'reject', reason: 'Message too large for virus scanning' }, note }
      : { decision: null, note };
  }
  if (result.status === 'error') {
    const note: VirusScanNote = { status: 'unscanned', reason: 'scanner-error' };
    return config.clamavBlockOnFailure
      ? { decision: { action: 'defer', reason: 'Virus scanner unavailable — please retry later' }, note }
      : { decision: null, note };
  }
  return { decision: null };
}

/**
 * Runs the ClamAV stage with the configured size limit and timeout. A message
 * above clamavScanLimitBytes is never sent to clamd (result `oversize`).
 */
export async function scanWithPolicy(
  rawMessage: Buffer,
  config: PipelineConfig,
  clamav: PipelineDeps['clamav'],
): Promise<ClamavResult> {
  const limit = config.clamavScanLimitBytes;
  if (limit !== undefined && limit > 0 && rawMessage.length > limit) {
    return { status: 'oversize', clean: false, error: `message ${rawMessage.length} bytes > scan limit ${limit}` };
  }
  return clamav(rawMessage, config.clamavTimeoutMs !== undefined ? { timeoutMs: config.clamavTimeoutMs } : {});
}

// Connection-level checks are split by SMTP stage (`connect` → IP checks,
// `rcpt` → greylisting); the dispatch lives in ../connection-request.ts.

/**
 * Stage 1a: greylisting — needs the full (IP, MAIL FROM, RCPT TO) triple, so
 * it can only run at RCPT TO time. `mailFrom` may be '' (null sender `<>`).
 */
export async function runGreylistCheck(
  ctx: ConnectionContext,
  config: PipelineConfig = {},
  deps: Pick<PipelineDeps, 'greylist'> = defaultDeps,
): Promise<PipelineResult> {
  if (config.greylistingEnabled !== false) {
    const grey = await deps.greylist(ctx.senderIp, ctx.mailFrom, ctx.rcptTo);
    if (grey.action === 'defer') {
      return { action: 'defer', reason: grey.reason ?? 'Greylisted' };
    }
  }
  return { action: 'accept', reason: 'Greylisting passed' };
}

/**
 * Stage 1a (9.4): sender lists for one recipient (RCPT TO) — a BLOCK verdict for this
 * recipient's scope (user, domain, global) refuses the recipient (550 5.7.1).
 */
export async function runSenderListCheck(
  ctx: ConnectionContext,
  deps: Pick<PipelineDeps, 'blacklist'> = defaultDeps,
): Promise<PipelineResult> {
  const r = await deps.blacklist(ctx.mailFrom, [ctx.rcptTo]);
  return r.blocked
    ? { action: 'reject', reason: r.reason ?? 'Sender blocked' }
    : { action: 'accept', reason: 'Sender lists passed' };
}

/**
 * Stages 1b/1c: checks that only need the client IP (DNSBL/DNSWL, GeoIP
 * country filter) — these run at connect time.
 */
export async function runIpChecks(
  senderIp: string,
  config: PipelineConfig = {},
  deps: Pick<PipelineDeps, 'dnsbl' | 'country'> = defaultDeps,
): Promise<PipelineResult> {
  // ── Stage 1b: DNSBL ──────────────────────────────────────────────────────
  if (config.dnsblEnabled !== false) {
    const dnsbl = await deps.dnsbl(senderIp);
    if (dnsbl.whitelisted) {
      // DNSWL hit → skip the following stage-1 filters
      log.info({ senderIp, hits: dnsbl.hits.map((h) => h.zone.host) }, 'DNSWL hit — bypassing remaining checks');
      return { action: 'accept', reason: 'DNSWL whitelisted' };
    }
    if (dnsbl.action === 'REJECT') {
      return {
        action: 'reject',
        reason: `Sender IP listed in DNSBL: ${dnsbl.hits.map((h) => h.zone.host).join(', ')}`,
      };
    }
    // SCORE_ONLY hits add their weight to the spam score at the content stage
    // (runSpamStage); TAG hits are only recorded in the statistics.
  }

  // ── Stage 1c: Country filtering ──────────────────────────────────────────
  if (config.countryFilter) {
    const geo = await deps.country(senderIp, config.countryFilter);
    if (!geo.allowed) {
      return { action: 'reject', reason: geo.reason ?? 'Country blocked' };
    }
  }

  return { action: 'accept', reason: 'Connection checks passed' };
}

// ── Local-domain anti-spoofing configuration ─────────────────────────────────

export type { LocalSpoofAction } from '@coremail/storage';

export interface SpoofPolicyOptions {
  /**
   * BCP "Spoofing" / LOCAL_SPOOF_ACTION: what happens to unauthenticated mail claiming
   * one of our domains. `policy` (default) follows the local domain's own published
   * policy (DMARC for the header From, SPF -all for MAIL FROM); `junk` always
   * delivers to Junk; `reject` always answers 550 (pre-8.1 behaviour).
   */
  action: LocalSpoofAction;
  /** Allow list (IP/CIDR entries): trusted third-party sending hosts. */
  allowIp: (ip: string) => boolean;
  /** Allow list (domain entries): trusted senders, matched against the authenticated (SPF/DKIM pass) domains. */
  allowDomains: readonly string[];
  /** Trusted ARC sealers whose passing chain overrides the local check and DMARC rejection. */
  arcTrustedSealers: readonly string[];
  /** Random source of the DMARC pct sampling (tests). */
  rng?: () => number;
}

/** Pure: the matchers for resolved settings; `invalid` lists allow-list entries that are neither IP/CIDR nor domain. */
export function compileSpoofPolicy(settings: SpoofSettings): SpoofPolicyOptions & { invalid: string[] } {
  const invalid: string[] = [];
  const blocks = new BlockList();
  let ipEntries = 0;
  const allowDomains: string[] = [];
  for (const raw of settings.allow) {
    const entry = parseSpoofAllowEntry(raw);
    if (!entry) { invalid.push(raw); continue; }
    if (entry.kind === 'domain') { allowDomains.push(entry.domain); continue; }
    blocks.addSubnet(entry.addr, entry.prefix, entry.family);
    ipEntries++;
  }
  const allowIp = (rawIp: string): boolean => {
    if (ipEntries === 0) return false;
    const ip = rawIp.startsWith('::ffff:') && isIP(rawIp.slice(7)) === 4 ? rawIp.slice(7) : rawIp;
    const family = isIP(ip);
    return family !== 0 && blocks.check(ip, family === 4 ? 'ipv4' : 'ipv6');
  };
  return { action: settings.action, allowIp, allowDomains, arcTrustedSealers: settings.arcTrustedSealers, invalid };
}

/** Pure: the policy from LOCAL_SPOOF_ACTION / LOCAL_SPOOF_ALLOW / ARC_TRUSTED_SEALERS alone. */
export function loadSpoofPolicyOptions(env: Record<string, string | undefined> = process.env): SpoofPolicyOptions & { invalid: string[] } {
  const settings = resolveSpoofSettings(null, env);
  const compiled = compileSpoofPolicy(settings);
  return settings.invalidAction
    ? { ...compiled, invalid: [`LOCAL_SPOOF_ACTION=${settings.invalidAction}`, ...compiled.invalid] }
    : compiled;
}

/** Compiled policy per settings object (rebuilt only on a settings reload). */
const compiledSpoof = new WeakMap<SpoofSettings, SpoofPolicyOptions>();
let envSpoofOptions: SpoofPolicyOptions | null = null;

function spoofOptionsFor(config: PipelineConfig): SpoofPolicyOptions {
  const settings = config.localSpoof;
  if (!settings) {
    if (!envSpoofOptions) {
      const loaded = loadSpoofPolicyOptions();
      if (loaded.invalid.length) log.warn({ invalid: loaded.invalid }, 'ignoring invalid LOCAL_SPOOF_* entries');
      envSpoofOptions = loaded;
    }
    return envSpoofOptions;
  }
  let opts = compiledSpoof.get(settings);
  if (!opts) {
    const compiled = compileSpoofPolicy(settings);
    if (compiled.invalid.length) log.warn({ invalid: compiled.invalid }, 'ignoring invalid local-spoof allow-list entries');
    opts = compiled;
    compiledSpoof.set(settings, opts);
  }
  return opts;
}

const domainCovered = (domain: string, list: readonly string[]): boolean =>
  list.some((e) => domain === e || domain.endsWith(`.${e}`));

/** Pure: does a passing ARC chain from a trusted sealer vouch for this message? */
export function arcOverride(auth: AuthResult, trustedSealers: readonly string[]): boolean {
  if (auth.arc !== 'pass' || !auth.arcSealer || trustedSealers.length === 0) return false;
  // the sealer itself recorded a DMARC failure → nothing to vouch for
  if (auth.arcDmarc === 'fail') return false;
  return domainCovered(auth.arcSealer, trustedSealers);
}

/** Decision of decideAuthentication when the message is delivered to Junk. */
export interface JunkDecision {
  junk: true;
  /** Why: the sender's DMARC quarantine policy, or a local-domain spoofing suspicion. */
  cause: 'dmarc' | 'local-spoof';
  /** Local domain claimed without authentication (Authentication-Results tag). */
  spoofDomain?: string;
}

/**
 * Pure: SPF/DKIM/DMARC decision for an unauthenticated (port 25) message.
 *  - The From header must carry exactly one mailbox in exactly one field —
 *    DMARC cannot evaluate anything else (550 5.7.1 multiple or missing From).
 *  - Anti-spoofing: a local domain in MAIL FROM or in the header From must be
 *    authenticated (DMARC pass, or SPF/DKIM pass aligned with that domain).
 *    Otherwise LOCAL_SPOOF_ACTION decides (default `policy`: the local domain's
 *    own DMARC policy p=reject → 550, p=quarantine/none/no record → Junk with
 *    an Authentication-Results tag; MAIL FROM with SPF fail → 550). Hosts and
 *    authenticated domains in LOCAL_SPOOF_ALLOW and a passing ARC chain of an
 *    ARC_TRUSTED_SEALERS sealer are exempt.
 *  - DMARC fail → the policy the From domain publishes (with `pct` sampling):
 *    reject → 550 5.7.1, quarantine → Junk, none → only tagged. A trusted ARC
 *    chain overrides it.
 * Returns null to continue; a JunkDecision to deliver to Junk.
 */
export async function decideAuthentication(
  auth: AuthResult,
  ctx: ConnectionContext,
  isLocalDomain: (domain: string) => Promise<boolean>,
  opts: SpoofPolicyOptions = spoofOptionsFor({}),
): Promise<PipelineResult | JunkDecision | null> {
  if (ctx.authUser) return null; // authenticated SMTP session — identity checked by SMTP AUTH

  // RFC 5322 §3.6: exactly one From field; several mailboxes would need a
  // Sender field — refused for unauthenticated mail (DMARC-bypass vector).
  if ((auth.fromHeaderFields !== undefined && auth.fromHeaderFields !== 1)
    || (auth.fromMailboxes !== undefined && auth.fromMailboxes !== 1)) {
    return { action: 'reject', reason: 'multiple or missing From', authSummary: auth.summary };
  }

  const verified = auth.verifiedDomains ?? [];
  const arcTrusted = arcOverride(auth, opts.arcTrustedSealers);
  const allowlisted = opts.allowIp(ctx.senderIp)
    || verified.some((d) => domainCovered(d.toLowerCase(), opts.allowDomains));
  const rng = opts.rng ?? Math.random;

  const claims: Array<{ domain: string; kind: 'header' | 'envelope' }> = [];
  if (auth.headerFromDomain) claims.push({ domain: auth.headerFromDomain, kind: 'header' });
  const envDomain = ctx.mailFrom ? addressDomain(ctx.mailFrom) : null;
  if (envDomain && envDomain !== auth.headerFromDomain) claims.push({ domain: envDomain, kind: 'envelope' });

  let spoofDomain: string | null = null;
  let headerFromLocal = false;
  for (const claim of claims) {
    if (!(await isLocalDomain(claim.domain))) continue;
    if (claim.kind === 'header') headerFromLocal = true;
    if (isDomainAuthenticated(claim.domain, verified)) continue;
    if (arcTrusted || allowlisted) {
      log.info({ domain: claim.domain, senderIp: ctx.senderIp, arcTrusted, allowlisted }, 'Local domain claim accepted (ARC/allowlist override)');
      continue;
    }
    let verdict: 'reject' | 'junk';
    if (opts.action === 'reject') verdict = 'reject';
    else if (opts.action === 'junk') verdict = 'junk';
    else if (claim.kind === 'header') {
      // the local domain's own DMARC policy (mailauth looked up the header-From domain)
      verdict = applyDmarcPct(auth.dmarcPolicy ?? 'none', auth.dmarcPct, rng) === 'reject' ? 'reject' : 'junk';
    } else {
      // MAIL FROM only: our own SPF policy — a hard fail (-all) is a reject
      verdict = auth.spf === 'fail' ? 'reject' : 'junk';
    }
    if (verdict === 'reject') {
      return {
        action: 'reject',
        reason: `Unauthenticated mail claiming local domain ${claim.domain}`,
        authSummary: auth.summary,
      };
    }
    spoofDomain ??= claim.domain;
  }

  // The local-domain decision above already applied our own policy (or an
  // override) to a local header From — not a second time via DMARC.
  const disposition = arcTrusted || headerFromLocal ? 'none' : dmarcDisposition(auth, rng);
  if (disposition === 'reject') {
    return {
      action: 'reject',
      reason: `DMARC policy of ${auth.headerFromDomain ?? 'the sender domain'} rejects this message`,
      authSummary: auth.summary,
    };
  }
  if (spoofDomain) return { junk: true, cause: 'local-spoof', spoofDomain };
  if (disposition === 'quarantine') return { junk: true, cause: 'dmarc' };
  return null;
}

/** Pure: Authentication-Results tag (RFC 8601 extension method) for a local-domain spoofing suspicion. */
export function localSpoofAuthHeader(hostname: string, domain: string): string {
  return `Authentication-Results: ${hostname}; x-local-spoof=fail reason="unauthenticated use of a local domain" header.from=${domain}\r\n`;
}

export async function runContentChecks(
  rawMessage: Buffer,
  ctx: ConnectionContext,
  config: PipelineConfig = {},
  deps: PipelineDeps = defaultDeps,
): Promise<PipelineResult> {
  const checks: ContentChecks = {};
  const result = await contentChecks(rawMessage, ctx, config, deps, checks);
  return Object.keys(checks).length > 0 ? { ...result, checks } : result;
}

/** Pure: the trace summary of an authentication result (domains only, no message content). */
export function authChecks(auth: AuthResult, ms: number, junk?: 'dmarc' | 'local-spoof'): NonNullable<ContentChecks['auth']> {
  return {
    spf: auth.spf, ...(auth.spfDomain ? { spfDomain: auth.spfDomain } : {}),
    dkim: auth.dkim, ...(auth.dkimDomains?.length ? { dkimDomains: auth.dkimDomains.slice(0, 8) } : {}),
    dmarc: auth.dmarc, ...(auth.dmarcPolicy ? { dmarcPolicy: auth.dmarcPolicy } : {}),
    ...(auth.headerFromDomain ? { headerFrom: auth.headerFromDomain } : {}),
    arc: auth.arc, ...(auth.arcSealer ? { arcSealer: auth.arcSealer } : {}),
    ...(junk ? { junk } : {}),
    ms,
  };
}

/**
 * Content-stage time budget: smtp-server waits 30 s for /check/content. SPF/DKIM/DMARC
 * get AUTH_TIMEOUT_MS, then ClamAV (≤ 20 s, settings.ts) and rspamd (10 s) run in parallel.
 */
export const AUTH_TIMEOUT_MS = 5_000;

/**
 * SPF/DKIM/DMARC that do not finish in time count as a temporary error (like a mailauth failure).
 * shortcut: mailauth's authenticate() takes no AbortSignal, so the lookups keep running in the
 * background after the timeout; pass a signal once mailauth supports one.
 */
export function withAuthTimeout(p: Promise<AuthResult>, onTimeout: () => AuthResult, ms = AUTH_TIMEOUT_MS): Promise<AuthResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<AuthResult>((resolve) => {
    timer = setTimeout(() => {
      log.warn({ ms }, 'SPF/DKIM/DMARC check timed out — treated as temperror');
      resolve(onTimeout());
    }, ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

async function contentChecks(
  rawMessage: Buffer,
  ctx: ConnectionContext,
  config: PipelineConfig,
  deps: PipelineDeps,
  checks: ContentChecks,
): Promise<PipelineResult> {
  const hostname = ctx.hostname || config.hostname || process.env['SMTP_HOSTNAME'] || 'mail.localhost';

  // ── Stage 2: SPF / DKIM / DMARC — on the real SMTP session data ─────────
  const authStart = Date.now();
  const auth = await withAuthTimeout(deps.authenticate(rawMessage, {
    ip: ctx.senderIp,
    helo: ctx.helo ?? '',
    mailFrom: ctx.mailFrom,
    mta: hostname,
  }), () => authErrorResult(rawMessage, hostname));
  const authDecision = await decideAuthentication(auth, ctx, deps.isLocalDomain, deps.spoofOptions ?? spoofOptionsFor(config));
  const junk = authDecision !== null && 'junk' in authDecision ? authDecision : null;
  checks.auth = authChecks(auth, Date.now() - authStart, junk?.cause);
  if (authDecision && 'action' in authDecision) return authDecision;

  const result = await runContentStages(rawMessage, ctx, config, deps, auth, hostname, checks);
  if (result.action !== 'accept') return result;
  const authHeaders = (auth.authHeaders ?? '')
    + (junk?.spoofDomain ? localSpoofAuthHeader(hostname, junk.spoofDomain) : '');
  return {
    ...result,
    ...(junk ? {
      junkFolder: true,
      reason: `${result.reason} (${junk.cause === 'dmarc' ? 'DMARC policy quarantine' : `unauthenticated local domain ${junk.spoofDomain ?? ''}`})`,
    } : {}),
    ...(authHeaders ? { authHeaders } : {}),
    verifiedDomains: auth.verifiedDomains ?? [],
  };
}

async function runContentStages(
  rawMessage: Buffer,
  ctx: ConnectionContext,
  config: PipelineConfig,
  deps: PipelineDeps,
  auth: AuthResult,
  hostname: string,
  checks: ContentChecks = {},
): Promise<PipelineResult> {
  // ── Stage 3: Sender lists (every recipient; per-recipient blocks ran at RCPT TO) ──
  const senderList = await deps.blacklist(ctx.mailFrom, recipientsOf(ctx));
  if (senderList.blocked) {
    checks.senderList = 'block';
    return { action: 'reject', reason: senderList.reason ?? 'Sender blocked' };
  }
  // An allow entry never trusts a forged sender: the envelope domain must be authenticated.
  const senderDomain = ctx.mailFrom ? addressDomain(ctx.mailFrom) : null;
  const allowlisted = senderList.allowed === true && !!senderDomain
    && isDomainAuthenticated(senderDomain, auth.verifiedDomains ?? []);
  checks.senderList = allowlisted ? 'allow' : 'none';

  // ClamAV and rspamd run in parallel: one after the other they could outlast smtp-server's wait.
  const [malware, spamScan] = await Promise.all([
    runMalwareStages(rawMessage, ctx, config, deps, checks),
    scanSpam(rawMessage, ctx, config, deps, hostname),
  ]);
  if (malware.decision) return malware.decision;
  const virusNote = malware.note;

  const result = decideSpam(spamScan, ctx, config, auth, allowlisted, checks);
  return virusNote && result.action !== 'reject' ? { ...result, virusScan: virusNote } : result;
}

/** Envelope recipients of the content stage (`rcpts`, else the single `rcptTo`). */
function recipientsOf(ctx: ConnectionContext): string[] {
  if (ctx.rcpts && ctx.rcpts.length > 0) return ctx.rcpts;
  return ctx.rcptTo ? [ctx.rcptTo] : [];
}

/**
 * Pure: the spam verdict for a score (rspamd + SCORE_ONLY DNSBL weights). An allow-listed,
 * authenticated sender is never junked or rejected by score.
 */
export function spamVerdict(
  score: number,
  config: Pick<PipelineConfig, 'spamScoreJunk' | 'spamScoreReject'>,
  allowlisted = false,
): 'reject' | 'junk' | 'inbox' {
  if (allowlisted) return 'inbox';
  if (score >= (config.spamScoreReject ?? 15.0)) return 'reject';
  if (score >= (config.spamScoreJunk ?? 6.0)) return 'junk';
  return 'inbox';
}

/**
 * Malware checks only — attachment filter + ClamAV with the configured policy
 * (POST /check/malware). For mail the SMTP server accepted from a trusted
 * source without SMTP AUTH (device relay): no SPF/DKIM/DMARC and no spam
 * scoring, but a virus or a blocked attachment is never relayed. A message
 * not scanned clean carries the `virusScan` note like on the full pipeline.
 */
export async function runMalwareChecks(
  rawMessage: Buffer,
  ctx: ConnectionContext,
  config: PipelineConfig = {},
  deps: Pick<PipelineDeps, 'parse' | 'clamav'> = defaultDeps,
): Promise<PipelineResult> {
  const { decision, note } = await runMalwareStages(rawMessage, ctx, config, deps);
  if (decision) return decision;
  return { action: 'accept', reason: 'Malware checks passed', ...(note ? { virusScan: note } : {}) };
}

/**
 * Stages 4a–4c (attachment filter, ClamAV). `decision` stops the pipeline;
 * `note` travels with a message that was not scanned clean.
 */
async function runMalwareStages(
  rawMessage: Buffer,
  ctx: ConnectionContext,
  config: PipelineConfig,
  deps: Pick<PipelineDeps, 'parse' | 'clamav'>,
  checks: ContentChecks = {},
): Promise<{ decision: PipelineResult | null; note?: VirusScanNote }> {
  // ── Stage 4a+b: Attachment filter (SecuritySettings.attachment*) ─────────
  if (config.attachmentEnabled !== false) {
    let parsed;
    try {
      parsed = await deps.parse(rawMessage);
    } catch (err) {
      log.error({ err }, 'MIME parsing failed');
      checks.attachments = 'blocked';
      return { decision: { action: 'reject', reason: 'Invalid message format' } };
    }
    const attCheck = checkAttachments(parsed.attachments, {
      ...(config.maxAttachmentBytes !== undefined ? { maxSizeBytes: config.maxAttachmentBytes } : {}),
      ...(config.blockedExtensions !== undefined ? { blockedExtensions: config.blockedExtensions } : {}),
    });
    if (attCheck.blocked) {
      checks.attachments = 'blocked';
      return { decision: { action: 'reject', reason: attCheck.reason ?? 'Attachment not allowed' } };
    }
    checks.attachments = 'ok';
  } else {
    checks.attachments = 'disabled';
    log.debug('Attachment filter skipped (disabled in settings)');
  }

  // ── Stage 4c: ClamAV antivirus ───────────────────────────────────────────
  if (config.clamavEnabled === false) {
    checks.virus = { status: 'disabled' };
    log.debug('ClamAV scan skipped (disabled in settings)');
    return { decision: null };
  }
  const scanStart = Date.now();
  const clamav = await scanWithPolicy(rawMessage, config, deps.clamav);
  const { decision, note } = evaluateClamav(clamav, config);
  checks.virus = {
    status: note?.status ?? (clamav.status === 'infected' ? 'infected' : 'clean'),
    ...(note?.signature ? { signature: note.signature } : clamav.virusName ? { signature: clamav.virusName } : {}),
    ...(note?.reason ? { reason: note.reason } : {}),
    ms: Date.now() - scanStart,
  };
  if (decision) {
    if (clamav.status === 'infected') log.warn({ virusName: clamav.virusName, mailFrom: ctx.mailFrom, action: decision.action }, 'Virus detected');
    else if (clamav.status === 'oversize') log.warn({ size: rawMessage.length, mailFrom: ctx.mailFrom }, 'Message too large for virus scanning — rejected (clamavOversizeAction=reject)');
    else log.warn({ err: clamav.error, mailFrom: ctx.mailFrom }, 'ClamAV scan failed — deferring (clamavBlockOnFailure)');
    return { decision };
  }
  if (note?.status === 'infected') {
    log.warn({ virusName: clamav.virusName, mailFrom: ctx.mailFrom }, 'Virus detected — delivered anyway (clamavAction=pass)');
  } else if (note?.status === 'suspicious') {
    log.info({ virusName: clamav.virusName, mailFrom: ctx.mailFrom }, 'ClamAV heuristic/PUA/encrypted finding — delivered tagged (category not treated as virus)');
  } else if (note?.reason === 'too-large') {
    log.info({ size: rawMessage.length, mailFrom: ctx.mailFrom }, 'Message too large for virus scanning — accepting unscanned');
  } else if (note?.reason === 'scanner-error') {
    log.warn({ err: clamav.error }, 'ClamAV scan failed — accepting unscanned (clamavBlockOnFailure=false)');
  }
  return note ? { decision: null, note } : { decision: null };
}

interface SpamScan { spam: RspamdResult; dnsbl: DnsblScore; ms: number }

/** Stage 4d scan: rspamd (with the SMTP session data) and the SCORE_ONLY DNSBL weight; null = rspamd off. */
async function scanSpam(
  rawMessage: Buffer,
  ctx: ConnectionContext,
  config: PipelineConfig,
  deps: PipelineDeps,
  hostname: string,
): Promise<SpamScan | null> {
  if (config.rspamdEnabled === false) return null;
  const spamStart = Date.now();
  const [spam, dnsbl] = await Promise.all([
    deps.rspamd(rawMessage, {
      ip: ctx.senderIp,
      ...(ctx.helo ? { helo: ctx.helo } : {}),
      from: ctx.mailFrom,
      rcpts: recipientsOf(ctx),
      ...(ctx.authUser ? { user: ctx.authUser } : {}),
      hostname,
    }),
    // DNSBL zones with the action SCORE_ONLY add their weight to the score (9.4) — only
    // for unauthenticated sessions: an SMTP AUTH client's (dial-up) address says nothing
    // about the message, like greylisting and the local-spoof check.
    config.dnsblEnabled !== false && !ctx.authUser && deps.dnsblScore
      ? deps.dnsblScore(ctx.senderIp)
      : Promise.resolve({ score: 0, zones: [] }),
  ]);
  return { spam, dnsbl, ms: Date.now() - spamStart };
}

/** Pure: the X-Spam-* header data for a scan (undefined when rspamdAddSpamHeader is off). */
export function spamReportFor(
  spam: RspamdResult,
  score: number,
  verdict: 'reject' | 'junk' | 'inbox',
  config: PipelineConfig,
): SpamReport | undefined {
  if (config.rspamdAddSpamHeader === false) return undefined;
  if (spam.error) return { status: 'unscanned' };
  return {
    status: verdict === 'inbox' ? 'no' : 'yes',
    score: Math.round(score * 100) / 100,
    required: config.spamScoreJunk ?? 6.0,
    ...(config.rspamdExtendedHeaders !== false
      ? { ...(spam.action ? { action: spam.action } : {}), symbols: Object.keys(spam.symbols ?? {}).sort().slice(0, 50) }
      : {}),
  };
}

/**
 * Stage 4d decision. rspamd failed → defer (451) with rspamdBlockOnFailure, else the
 * message is delivered on the DNSBL weight alone and recorded as `error` (unscanned).
 */
export function decideSpam(
  scan: SpamScan | null,
  ctx: ConnectionContext,
  config: PipelineConfig,
  auth: Pick<AuthResult, 'summary'>,
  allowlisted = false,
  checks: ContentChecks = {},
): PipelineResult {
  if (scan) {
    const { spam, dnsbl, ms } = scan;
    // an allow-listed, authenticated sender is never deferred by a spam-filter outage
    if (spam.error && config.rspamdBlockOnFailure && !allowlisted) {
      checks.spam = { verdict: 'error', ms };
      log.warn({ err: spam.error, mailFrom: ctx.mailFrom }, 'rspamd scan failed — deferring (rspamdBlockOnFailure)');
      return { action: 'defer', reason: 'Spam filter unavailable — please retry later' };
    }
    const score = spam.score + dnsbl.score;
    const scoreNote = dnsbl.score > 0 ? ` (DNSBL +${dnsbl.score}: ${dnsbl.zones.join(', ')})` : '';
    const verdict = spamVerdict(score, config, allowlisted);
    checks.spam = {
      verdict: spam.error ? 'error' : allowlisted ? 'allowlisted' : verdict, score,
      ...(dnsbl.zones.length ? { dnsblZones: [...new Set(dnsbl.zones)].slice(0, 8) } : {}),
      ms,
    };
    if (spam.error) log.warn({ err: spam.error, mailFrom: ctx.mailFrom }, 'rspamd scan failed — delivering unscanned (rspamdBlockOnFailure=false)');
    const report = spamReportFor(spam, score, verdict, config);
    const extra = report ? { spamReport: report } : {};

    switch (verdict) {
      case 'reject':
        return { action: 'reject', reason: `Spam score too high: ${score.toFixed(2)}${scoreNote}`, spamScore: score };
      case 'junk':
        return {
          action: 'accept', reason: `Spam — deliver to Junk folder${scoreNote}`, spamScore: score,
          junkFolder: true, authSummary: auth.summary, ...extra,
        };
      case 'inbox':
        return {
          action: 'accept',
          reason: spam.error ? 'Spam filter unavailable — delivered unscanned'
            : allowlisted ? 'Sender allow-listed — spam verdict skipped' : 'All checks passed',
          spamScore: score, authSummary: auth.summary, junkFolder: false, ...extra,
        };
    }
  }

  // rspamd disabled — accept directly
  checks.spam = { verdict: 'disabled' };
  log.debug('Rspamd scan skipped (disabled in settings)');
  return {
    action: 'accept',
    reason: 'All checks passed (rspamd disabled)',
    authSummary: auth.summary,
    junkFolder: false,
  };
}

