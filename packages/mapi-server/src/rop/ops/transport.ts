/**
 * Transport ROPs a desktop client sends when it opens a store (MS-OXCROPS 2.2.7,
 * MS-OXOMSG): RopGetAddressTypes, RopSetSpooler, RopGetTransportFolder, RopOptionsData.
 * These keep no state; RopTransportSend (10.16.3) sends through the RopSubmitMessage path (message.ts).
 */
import { RopId } from '../codes.js';
import { defineRop, objectAt, okResponse, type RopDef } from '../context.js';
import { makeId, SpecialCounter } from '../../ids.js';

interface IndexReq { inputIndex: number }

/** Address types the server delivers to: Internet addresses and directory (X500) DNs. */
const ADDRESS_TYPES = ['SMTP', 'EX'];
const ADDRESS_TYPES_BYTES = Buffer.from(ADDRESS_TYPES.map((t) => `${t}\0`).join(''), 'ascii');

export const ropGetAddressTypes = defineRop<IndexReq>({
  id: RopId.GetAddressTypes,
  name: 'RopGetAddressTypes',
  parse: (r) => ({ inputIndex: r.u8() }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    objectAt(ctx, req.inputIndex);
    return okResponse(RopId.GetAddressTypes, req.inputIndex)
      .u16(ADDRESS_TYPES.length).u16(ADDRESS_TYPES_BYTES.length).bytes(ADDRESS_TYPES_BYTES).toBuffer();
  },
});

export const ropSetSpooler = defineRop<IndexReq>({
  id: RopId.SetSpooler,
  name: 'RopSetSpooler',
  parse: (r) => ({ inputIndex: r.u8() }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    objectAt(ctx, req.inputIndex);
    return okResponse(RopId.SetSpooler, req.inputIndex).toBuffer();
  },
});

export const ropGetTransportFolder = defineRop<IndexReq>({
  id: RopId.GetTransportFolder,
  name: 'RopGetTransportFolder',
  parse: (r) => ({ inputIndex: r.u8() }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    objectAt(ctx, req.inputIndex);
    return okResponse(RopId.GetTransportFolder, req.inputIndex).u64(makeId(SpecialCounter.Outbox)).toBuffer();
  },
});

interface OptionsReq { inputIndex: number; addressType: string; wantWin32: boolean }

/** No options data and no help file for any address type (OptionsInfo SHOULD be empty). */
export const ropOptionsData = defineRop<OptionsReq>({
  id: RopId.OptionsData,
  name: 'RopOptionsData',
  parse: (r) => ({ inputIndex: r.u8(), addressType: r.asciiZ('ascii'), wantWin32: r.u8() !== 0 }),
  responseIndex: (req) => req.inputIndex,
  async execute(ctx, req) {
    objectAt(ctx, req.inputIndex);
    // Reserved MUST be 0x01; OptionsInfoSize 0; HelpFileSize 0 (no HelpFile / HelpFileName).
    return okResponse(RopId.OptionsData, req.inputIndex).u8(0x01).u16(0).u16(0).toBuffer();
  },
});

export const transportRops: RopDef[] = [ropGetAddressTypes, ropSetSpooler, ropGetTransportFolder, ropOptionsData];
