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
 */
import { lookupProperty } from '../props/bag.js';
import { evaluateRestriction } from '../props/restriction.js';
import { messageSummaryBag } from '../objects/props.js';
import { heldBytes } from '../objects/footprint.js';
import { has, propertyFilter, SyncExtraFlag, SyncFlag, type SyncConfig } from './config.js';
import { deletions, folderChange, messageChange, readStateChanges } from './elements.js';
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
import type { MailStore, MessageSummary, SyncRow } from '../store/types.js';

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

async function contentsDownload(store: MailStore, logon: LogonState, config: SyncConfig, state: IcsState): Promise<DownloadTransfer> {
  const mailboxId = logon.mailbox.mailboxId;
  const highestModSeq = await store.highestModSeq(mailboxId);
  const view = await refreshView(store, logon);
  const record = view.get(config.folderCounter)?.record ?? null;
  const restriction = config.restriction;
  // 10.9.6: plan from a slim read; full summaries only for the changes, read in batches as they are sent.
  // A restriction is evaluated on the full summary, so a restricted download reads it all.
  const messages: SyncRow[] = !record ? [] : restriction ? await store.listMessages(record.id) : await store.listSyncRows(record.id);
  const inScope = (m: SyncRow): boolean => {
    if (!restriction) return true;
    const bag = messageSummaryBag(logon, config.folderCounter, m as MessageSummary);
    return evaluateRestriction(restriction, (t) => lookupProperty(bag, t));
  };
  const input: ContentsInput<SyncRow> = {
    guids: logon.guids, messages, inScope, state, highestModSeq,
    knownClientIds: await knownClientIds(store, logon, state),
    options: {
      normal: has(config.flags, SyncFlag.Normal),
      readState: has(config.flags, SyncFlag.ReadState),
      noDeletions: has(config.flags, SyncFlag.NoDeletions),
      ignoreNoLongerInScope: has(config.flags, SyncFlag.IgnoreNoLongerInScope),
      orderByDeliveryTime: has(config.extraFlags, SyncExtraFlag.OrderByDeliveryTime),
      restricted: restriction !== null,
    },
  };
  const plan = planContents(input);
  const changeCtx = { store, logon, folderCounter: config.folderCounter, config, filter: propertyFilter(config) };
  async function* elements(): AsyncGenerator<FxPiece[]> {
    for (let i = 0; i < plan.changes.length; i += FULL_SUMMARY_BATCH) {
      const batch = plan.changes.slice(i, i + FULL_SUMMARY_BATCH);
      const loaded = restriction || !record ? batch as MessageSummary[] : await store.messagesByRowIds(record.id, batch.map((m) => m.id));
      const full = new Map(loaded.map((m) => [m.id, m]));
      // A change deleted or moved away since the slim read is an empty element: the
      // client's state names its ID, so the next download reports it deleted.
      for (const m of batch) { const f = full.get(m.id); yield f ? await messageChange(changeCtx, f) : []; }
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
    bytes: heldBytes(messages),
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

export function startDownload(store: MailStore, logon: LogonState, config: SyncConfig, state: IcsState): Promise<DownloadTransfer> {
  return config.kind === 'contents' ? contentsDownload(store, logon, config, state) : hierarchyDownload(store, logon, config, state);
}
