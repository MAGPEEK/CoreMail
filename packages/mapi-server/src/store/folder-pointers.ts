/**
 * 10.10.18: entry IDs a desktop client sets on the root folder and the Inbox to
 * find the folders it creates itself (MS-OXOSFLD: RSS Feeds, Sync Issues and its
 * subfolders, Conversation Action / Quick Step settings). Without them the client
 * creates those folders again on every start. Kept per mailbox in Redis (hash
 * `mapi:folder-pointers:<mailboxId>`, field = property tag), returned on both folders.
 */
import { Tag } from '../props/tags.js';

export type FolderPointerValue = Buffer | readonly Buffer[];

/** The only tags a client may store (the folders the server provides itself keep their computed IDs). */
export const POINTER_TAGS: ReadonlySet<number> = new Set([Tag.AdditionalRenEntryIds, Tag.AdditionalRenEntryIdsEx, Tag.FreeBusyEntryIds]);
const MAX_BINARY = 4096;
const MAX_ENTRIES = 16;
const MAX_ENTRY = 512;

/** The storable pointer values of a property set (other tags and oversized values are dropped). */
export function pointerValues(values: ReadonlyArray<{ tag: number; value: unknown }>): Map<number, FolderPointerValue> {
  const out = new Map<number, FolderPointerValue>();
  for (const { tag, value } of values) {
    if (!POINTER_TAGS.has(tag)) continue;
    if (Buffer.isBuffer(value) && value.length <= MAX_BINARY) out.set(tag, value);
    else if (Array.isArray(value) && value.length <= MAX_ENTRIES && value.every((b) => Buffer.isBuffer(b) && b.length <= MAX_ENTRY)) {
      out.set(tag, value as Buffer[]);
    }
  }
  return out;
}

/**
 * 10.23: the folder EntryIDs of PidTagAdditionalRenEntryIds that name a client's sync helper
 * folders (MS-OXOSFLD 2.2.4: 0 Conflicts, 1 Sync Issues, 2 Local Failures, 3 Server Failures;
 * 4 is the Junk folder the server provides). Empty entries are left out.
 */
export function syncIssueEntryIds(pointers: ReadonlyMap<number, FolderPointerValue>): Buffer[] {
  const v = pointers.get(Tag.AdditionalRenEntryIds);
  return Array.isArray(v) ? (v as readonly Buffer[]).slice(0, 4).filter((b) => b.length > 0) : [];
}

// MS-OXOSFLD 2.2.5.1: 0x8006 conversation action settings; 0x8007 is reserved there, clients name their Quick Step folder in it
const SETTINGS_PERSIST_IDS: ReadonlySet<number> = new Set([0x8006, 0x8007]);
const ELEMENT_ENTRY_ID = 0x0001; // RSF_ELID_ENTRYID, MS-OXOSFLD 2.2.5.2

/**
 * 12.6.3: the folder EntryIDs of PidTagAdditionalRenEntryIdsEx (MS-OXOSFLD 2.2.5: PersistData blocks
 * of PersistElements) that name a client's settings folders. Other blocks (RSS Feeds, Suggested
 * Contacts, …) hold content of the user and are left out; damaged data ends the list.
 */
export function settingsEntryIds(pointers: ReadonlyMap<number, FolderPointerValue>): Buffer[] {
  const v = pointers.get(Tag.AdditionalRenEntryIdsEx);
  if (!Buffer.isBuffer(v)) return [];
  return idSizeData(v).filter((block) => SETTINGS_PERSIST_IDS.has(block.id))
    .flatMap((block) => idSizeData(block.data)).filter((e) => e.id === ELEMENT_ENTRY_ID && e.data.length > 0)
    .map((e) => e.data);
}

/** The records (2-byte ID, 2-byte size, data) of a buffer; ID 0 is the end mark, a record past the end is dropped. */
function idSizeData(b: Buffer): Array<{ id: number; data: Buffer }> {
  const out: Array<{ id: number; data: Buffer }> = [];
  for (let at = 0; at + 4 <= b.length;) {
    const id = b.readUInt16LE(at);
    const end = at + 4 + b.readUInt16LE(at + 2);
    if (id === 0 || end > b.length) break;
    out.push({ id, data: b.subarray(at + 4, end) });
    at = end;
  }
  return out;
}

/** Stable digest of stored pointers (part of the Inbox change number, so cached clients download them). */
export function pointerDigest(pointers: ReadonlyMap<number, FolderPointerValue>): string {
  return [...pointers.keys()].sort((a, b) => a - b)
    .map((t) => `${t}:${[pointers.get(t)!].flat().map((b) => b.toString('hex')).join(',')}`).join(';');
}

export interface FolderPointerRedis {
  hgetall(key: string): Promise<Record<string, string>>;
  hset(key: string, values: Record<string, string>): Promise<unknown>;
}

export interface FolderPointerStore {
  get(mailboxId: string): Promise<Map<number, FolderPointerValue>>;
  set(mailboxId: string, values: ReadonlyMap<number, FolderPointerValue>): Promise<void>;
}

// shortcut: Redis only; after a Redis loss the client creates its helper folders once more. Move to the database if that matters.
export function createRedisFolderPointerStore(redis: () => FolderPointerRedis): FolderPointerStore {
  const key = (mailboxId: string): string => `mapi:folder-pointers:${mailboxId}`;
  return {
    async get(mailboxId) {
      const out = new Map<number, FolderPointerValue>();
      for (const [field, json] of Object.entries(await redis().hgetall(key(mailboxId)))) {
        const tag = Number(field);
        if (!POINTER_TAGS.has(tag)) continue;
        try {
          const v = JSON.parse(json) as string | string[];
          out.set(tag, Array.isArray(v) ? v.map((s) => Buffer.from(s, 'base64')) : Buffer.from(v, 'base64'));
        } catch { /* a damaged entry is ignored; the client writes it again */ }
      }
      return out;
    },
    async set(mailboxId, values) {
      if (values.size === 0) return;
      const fields: Record<string, string> = {};
      for (const [tag, v] of values) {
        fields[String(tag)] = JSON.stringify(Buffer.isBuffer(v) ? v.toString('base64') : (v as readonly Buffer[]).map((b) => b.toString('base64')));
      }
      await redis().hset(key(mailboxId), fields);
    },
  };
}
