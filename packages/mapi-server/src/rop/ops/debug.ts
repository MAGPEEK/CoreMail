/**
 * 10.14.1: descriptions of server objects and property tags for debug logs — which
 * object a client reads, which properties it asks for and which of them the server
 * does not have. Identifiers, classes and sizes only, never message content.
 */
import { createLogger } from '@coremail/core';
import { stringProp } from '../../props/bag.js';
import { NameKind, type NamedPropertyMap } from '../../props/named.js';
import { Tag } from '../../props/tags.js';
import type { ServerObject, TableSource } from '../../objects/state.js';

export const ropLog: ReturnType<typeof createLogger> = createLogger('mapi:rop');

const hex = (n: number | bigint, width = 0): string => `0x${n.toString(16).padStart(width, '0')}`;

/** A property tag; a named property with the start of its set GUID and its LID or name. */
export function describeTag(named: NamedPropertyMap, t: number): string {
  const id = (t >>> 16) & 0xffff;
  const n = id >= 0x8000 ? named.nameOf(id) : undefined;
  if (!n || n.kind === NameKind.None) return hex(t >>> 0, 8);
  return `${hex(t >>> 0, 8)}(${n.guid.toString('hex').slice(0, 8)}:${n.kind === NameKind.Lid ? hex(n.lid ?? 0) : n.name})`;
}

export function describeSource(src: TableSource): string {
  if (src.kind === 'contents') return `contents(${src.folderCounter}${src.associated ? ',associated' : ''})`;
  if (src.kind === 'hierarchy') return `hierarchy(${src.folderCounter})`;
  return src.kind;
}

export function describeObject(o: ServerObject): string {
  switch (o.kind) {
    case 'folder': return `folder(${o.counter})`;
    case 'table': return `table:${describeSource(o.table.source)}`;
    case 'message': {
      const m = o.message;
      const kind = m.embeddedIn ? 'embedded' : m.associated ? 'associated' : m.appointment ? 'appointment' : 'message';
      const stored = m.appointment ? m.appointment.record !== null : m.summary !== null;
      return `${kind}(folder ${m.folderCounter}, mid ${hex(m.counter)}, ${stringProp(m.props, Tag.MessageClass) ?? '?'}, ${stored ? 'stored' : 'not stored'}${m.readOnly ? ', read-only' : ''})`;
    }
    case 'attachment': return `attachment(${o.attachment.num} of mid ${hex(o.message.counter)})`;
    case 'stream': return `stream(${hex(o.stream.tag >>> 0, 8)})`;
    default: return o.kind;
  }
}
