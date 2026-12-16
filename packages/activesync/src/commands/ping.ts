import { prisma } from '@coremail/storage/prisma';
import { encodeWbxml, el, getText, getChild, type WbxmlElement } from '../wbxml.js';
import type { Response } from 'express';
import {
  DEVICE_ACCESS_CHANGE, PROTOCOL_ACCESS_CHANGE, CHANNEL_MAILBOX_CHANGES, USER_EVENTS_PATTERN, createLogger, getRedisClient, parseMailboxChange, userIdOfChannel,
} from '@coremail/core';
import { easLiveRequests, sendEasDisabled, type EasCredentialInfo } from '../live-sessions.js';
import { knownItems } from './item-state.js';
import { mergeSyncKeys } from './sync-keys.js';
import { storedOptions } from './sync-options.js';
import { hierarchyChanged } from './folder-sync.js';
import { HIGHEST_EAS_VERSION, type EasVersion } from '../protocol-version.js';
import { moduleFor } from '../pim/registry.js';
import { pimChanged, pimWatches, type PimWatch } from '../pim/watch.js';

/** [MS-ASCMD] Ping status values. */
export const PING_STATUS = {
  EXPIRED: '1',
  CHANGES: '2',
  MISSING_PARAMETERS: '3',
  BAD_HEARTBEAT: '5',
  TOO_MANY_FOLDERS: '6',
  FOLDER_HIERARCHY_SYNC: '7',
  SERVER_ERROR: '8',
} as const;

export const MIN_HEARTBEAT = 60;    // seconds
export const MAX_HEARTBEAT = 3540;  // 59 minutes
/** Most folders one Ping may watch; more → Status 6 with MaxFolders ([MS-ASCMD] 2.2.3.97). */
export const MAX_PING_FOLDERS = 300;

/**
 * One long poll per user and device: a new Ping ends the one still waiting
 * (it answers Status 1, the device has already moved on), so a client cannot
 * pile up parallel Pings that each poll the database.
 */
const activePings = new Map<string, () => void>();
/** Number of Pings currently waiting (tests). */
export function activePingCount(): number { return activePings.size; }

/**
 * 10.9.6: waiting Pings sleep until a Redis change event of their mailbox (`mailbox:changes`)
 * or user (`user:<id>:events`: calendar, tasks, notes, contacts) wakes them; the timer
 * re-checks only every 60 s, as a fallback for a lost event.
 */
const pingWaiters = new Set<{ userId: string; mailboxIds: Set<string>; notify: () => void }>();

/** Wake the waiting Pings a change event concerns (they re-check the database). */
export function wakePings(channel: string, message: string): void {
  const change = channel === CHANNEL_MAILBOX_CHANGES ? parseMailboxChange(message) : null;
  const userId = change ? null : userIdOfChannel(channel);
  for (const w of pingWaiters) {
    if (change ? w.mailboxIds.has(change.mailboxId) : w.userId === userId) w.notify();
  }
}

/** Subscribes the Ping wake-ups to the realtime channels (a duplicated Redis connection). */
export function startPingWakeBus(): void {
  const log = createLogger('activesync:ping');
  const sub = getRedisClient().duplicate();
  sub.on('error', (err) => log.warn({ err }, 'Ping wake-up Redis error'));
  sub.on('message', wakePings);
  sub.on('pmessage', (_pattern: string, channel: string, message: string) => wakePings(channel, message));
  const failed = (err: unknown) => log.error({ err }, 'Ping wake-up subscription failed — Pings re-check every 60 s');
  void sub.subscribe(CHANNEL_MAILBOX_CHANGES).catch(failed);
  void sub.psubscribe(USER_EVENTS_PATTERN).catch(failed);
}

/** Cached Ping parameters in ActiveSyncDevice.syncKeys (an empty Ping reuses them). */
const PING_CACHE_KEY = 'ping';

export interface PingOptions {
  /** EAS DeviceId (parameter cache + the device's SyncKeys as change baseline). */
  deviceId?: string;
  pollIntervalMs?: number;
  minHeartbeatSec?: number;
  maxHeartbeatSec?: number;
  /** Negotiated protocol version (which PIM classes exist, e.g. Notes from 14.0). */
  version?: EasVersion;
}

interface PingParams { heartbeat: number; folders: string[] }

function send(res: Response, children: WbxmlElement[]): void {
  res.set('Content-Type', 'application/vnd.ms-sync.wbxml');
  res.set('MS-Server-ActiveSync', '14.1');
  res.status(200).send(encodeWbxml(el('Ping', undefined, children)));
}

function cachedParams(syncKeys: Record<string, string>): Partial<PingParams> {
  try {
    const p = JSON.parse(syncKeys[PING_CACHE_KEY] ?? '{}') as Partial<PingParams>;
    return {
      ...(typeof p.heartbeat === 'number' ? { heartbeat: p.heartbeat } : {}),
      ...(Array.isArray(p.folders) ? { folders: p.folders.filter((f): f is string => typeof f === 'string') } : {}),
    };
  } catch { return {}; }
}

/**
 * Ping command — long-poll push notification.
 *
 * Parameters: HeartbeatInterval + Folders from the request; a Ping without them (or an
 * empty Ping) reuses the last parameters of the device, else Status 3. A heartbeat outside
 * [MIN_HEARTBEAT, MAX_HEARTBEAT] → Status 5 with the allowed limit; a folder that is not
 * the user's → Status 7 (folder hierarchy sync required). w3: also Status 7 when the hierarchy
 * differs from the device's last FolderSync snapshot (a new calendar, a PIM class switched on
 * or off), so devices discover the PIM folders; calendar / tasks / notes collections are
 * watched by their class module (pim/watch.ts).
 *
 * Changes are detected against the SyncKey the device last received for each folder (a
 * modSeq bound, see sync-window.ts): any row of the folder with a newer modSeq (new mail,
 * flag change, expunge tombstone) or an item the device holds that moved away. Changes that
 * happened before the Ping started are reported at once. The response lists the changed
 * folders as `<Folders><Folder>serverId</Folder></Folders>`.
 *
 * v7.1.0: ends early with HTTP 401 when the request's credentials become invalid
 * (MS-ASHTTP — the device asks for new credentials; Ping has no status for it), and stops
 * polling when the client disconnects.
 */
export async function handlePing(
  body: WbxmlElement | null,
  userId: string,
  res: Response,
  auth: EasCredentialInfo = {},
  opts: PingOptions = {},
): Promise<void> {
  const pollIntervalMs = opts.pollIntervalMs ?? 60_000;
  const minHeartbeat = opts.minHeartbeatSec ?? MIN_HEARTBEAT;
  const maxHeartbeat = opts.maxHeartbeatSec ?? MAX_HEARTBEAT;
  const version = opts.version ?? HIGHEST_EAS_VERSION;

  const device = opts.deviceId
    ? await prisma.activeSyncDevice.findUnique({
        where: { userId_deviceId: { userId, deviceId: opts.deviceId } },
        select: { id: true, syncKeys: true },
      })
    : null;
  const syncKeys: Record<string, string> = { ...((device?.syncKeys as Record<string, string> | null) ?? {}) };
  const cached = cachedParams(syncKeys);

  // ── Parameters ──────────────────────────────────────────────────────────────
  const hbText = body ? getText(body, 'HeartbeatInterval') : '';
  let heartbeat: number | undefined = cached.heartbeat;
  if (hbText !== '') heartbeat = /^\d{1,6}$/.test(hbText) ? Number(hbText) : Number.NaN;
  const requested = new Set<string>();
  const folderList = body ? getChild(body, 'Folders') : undefined;
  for (const child of folderList?.children ?? []) {
    if (typeof child === 'string' || child.name !== 'Folder') continue;
    const id = getText(child, 'Id');
    if (id) requested.add(id);
    if (requested.size > MAX_PING_FOLDERS) {
      send(res, [el('Status', PING_STATUS.TOO_MANY_FOLDERS), el('MaxFolders', String(MAX_PING_FOLDERS))]);
      return;
    }
  }
  const folderIds = requested.size > 0 ? [...requested] : (cached.folders ?? []).slice(0, MAX_PING_FOLDERS);
  if (heartbeat === undefined || Number.isNaN(heartbeat) || folderIds.length === 0) {
    send(res, [el('Status', PING_STATUS.MISSING_PARAMETERS)]);
    return;
  }
  if (heartbeat < minHeartbeat || heartbeat > maxHeartbeat) {
    send(res, [el('Status', PING_STATUS.BAD_HEARTBEAT), el('HeartbeatInterval', String(heartbeat < minHeartbeat ? minHeartbeat : maxHeartbeat))]);
    return;
  }

  // w3: calendar / tasks / notes collections are watched by their class module (pim/watch.ts)
  const mailIds = folderIds.filter((id) => !moduleFor(id));
  const folders = await prisma.folder.findMany({
    where: { id: { in: mailIds }, mailbox: { userId } },
    select: { id: true, mailboxId: true },
  });
  const pim = await pimWatches(userId, folderIds.filter((id) => moduleFor(id)), version,
    (id) => storedOptions(syncKeys, id)?.filterType);
  // an unreadable webmail policy is temporary: Status 8 (a FolderSync now would fail as well)
  if (pim.status === 'error') {
    send(res, [el('Status', PING_STATUS.SERVER_ERROR)]);
    return;
  }
  // a folder that is not the user's (any more), or a hierarchy the device does not have yet
  // (new calendar, class switched on / off) → the device runs FolderSync first
  if (folders.length !== mailIds.length || pim.status === 'hierarchy' || (device && await hierarchyChanged(userId, syncKeys, version))) {
    send(res, [el('Status', PING_STATUS.FOLDER_HIERARCHY_SYNC)]);
    return;
  }
  const watches: PimWatch[] = pim.watches;

  if (device) {
    const params = JSON.stringify({ heartbeat, folders: folderIds });
    if (syncKeys[PING_CACHE_KEY] !== params) {
      // 8.0.0: atomic merge of the Ping key only (no stale write-back of Sync keys).
      await mergeSyncKeys(device.id, { [PING_CACHE_KEY]: params });
    }
  }

  // ── Change detection ────────────────────────────────────────────────────────
  const mailboxIds = [...new Set(folders.map((f) => f.mailboxId))];
  const highest = async (mailboxId: string): Promise<bigint> =>
    (await prisma.mailbox.findUnique({ where: { id: mailboxId }, select: { highestModSeq: true } }))?.highestModSeq ?? 0n;
  // Baseline per folder: the SyncKey the device last received, else "now".
  const baseline = new Map<string, bigint>();
  for (const mailboxId of mailboxIds) {
    const now = (await highest(mailboxId)) + 1n;
    for (const f of folders.filter((x) => x.mailboxId === mailboxId)) {
      const key = syncKeys[f.id];
      const k = key && key !== '0' ? /^(\d{1,20})(?::|$)/.exec(key) : null; // "k" or the cursor "k:id" (sync-window.ts)
      baseline.set(f.id, k ? BigInt(k[1]!) : now);
    }
  }

  async function folderChanged(folderId: string, mailboxId: string, since: bigint): Promise<boolean> {
    const row = await prisma.message.findFirst({ where: { folderId, modSeq: { gte: since } }, select: { id: true } });
    if (row) return true;
    if (!device) return false;
    const moved = await prisma.message.findMany({
      where: { folder: { mailboxId }, modSeq: { gte: since }, folderId: { not: folderId } },
      select: { id: true },
      take: 500,
    });
    return moved.length > 0 && (await knownItems(device.id, folderId, moved.map((m) => m.id))).size > 0;
  }

  const lastChecked = new Map<string, bigint>();
  async function changedFolders(): Promise<string[]> {
    const changed: string[] = [];
    for (const mailboxId of mailboxIds) {
      const hi = await highest(mailboxId);
      if (lastChecked.get(mailboxId) === hi) continue; // nothing new since the last check
      lastChecked.set(mailboxId, hi);
      for (const f of folders.filter((x) => x.mailboxId === mailboxId)) {
        const since = baseline.get(f.id)!;
        if (hi >= since && await folderChanged(f.id, mailboxId, since)) changed.push(f.id);
      }
    }
    for (const w of watches) {
      if (await pimChanged(w, device?.id ?? null, syncKeys[w.collectionId], new Date())) changed.push(w.collectionId);
    }
    return changed;
  }

  // ── Long poll ───────────────────────────────────────────────────────────────
  const deadline = Date.now() + heartbeat * 1000;
  // v7.1.0: credential change → wake up and answer 401; client gone → stop polling.
  // 9.4: ActiveSync switched off → 403.
  // 10.10.11: device blocked / wiped by an admin → Status 1; the next request meets the device policy (129 / 140).
  // (asserted: the terminate callback assigns it, control-flow narrowing cannot see that)
  let revoked = false as false | 'credentials' | 'protocol' | 'device';
  let aborted = false;
  let wake: (() => void) | null = null;
  const unregister = easLiveRequests.register({
    userId,
    credential: auth.credential ?? 'unknown',
    protocol: 'activesync',
    ...(auth.appPasswordId ? { appPasswordId: auth.appPasswordId } : {}),
    terminate: (event) => {
      revoked = event.reason === PROTOCOL_ACCESS_CHANGE ? 'protocol' : event.reason === DEVICE_ACCESS_CHANGE ? 'device' : 'credentials';
      wake?.();
    },
  }, auth.authStartedAt);
  res.once('close', () => { aborted = true; unregister(); wake?.(); });
  // One Ping per user and device (server.ts always passes the DeviceId): end the
  // one still waiting, register this one.
  const pingKey = opts.deviceId !== undefined ? `${userId}\0${opts.deviceId}` : null;
  let superseded = false;
  const supersede = (): void => { superseded = true; wake?.(); };
  if (pingKey !== null) {
    activePings.get(pingKey)?.();
    activePings.set(pingKey, supersede);
  }

  // A change event that arrives during a check is kept: the next check runs without sleeping.
  let signalled = false;
  const waiter = { userId, mailboxIds: new Set(mailboxIds), notify: () => { signalled = true; wake?.(); } };
  pingWaiters.add(waiter);

  let changed: string[] = [];
  try {
    changed = revoked ? [] : await changedFolders();
    while (changed.length === 0 && Date.now() < deadline && !res.writableEnded && !revoked && !aborted && !superseded) {
      if (!signalled) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
          wake = () => { clearTimeout(t); resolve(); };
        });
      }
      wake = null;
      signalled = false;
      if (revoked || aborted || superseded) break;
      changed = await changedFolders();
    }
  } finally {
    pingWaiters.delete(waiter);
    unregister();
    if (pingKey !== null && activePings.get(pingKey) === supersede) activePings.delete(pingKey);
  }

  if (res.writableEnded || aborted) return;

  if (revoked === 'protocol') {
    sendEasDisabled(res);
    return;
  }
  if (revoked === 'device') {
    send(res, [el('Status', PING_STATUS.EXPIRED)]);
    return;
  }
  if (revoked) {
    res.removeHeader('Content-Type');
    res.setHeader('WWW-Authenticate', 'Basic realm="CoreMail ActiveSync"');
    res.status(401).send('Unauthorized');
    return;
  }

  if (changed.length > 0) {
    send(res, [el('Status', PING_STATUS.CHANGES), el('Folders', undefined, changed.map((fid) => el('Folder', fid)))]);
  } else {
    send(res, [el('Status', PING_STATUS.EXPIRED)]);
  }
}
