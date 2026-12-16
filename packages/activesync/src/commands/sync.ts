import { prisma } from '@coremail/storage/prisma';
import { modifyFlags, setFollowUp, expunge, moveMessages, ensureCounterFloor, loadRawMessage } from '@coremail/storage';
import { FLAG_CONVERSION_ERROR, flagOfMessage, parseClientFlag } from './flag.js';
import { encodeWbxml, el, pel, getText, getChild, CP, type WbxmlElement } from '../wbxml.js';
import { loadSyncWindow, isPrimingSyncKey, parseWindowSize, syncKeyModSeq, PRIMING_SYNC_KEY, type SyncWindowDb } from './sync-window.js';
import {
  parseBodyOptions, chooseBodyPreference, buildEmailProperties, filterCutoff, EAS_ATTACHMENT_SELECT,
  type BodyPreference, type EasAttachment, type EasMessage, type LoadRaw,
} from './body.js';
import { createLogger } from '@coremail/core';
import { ACK_KEY, acknowledgeSyncKey, forgetItems, knownItems, markKnown, recordPending, resetCollection } from './item-state.js';
import { changedSyncKeys, mergeSyncKeys } from './sync-keys.js';
import { applyRequestOptions } from './sync-options.js';
import { HIGHEST_EAS_VERSION, type EasVersion } from '../protocol-version.js';
import { moduleFor } from '../pim/registry.js';
import { syncPimCollection } from '../pim/sync.js';

/** [MS-ASCMD] Sync status values used here. */
export const SYNC_STATUS = {
  SUCCESS: '1',
  INVALID_SYNC_KEY: '3',
  PROTOCOL_ERROR: '4',
  OBJECT_NOT_FOUND: '8',
  INCOMPLETE_REQUEST: '13',
} as const;

/** Response collection for a SyncKey-0 request: new key, Status 1, no Commands. */
export function primingCollection(collectionId: string): WbxmlElement {
  return el('Collection', undefined, [
    el('Class', 'Email'),
    el('SyncKey', PRIMING_SYNC_KEY),
    el('CollectionId', collectionId),
    el('Status', SYNC_STATUS.SUCCESS),
  ]);
}

/** Answer to a Sync without body: the client must send the full request ([MS-ASCMD] Status 13). */
export function emptySyncResponse(): Buffer {
  return encodeWbxml(el('Sync', undefined, [el('Status', SYNC_STATUS.INCOMPLETE_REQUEST)]));
}

/** Original octets for MIME bodies (Type 4) — never the attachment rows of the Sync row. */
export const defaultLoadRaw: LoadRaw = (msg) => {
  const { attachments: _ignored, ...source } = msg;
  return loadRawMessage(source);
};

export interface SyncDeps {
  loadRaw?: LoadRaw;
  now?: () => Date;
}

const log = createLogger('activesync:sync');

/**
 * ApplicationData of one Add (8.0.0). A missing or unreadable raw object (BodyPreference 4
 * = MIME, S/MIME) must not fail the whole Sync with HTTP 500 — the client would retry
 * forever and never get past that folder. Fallback: the stored HTML/text body (no object
 * store access). Only when that fails too is the item left out of this response (logged;
 * it is not recorded as sent).
 */
export async function addProperties(
  msg: EasMessage, pref: BodyPreference, loadRaw: LoadRaw, version: EasVersion, ctx: { userId: string; collectionId: string },
): Promise<WbxmlElement[] | null> {
  try {
    return await buildEmailProperties(msg, pref, loadRaw, version);
  } catch (err) {
    log.warn({ err, userId: ctx.userId, collectionId: ctx.collectionId, messageId: msg.id, bodyType: pref.type },
      'EAS Sync: message body not readable — falling back to the stored text/HTML body');
  }
  const fallback: BodyPreference = {
    type: msg.bodyHtml ? 2 : 1,
    allOrNone: pref.allOrNone,
    ...(pref.truncationSize !== undefined ? { truncationSize: pref.truncationSize } : {}),
    ...(pref.preview !== undefined ? { preview: pref.preview } : {}),
  };
  const noRaw: LoadRaw = async () => { throw new Error('raw message not readable'); };
  try {
    return await buildEmailProperties({ ...msg, smimeMeta: null }, fallback, noRaw, version);
  } catch (err) {
    log.error({ err, userId: ctx.userId, collectionId: ctx.collectionId, messageId: msg.id },
      'EAS Sync: message skipped — properties could not be built');
    return null;
  }
}

async function attachmentsByMessage(ids: string[]): Promise<Map<string, EasAttachment[]>> {
  const map = new Map<string, EasAttachment[]>();
  if (ids.length === 0) return map;
  const rows = await prisma.attachment.findMany({
    where: { messageId: { in: ids } },
    orderBy: { createdAt: 'asc' },
    select: EAS_ATTACHMENT_SELECT,
  });
  for (const r of rows) {
    const list = map.get(r.messageId) ?? [];
    list.push({ id: r.id, filename: r.filename, mimeType: r.mimeType, size: r.size, contentId: r.contentId, inline: r.inline });
    map.set(r.messageId, list);
  }
  return map;
}

const collectionStatus = (collectionId: string, syncKey: string, status: string) => el('Collection', undefined, [
  el('Class', 'Email'),
  el('SyncKey', syncKey),
  el('CollectionId', collectionId),
  el('Status', status),
]);

interface ClientCommandContext {
  deviceRowId: string | null;
  collectionId: string;
  folderName: string;
  mailboxId: string;
  /** airsync:DeletesAsMoves — absent = 1 ([MS-ASCMD]: deleted items go to Deleted Items). */
  deletesAsMoves: boolean;
}

/** airsync:Responses entry for a client Change that failed ([MS-ASCMD] 2.2.3.24). */
function changeResponse(serverId: string, status: string): WbxmlElement {
  return el('Change', undefined, [el('ServerId', serverId), el('Status', status)]);
}

/**
 * Client Change (Read state, 9.4: follow-up Flag) and Delete. Every change bumps the
 * mailbox modSeq through the message store, so IMAP CONDSTORE / JMAP clients see it too;
 * the device's item state is updated so the change is not echoed back in the response.
 * Returns the airsync:Responses entries for changes that were refused.
 */
async function applyClientCommands(commands: WbxmlElement, ctx: ClientCommandContext): Promise<WbxmlElement[]> {
  const { deviceRowId, collectionId, mailboxId } = ctx;
  const responses: WbxmlElement[] = [];
  for (const cmd of commands.children ?? []) {
    if (typeof cmd === 'string') continue;
    const serverId = getText(cmd, 'ServerId');
    if (!serverId) continue;

    if (cmd.name === 'Change') {
      const appData = getChild(cmd, 'ApplicationData');
      const readEl = appData ? getChild(appData, 'Read') : undefined;
      const flagEl = appData ? getChild(appData, 'Flag') : undefined;
      if (!readEl && !flagEl) continue;
      const msg = await prisma.message.findFirst({ where: { id: serverId, folderId: collectionId, deletedAt: null } });
      if (!msg) continue;
      // 9.4: an invalid Flag rejects the whole Change of this item ([MS-ASEMAIL] 3.2.5.4.2)
      const flag = flagEl ? parseClientFlag(flagEl) : null;
      if (flag && !flag.ok) { responses.push(changeResponse(serverId, FLAG_CONVERSION_ERROR)); continue; }
      let modSeq: bigint | undefined;
      if (readEl) {
        // Computed from the flags re-read under the mailbox lock: a concurrent IMAP STORE survives.
        const updated = await prisma.$transaction((tx) => modifyFlags(tx, [serverId], (current) => {
          const rest = current.filter((f) => f !== '\\Seen');
          return readEl.text === '1' ? [...rest, '\\Seen'] : rest;
        }, { mailboxId }));
        modSeq = updated[0]?.modSeq;
      }
      if (flag?.ok) {
        const updated = await prisma.$transaction((tx) => setFollowUp(tx, [serverId], flag.state, { mailboxId }));
        modSeq = updated[0]?.modSeq ?? modSeq;
      }
      if (deviceRowId && modSeq !== undefined) await markKnown(deviceRowId, collectionId, [{ serverId, modSeq }]);
    } else if (cmd.name === 'Delete') {
      const msg = await prisma.message.findFirst({ where: { id: serverId, folderId: collectionId, deletedAt: null } });
      if (msg) {
        const trash = ctx.deletesAsMoves && ctx.folderName !== 'Trash'
          ? await prisma.folder.findFirst({ where: { mailboxId, name: 'Trash' }, select: { id: true } })
          : null;
        // Re-checked in the write: a message another client moved meanwhile stays where it is now.
        const where = { folderId: collectionId, deletedAt: null };
        if (trash) {
          await prisma.$transaction((tx) => moveMessages(tx, [serverId], trash.id, { targetMailboxId: mailboxId, sourceMailboxId: mailboxId, where }));
        } else {
          await prisma.$transaction((tx) => expunge(tx, [serverId], { mailboxId, where }));
        }
      }
      if (deviceRowId) await forgetItems(deviceRowId, collectionId, [serverId]);
    }
  }
  return responses;
}

/**
 * Known ServerIds that left the collection: expunged or moved in the modSeq range
 * [since, upper), plus items whose row no longer exists at all (tombstones removed by the
 * deleted-items purge, other hard deletes — no modSeq marks those). The returned ids get a
 * `Delete`; its commit removes their item-state rows.
 */
export async function departedItems(
  deviceRowId: string, mailboxId: string, collectionId: string, since: bigint, upper: bigint,
  opts: { includeVanished?: boolean } = {},
): Promise<string[]> {
  const out = new Set<string>();
  if (since < upper) {
    const candidates = await prisma.message.findMany({
      where: {
        folder: { mailboxId },
        modSeq: { gte: since, lt: upper },
        OR: [{ deletedAt: { not: null } }, { folderId: { not: collectionId } }],
      },
      select: { id: true },
    });
    if (candidates.length > 0) {
      for (const id of (await knownItems(deviceRowId, collectionId, candidates.map((c) => c.id))).keys()) out.add(id);
    }
  }
  if (opts.includeVanished !== false) for (const id of await vanishedItems(deviceRowId, collectionId)) out.add(id);
  return [...out];
}

/**
 * Committed ServerIds of the collection whose message row no longer exists (purged).
 * One anti-join in the database: only the vanished ids come back, not the device state.
 */
export async function vanishedItems(deviceRowId: string, collectionId: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ serverId: string }>>`
    SELECT i."serverId" FROM "active_sync_items" i
    WHERE i."deviceRowId" = ${deviceRowId} AND i."collectionId" = ${collectionId}
      AND i."pendingKey" = '' AND i."modSeq" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "messages" m WHERE m."id" = i."serverId")`;
  return rows.map((r) => r.serverId);
}

/**
 * Sync command — bidirectional sync of folder contents.
 *
 * Server → client: `Add` for items the device does not hold, `Change` (Read state) for
 * items it holds at an older modSeq, `Delete` for items it holds that were expunged or
 * moved out of the collection; items it already holds at their current modSeq (its own
 * changes) are not sent. FilterType limits `Add` to the age window. `version` selects the
 * item schema (12.1: no Email2 conversation properties, no body Preview).
 * w3: collections of the Calendar, Tasks and Notes classes go to their class module
 * (pim/sync.ts); everything above describes the mail folders.
 */
export async function handleSync(
  body: WbxmlElement,
  userId: string,
  deviceId: string,
  deps: SyncDeps = {},
  version: EasVersion = HIGHEST_EAS_VERSION,
): Promise<Buffer> {
  const loadRaw = deps.loadRaw ?? defaultLoadRaw;
  const now = deps.now ?? (() => new Date());
  const collections = getChild(body, 'Collections');
  if (!collections) {
    return encodeWbxml(el('Sync', undefined, [el('Status', SYNC_STATUS.PROTOCOL_ERROR)]));
  }

  const device = await prisma.activeSyncDevice.findUnique({
    where: { userId_deviceId: { userId, deviceId } },
  });
  const deviceRowId = device?.id ?? null;
  const storedSyncKeys: Record<string, string> = { ...((device?.syncKeys as Record<string, string> | null) ?? {}) };
  const syncKeys: Record<string, string> = { ...storedSyncKeys };
  let syncKeysDirty = false;
  // Sync-level WindowSize applies to every collection without its own
  const requestWindow = getText(body, 'WindowSize') || undefined;

  const responseCollections: WbxmlElement[] = [];

  for (const child of collections.children ?? []) {
    if (typeof child === 'string' || child.name !== 'Collection') continue;

    const collectionId = getText(child, 'CollectionId');
    const clientSyncKey = getText(child, 'SyncKey');
    const commands = getChild(child, 'Commands');

    // w3: calendar, tasks and notes collections (pim/sync.ts)
    if (moduleFor(collectionId)) {
      responseCollections.push(await syncPimCollection(child, {
        userId, deviceRowId, version, syncKeys, now: now(), ...(requestWindow ? { windowSize: requestWindow } : {}),
      }));
      syncKeysDirty = true;
      continue;
    }

    // Verify folder belongs to user
    const folder = await prisma.folder.findFirst({
      where: { id: collectionId, mailbox: { userId } },
    });
    if (!folder) {
      responseCollections.push(collectionStatus(collectionId, clientSyncKey, SYNC_STATUS.OBJECT_NOT_FOUND));
      continue;
    }

    // Body options: from this request, else the sticky ones of the last request.
    // A changed FilterType changes which items the device holds → resync (Status 3).
    const { options: bodyOptions, filterChanged, dirty } = applyRequestOptions(syncKeys, collectionId, parseBodyOptions(child));
    if (dirty) syncKeysDirty = true;

    // SyncKey 0: prime the state only (no Commands) — see PRIMING_SYNC_KEY.
    if (isPrimingSyncKey(clientSyncKey)) {
      syncKeys[collectionId] = PRIMING_SYNC_KEY;
      syncKeys[ACK_KEY(collectionId)] = PRIMING_SYNC_KEY;
      syncKeysDirty = true;
      if (deviceRowId) await resetCollection(deviceRowId, collectionId);
      responseCollections.push(primingCollection(collectionId));
      continue;
    }

    if (filterChanged) {
      responseCollections.push(collectionStatus(collectionId, '0', SYNC_STATUS.INVALID_SYNC_KEY));
      continue;
    }

    // The key must be the last issued (acknowledges that response) or the last
    // acknowledged one (retry after a lost response); anything else → Status 3.
    if (deviceRowId) {
      const ok = await acknowledgeSyncKey(deviceRowId, collectionId, clientSyncKey, syncKeys);
      syncKeysDirty = true;
      if (!ok) {
        responseCollections.push(collectionStatus(collectionId, '0', SYNC_STATUS.INVALID_SYNC_KEY));
        continue;
      }
    }

    const mailboxId = folder.mailboxId;
    const clientResponses = !commands ? [] : await applyClientCommands(commands, {
      deviceRowId, collectionId, mailboxId, folderName: folder.name,
      deletesAsMoves: getText(child, 'DeletesAsMoves') !== '0',
    });

    // Legacy rows may carry Date.now()-sized modSeqs: lift the counter first so the
    // window bound below covers them (one-time per mailbox and process).
    await ensureCounterFloor(prisma, mailboxId);

    // Delta selection on the mailbox modSeq counter (the sync key is a modSeq bound).
    const window = await loadSyncWindow(prisma as unknown as SyncWindowDb, {
      mailboxId, folderId: collectionId, clientSyncKey,
      windowSize: parseWindowSize(getText(child, 'WindowSize') || requestWindow),
    });
    if (window.status === 'invalid') {
      // Status 3: invalid synchronization key → client restarts with SyncKey 0
      responseCollections.push(collectionStatus(collectionId, '0', SYNC_STATUS.INVALID_SYNC_KEY));
      continue;
    }
    const { messages, newSyncKey, moreAvailable } = window;
    syncKeys[collectionId] = newSyncKey;
    syncKeysDirty = true;

    const known = deviceRowId ? await knownItems(deviceRowId, collectionId, messages.map((m) => m.id)) : new Map<string, bigint>();
    const cutoff = filterCutoff(bodyOptions?.filterType, now());
    const adds = messages.filter((m) => !known.has(m.id) && !(cutoff && m.date < cutoff));
    const changes = messages.filter((m) => { const k = known.get(m.id); return k !== undefined && k < m.modSeq; });
    const departed = deviceRowId
      ? await departedItems(deviceRowId, mailboxId, collectionId, syncKeyModSeq(clientSyncKey), syncKeyModSeq(newSyncKey), { includeVanished: false })
      : [];
    // Purged rows: no modSeq marks them, so the SyncKey may not change — the Delete is
    // sent and the item-state rows are removed right away (not via the pending state).
    const vanished = deviceRowId ? (await vanishedItems(deviceRowId, collectionId)).filter((id) => !departed.includes(id)) : [];
    const deletes = [...departed, ...vanished];

    const attachments = await attachmentsByMessage(adds.map((m) => m.id));
    const serverCommands: WbxmlElement[] = [];
    const skipped = new Set<string>();
    for (const row of adds) {
      const { modSeq: _modSeq, ...cols } = row;
      const msg: EasMessage = { ...cols, attachments: attachments.get(row.id) ?? [] };
      const pref = chooseBodyPreference(bodyOptions, msg);
      const props = await addProperties(msg, pref, loadRaw, version, { userId, collectionId });
      if (!props) { skipped.add(msg.id); continue; }
      serverCommands.push(el('Add', undefined, [
        el('ServerId', msg.id),
        el('ApplicationData', undefined, props),
      ]));
    }
    for (const row of changes) {
      serverCommands.push(el('Change', undefined, [
        el('ServerId', row.id),
        el('ApplicationData', undefined, [
          pel(CP.Email, 'Read', row.flags.includes('\\Seen') ? '1' : '0'),
          flagOfMessage(row), // 9.4: follow-up flag
        ]),
      ]));
    }
    for (const id of deletes) serverCommands.push(el('Delete', undefined, [el('ServerId', id)]));

    if (deviceRowId) {
      await recordPending(deviceRowId, collectionId, newSyncKey, [
        ...[...adds.filter((m) => !skipped.has(m.id)), ...changes].map((m) => ({ serverId: m.id, modSeq: m.modSeq })),
        ...departed.map((id) => ({ serverId: id, modSeq: null })),
      ]);
      await forgetItems(deviceRowId, collectionId, vanished);
    }

    responseCollections.push(el('Collection', undefined, [
      el('Class', 'Email'),
      el('SyncKey', newSyncKey),
      el('CollectionId', collectionId),
      el('Status', SYNC_STATUS.SUCCESS),
      ...(moreAvailable ? [el('MoreAvailable', '')] : []),
      ...(serverCommands.length > 0 ? [el('Commands', undefined, serverCommands)] : []),
      ...(clientResponses.length > 0 ? [el('Responses', undefined, clientResponses)] : []),
    ]));
  }

  if (device && syncKeysDirty) {
    // 8.0.0: only the keys this request changed, merged atomically — a parallel Sync of
    // another folder, a FolderSync or a Ping keeps its own keys (no stale write-back).
    await mergeSyncKeys(device.id, changedSyncKeys(storedSyncKeys, syncKeys), { lastSyncAt: new Date() });
  }

  return encodeWbxml(el('Sync', undefined, [
    el('Collections', undefined, responseCollections),
  ]));
}
