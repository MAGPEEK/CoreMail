/**
 * Thread assignment (RFC 8621 §3, moved here from the jmap-server for every
 * writer, conversation view). CoreMail does not store threads — the thread id is
 * kept in Message.threadId, per mailbox:
 *  - inReplyTo points to a known message in the same mailbox → its thread
 *  - otherwise the nearest known ancestor of its References chain
 *    (`Message.references`, v9.1; the parent chain when the direct parent is
 *    not in the mailbox) → its thread
 *    — both only when the match is plausible ({@link headerThread}: same subject,
 *    a sender who already takes part in the thread, or the mailbox's own message);
 *    a forged header starts its own thread
 *  - otherwise an earlier-arrived reply to this message (inReplyTo = our
 *    Message-ID) that already has a thread → that thread (parent after child)
 *  - otherwise (fallback, no header match): a message with the same subject
 *    without reply/forward prefixes, overlapping partners (From + To + Cc without
 *    the mailbox's own addresses) and at most {@link THREAD_FALLBACK_DAYS} days
 *    apart → its thread. Never for system notices (null sender, DSN, MDN).
 *  - otherwise: own id is the thread root
 * Messages in the top-level "Junk" folder never join or found a shared thread.
 *
 * Writers resolve the thread before their transaction ({@link threadForNewMessage},
 * never fails a delivery) and create the row with it ({@link createMessageInThread}).
 * Rows without one (older rows, restore, notices) are derived by
 * {@link deriveMissingThreads} — lazily by JMAP before any thread-dependent read
 * and once per start in the background ({@link startThreadBackfill}: Redis-locked,
 * after the References backfill). threadId is immutable
 * once set (RFC 8621 §4.1.1): every write is guarded by `threadId: null`.
 */
import { randomUUID } from 'node:crypto';
import type { Message } from '@prisma/client';
import { createLogger } from '@coremail/core/logger';
import { prisma } from './prisma/index.js';
import { splitReferences } from './references.js';
import { REFERENCES_BACKFILL_PASS_KEY, referencesBackfillEnabled } from './references-backfill.js';
import { createMessage, touchMessages, type MessageStoreTx, type NewMessageData } from './message-store.js';

const log = createLogger('storage:thread');

type Db = Pick<MessageStoreTx, 'message' | 'folder' | 'mailbox'>;

export interface ThreadNode {
  id: string;
  messageId: string | null;
  inReplyTo: string | null;
  /** References msg-ids, oldest first: a list or the stored column ("<a> <b>"); null = unknown. */
  references?: readonly string[] | string | null;
  /** Fallback rule inputs — without `subject` the fallback is skipped. */
  subject?: string;
  fromAddr?: string;
  toAddrs?: readonly string[];
  ccAddrs?: readonly string[];
  date?: Date;
  /** Null sender, DSN, read receipt: never joined by the fallback. */
  systemNotice?: boolean;
  /** Written by the mailbox itself (a row of its top-level Sent / Drafts): a header match always joins. */
  ownMessage?: boolean;
}

const PARENT_SELECT = {
  id: true, threadId: true, messageId: true, inReplyTo: true, references: true,
  subject: true, fromAddr: true, toAddrs: true, ccAddrs: true, folder: { select: { name: true, parentId: true } },
} as const;
type ParentRow = ThreadNode & { threadId: string | null; folder?: { name: string; parentId: string | null } };

function referenceList(refs: ThreadNode['references']): string[] {
  if (!refs) return [];
  return typeof refs === 'string' ? splitReferences(refs) : [...refs];
}

/** Max. rows derived per call (legacy mailboxes are worked off in batches). */
export const THREAD_DERIVE_BATCH = 1000;
/** Fallback rule: max. distance to a message of the thread. */
export const THREAD_FALLBACK_DAYS = 30;
/** Fallback rule: same-subject candidates looked at (newest first). */
const FALLBACK_SCAN = 50;
/** Header gate: newest rows of the parent's thread whose addresses are looked at. */
const PARTICIPANT_SCAN = 200;
const MAX_DEPTH = 50;
const DAY_MS = 86_400_000;

/** Folders whose messages never share a thread (top-level, name unique per mailbox). */
export const JUNK_FOLDER_NAME = 'Junk';
const isJunk = (f: { name: string; parentId: string | null }): boolean => f.name === JUNK_FOLDER_NAME && f.parentId === null;
/** Top-level Sent / Drafts: their rows are written by the mailbox itself. */
const isOwnFolder = (f: { name: string; parentId: string | null }): boolean => f.parentId === null && (f.name === 'Sent' || f.name === 'Drafts');
const notJunk = (mailboxId: string) => ({ mailboxId, NOT: { name: JUNK_FOLDER_NAME, parentId: null } });

/** Subject without reply/forward prefixes (same set as web-client conversationOrder.ts conversationKey). */
export function threadSubjectKey(subject: string): string {
  return subject.replace(/^\s*((re|aw|fwd?|wg|tr|rv|r)\s*(\[\d+\])?\s*:\s*)+/i, '').trim().toLowerCase();
}

const REPORT_TYPES = new Set([
  'message/delivery-status', 'message/global-delivery-status',
  'message/disposition-notification', 'message/global-disposition-notification',
]);

/** Null sender, MAILER-DAEMON / postmaster, or a DSN / MDN report part. */
export function isSystemNotice(m: { fromAddr?: string | null; mimeTypes?: readonly string[] }): boolean {
  const local = (m.fromAddr ?? '').trim().toLowerCase().split('@')[0] ?? '';
  return local === '' || local === 'mailer-daemon' || local === 'postmaster'
    || (m.mimeTypes ?? []).some((t) => REPORT_TYPES.has(t.toLowerCase()));
}

const OWN_CACHE_MS = 5 * 60_000;
const ownCache = new Map<string, { at: number; set: Set<string> }>();

/** Primary address + aliases of the mailbox owner (user or shared mailbox), lower case. */
async function ownAddresses(mailboxId: string, db: Db): Promise<Set<string>> {
  const hit = ownCache.get(mailboxId);
  if (hit && Date.now() - hit.at < OWN_CACHE_MS) return hit.set;
  const owner = { select: { email: true, aliases: { select: { address: true } } } } as const;
  const mbx = await db.mailbox.findUnique({ where: { id: mailboxId }, select: { user: owner, sharedBox: owner } });
  const set = new Set<string>();
  for (const o of [mbx?.user, mbx?.sharedBox]) {
    if (!o) continue;
    set.add(o.email.toLowerCase());
    for (const a of o.aliases ?? []) set.add(a.address.toLowerCase());
  }
  if (ownCache.size > 10_000) ownCache.clear();
  ownCache.set(mailboxId, { at: Date.now(), set });
  return set;
}

function partnersOf(m: { fromAddr?: string | null; toAddrs?: readonly string[] | null; ccAddrs?: readonly string[] | null }, own: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const a of [m.fromAddr ?? '', ...(m.toAddrs ?? []), ...(m.ccAddrs ?? [])]) {
    const v = a.trim().toLowerCase();
    if (v && !own.has(v)) out.add(v);
  }
  return out;
}

/** Fallback rule (no header match): same subject key + overlapping partners + within the window. */
async function fallbackThreadId(msg: ThreadNode, mailboxId: string, db: Db, assigned: Map<string, string>): Promise<string | null> {
  if (msg.subject === undefined || msg.systemNotice || isSystemNotice(msg)) return null;
  const key = threadSubjectKey(msg.subject);
  if (!key) return null;
  const own = await ownAddresses(mailboxId, db);
  const partners = partnersOf(msg, own);
  if (partners.size === 0) return null;
  const folderIds = (await db.folder.findMany({ where: { mailboxId }, select: { id: true, name: true, parentId: true } }))
    .filter((f) => !isJunk(f)).map((f) => f.id);
  const at = (msg.date ?? new Date()).getTime();
  const window = THREAD_FALLBACK_DAYS * DAY_MS;
  const candidates = await db.message.findMany({
    where: {
      folderId: { in: folderIds }, deletedAt: null, id: { not: msg.id },
      subject: { contains: key, mode: 'insensitive' },
      // bounded to the window around this message's own date (also in the backfill): the
      // (folderId, date) index keeps the scan per delivery small
      date: { gte: new Date(at - window), lte: new Date(at + window) },
    },
    select: { id: true, threadId: true, subject: true, fromAddr: true, toAddrs: true, ccAddrs: true },
    orderBy: [{ date: 'desc' }, { id: 'asc' }],
    take: FALLBACK_SCAN,
  });
  for (const c of candidates) {
    if (threadSubjectKey(c.subject) !== key || isSystemNotice(c)) continue;
    const theirs = partnersOf(c, own);
    if (![...partners].some((p) => theirs.has(p))) continue;
    const t = c.threadId ?? assigned.get(c.id); // a row of the same backfill batch: its pending thread
    if (t) return t;
  }
  return null;
}

/** Thread id for a message that has none yet (pure lookup, no write). null = own root. */
export async function resolveThreadId(
  msg: ThreadNode,
  mailboxId: string,
  db: Db = prisma,
  assigned: Map<string, string> = new Map(),
  depth = 0,
): Promise<string | null> {
  const folder = notJunk(mailboxId);
  if (msg.inReplyTo && depth < MAX_DEPTH) {
    const parent = await db.message.findFirst({
      where: { messageId: msg.inReplyTo, folder, id: { not: msg.id } },
      select: PARENT_SELECT,
      orderBy: { createdAt: 'asc' },
    });
    if (parent) return headerThread(msg, parent, mailboxId, db, assigned, depth);
  }
  // The direct parent is not here: the nearest ancestor of the References chain
  // that is (one query for the whole chain).
  const ancestors = referenceList(msg.references).filter((r) => r !== msg.messageId && r !== msg.inReplyTo);
  if (ancestors.length > 0 && depth < MAX_DEPTH) {
    const found = await db.message.findMany({
      where: { messageId: { in: ancestors }, folder, id: { not: msg.id } },
      select: PARENT_SELECT,
      orderBy: { createdAt: 'asc' },
    });
    let best: (typeof found)[number] | null = null;
    let bestPos = -1;
    for (const row of found) {
      const pos = row.messageId ? ancestors.lastIndexOf(row.messageId) : -1;
      if (pos > bestPos) { best = row; bestPos = pos; } // first-arrived row wins a tie (asc order)
    }
    if (best) return headerThread(msg, best, mailboxId, db, assigned, depth);
  }
  if (msg.messageId) {
    const child = await db.message.findFirst({
      where: { inReplyTo: msg.messageId, folder, id: { not: msg.id }, threadId: { not: null } },
      select: { threadId: true },
      orderBy: { createdAt: 'asc' },
    });
    if (child?.threadId) return child.threadId;
  }
  if (depth > 0) return null; // an ancestor resolved on the way: header links only (as before)
  return fallbackThreadId(msg, mailboxId, db, assigned); // null: the caller uses the message's own id
}

/**
 * Thread of a header match (In-Reply-To / References), or null (own root) for a
 * forged one. The match joins only if (a) the subject keys are equal (an empty key
 * counts as equal), (c) the message is written by the mailbox itself, or (b) its
 * sender is already a participant (From / To / Cc) of the parent's thread.
 */
async function headerThread(
  msg: ThreadNode,
  parent: ParentRow,
  mailboxId: string,
  db: Db,
  assigned: Map<string, string>,
  depth: number,
): Promise<string | null> {
  const thread = await threadOfAncestor(parent, mailboxId, db, assigned, depth);
  // no subject known (callers without the parsed fields): the header alone decides, as before
  if (msg.subject === undefined || parent.subject === undefined) return thread;
  const key = threadSubjectKey(msg.subject);
  const parentKey = threadSubjectKey(parent.subject);
  if (!key || !parentKey || key === parentKey) return thread; // (a)
  if (msg.ownMessage) return thread; // (c)
  const from = (msg.fromAddr ?? '').trim().toLowerCase();
  // the own address is in nearly every thread row: a forged From of the mailbox (not in Sent / Drafts) never counts
  if (!from || (await ownAddresses(mailboxId, db)).has(from)) return null;
  const takesPart = (r: { fromAddr?: string | null; toAddrs?: readonly string[] | null; ccAddrs?: readonly string[] | null }): boolean =>
    [r.fromAddr ?? '', ...(r.toAddrs ?? []), ...(r.ccAddrs ?? [])].some((a) => a.trim().toLowerCase() === from);
  // (b): the parent itself first (in a backfill batch its thread may exist only in `assigned`)
  if (takesPart(parent)) return thread;
  const rows = await db.message.findMany({
    where: { folder: notJunk(mailboxId), OR: [{ threadId: thread }, { id: thread }] },
    select: { fromAddr: true, toAddrs: true, ccAddrs: true },
    orderBy: [{ date: 'desc' }, { id: 'asc' }],
    take: PARTICIPANT_SCAN,
  });
  return rows.some(takesPart) ? thread : null;
}

async function threadOfAncestor(
  parent: ParentRow,
  mailboxId: string,
  db: Db,
  assigned: Map<string, string>,
  depth: number,
): Promise<string> {
  const known = parent.threadId ?? assigned.get(parent.id);
  if (known) return known;
  const node = parent.folder ? { ...parent, ownMessage: isOwnFolder(parent.folder) } : parent;
  const t = (await resolveThreadId(node, mailboxId, db, assigned, depth + 1)) ?? parent.id;
  assigned.set(parent.id, t);
  return t;
}

/** Fields of a new row the thread is resolved from (the parsed message). */
export interface NewThreadMessage {
  messageId: string | null;
  inReplyTo: string | null;
  references?: readonly string[] | string | null;
  subject: string;
  fromAddr: string;
  toAddrs: readonly string[];
  ccAddrs: readonly string[];
  date: Date;
  /** Known system notice (null envelope sender, local DSN); also derived from fromAddr / mimeTypes. */
  systemNotice?: boolean;
  /** MIME types of the message parts (DSN / MDN report parts mark a system notice). */
  mimeTypes?: readonly string[];
}

/**
 * Thread of a row about to be created in `folderId`: a thread id, null = own root,
 * undefined = not resolvable now (logged; the row stays null and the backfill / JMAP
 * derive it later). Runs on the root client before the writer's transaction — a
 * failed lookup never aborts the transaction or the delivery.
 */
export async function threadForNewMessage(mailboxId: string, folderId: string, m: NewThreadMessage): Promise<string | null | undefined> {
  try {
    const folder = await prisma.folder.findUnique({ where: { id: folderId }, select: { name: true, parentId: true } });
    if (!folder || isJunk(folder)) return null;
    return await resolveThreadId({ id: '', ...m, systemNotice: m.systemNotice || isSystemNotice(m), ownMessage: isOwnFolder(folder) }, mailboxId);
  } catch (err) {
    log.warn({ err, mailboxId }, 'Thread not resolved — the row is threaded later');
    return undefined;
  }
}

/** createMessage with the thread from {@link threadForNewMessage} (null: the row is its own root). */
export async function createMessageInThread(
  tx: MessageStoreTx,
  mailboxId: string,
  folderId: string,
  data: NewMessageData,
  thread: string | null | undefined,
): Promise<Message> {
  const created = await createMessage(tx, mailboxId, folderId, thread ? { ...data, threadId: thread } : data);
  // own thread root: set in the same transaction, the row is never seen without it
  return thread === null ? tx.message.update({ where: { id: created.id }, data: { threadId: created.id } }) : created;
}

/**
 * Assign and persist thread ids for messages that have none (all pending rows of
 * the mailbox, newest first, or only `ids`). Returns id → threadId for the rows it
 * assigned. Parents that are pending themselves are assigned on the way.
 * `quiet` (backfill): no new modSeq — rows without a thread were never served by
 * JMAP (it derives first), so no client has seen a change.
 */
export async function deriveMissingThreads(
  mailboxId: string,
  opts: { ids?: string[]; limit?: number; quiet?: boolean } = {},
): Promise<Map<string, string>> {
  const pending = await prisma.message.findMany({
    where: {
      folder: { mailboxId }, deletedAt: null, threadId: null,
      ...(opts.ids ? { id: { in: opts.ids } } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    take: opts.limit ?? THREAD_DERIVE_BATCH,
    select: {
      id: true, messageId: true, inReplyTo: true, references: true,
      subject: true, fromAddr: true, toAddrs: true, ccAddrs: true, date: true,
      folder: { select: { name: true, parentId: true } },
      attachments: { select: { mimeType: true } },
    },
  });
  const assigned = new Map<string, string>();
  if (!pending.length) return assigned;
  // Parents first: a root must not adopt a child's thread that is itself only being derived now.
  for (const m of [...pending].reverse()) {
    if (assigned.has(m.id)) continue;
    if (isJunk(m.folder)) { assigned.set(m.id, m.id); continue; }
    const node: ThreadNode = {
      ...m, systemNotice: isSystemNotice({ fromAddr: m.fromAddr, mimeTypes: m.attachments.map((a) => a.mimeType) }), ownMessage: isOwnFolder(m.folder),
    };
    try {
      assigned.set(m.id, (await resolveThreadId(node, mailboxId, prisma, assigned)) ?? m.id);
    } catch (err) {
      if (!opts.quiet) throw err;
      // backfill: this row stays without a thread for this pass, the others go on
      log.warn({ err, messageId: m.id, mailboxId }, 'Thread backfill: row skipped');
    }
  }
  const byThread = new Map<string, string[]>();
  for (const [id, t] of assigned) byThread.set(t, [...(byThread.get(t) ?? []), id]);
  // `threadId: null` keeps a thread another process set meanwhile (immutable)
  if (opts.quiet) {
    for (const [threadId, ids] of byThread) await prisma.message.updateMany({ where: { id: { in: ids }, threadId: null }, data: { threadId } });
  } else {
    await prisma.$transaction(async (tx) => {
      for (const [threadId, ids] of byThread) await touchMessages(tx, ids, { threadId }, { mailboxId, where: { threadId: null } });
    });
  }
  return assigned;
}

/**
 * One pass over the rows without a thread: batches of {@link THREAD_DERIVE_BATCH},
 * oldest first (parents get their ids before their children), no modSeq change.
 * A cursor (createdAt, id) walks the table once: a row that fails is logged and
 * left for the next pass, never retried in this one. Safe in several processes at
 * once (every write is `where threadId: null`). `keepGoing` is asked before every
 * batch (false: stop, e.g. the lock is lost). Returns the number of rows assigned.
 */
export async function backfillThreads(opts: { batchSize?: number; keepGoing?: () => Promise<boolean> } = {}): Promise<number> {
  const batchSize = opts.batchSize ?? THREAD_DERIVE_BATCH;
  let total = 0;
  let after: { createdAt: Date; id: string } | null = null;
  for (;;) {
    if (opts.keepGoing && !(await opts.keepGoing())) { log.warn({ assigned: total }, 'Thread backfill stopped: lock lost'); break; }
    const rows: Array<{ id: string; createdAt: Date; folder: { mailboxId: string } }> = await prisma.message.findMany({
      where: {
        threadId: null, deletedAt: null,
        ...(after ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: batchSize,
      select: { id: true, createdAt: true, folder: { select: { mailboxId: true } } },
    });
    if (!rows.length) break;
    after = { createdAt: rows[rows.length - 1]!.createdAt, id: rows[rows.length - 1]!.id };
    const byMailbox = new Map<string, string[]>();
    for (const r of rows) byMailbox.set(r.folder.mailboxId, [...(byMailbox.get(r.folder.mailboxId) ?? []), r.id]);
    for (const [mailboxId, ids] of byMailbox) {
      try {
        total += (await deriveMissingThreads(mailboxId, { ids, limit: ids.length, quiet: true })).size;
      } catch (err) {
        log.warn({ err, mailboxId, rows: ids.length }, 'Thread backfill: rows skipped in this pass');
      }
    }
    log.info({ batch: rows.length, assigned: total }, 'Thread backfill progress');
    if (rows.length < batchSize) break;
  }
  if (total > 0) log.info({ assigned: total }, 'Thread backfill complete');
  return total;
}

export const THREAD_BACKFILL_LOCK_KEY = 'storage:thread-backfill:lock';
const THREAD_BACKFILL_LOCK_TTL_MS = 2 * 60_000;
const THREAD_BACKFILL_RETRY_MS = 60_000;

/** Minimal Redis surface (ioredis-compatible). Without `eval` the lock is neither refreshed nor released. */
export interface ThreadBackfillRedis {
  set(key: string, value: string, px: 'PX', ttl: number, nx: 'NX'): Promise<'OK' | null>;
  get(key: string): Promise<string | null>;
  eval?(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

const REFRESH_LOCK_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
const RELEASE_LOCK_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/**
 * One {@link backfillThreads} pass under the Redis lock `storage:thread-backfill:lock`
 * (refreshed with a token check before every batch, released with compare-and-delete).
 * Null when another instance holds the lock.
 */
export async function runLockedThreadBackfill(redis: ThreadBackfillRedis, opts: { batchSize?: number; lockTtlMs?: number } = {}): Promise<number | null> {
  const ttl = opts.lockTtlMs ?? THREAD_BACKFILL_LOCK_TTL_MS;
  const token = randomUUID();
  if (await redis.set(THREAD_BACKFILL_LOCK_KEY, token, 'PX', ttl, 'NX') !== 'OK') return null;
  const canEval = typeof redis.eval === 'function';
  try {
    return await backfillThreads({
      ...(opts.batchSize ? { batchSize: opts.batchSize } : {}),
      // without EVAL the lock just expires: a second instance may then run too (harmless, writes are guarded)
      keepGoing: async () => !canEval || Number(await redis.eval!(REFRESH_LOCK_SCRIPT, 1, THREAD_BACKFILL_LOCK_KEY, token, ttl).catch(() => 0)) === 1,
    });
  } finally {
    if (canEval) {
      await redis.eval!(RELEASE_LOCK_SCRIPT, 1, THREAD_BACKFILL_LOCK_KEY, token)
        .catch((err: unknown) => log.debug({ err }, 'thread backfill: lock release failed (expires by TTL)'));
    }
  }
}

/**
 * Starts one locked backfill pass per process start, once the References backfill
 * has completed a pass ({@link REFERENCES_BACKFILL_PASS_KEY}; not awaited with
 * REFERENCES_BACKFILL=off) — the References chain decides the thread of a reply
 * whose parent is missing. Another instance holding the lock → retried later (the
 * pass after it is short). Errors are logged; the next start runs again.
 */
export function startThreadBackfill(
  redis: ThreadBackfillRedis,
  opts: { initialDelayMs?: number; retryMs?: number; env?: Record<string, string | undefined> } = {},
): { stop(): void } {
  const waitForReferences = referencesBackfillEnabled(opts.env);
  const retry = opts.retryMs ?? THREAD_BACKFILL_RETRY_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const schedule = (ms: number): void => {
    if (stopped) return;
    timer = setTimeout(() => { void tick(); }, ms);
    timer.unref?.();
  };
  const tick = async (): Promise<void> => {
    try {
      if (waitForReferences && !(await redis.get(REFERENCES_BACKFILL_PASS_KEY))) { schedule(retry); return; }
      if ((await runLockedThreadBackfill(redis)) === null) schedule(retry);
    } catch (err) {
      log.warn({ err }, 'Thread backfill stopped — runs again at the next start');
    }
  };
  schedule(opts.initialDelayMs ?? 60_000);
  return { stop: () => { stopped = true; if (timer) clearTimeout(timer); } };
}
