/**
 * Folder-associated (FAI) messages (MS-OXCMSG; MS-OXCFOLD contents table with
 * the Associated flag): view settings, categories and other client data kept
 * per folder. CoreMail stores the client's properties as an opaque bag
 * (store: MapiAssociatedMessage) and adds the computed ones (IDs, keys) when
 * it serves them. Named properties are stored by name, so a bag does not depend
 * on the mailbox's ID map (props/named.ts). Recipients and attachments of FAI
 * messages are not kept.
 */
import { makeId, folderEntryId, messageEntryId, objectKey, type StoreGuids } from '../ids.js';
import { changeKey, changeNumberId, downloadPcl, sourceKey } from '../ics/keys.js';
import { NameKind, type NamedPropertyMap, type PropertyName } from '../props/named.js';
import { MessageFlag, ObjectType, PropType, Tag, propIdOf, propTypeOf, tag } from '../props/tags.js';
import { isPropError, type PropValue } from '../props/values.js';
import type { PropertyBag } from '../props/bag.js';
import type { AssociatedRecord } from '../store/types.js';

/** Properties the server computes for every FAI message (never stored). */
const COMPUTED = new Set([
  Tag.Mid, Tag.InstID, Tag.InstanceNum, Tag.RowType, Tag.FolderId, Tag.ParentFolderId, Tag.EntryId, Tag.ParentEntryId,
  Tag.RecordKey, Tag.InstanceKey, Tag.SourceKey, Tag.ParentSourceKey, Tag.ChangeKey, Tag.PredecessorChangeList, Tag.ChangeNumber,
  Tag.Associated, Tag.ObjectType, Tag.CreationTime, Tag.LastModificationTime, Tag.MessageSize,
].map(propIdOf));

const FIRST_NAMED_ID = 0x8000;
const T = PropType;

type StoredName = { k: number; g: string; l?: number; n?: string };
type StoredProp = [tagOrType: number, value: unknown, name?: StoredName];

function encodeValue(type: number, v: PropValue): unknown {
  const one = (x: unknown): unknown => {
    if (Buffer.isBuffer(x)) return x.toString('base64');
    if (typeof x === 'bigint') return x.toString();
    if (x instanceof Date) return x.getTime();
    return x;
  };
  return type & 0x1000 ? (v as readonly unknown[]).map(one) : one(v);
}

function decodeValue(type: number, v: unknown): PropValue {
  const single = type & ~0x1000;
  const one = (x: unknown): unknown => {
    if (single === T.Binary || single === T.ServerId || single === T.Guid) return Buffer.from(String(x), 'base64');
    if (single === T.Integer64 || single === T.Currency) return BigInt(String(x));
    if (single === T.Time) return new Date(Number(x));
    return x;
  };
  return (type & 0x1000 ? (v as unknown[]).map(one) : one(v)) as PropValue;
}

/** The client's properties of a FAI message, serialized (named properties by name). */
export function encodeAssociated(bag: PropertyBag, named: NamedPropertyMap): Buffer {
  const out: StoredProp[] = [];
  for (const [t, v] of bag) {
    const id = propIdOf(t);
    if (isPropError(v) || COMPUTED.has(id)) continue;
    const value = encodeValue(propTypeOf(t), v);
    if (id < FIRST_NAMED_ID) { out.push([t, value]); continue; }
    const n = named.nameOf(id);
    if (!n || n.kind === NameKind.None) continue;
    out.push([propTypeOf(t), value, { k: n.kind, g: n.guid.toString('hex'), ...(n.lid !== undefined ? { l: n.lid } : {}), ...(n.name !== undefined ? { n: n.name } : {}) }]);
  }
  return Buffer.from(JSON.stringify(out), 'utf8');
}

export function decodeAssociated(data: Buffer, named: NamedPropertyMap): PropertyBag {
  const bag: PropertyBag = new Map();
  let list: StoredProp[];
  try { list = JSON.parse(data.toString('utf8')) as StoredProp[]; } catch { return bag; }
  for (const [t, v, n] of list) {
    if (!n) { bag.set(t, decodeValue(propTypeOf(t), v)); continue; }
    const name: PropertyName = { kind: n.k, guid: Buffer.from(n.g, 'hex'), ...(n.l !== undefined ? { lid: n.l } : {}), ...(n.n !== undefined ? { name: n.n } : {}) };
    const id = named.lookup(name, true);
    if (typeof id === 'number') bag.set(tag(id, t), decodeValue(t, v));
  }
  return bag;
}

/**
 * A stored FAI message with its computed properties (contents table row, RopOpenMessage).
 * 10.14.0: `normalIn` = the folder of a normal message kept in this store (Freebusy Data, whose
 * messages are stored under ids.ts FREEBUSY_ITEMS_KEY): served as a normal message of that folder.
 */
export function associatedBag(guids: StoreGuids, named: NamedPropertyMap, r: AssociatedRecord, normalIn?: bigint): PropertyBag {
  const bag = decodeAssociated(r.props, named);
  const folder = normalIn ?? r.folderCounter;
  const associated = normalIn === undefined;
  const stored = bag.get(Tag.MessageFlags);
  const flags = (typeof stored === 'number' ? stored : MessageFlag.Read) & ~MessageFlag.Unsent;
  bag.set(Tag.MessageFlags, associated ? flags | MessageFlag.Associated : flags & ~MessageFlag.Associated);
  bag.set(Tag.Mid, makeId(r.counter));
  bag.set(Tag.InstID, makeId(r.counter));
  bag.set(Tag.InstanceNum, 0);
  bag.set(Tag.RowType, 1);
  bag.set(Tag.FolderId, makeId(folder));
  bag.set(Tag.ParentFolderId, makeId(folder));
  bag.set(Tag.EntryId, messageEntryId(guids, folder, r.counter));
  bag.set(Tag.ParentEntryId, folderEntryId(guids, folder));
  bag.set(Tag.RecordKey, messageEntryId(guids, folder, r.counter));
  bag.set(Tag.InstanceKey, objectKey('fai-instance', r.counter.toString()));
  bag.set(Tag.SourceKey, sourceKey(guids, r.counter));
  bag.set(Tag.ParentSourceKey, sourceKey(guids, folder));
  // 10.11: the stored version's change number (mailbox modSeq counter), as for stored mail
  bag.set(Tag.ChangeKey, changeKey(guids, r.changeNumber));
  bag.set(Tag.PredecessorChangeList, downloadPcl(guids, { modSeq: r.changeNumber, pcl: r.pcl }));
  bag.set(Tag.ChangeNumber, changeNumberId(r.changeNumber));
  bag.set(Tag.Associated, associated);
  bag.set(Tag.ObjectType, ObjectType.Message);
  bag.set(Tag.CreationTime, r.createdAt);
  bag.set(Tag.LastModificationTime, r.updatedAt);
  bag.set(Tag.MessageSize, r.props.length);
  return bag;
}
