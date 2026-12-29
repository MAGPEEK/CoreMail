/**
 * S/MIME maintenance (docs/plans/smime-security.md 2.2): every 15 minutes, soon after a
 * mailbox was created, changed or deleted, and for "Issue missing now".
 *
 *   without a lock (repeatable): keys of deleted and deactivated mailboxes, revocation list
 *   one gateway at a time:       certificates of the mailboxes, one key after the other
 *
 * Requests wait in Redis: they survive a restart and reach the gateway that holds the lock.
 */
import { randomUUID } from 'node:crypto';
import { createLogger, getRedisClient } from '@coremail/core';
import { prisma, recordInactivity, retireOwnerlessKeys, SmimeKeyUnreadableError, type SmimeOwner } from '@coremail/storage';
import { audit } from './audit.js';
import { crlDue, errorCode, maintainMailbox, rebuildCrlQuietly, revokeAllIssued, revokeInactiveBoxes, smimeSettings, SYSTEM } from './smime-admin.js';

const log = createLogger('api:smime-jobs');

const LOCK = 'smime:maintenance:lock';
const REQUESTED = 'smime:issue-requested';
const EVERYONE = '*';
/** Longer than one key takes; extended before every mailbox. */
const LOCK_MS = 120_000;
const INTERVAL_MS = 15 * 60_000;
const SOON_MS = 2_000;
const RETRY_MS = 30_000;
/** Then the lock is given back and the next run goes on. */
const ISSUES_PER_RUN = 200;
/** In a row: something general is wrong, not one mailbox. */
const MAX_FAILURES = 20;

export interface SmimeRedis {
  set(key: string, value: string, px: 'PX', ms: number, nx: 'NX'): Promise<string | null>;
  eval(script: string, keys: number, ...args: (string | number)[]): Promise<unknown>;
  exists(...keys: string[]): Promise<number>;
  sadd(key: string, ...members: string[]): Promise<number>;
  srem(key: string, ...members: string[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
}
const redis = (): SmimeRedis => (globalThis as { __smimeRedis?: SmimeRedis }).__smimeRedis ?? getRedisClient() as unknown as SmimeRedis; // test seam

const EXTEND = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end';
const RELEASE = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

/** Is a run at work or asked for, on any gateway? */
export const smimeRunning = async (): Promise<boolean> => (await redis().exists(LOCK, REQUESTED)) > 0;

/** Issue for every mailbox (of a domain) without a valid certificate, also with automatic issue off. */
export async function requestSmimeIssue(domainId: string | null): Promise<void> {
  await redis().sadd(REQUESTED, domainId ?? EVERYONE);
  smimeMailboxesChanged();
}

export async function runSmimeMaintenance(): Promise<void> {
  const { hasCa, autoIssue } = await smimeSettings();
  const requested = await redis().smembers(REQUESTED);
  const drop = () => (requested.length ? redis().srem(REQUESTED, ...requested) : Promise.resolve(0));

  const revoked = await retireOwnerlessKeys();
  if (revoked > 0) audit({ ...SYSTEM, action: 'smime.key.revoke', targetType: 'mailbox', changes: { count: revoked, reason: 'mailbox-deleted' } });
  await revokeInactiveBoxes();
  await recordInactivity();
  if (!hasCa) {
    await revokeAllIssued(); // the deletion of the CA was interrupted
    await drop();
    // an address given away counts for imported certificates too
    if (!(await prisma.smimeKey.findFirst({ where: { status: { not: 'REVOKED' } }, select: { id: true } }))) return;
  }

  if (await crlDue()) await rebuildCrlQuietly();

  const token = randomUUID();
  let more = false;
  if ((await redis().set(LOCK, token, 'PX', LOCK_MS, 'NX')) === 'OK') {
    try {
      more = await maintainMailboxes((domainId) => hasCa && (autoIssue || requested.includes(EVERYONE) || requested.includes(domainId)),
        async () => (await redis().eval(EXTEND, 1, LOCK, token, LOCK_MS)) === 1);
      if (!more) await drop();
      more ||= (await redis().smembers(REQUESTED)).length > 0; // asked for meanwhile, perhaps on another gateway
    } catch (err) {
      await drop(); // it would fail again at once; the next interval tries again
      throw err;
    } finally {
      await redis().eval(RELEASE, 1, LOCK, token);
    }
  } else {
    setTimeout(smimeMailboxesChanged, RETRY_MS).unref(); // that gateway may be past the new mailbox, or gone
  }
  if (more) smimeMailboxesChanged();
}

/** Returns true when it stopped before the end. */
async function maintainMailboxes(mayIssue: (domainId: string) => boolean, keepLock: () => Promise<boolean>): Promise<boolean> {
  const select = { id: true, domainId: true } as const;
  const boxes = [
    ...(await prisma.user.findMany({ select })).map((r) => ({ kind: 'user' as const, ...r })),
    ...(await prisma.sharedMailbox.findMany({ select })).map((r) => ({ kind: 'shared' as const, ...r })),
  ];
  let issued = 0;
  let failures = 0;
  for (const { kind, id, domainId } of boxes) {
    if (issued >= ISSUES_PER_RUN || !(await keepLock())) return true;
    const owner: SmimeOwner = { kind, id };
    try {
      if (await maintainMailbox(owner, mayIssue(domainId))) issued++;
      failures = 0;
    } catch (err) {
      if (err instanceof SmimeKeyUnreadableError || ++failures >= MAX_FAILURES) throw err;
      log.warn({ code: errorCode(err), kind, id }, 'S/MIME certificate of a mailbox failed');
    }
  }
  if (issued > 0) log.info({ issued }, 'S/MIME certificates issued');
  return false;
}

// ── when ─────────────────────────────────────────────────────────────────────

let started = false;
let working = false;
let again = false;
let timer: NodeJS.Timeout | undefined;

async function run(): Promise<void> {
  if (working) { again = true; return; }
  working = true;
  try {
    await runSmimeMaintenance();
  } catch (err) {
    log.error({ code: errorCode(err) }, 'S/MIME maintenance failed');
  } finally {
    working = false;
    if (again) { again = false; smimeMailboxesChanged(); }
  }
}

/** A mailbox was created, deleted, (de)activated or got other addresses: a run follows shortly, the caller does not wait. Does nothing before the start. */
export function smimeMailboxesChanged(): void {
  if (!started || timer) return;
  timer = setTimeout(() => { timer = undefined; void run(); }, SOON_MS);
  timer.unref();
}

export function startSmimeMaintenance(): void {
  if (started) return;
  started = true;
  setInterval(() => void run(), INTERVAL_MS).unref();
  smimeMailboxesChanged();
}
