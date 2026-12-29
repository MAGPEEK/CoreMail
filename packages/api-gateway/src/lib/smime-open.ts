/**
 * Opens encrypted and opaque signed mail for the reader (docs/plans/smime-security.md 6).
 *
 * The caller has decided that `userId` may read the message. The key is one of the mailbox
 * the message lies in, never one of the reader's own. Only the root of the message is
 * opened. Nothing decrypted is stored, cached or logged, and every failure looks the same.
 * Requests for a mail that is just being opened for the same reader (its inline images) share that work.
 */
import { createLogger, FixedWindowCounter } from '@coremail/core';
import {
  prisma, checkSmime, cmsKind, decryptionKey, downloadBuffer, maxOutgoingMessageBytes, openEnveloped,
  ownerOfMailbox, parseRawMessage, recipientIds, replaceEntity, smimeEntity, SmimeKeyUnreadableError, unwrapSigned,
  type ParsedAttachment, type ParsedMessage, type SmimeVerdict,
} from '@coremail/storage';
import { parseMimeTree } from '@coremail/storage/mime/tree';
import { createUserRateLimiter } from './user-rate-limit.js';

const log = createLogger('api:smime-open');

export type OpenResult =
  /** `signed`: the message as its signature was checked, before the content of an opaque one was taken out */
  | { ok: true; message: Buffer; signed: Buffer; parsed: ParsedMessage; verdict: SmimeVerdict; scan: 'clean' | 'infected' | 'not-scanned' }
  | { ok: false; reason: 'no-key' | 'failed' | 'too-large' | 'busy' };

const MAX_PER_PROCESS = 4;
const MAX_PER_USER = 2;
/** Of messages above this size only one at a time: the work on one takes several times its size in memory. */
export const BIG_BYTES = 10e6;
/** The inline images of one mail are asked for at the same time: wait a little before answering 'busy'. */
const SLOT_WAIT_MS = 3000;
const SCAN_LIMIT_MS = 10_000;
/** A read of the original that hangs gives its place free after this time. */
export const READ_LIMIT_MS = 60_000;

const rate = createUserRateLimiter({ scope: 'smime-open', limit: 120, windowSec: 60 });
const running = new Set<{ userId: string; big: boolean }>();

/** What a user may open per minute; the mail that uses up the rest still opens. 1 MB takes this process about 25 ms: a quarter of a core. */
const MB_PER_MINUTE = 600;
const volume = new FixedWindowCounter();
const inFlight = new Map<string, Promise<OpenResult | null>>();

/** The result of `work`, or null when it takes longer. */
export async function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** A place for the work on a message (opening, or building a large one to send), given back by the function returned; null: busy. */
export async function takeSlot(userId: string, bytes: number): Promise<(() => void) | null> {
  const slot = { userId, big: bytes > BIG_BYTES };
  const taken = (same: (other: typeof slot) => boolean) => [...running].filter(same).length;
  const until = Date.now() + SLOT_WAIT_MS;
  while (running.size >= MAX_PER_PROCESS || taken((o) => o.userId === userId) >= MAX_PER_USER || (slot.big && taken((o) => o.big) > 0)) {
    if (Date.now() >= until) return null;
    await new Promise((done) => setTimeout(done, 50));
  }
  running.add(slot);
  return () => { running.delete(slot); };
}

/**
 * Only the attachments, under neutral names: the filter logs file names and its verdict on them.
 * An answer without a note counts as clean, also when the installation runs without a virus scanner.
 */
async function scanAttachments(attachments: readonly ParsedAttachment[]): Promise<'clean' | 'infected' | 'not-scanned'> {
  const boundary = 'coremail-smime-scan';
  const parts = attachments.flatMap((a, i) => {
    const name = `${i}${/\.[a-z0-9]{1,10}$/i.exec(a.filename)?.[0] ?? ''}`;
    const type = /^[a-z0-9][\w.+-]*\/[a-z0-9][\w.+-]*$/i.test(a.mimeType) ? a.mimeType : 'application/octet-stream';
    return [
      `--${boundary}\r\nContent-Type: ${type}; name="${name}"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="${name}"\r\n\r\n`,
      `${a.buffer.toString('base64').replace(/.{76}/g, '$&\r\n')}\r\n`,
    ];
  });
  const body = Buffer.from(`From: scan@localhost\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${parts.join('')}--${boundary}--\r\n`, 'latin1');
  try {
    const res = await fetch(`${process.env['SECURITY_FILTER_URL'] ?? 'http://localhost:3002'}/check/malware`, {
      method: 'POST', body, signal: AbortSignal.timeout(SCAN_LIMIT_MS),
      headers: { 'Content-Type': 'application/octet-stream', 'X-Filter-Context': JSON.stringify({ senderIp: '127.0.0.1', mailFrom: '', rcptTo: '' }) },
    });
    if (!res.ok) return 'not-scanned';
    const answer = await res.json() as { action?: string; virusScan?: { status?: string } };
    if (answer.action === 'reject' || answer.action === 'quarantine' || answer.virusScan?.status === 'infected') return 'infected';
    return answer.action === 'accept' && !answer.virusScan ? 'clean' : 'not-scanned';
  } catch {
    return 'not-scanned';
  }
}

interface Source { id: string; folderId: string; storagePath: string | null; rawSize: number; createdAt: Date }

async function open(msg: Source, maxBytes: number): Promise<OpenResult | null> {
  const raw = msg.storagePath && await within(downloadBuffer(msg.storagePath), READ_LIMIT_MS);
  if (!raw) throw new Error('original not readable');
  if (raw.length > maxBytes) return { ok: false, reason: 'too-large' };
  const folder = await prisma.folder.findUnique({
    where: { id: msg.folderId },
    select: { mailboxId: true, mailbox: { select: { user: { select: { smimeSettings: { select: { verifyIncoming: true } } } } } } },
  });
  if (!folder) throw new Error('no folder');

  let message = raw;
  let parsed = await parseRawMessage(message);
  const check = async (): Promise<SmimeVerdict> => (await checkSmime(message, {
    now: msg.createdAt, parsed, verify: folder.mailbox?.user?.smimeSettings?.verifyIncoming !== false,
  })).verdict;
  let verdict = await check();
  const { encrypted } = verdict;
  if (encrypted) {
    const cms = smimeEntity(parsed)!.buffer;
    const owner = await ownerOfMailbox(folder.mailboxId);
    const found = owner && await decryptionKey(owner, recipientIds(cms));
    if (!found) return { ok: false, reason: 'no-key' };
    message = replaceEntity(raw, openEnveloped(cms, found.key, found.id));
    parsed = await parseRawMessage(message);
    verdict = { ...await check(), encrypted };
  }
  // a second encryption inside stays an attachment; a signature that carries its content is what the sender signed
  const signed = message;
  const opaque = verdict.signed && parseMimeTree(message).type !== 'multipart' ? smimeEntity(parsed) : null;
  if (opaque && cmsKind(opaque.buffer) === 'signed') {
    message = replaceEntity(message, unwrapSigned(opaque.buffer));
    parsed = await parseRawMessage(message);
  } else if (!encrypted) {
    return null;
  }
  const files = parsed.attachments.filter((a) => a.sha256 !== verdict.signaturePart);
  return { ok: true, message, signed, parsed, verdict, scan: files.length ? await scanAttachments(files) : 'not-scanned' };
}

/**
 * null: the root of the message is neither encrypted nor opaque signed. Callers ask only for
 * messages whose columns look like it (smimeEntity): every call reads the original and counts.
 */
export function openForReader(msg: Source, userId: string): Promise<OpenResult | null> {
  const key = `${userId} ${msg.folderId} ${msg.id}`;
  const work = inFlight.get(key) ?? openOnce(msg, userId).finally(() => inFlight.delete(key));
  inFlight.set(key, work);
  return work;
}

async function openOnce(msg: Source, userId: string): Promise<OpenResult | null> {
  const maxBytes = await maxOutgoingMessageBytes();
  if (msg.rawSize > maxBytes) return { ok: false, reason: 'too-large' };
  const release = (await rate.hit(userId)).allowed ? await takeSlot(userId, msg.rawSize) : null;
  if (!release) return { ok: false, reason: 'busy' };
  try {
    if (volume.peek(userId, Date.now()) >= MB_PER_MINUTE) return { ok: false, reason: 'busy' };
    volume.hit(userId, 60_000, Date.now(), msg.rawSize / 1e6);
    const result = await open(msg, maxBytes);
    if (result && !result.ok) log.info({ messageId: msg.id, reason: result.reason }, 'S/MIME message not opened');
    return result;
  } catch (err) {
    const reason = err instanceof SmimeKeyUnreadableError ? 'no-key' : 'failed';
    log.warn({ messageId: msg.id, reason }, 'S/MIME message not opened'); // never the cause: it would tell an attacker's mail apart
    return { ok: false, reason };
  } finally {
    release();
  }
}
