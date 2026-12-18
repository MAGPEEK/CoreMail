/**
 * Directory sync (v6.1): creates, updates and deactivates CoreMail users of a
 * domain from its LDAP directory and provisions their mailboxes.
 *
 * - Never deletes users or mail data; "removal" = deactivation
 *   (`active=false`, `deactivatedBySync=true`, sessions revoked).
 * - Only accounts with authSource LDAP are touched. A LOCAL account with the
 *   same mail is a conflict unless the admin enabled `allowLocalTakeover`.
 *   10.6 review: a self-registered LOCAL account is always a conflict (never
 *   taken over — audited + security event); a takeover ends every session and
 *   app password of the account.
 * - Re-activates only accounts the sync itself deactivated (an admin's manual
 *   deactivation is respected; 10.12.1: an admin's change of `active` clears
 *   `deactivatedBySync`).
 * - AD accounts with userAccountControl ACCOUNTDISABLE (0x2) count as disabled.
 * - Safety: if no directory entry matches an account (existing or creatable),
 *   nobody is deactivated. 10.12.1: entries skipped for a mail outside the
 *   domain or a directory-id conflict still count as seen for their account;
 *   deactivations are planned first and applied only when they stay within
 *   MAX_DEACTIVATION_SHARE of the active LDAP accounts — otherwise the run
 *   deactivates nobody, is recorded as blocked and the admins get a notice
 *   (setLdapSyncBlockedNotifier). An admin may run it once with `force`;
 *   scheduled runs never force. The last active Organization Management
 *   account is never deactivated by the sync.
 * - 10.12.1: every deactivation / reactivation is published to the grantees of
 *   the account's mailbox (delegates, folder permissions).
 */
import { createLogger, getRedisClient } from '@coremail/core';
import { prisma, ensureMailboxProvisioned, ownerMailboxGrantees, publishMailboxPermissionChange } from '@coremail/storage';
import {
  isSelfRegisteredAccount, publishUserAuthChange, reportRefusedAccountLink, revokeAllSessions, revokeOnAccountLink,
} from '@coremail/storage/auth';
import { buildSyncFilter } from './filter.js';
import {
  attrFirst, attrId, attrValues, mailAttr, nameAttr, serviceBind, toLdapSettings, uidAttr,
} from './client.js';
import { LDAP_EXTERNAL_ID_PREFIX, legacyOidcBinding } from './authenticate.js';

const log = createLogger('auth:ldap:sync');

export interface LdapSyncResult {
  domainId: string;
  found: number;
  created: number;
  updated: number;
  deactivated: number;
  reactivated: number;
  skipped: number;
  conflicts: string[];
  /** 10.12.1: the run would have deactivated more than MAX_DEACTIVATION_SHARE — it deactivated nobody. */
  blocked?: { wouldDeactivate: number; activeLdapUsers: number; reason: string };
  /** 10.12.1: an admin ran it with `force` (the share limit did not apply). */
  forced?: boolean;
  /** 10.12.1: deactivations skipped to keep one active Organization Management account. */
  keptAdmins?: string[];
  finishedAt: string;
}

export interface LdapSyncOptions {
  /** 10.12.1: admin override for one manual run — the deactivation share limit does not apply. */
  force?: boolean;
}

/** 10.12.1: a run may deactivate at most this share of the domain's active LDAP accounts. */
export const MAX_DEACTIVATION_SHARE = 0.25;

export interface LdapSyncBlockedNotice {
  domainId: string;
  domainName: string;
  wouldDeactivate: number;
  activeLdapUsers: number;
}
export type LdapSyncBlockedNotifier = (n: LdapSyncBlockedNotice) => Promise<void>;

let blockedNotifier: LdapSyncBlockedNotifier | null = null;

/** 10.12.1: admin notice for a blocked run (the api-gateway registers its mail path). null = none. */
export function setLdapSyncBlockedNotifier(fn: LdapSyncBlockedNotifier | null): void {
  blockedNotifier = fn;
}

const ACCOUNTDISABLE = 0x2;

interface PlannedDeactivation { id: string; email: string; role: string; reason: 'ldap-sync-disabled' | 'ldap-sync-removed' }

export async function syncLdapUsers(domainId: string, opts: LdapSyncOptions = {}): Promise<LdapSyncResult> {
  const row = await prisma.ldapConfig.findUnique({ where: { domainId } });
  if (!row) throw new Error('LDAP is not configured for this domain');
  const domain = await prisma.domain.findUnique({ where: { id: domainId }, select: { id: true, name: true } });
  if (!domain) throw new Error('Domain not found');
  const s = toLdapSettings(row);
  const suffix = `@${domain.name.toLowerCase()}`;

  const client = await serviceBind(s);
  let entries;
  try {
    ({ searchEntries: entries } = await client.search(s.userDN, {
      scope: 'sub',
      filter: buildSyncFilter(mailAttr(s), s.groupFilter),
      attributes: [mailAttr(s), nameAttr(s), uidAttr(s), 'entryUUID', 'userAccountControl'],
      explicitBufferAttributes: ['objectGUID'],
      paged: { pageSize: 500 },
    }));
  } finally {
    await client.unbind().catch(() => undefined);
  }

  const result: LdapSyncResult = {
    domainId, found: entries.length, created: 0, updated: 0, deactivated: 0, reactivated: 0, skipped: 0, conflicts: [],
    finishedAt: '',
  };
  // 10.12.1: the active LDAP accounts at the start of the run — the base of the share
  // limit, and directory id → account for entries whose mail is skipped
  const activeAtStart = await prisma.user.findMany({
    where: { domainId, authSource: 'LDAP', active: true },
    select: { id: true, email: true, externalId: true, role: true },
  });
  const byExternalId = new Map(activeAtStart.filter((u) => u.externalId).map((u) => [u.externalId!, u]));
  const seen = new Set<string>();
  const planned = new Map<string, PlannedDeactivation>();

  for (const entry of entries) {
    const disabled = (Number(attrFirst(entry['userAccountControl']) ?? 0) & ACCOUNTDISABLE) !== 0;
    const dirId = attrId(entry[uidAttr(s)]) ?? attrId(entry['entryUUID']);
    const externalId = dirId ? `${LDAP_EXTERNAL_ID_PREFIX}${dirId}` : undefined;
    const email = attrValues(entry[mailAttr(s)]).map((m) => m.trim().toLowerCase()).find((m) => m.endsWith(suffix));
    if (!email) {
      // 10.12.1: the entry still names its account by directory id — it has not left the directory
      const known = externalId ? byExternalId.get(externalId) : undefined;
      if (known) {
        seen.add(known.email.toLowerCase());
        if (disabled) planned.set(known.id, { id: known.id, email: known.email, role: known.role, reason: 'ldap-sync-disabled' });
      }
      result.skipped++;
      continue;
    }
    const displayName = attrFirst(entry[nameAttr(s)])?.trim() || email;

    const existing = await prisma.user.findUnique({
      where: { email },
      select: {
        id: true, authSource: true, active: true, externalId: true, oidcSubject: true, deactivatedBySync: true, displayName: true, role: true,
      },
    });

    if (!existing) {
      if (disabled) { result.skipped++; continue; }
      const u = await prisma.user.create({
        data: { email, displayName, passwordHash: null, role: 'USER', authSource: 'LDAP', domainId, ...(externalId ? { externalId } : {}) },
        select: { id: true },
      });
      await ensureMailboxProvisioned(u.id);
      seen.add(email);
      result.created++;
      continue;
    }

    const takeover = existing.authSource === 'LOCAL' && s.allowLocalTakeover;
    if (existing.authSource !== 'LDAP' && !takeover) { result.conflicts.push(email); continue; }
    // 10.6 review: pre-takeover protection — a self-registered account is never taken over
    if (takeover && await isSelfRegisteredAccount(existing.id)) {
      await reportRefusedAccountLink({ id: existing.id, email }, 'ldap-sync');
      result.conflicts.push(email);
      continue;
    }
    // v8.1: an `oidc:` externalId (legacy SSO link) is no directory id — migrated below
    const { directoryId, migrate } = legacyOidcBinding(existing);
    if (directoryId && externalId && directoryId !== externalId) {
      seen.add(email); // 10.12.1: a conflict, not a departure — never deactivated for it
      result.conflicts.push(email);
      continue;
    }
    seen.add(email);

    const data: Record<string, unknown> = { ...migrate };
    if (existing.displayName !== displayName) data['displayName'] = displayName;
    if (externalId && existing.externalId !== externalId) data['externalId'] = externalId;
    if (takeover) { data['authSource'] = 'LDAP'; data['passwordHash'] = null; }
    const deactivate = disabled && existing.active; // planned, applied after the safety check
    const reactivate = !disabled && !existing.active && existing.deactivatedBySync;
    if (reactivate) { data['active'] = true; data['deactivatedBySync'] = false; data['deactivatedAt'] = null; }
    if (Object.keys(data).length > 0) {
      await prisma.user.update({ where: { id: existing.id }, data });
      if (!deactivate && !reactivate) result.updated++;
    }
    // 10.6 review: a takeover also ends the app passwords (revokeOnAccountLink)
    if (takeover) await revokeOnAccountLink(existing.id, 'ldap-sync');
    if (reactivate) {
      result.reactivated++;
      // cached logins carry the active state; the grantees get the mailbox back (as PUT /admin/mailboxes/:id)
      await publishUserAuthChange(existing.id, 'reactivated');
      await publishMailboxPermissionChange(await ownerMailboxGrantees(existing.id));
    }
    if (deactivate) planned.set(existing.id, { id: existing.id, email, role: existing.role, reason: 'ldap-sync-disabled' });
    if (!disabled) await ensureMailboxProvisioned(existing.id);
  }

  // Accounts that vanished from the directory (or the sync filter) → deactivate.
  if (seen.size > 0) {
    for (const u of activeAtStart) {
      if (!seen.has(u.email.toLowerCase()) && !planned.has(u.id)) {
        planned.set(u.id, { id: u.id, email: u.email, role: u.role, reason: 'ldap-sync-removed' });
      }
    }
  } else {
    log.warn({ domainId, found: entries.length }, 'LDAP sync matched no account — deactivation skipped (safety)');
  }

  const wouldDeactivate = planned.size;
  // a single departure never needs an override (small domains: 1 of 3 is already over the share)
  if (wouldDeactivate > 1 && wouldDeactivate > activeAtStart.length * MAX_DEACTIVATION_SHARE && !opts.force) {
    result.blocked = {
      wouldDeactivate,
      activeLdapUsers: activeAtStart.length,
      reason: `The run would deactivate ${wouldDeactivate} of ${activeAtStart.length} active LDAP accounts `
        + `(more than ${MAX_DEACTIVATION_SHARE * 100} %) — nobody was deactivated`,
    };
    log.warn({ domainId, wouldDeactivate, activeLdapUsers: activeAtStart.length }, 'LDAP sync blocked: too many deactivations');
  } else {
    if (opts.force) result.forced = true;
    let orgAdmins: number | null = null;
    for (const u of planned.values()) {
      if (u.role === 'ORGANIZATION_MANAGEMENT') {
        orgAdmins ??= await prisma.user.count({ where: { role: 'ORGANIZATION_MANAGEMENT', active: true } });
        if (orgAdmins <= 1) {
          log.warn({ domainId, userId: u.id }, 'LDAP sync: the last active Organization Management account is not deactivated');
          (result.keptAdmins ??= []).push(u.email);
          continue;
        }
        orgAdmins--;
      }
      await prisma.user.update({ where: { id: u.id }, data: { active: false, deactivatedBySync: true, deactivatedAt: new Date() } });
      await revokeAllSessions(u.id, { reason: u.reason });
      // 10.12.1: delegates and folder grantees lose the mailbox at once
      await publishMailboxPermissionChange(await ownerMailboxGrantees(u.id));
      result.deactivated++;
    }
  }

  result.finishedAt = new Date().toISOString();
  const previous = row.lastSyncResult as { blocked?: unknown } | null;
  await prisma.ldapConfig.update({
    where: { domainId },
    data: { lastSyncAt: new Date(), lastSyncResult: { ok: true, ...result, conflicts: result.conflicts.slice(0, 50) } },
  });
  log.info({ ...result, conflicts: result.conflicts.length }, 'LDAP sync completed');
  // one notice when a domain's sync becomes blocked, not one per scheduled run
  if (result.blocked && !(previous && typeof previous === 'object' && previous.blocked) && blockedNotifier) {
    await blockedNotifier({
      domainId, domainName: domain.name, wouldDeactivate, activeLdapUsers: activeAtStart.length,
    }).catch((err: unknown) => log.warn({ err, domainId }, 'LDAP sync blocked notice not delivered'));
  }
  return result;
}

// ── Lock + scheduler ──────────────────────────────────────────────────────────

const LOCK_PREFIX = 'ldap:sync:lock:';
const LOCK_TTL_SECONDS = 30 * 60;

export interface SyncLock {
  acquire(key: string, ttlSeconds: number): Promise<boolean>;
  release(key: string): Promise<void>;
}

const redisLock: SyncLock = {
  async acquire(key, ttl) {
    return (await getRedisClient().set(key, String(process.pid), 'EX', ttl, 'NX')) === 'OK';
  },
  async release(key) {
    await getRedisClient().del(key);
  },
};

export class LdapSyncBusyError extends Error {
  constructor() { super('An LDAP sync for this domain is already running'); this.name = 'LdapSyncBusyError'; }
}

/** Runs `syncLdapUsers` under a Redis lock (one sync per domain cluster-wide). */
export async function runLdapSyncLocked(domainId: string, lock: SyncLock = redisLock, opts: LdapSyncOptions = {}): Promise<LdapSyncResult> {
  const key = `${LOCK_PREFIX}${domainId}`;
  if (!(await lock.acquire(key, LOCK_TTL_SECONDS))) throw new LdapSyncBusyError();
  try {
    return await syncLdapUsers(domainId, opts);
  } catch (err) {
    await prisma.ldapConfig.update({
      where: { domainId },
      data: { lastSyncResult: { ok: false, error: (err as Error).message, finishedAt: new Date().toISOString() } },
    }).catch(() => undefined);
    throw err;
  } finally {
    await lock.release(key).catch(() => undefined);
  }
}

/** Domains whose scheduled sync is due. */
export async function dueLdapSyncs(now = new Date()): Promise<string[]> {
  const rows = await prisma.ldapConfig.findMany({ where: { syncEnabled: true, enabled: true } });
  return rows
    .filter((r) => {
      const interval = Math.max(15, r.syncIntervalMinutes ?? 1440) * 60_000;
      return !r.lastSyncAt || now.getTime() - new Date(r.lastSyncAt).getTime() >= interval;
    })
    .map((r) => r.domainId);
}

let timer: NodeJS.Timeout | null = null;

/** Checks every 5 minutes which domains are due (interval `syncIntervalMinutes`, default daily). Never forces. */
export function startLdapSyncScheduler(tickMs = 5 * 60_000): () => void {
  if (timer) return () => undefined;
  const tick = async () => {
    try {
      for (const domainId of await dueLdapSyncs()) {
        await runLdapSyncLocked(domainId).catch((err: unknown) => {
          if (!(err instanceof LdapSyncBusyError)) log.error({ err, domainId }, 'Scheduled LDAP sync failed');
        });
      }
    } catch (err) {
      log.error({ err }, 'LDAP sync scheduler tick failed');
    }
  };
  timer = setInterval(() => { void tick(); }, tickMs);
  timer.unref();
  setTimeout(() => { void tick(); }, 60_000).unref();
  return () => { if (timer) clearInterval(timer); timer = null; };
}
