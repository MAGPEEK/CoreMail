/**
 * Data check of the deduplicated backup store (level 2 of plan section E): every day one part
 * of the objects is read, decrypted, unpacked and compared with the hash its name was made from,
 * so every object is read once per BACKUP_VERIFY_CYCLE_DAYS. Damaged objects go on the repair
 * list: the next backup of a mailbox that still has the message stores them again. Which backups
 * they belong to is found by the structure check (check.ts), which runs after a find.
 */
import { prisma } from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { decodeObject, OBJECTS_PREFIX, objectNamer, ownObjects, REPAIR_KEY } from './object-codec.js';
import { readWorkList, sha256Of, unseal, writeWorkList, type BackupStore } from './io.js';
import { claimOne, withStore } from './lease.js';

const log = createLogger('backup:store-verify');

const DAY_MS = 86_400_000;
const CONCURRENCY = 4;
/** Days caught up at most in one run after a pause. */
const CATCH_UP = 7;

/** Days until every object was read once; 0 = no data check. */
export function verifyCycleDays(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env['BACKUP_VERIFY_CYCLE_DAYS'] || NaN);
  return Number.isInteger(n) && n >= 0 && n <= 365 ? n : 90;
}

/** `unknown` = the store or the key did not let us read it: says nothing about the object. */
export type ObjectState = 'ok' | 'damaged' | 'missing' | 'unknown';

export async function objectState(store: BackupStore, objectKey: string): Promise<ObjectState> {
  const key = store.keyring.keys.find((k) => objectKey.startsWith(`${OBJECTS_PREFIX}${k.id.toString('hex')}/`));
  if (!key) return 'unknown';
  let sealed: Buffer;
  try {
    sealed = await store.io.get(objectKey);
  } catch {
    return (await store.io.head(objectKey).catch(() => 0)) === null ? 'missing' : 'unknown';
  }
  try {
    const content = await decodeObject(await unseal(sealed, store.keyring), Number.MAX_SAFE_INTEGER);
    return objectNamer(key)(sha256Of(content)) === objectKey ? 'ok' : 'damaged';
  } catch {
    return 'damaged';
  }
}

/** Pure: the parts of the store to read now, `last` = the newest finished run. Missed days are caught up. */
export function nextParts(last: { cycle: number; part: number; at: Date } | null, cycle: number, now: Date): number[] {
  if (!last || last.cycle !== cycle) return [0];
  const days = Math.min(CATCH_UP, cycle, Math.max(1, Math.round((now.getTime() - last.at.getTime()) / DAY_MS)));
  return Array.from({ length: days }, (_, i) => (last.part + 1 + i) % cycle);
}

/** Pure: the part an object belongs to (its name is evenly distributed). */
export const partOf = (objectKey: string, cycle: number): number => parseInt(objectKey.slice(-8), 16) % cycle;

async function lastFinished(): Promise<{ cycle: number; part: number; at: Date } | null> {
  const runs = await prisma.backupStoreRun.findMany({ where: { kind: 'verify', status: { not: 'RUNNING' } }, orderBy: { startedAt: 'desc' }, take: 20, select: { startedAt: true, progress: true } });
  for (const r of runs) {
    const p = r.progress as { cycle?: unknown; part?: unknown } | null;
    if (typeof p?.cycle === 'number' && typeof p.part === 'number') return { cycle: p.cycle, part: p.part, at: r.startedAt };
  }
  return null;
}

/** Reads the parts that are due. null = switched off, or a check already runs. `done` = number of damaged objects. */
export async function startStoreVerify(store: BackupStore, triggeredBy: string, cycle = verifyCycleDays(), now = new Date()): Promise<{ runId: string; done: Promise<number> } | null> {
  if (!cycle) return null;
  const claim = await claimOne('check');
  if (!claim) return null;
  const run = await prisma.backupStoreRun.create({ data: { kind: 'verify', status: 'RUNNING', triggeredBy, startedAt: now }, select: { id: true } })
    .catch(async (err: unknown) => { await claim.release(); throw err; });
  const done = withStore(async () => {
    const parts = nextParts(await lastFinished(), cycle, now);
    const due: string[] = [];
    let bytes = 0;
    const isOwn = ownObjects(store.keyring);
    let foreign = 0; // of a removed key, or no object at all: nothing here can judge them
    for await (const o of store.io.list(OBJECTS_PREFIX)) {
      if (!isOwn(o.key)) foreign++;
      else if (parts.includes(partOf(o.key, cycle))) { due.push(o.key); bytes += o.size; }
    }
    const count = { ok: 0, damaged: 0, missing: 0, unknown: 0 };
    const damaged: string[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (next < due.length) {
        const key = due[next++]!;
        const state = await objectState(store, key);
        count[state]++;
        if (state === 'damaged') { damaged.push(key); log.error({ key }, 'Store verification: object damaged'); }
      }
    }));
    if (damaged.length) {
      await writeWorkList(store, REPAIR_KEY, { ...Object.fromEntries(damaged.map((k) => [k, now.getTime()])), ...await readWorkList(store, REPAIR_KEY) });
    }
    // a store that let nothing be read has not been checked: the same parts again next time
    const finished = !due.length || count.ok + count.damaged > 0;
    await claim.release(); // before the row says finished: whoever waits for it can start the next one
    await prisma.backupStoreRun.update({
      where: { id: run.id },
      data: {
        status: count.unknown ? 'FAILED' : 'COMPLETED', finishedAt: new Date(), objectsTotal: due.length, bytesTotal: BigInt(bytes), objectsDamaged: damaged.length,
        errorMsg: count.unknown ? `${count.unknown} Objekt(e) konnten nicht gelesen werden` : null,
        progress: { cycle, read: count.ok + count.damaged, unreadable: count.unknown, foreign, ...(finished ? { part: parts.at(-1)! } : {}) },
      },
    });
    return damaged.length;
  }).catch(async (err: unknown) => {
    log.error({ err, runId: run.id }, 'Store verification failed');
    await prisma.backupStoreRun.updateMany({
      where: { id: run.id, status: 'RUNNING' }, data: { status: 'FAILED', finishedAt: new Date(), errorMsg: err instanceof Error ? err.message : String(err) },
    }).catch(() => undefined);
    return 0;
  }).finally(() => claim.release());
  return { runId: run.id, done };
}
