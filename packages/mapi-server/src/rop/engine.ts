/**
 * Executes a ROP input buffer (MS-OXCROPS 3.2.5):
 *
 *  1. Every ROP request is parsed first; an unknown RopId or a malformed request
 *     fails the whole Execute with ecRpcFormat (3.2.5.1) — nothing is executed.
 *  2. ROPs run in order; responses are written in the same order. RopRelease has
 *     no response. A handler failure (RopError) becomes that ROP's failure
 *     response; the following ROPs still run.
 *  3. Output space: each ROP gets the room left after keeping enough space for a
 *     RopBufferTooSmall that carries the unexecuted requests (3.2.4.3). When a
 *     response does not fit, RopBufferTooSmall (SizeNeeded + the unexecuted
 *     request bytes) ends the buffer and the remaining ROPs are not executed —
 *     unless the response could not fit into any output buffer: then that ROP
 *     fails with ecBufferTooSmall and the following ROPs still run.
 *  4. The handle table is returned with the new handles at the output indexes.
 */
import { createLogger } from '@coremail/core';
import { BufferReader, WireFormatError } from '../wire/reader.js';
import { BufferWriter } from '../wire/writer.js';
import { MAX_EXTENDED_PAYLOAD } from '../wire/extended-buffer.js';
import { Ec, RopError, RopId } from './codes.js';
import { buildRopOutput, outputOverhead, parseRopInput } from './buffer.js';
import { failureResponse, NeedsMoreSpace, type RopContext, type RopDef, type RopHead } from './context.js';
import { forgetViews, memoizeViews } from './ops/common.js';
import { saveNamedProperties } from '../props/named.js';
import type { MapiSession } from '../session/session.js';
import type { MailStore } from '../store/types.js';

const log = createLogger('mapi:rop');

/** Smallest output space worth trying a ROP with (header + a few fields). */
const MIN_ROP_SPACE = 16;
/** RopBufferTooSmall: RopId (1) + SizeNeeded (2). */
const TOO_SMALL_HEADER = 3;

/**
 * 10.10.7: most ROPs (RopRelease not counted) one Execute runs, and most folder-list /
 * message-list loads it may trigger (≈ 32 table or folder ROPs). Past either, the buffer
 * ends with RopBufferTooSmall carrying the rest — the client sends those in its next
 * Execute, so a crafted 32 KB buffer cannot run thousands of full folder loads.
 */
export const MAX_ROPS_PER_EXECUTE = 256;
export const MAX_LOADS_PER_EXECUTE = 64;

const LOAD_METHODS = new Set<PropertyKey>(['listFolders', 'listMessages', 'listSyncRows']);

/**
 * 10.11.1: MailStore methods that only read. Any other call (a write, or a method added
 * later) drops the views memoized for this Execute (ops/common.ts refreshView).
 */
const READ_METHODS = new Set<PropertyKey>([
  ...LOAD_METHODS, 'listDirectory', 'resolveLogon', 'resolveLegacyDn', 'messagesByRowIds', 'findMessage', 'loadContent',
  'loadAttachment', 'submissionLimits', 'highestModSeq', 'messagesCreatedSince', 'replacedLocalIds', 'isDeletedFolder', 'folderPointers',
  'localIdsHandedOutBelow', 'findMessagesByCounters', 'messageByRowId', 'clientIdOwner', 'assignedClientIds', 'foreignAccess',
  'listCalendars', 'calendarEventKeys', 'calendarEvents', 'calendarChangeNumbers', 'findCalendarEventByUid',
  'contactBook', 'contactKeys', 'contacts', 'contactChangeNumbers',
  'listAssociated', 'associatedCounts', 'namedProperties',
]);

/** Slower Executes are logged at info level with their slowest ROPs. */
export const SLOW_EXECUTE_MS = 500;

/** The store with its folder/message-list loads counted in `loads.n` (methods keep the store as `this`). */
function countingStore(store: MailStore, loads: { n: number }): MailStore {
  return new Proxy(store, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (LOAD_METHODS.has(prop)) loads.n++;
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!READ_METHODS.has(prop)) {
          // Before and after the write: a view loaded meanwhile is not kept either.
          const forget = (): void => forgetViews(receiver as MailStore);
          forget();
          if (result instanceof Promise) void result.then(forget, forget);
        }
        return result;
      };
    },
  });
}

interface ParsedRop { def: RopDef; req: object & RopHead; raw: Buffer }

/** Debug view of a request: scalars and short strings, sizes of buffers (no content). */
export function describeRequest(req: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(req)) {
    if (typeof v === 'bigint') out[k] = '0x' + v.toString(16);
    else if (Buffer.isBuffer(v)) out[k] = `<${v.length} bytes>`;
    // 10.14.0: a whole legacy DN (the CoreMail prefix alone is 80 characters, the id follows)
    else if (typeof v === 'string') out[k] = v.slice(0, 256);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

export type RopRegistry = ReadonlyMap<number, RopDef>;

export function parseRops(ropsList: Buffer, registry: RopRegistry): ParsedRop[] {
  const r = new BufferReader(ropsList);
  const out: ParsedRop[] = [];
  while (!r.atEnd) {
    const start = r.position;
    const ropId = r.u8();
    const def = registry.get(ropId);
    if (!def) throw new WireFormatError(`unsupported RopId 0x${ropId.toString(16).padStart(2, '0')}`);
    const logonId = r.u8();
    const req = { ...def.parse(r), ropId, logonId };
    out.push({ def, req, raw: ropsList.subarray(start, r.position) });
  }
  return out;
}

/** The two log levels the Execute timings use (pino logger; tests pass a recorder). */
export interface ExecuteLog {
  info(obj: object, msg: string): void;
  debug(obj: object, msg: string): void;
}

export interface ExecuteDeps {
  session: MapiSession;
  store: MailStore;
  registry: RopRegistry;
  now?: () => Date;
  /** Milliseconds for the Execute timings (default performance.now). */
  clock?: () => number;
  /** Logger for the Execute timings (default mapi:rop). */
  log?: ExecuteLog;
  /**
   * Responses appended after the last ROP response (RopNotify / RopPending,
   * MS-OXCROPS 3.2.4.1), given the bytes left; not called when the buffer
   * ended with RopBufferTooSmall.
   */
  tail?: (room: number) => Buffer;
}

/** Output buffer for an input buffer; `maxOut` = largest ROP output buffer allowed. */
export async function executeRopBuffer(input: Buffer, deps: ExecuteDeps, maxOut: number): Promise<Buffer> {
  const clock = deps.clock ?? (() => performance.now());
  const started = clock();
  const { ropsList, handles } = parseRopInput(input);
  const rops = parseRops(ropsList, deps.registry);
  const available = maxOut - outputOverhead(handles.length);
  if (available < TOO_SMALL_HEADER) throw new RopError(Ec.BufferTooSmall, 'MaxRopOut too small for the handle table');

  const out = new BufferWriter(1024);
  const restSize = (from: number): number => rops.slice(from).reduce((n, x) => n + x.raw.length, 0);
  const tooSmall = (from: number, needed: number): void => {
    const pending = Buffer.concat(rops.slice(from).map((x) => x.raw));
    if (out.length + TOO_SMALL_HEADER + pending.length > available) throw new RopError(Ec.BufferTooSmall, 'no room for RopBufferTooSmall');
    const sizeNeeded = Math.min(0xffff, outputOverhead(handles.length) + out.length + needed + restSize(from + 1));
    out.u8(RopId.BufferTooSmall).u16(sizeNeeded).bytes(pending);
  };

  // A response larger than any output buffer can hold would make the client
  // resend the ROP forever: it fails with ecBufferTooSmall instead (MS-OXCTABL
  // Processing RopQueryRows: at least one row or ecBufferTooSmall).
  const neverFits = (needed: number): boolean => needed > MAX_EXTENDED_PAYLOAD - outputOverhead(handles.length) - TOO_SMALL_HEADER;

  const loads = { n: 0 };
  const store = countingStore(deps.store, loads);
  const endMemo = memoizeViews(store);
  const timings: Array<{ rop: string; ms: number }> = [];
  const logonsBefore = [...deps.session.logons.values()];
  let executed = 0;
  let endedTooSmall = false;
  try {
    for (let i = 0; i < rops.length; i++) {
      const { def, req } = rops[i]!;
      const budget = available - out.length - TOO_SMALL_HEADER - restSize(i + 1);
      const overLimit = executed >= MAX_ROPS_PER_EXECUTE || loads.n >= MAX_LOADS_PER_EXECUTE;
      if (budget < MIN_ROP_SPACE || overLimit) { tooSmall(i, MIN_ROP_SPACE); endedTooSmall = true; break; }
      if (req.ropId !== RopId.Release) executed++;
      const ctx: RopContext = {
        session: deps.session, store, handles, budget, now: deps.now ?? (() => new Date()),
      };
      let response: Buffer | null;
      let needed = 0;
      const ropStarted = clock();
      try {
        response = await def.execute(ctx, req);
      } catch (err) {
        if (err instanceof NeedsMoreSpace) {
          response = null;
          needed = err.needed;
        } else {
          const code = err instanceof RopError ? err.code : Ec.GeneralFailure;
          if (!(err instanceof RopError)) log.error({ err, rop: def.name }, 'ROP handler failed');
          else log.debug({ rop: def.name, code: code.toString(16), req: describeRequest(req) }, 'ROP failed');
          response = failureResponse(def, req, code);
        }
      } finally {
        timings.push({ rop: def.name, ms: clock() - ropStarted });
      }
      if (response !== null && response.length > budget) needed = response.length;
      if (needed > 0) {
        if (!neverFits(needed)) { tooSmall(i, needed); endedTooSmall = true; break; }
        response = failureResponse(def, req, Ec.BufferTooSmall);
      }
      if (response === null) continue;
      out.bytes(response);
    }
  } finally {
    endMemo();
  }
  // 10.16.1: named-property IDs these ROPs registered are stored before the client sees them;
  // a failed save fails the Execute (props/named.ts)
  await saveNamedProperties(deps.store, [...logonsBefore, ...deps.session.logons.values()]);
  const notified = !endedTooSmall && deps.tail ? deps.tail(available - out.length) : null;
  if (notified) out.bytes(notified);
  logExecute(deps.log ?? log, {
    ms: clock() - started, timings, loads: loads.n, bytes: input.length, endedTooSmall, session: deps.session.id.slice(0, 8), notifyBytes: notified?.length ?? 0,
  });
  return buildRopOutput(out.toBuffer(), handles);
}

const roundMs = (ms: number): number => Math.round(ms * 10) / 10;

/**
 * 10.11.1: one debug line per Execute; slow ones also at info with the slowest ROPs.
 * 10.16.3: with the session (digest prefix, as on 'MAPI notifications queued') and the RopNotify bytes it carried.
 */
function logExecute(
  logger: ExecuteLog,
  e: { ms: number; timings: Array<{ rop: string; ms: number }>; loads: number; bytes: number; endedTooSmall: boolean; session: string; notifyBytes: number },
): void {
  const ms = roundMs(e.ms);
  logger.debug({
    ms, rops: e.timings.map((t) => t.rop), loads: e.loads, tooSmall: e.endedTooSmall, session: e.session, ...(e.notifyBytes > 0 ? { notifyBytes: e.notifyBytes } : {}),
  }, 'MAPI Execute');
  if (e.ms <= SLOW_EXECUTE_MS) return;
  const slowest = [...e.timings].sort((a, b) => b.ms - a.ms).slice(0, 5).map((t) => ({ rop: t.rop, ms: roundMs(t.ms) }));
  logger.info({ ms, slowest, ropCount: e.timings.length, loads: e.loads, requestBytes: e.bytes }, 'slow MAPI request');
}
