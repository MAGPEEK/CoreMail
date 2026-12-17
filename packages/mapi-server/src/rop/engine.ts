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

/** The store with its folder/message-list loads counted in `loads.n` (methods keep the store as `this`). */
function countingStore(store: MailStore, loads: { n: number }): MailStore {
  return new Proxy(store, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (LOAD_METHODS.has(prop)) loads.n++;
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

interface ParsedRop { def: RopDef; req: object & RopHead; raw: Buffer }

/** Debug view of a request: scalars and short strings, sizes of buffers (no content). */
function describeRequest(req: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(req)) {
    if (typeof v === 'bigint') out[k] = '0x' + v.toString(16);
    else if (Buffer.isBuffer(v)) out[k] = `<${v.length} bytes>`;
    else if (typeof v === 'string') out[k] = v.slice(0, 80);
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

export interface ExecuteDeps {
  session: MapiSession;
  store: MailStore;
  registry: RopRegistry;
  now?: () => Date;
  /**
   * Responses appended after the last ROP response (RopNotify / RopPending,
   * MS-OXCROPS 3.2.4.1), given the bytes left; not called when the buffer
   * ended with RopBufferTooSmall.
   */
  tail?: (room: number) => Buffer;
}

/** Output buffer for an input buffer; `maxOut` = largest ROP output buffer allowed. */
export async function executeRopBuffer(input: Buffer, deps: ExecuteDeps, maxOut: number): Promise<Buffer> {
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
  let executed = 0;
  let endedTooSmall = false;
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
    }
    if (response !== null && response.length > budget) needed = response.length;
    if (needed > 0) {
      if (!neverFits(needed)) { tooSmall(i, needed); endedTooSmall = true; break; }
      response = failureResponse(def, req, Ec.BufferTooSmall);
    }
    if (response === null) continue;
    out.bytes(response);
  }
  if (!endedTooSmall && deps.tail) out.bytes(deps.tail(available - out.length));
  return buildRopOutput(out.toBuffer(), handles);
}
