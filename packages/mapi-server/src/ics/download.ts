/**
 * A synchronization download (MS-OXCFXICS 3.2.5.9.1): on the first
 * RopFastTransferSourceGetBuffer the scope is read (folder list or the
 * folder's messages, the mailbox modSeq first), the differences are planned
 * against the uploaded initial state (plan.ts) and the stream is produced
 * element by element:
 *   contents:  *messageChange [deletions] [readStateChanges] state IncrSyncEnd
 *   hierarchy: *folderChange  [deletions] state IncrSyncEnd
 * The checkpoint state (RopSynchronizationGetTransferState) reflects the
 * elements handed out so far.
 * 10.11: every contents download lists the folder's FAI messages (sent with
 * SynchronizationFlags FAI); a calendar folder's messages are its appointments,
 * versioned by the change numbers the store keeps per event version.
 * 10.16.0: the Contacts folder's messages are its contacts, versioned the same way per contact version.
 */
import { createLogger } from '@coremail/core';
import { lookupProperty } from '../props/bag.js';
import { evaluateRestriction } from '../props/restriction.js';
import { messageSummaryBag } from '../objects/props.js';
import { appointmentOf } from '../objects/appointment.js';
import { associatedBag } from '../objects/associated.js';
import { APPOINTMENT_COUNTER_RANGE, CONTACT_COUNTER_RANGE, FREEBUSY_ITEMS_KEY } from '../ids.js';
import { contactOf } from '../objects/contact.js';
import { contactItems } from '../rop/ops/contacts.js';
import { countersOf } from '../rop/ops/calendar.js';
import { heldBytes } from '../objects/footprint.js';
import { has, propertyFilter, SyncExtraFlag, SyncFlag, type SyncConfig } from './config.js';
import { deletions, folderChange, messageChange, objectChange, readStateChanges } from './elements.js';
import { FxWriter, Marker, type FxPiece } from './fx-stream.js';
import { contains, intersect, rangesOf } from './globset.js';
import { LOCAL_ID_RANGE, messageCounter } from './keys.js';
import {
  contentsStateAfter, hierarchyStateAfter, isRead, planContents, planHierarchy,
  type ContentsInput, type HierarchyInput,
} from './plan.js';
import { FastTransferSource } from './transfer.js';
import { writeState, type IcsState } from './state.js';
import { refreshView } from '../rop/ops/common.js';
import type { LogonState } from '../objects/state.js';
import type { AssociatedRecord, CalendarEventRecord, ContactRecord, MailStore, MessageSummary, SyncRow } from '../store/types.js';
import type { PropertyBag } from '../props/bag.js';

const log = createLogger('mapi:ics');

/** 10.16.3 (debug): which folder a download covers and what it sends (change numbers capped at 20). */
function logPlan(folderCounter: bigint, kind: SyncConfig['kind'], state: IcsState, logon: LogonState, fields: Record<string, unknown>): void {
  if (!log.isLevelEnabled('debug')) return;
  const seenUpTo = state.cnsetSeen.ranges(logon.guids.replica).at(-1)?.high.toString() ?? null;
  log.debug({ folder: folderCounter.toString(), kind, seenUpTo, ...fields }, 'ICS download planned');
}

export interface DownloadTransfer {
  source: FastTransferSource;
  /** The ICS state matching what was handed out so far. */
  checkpoint(): IcsState;
  /** Approximate bytes the planned download holds (session memory budget, objects/footprint.ts). */
  bytes: number;
}

function tail(parts: FxPiece[][], state: IcsState, kind: SyncConfig['kind']): FxPiece[] {
  const w = new FxWriter();
  writeState(w, state, kind, true);
  w.marker(Marker.IncrSyncEnd);
  return [...parts.flat(), ...w.pieces];
}

/**
 * Client-assigned IDs of the client's IdsetGiven the server knows: IDs objects
 * kept (live or retired, MapiObject) and IDs it replaced by server IDs.
 */
async function knownClientIds(store: MailStore, logon: LogonState, state: IcsState): Promise<Set<bigint>> {
  const mailboxId = logon.mailbox.mailboxId;
  const clientRanges = intersect(state.idsetGiven.ranges(logon.guids.replica), [LOCAL_ID_RANGE]);
  if (clientRanges.length === 0) return new Set();
  const [assigned, replaced] = await Promise.all([store.assignedClientIds(mailboxId, clientRanges), store.replacedLocalIds(mailboxId)]);
  return new Set([...assigned, ...[...replaced].filter((id) => contains(clientRanges, id))]);
}

/** Full message summaries read per query while the changes are sent. */
const FULL_SUMMARY_BATCH = 200;

/** 10.11: an appointment or FAI message as a plan row (modSeq = its change number, clientId = its ID). */
const objectRow = (id: string, counter: bigint, changeNumber: bigint, createdAt: Date): SyncRow => (
  { id, uid: 0, flags: ['\\Seen'], modSeq: changeNumber, createdAt, clientId: counter }
);

/** 10.11: the appointments of a calendar as plan rows, in creation order. */
async function calendarRows(store: MailStore, logon: LogonState, calendarId: string): Promise<SyncRow[]> {
  // change numbers first: an event created in between has a newer one than the mailbox modSeq read before
  const cns = await store.calendarChangeNumbers(logon.mailbox, calendarId);
  const { keys, counters } = await countersOf(store, logon);
  return keys.filter((k) => k.calendarId === calendarId && cns.has(k.id)).map((k) => objectRow(k.id, counters.get(k.id)!, cns.get(k.id)!, new Date(0)));
}

/** 10.16.0: the contacts of the address book as plan rows, in creation order. */
async function contactRows(store: MailStore, logon: LogonState): Promise<SyncRow[]> {
  const cns = await store.contactChangeNumbers(logon.mailbox);
  return [...(await contactItems(store, logon)).byId].filter(([id]) => cns.has(id)).map(([id, counter]) => objectRow(id, counter, cns.get(id)!, new Date(0)));
}

async function contentsDownload(store: MailStore, logon: LogonState, config: SyncConfig, state: IcsState, now: Date): Promise<DownloadTransfer> {
  const mailboxId = logon.mailbox.mailboxId;
  const highestModSeq = await store.highestModSeq(mailboxId);
  const view = await refreshView(store, logon);
  const node = view.get(config.folderCounter);
  const record = node?.record ?? null;
  const calendar = node?.calendar ?? null;
  const book = node?.contacts ?? null;
  const restriction = config.restriction;
  // 10.18.0: a folder gone from the view (a deleted placeholder) sends nothing, not even FAI messages left under its counter
  const fai = new Map(node ? (await store.listAssociated(mailboxId, config.folderCounter)).map((r) => [`fai:${r.counter}`, r]) : []);
  const faiRows = [...fai.values()].map((r) => objectRow(`fai:${r.counter}`, r.counter, r.changeNumber, r.createdAt));
  // 10.14.0: Freebusy Data's normal messages (the Delegate Information object) are property bags like FAI messages
  const bags = new Map<string, AssociatedRecord>(node?.special === 'freebusy'
    ? (await store.listAssociated(mailboxId, FREEBUSY_ITEMS_KEY)).map((r) => [`fb:${r.counter}`, r] as const) : []);
  const bagOf = (r: AssociatedRecord): PropertyBag => associatedBag(logon.guids, logon.named, r, config.folderCounter);
  // 10.9.6: plan from a slim read; full summaries only for the changes, read in batches as they are sent.
  // A restriction is evaluated on the full summary, so a restricted download reads it all.
  const messages: SyncRow[] = calendar ? await calendarRows(store, logon, calendar.id)
    : book ? await contactRows(store, logon)
    : bags.size > 0 ? [...bags].map(([id, r]) => objectRow(id, r.counter, r.changeNumber, r.createdAt))
    : !record ? [] : restriction ? await store.listMessages(record.id) : await store.listSyncRows(record.id);
  // shortcut: a restricted calendar download reads every event of the calendar up front.
  const events = calendar && restriction ? await store.calendarEvents(logon.mailbox, messages.map((m) => m.id)) : [];
  const eventBags = new Map(events.map((e) => [e.id, appointmentOf(logon, config.folderCounter, 0n, e, now)?.props ?? new Map()]));
  const contacts = book && restriction ? await store.contacts(logon.mailbox, messages.map((m) => m.id)) : [];
  for (const c of contacts) eventBags.set(c.id, contactOf(logon, config.folderCounter, 0n, c));
  const inScope = (m: SyncRow): boolean => {
    if (!restriction) return true;
    const fb = bags.get(m.id);
    const bag: PropertyBag = calendar || book ? eventBags.get(m.id) ?? new Map() : fb ? bagOf(fb) : messageSummaryBag(logon, config.folderCounter, m as MessageSummary);
    return evaluateRestriction(restriction, (t) => lookupProperty(bag, t));
  };
  const input: ContentsInput<SyncRow> = {
    guids: logon.guids, messages, inScope, state, highestModSeq,
    knownClientIds: await knownClientIds(store, logon, state),
    associated: faiRows,
    ...(calendar ? { serverRanges: [APPOINTMENT_COUNTER_RANGE] } : book ? { serverRanges: [CONTACT_COUNTER_RANGE] } : node?.special === 'freebusy' ? { serverRanges: [] } : {}),
    options: {
      associated: has(config.flags, SyncFlag.FAI),
      rewrites: calendar !== null || book !== null || bags.size > 0,
      normal: has(config.flags, SyncFlag.Normal),
      readState: has(config.flags, SyncFlag.ReadState),
      noDeletions: has(config.flags, SyncFlag.NoDeletions),
      ignoreNoLongerInScope: has(config.flags, SyncFlag.IgnoreNoLongerInScope),
      orderByDeliveryTime: has(config.extraFlags, SyncExtraFlag.OrderByDeliveryTime),
      restricted: restriction !== null,
    },
  };
  const plan = planContents(input);
  logPlan(config.folderCounter, 'contents', state, logon, {
    highestModSeq: highestModSeq.toString(), changes: plan.changes.length,
    changeNumbers: plan.changes.slice(0, 20).map((m) => m.modSeq.toString()), readChanges: plan.readChanges.length, deletedRanges: plan.deleted.length,
  });
  const changeCtx = { store, logon, folderCounter: config.folderCounter, config, filter: propertyFilter(config) };
  const faiChange = (r: AssociatedRecord): FxPiece[] => objectChange(changeCtx, {
    counter: r.counter, bag: associatedBag(logon.guids, logon.named, r), recipients: [], attachments: [], associated: true,
    changeNumber: r.changeNumber, lastModified: r.updatedAt, size: r.props.length,
  });
  const appointmentChange = (m: SyncRow, e: CalendarEventRecord): FxPiece[] => {
    const a = appointmentOf(logon, config.folderCounter, m.clientId!, e, now);
    return a ? objectChange(changeCtx, {
      counter: m.clientId!, bag: a.props, recipients: a.recipients, attachments: a.attachments, associated: false,
      changeNumber: e.changeNumber, lastModified: e.updatedAt, size: Buffer.byteLength(e.icalData),
    }) : [];
  };
  const contactChange = (m: SyncRow, c: ContactRecord): FxPiece[] => objectChange(changeCtx, {
    counter: m.clientId!, bag: contactOf(logon, config.folderCounter, m.clientId!, c), recipients: [], attachments: [], associated: false,
    changeNumber: c.changeNumber, lastModified: c.updatedAt, size: Buffer.byteLength(c.vcardData),
  });
  async function* elements(): AsyncGenerator<FxPiece[]> {
    for (let i = 0; i < plan.changes.length; i += FULL_SUMMARY_BATCH) {
      const batch = plan.changes.slice(i, i + FULL_SUMMARY_BATCH);
      const normal = batch.filter((m) => !plan.associated.has(m));
      const loaded: Array<MessageSummary | CalendarEventRecord | ContactRecord> = calendar
        ? (events.length > 0 ? events : await store.calendarEvents(logon.mailbox, normal.map((m) => m.id)))
        : book ? (contacts.length > 0 ? contacts : await store.contacts(logon.mailbox, normal.map((m) => m.id)))
        : restriction || !record ? normal as MessageSummary[] : await store.messagesByRowIds(record.id, normal.map((m) => m.id));
      const full = new Map(loaded.map((m) => [m.id, m]));
      // A change deleted or moved away since the slim read is an empty element: the
      // client's state names its ID, so the next download reports it deleted.
      for (const m of batch) {
        if (plan.associated.has(m)) { yield faiChange(fai.get(m.id)!); continue; }
        const fb = bags.get(m.id);
        if (fb) {
          yield objectChange(changeCtx, {
            counter: fb.counter, bag: bagOf(fb), recipients: [], attachments: [], associated: false,
            changeNumber: fb.changeNumber, lastModified: fb.updatedAt, size: fb.props.length,
          });
          continue;
        }
        const f = full.get(m.id);
        if (!f) yield [];
        else yield calendar ? appointmentChange(m, f as CalendarEventRecord) : book ? contactChange(m, f as ContactRecord) : await messageChange(changeCtx, f as MessageSummary);
      }
    }
    const reads = plan.readChanges.filter(isRead).map(messageCounter);
    const unreads = plan.readChanges.filter((m) => !isRead(m)).map(messageCounter);
    yield tail([
      deletions(logon, plan.deleted, plan.noLongerInScope),
      readStateChanges(logon, rangesOf(reads), rangesOf(unreads)),
    ], contentsStateAfter(input, plan, plan.changes.length, true), 'contents');
  }
  const source = new FastTransferSource(elements(), plan.changes.length + 1);
  return {
    source,
    checkpoint: () => contentsStateAfter(input, plan, Math.min(source.completed, plan.changes.length), source.finished),
    bytes: heldBytes(messages) + heldBytes(events) + heldBytes(contacts) + [...fai.values(), ...bags.values()].reduce((n, r) => n + r.props.length, 0),
  };
}

async function hierarchyDownload(store: MailStore, logon: LogonState, config: SyncConfig, state: IcsState): Promise<DownloadTransfer> {
  const view = await refreshView(store, logon);
  const input: HierarchyInput = {
    guids: logon.guids, view, root: config.folderCounter, state,
    noDeletions: has(config.flags, SyncFlag.NoDeletions),
    knownClientIds: await knownClientIds(store, logon, state),
  };
  const plan = planHierarchy(input);
  logPlan(config.folderCounter, 'hierarchy', state, logon, { changes: plan.changes.length, deletedRanges: plan.deleted.length });
  function* elements(): Generator<FxPiece[]> {
    for (const node of plan.changes) yield folderChange(logon, node, config.folderCounter, config);
    yield tail([deletions(logon, plan.deleted, [])], hierarchyStateAfter(input, plan, plan.changes.length, true), 'hierarchy');
  }
  const source = new FastTransferSource(elements(), plan.changes.length + 1);
  return {
    source,
    checkpoint: () => hierarchyStateAfter(input, plan, Math.min(source.completed, plan.changes.length), source.finished),
    bytes: 0, // the plan holds folder nodes of the logon's view, not copies
  };
}

export function startDownload(store: MailStore, logon: LogonState, config: SyncConfig, state: IcsState, now = new Date()): Promise<DownloadTransfer> {
  return config.kind === 'contents' ? contentsDownload(store, logon, config, state, now) : hierarchyDownload(store, logon, config, state);
}
