/**
 * ROPs this server does not implement (MS-OXCROPS 2.2). The engine parses a whole
 * Execute request buffer before it runs anything (engine.ts), so an unknown RopId
 * fails every ROP of the buffer and a desktop client resends it forever. Each ROP
 * here reads exactly its request layout from MS-OXCROPS and answers ecNotSupported
 * in its own failure response; the other ROPs of the buffer still run.
 *
 * Not listed (no request buffer exists): RopNotify 0x2A, RopPending 0x6E,
 * RopBackoff 0xF9, RopBufferTooSmall 0xFF. RopMoveFolder / RopCopyFolder live in
 * folder.ts, RopRemoveAllRecipients in message.ts.
 */
import { Ec, RopError, RopId } from '../codes.js';
import { defineRop, type RopDef } from '../context.js';
import { BufferWriter } from '../../wire/writer.js';
import type { BufferReader } from '../../wire/reader.js';
import { readPropValue, readTaggedValue } from '../../props/values.js';
import { parseRestriction } from '../../props/restriction.js';

/** Reads the request after RopId/LogonId; returns the handle index the response carries. */
type ParseIndex = (r: BufferReader) => number;

function notSupported(id: number, name: string, parse: ParseIndex, failureTail?: readonly number[]): RopDef {
  return defineRop<{ index: number }>({
    id, name,
    parse: (r) => ({ index: parse(r) }),
    responseIndex: (req) => req.index,
    ...(failureTail ? { failureTail } : {}),
    async execute() { throw new RopError(Ec.NotSupported, `${name} not supported`); },
  });
}

/** InputHandleIndex followed by `fixed` bytes of fields. */
const input = (fixed: number): ParseIndex => (r) => { const i = r.u8(); r.bytes(fixed); return i; };
/** InputHandleIndex, OutputHandleIndex (the response's index), then `fixed` bytes. */
const output = (fixed: number): ParseIndex => (r) => { r.u8(); const o = r.u8(); r.bytes(fixed); return o; };

/** A 16-bit size followed by that many bytes (bookmarks, collapse states, data). */
const sized = (r: BufferReader): void => { r.bytes(r.u16()); };
/** A 16-bit count followed by that many 64-bit message IDs. */
const ids = (r: BufferReader): void => { r.bytes(8 * r.u16()); };
/** A 16-bit count followed by that many 32-bit property tags. */
const tags = (r: BufferReader): void => { r.bytes(4 * r.u16()); };

const PT_RESTRICTION = 0x00fd;
const PT_RULE_ACTION = 0x00fe;

/**
 * A TaggedPropertyValue of a rule (RopModifyRules): PtypRestriction is a Restriction
 * (MS-OXCDATA 2.12), PtypRuleAction a 16-bit NoOfActions followed by ActionBlocks, each
 * a 16-bit ActionLength and that many bytes (MS-OXORULE 2.2.5, standard rules).
 */
function skipRuleValue(r: BufferReader): void {
  const type = r.u32() & 0xffff;
  if (type === PT_RESTRICTION) parseRestriction(r);
  else if (type === PT_RULE_ACTION) { for (let n = r.u16(); n > 0; n--) r.bytes(r.u16()); }
  else readPropValue(r, type);
}

/** ModifyCount / RulesCount entries: Flags (1), PropertyValueCount (2), TaggedPropertyValues. */
function modifyRows(readValue: (r: BufferReader) => unknown): ParseIndex {
  return (r) => {
    const i = r.u8();
    r.u8(); // ModifyFlags / ModifyRulesFlags
    for (let rows = r.u16(); rows > 0; rows--) {
      r.u8(); // PermissionDataFlags / RuleDataFlags
      for (let n = r.u16(); n > 0; n--) readValue(r);
    }
    return i;
  };
}

/** RopGetMessageStatus answers with the RopSetMessageStatus response, RopId 0x20 (MS-OXCROPS 2.2.6.9.2). */
const ropGetMessageStatus = defineRop<{ index: number }>({
  id: RopId.GetMessageStatus,
  name: 'RopGetMessageStatus',
  parse: (r) => ({ index: input(8)(r) }),
  responseIndex: (req) => req.index,
  async execute(_ctx, req) {
    return new BufferWriter(6).u8(RopId.SetMessageStatus).u8(req.index).u32(Ec.NotSupported).toBuffer();
  },
});

const Z = (n: number): number[] => new Array<number>(n).fill(0);

export const unsupportedRops: RopDef[] = [
  ropGetMessageStatus,
  notSupported(RopId.ReadRecipients, 'RopReadRecipients', input(4 + 2)),
  notSupported(RopId.ReloadCachedInformation, 'RopReloadCachedInformation', input(2)),
  notSupported(RopId.GetStatus, 'RopGetStatus', input(0)),
  notSupported(RopId.SeekRowBookmark, 'RopSeekRowBookmark', (r) => { const i = r.u8(); sized(r); r.bytes(4 + 1); return i; }),
  notSupported(RopId.SeekRowFractional, 'RopSeekRowFractional', input(4 + 4)),
  notSupported(RopId.CreateBookmark, 'RopCreateBookmark', input(0)),
  notSupported(RopId.SetMessageStatus, 'RopSetMessageStatus', input(8 + 4 + 4)),
  notSupported(RopId.DeleteAttachment, 'RopDeleteAttachment', input(4)),
  notSupported(RopId.SetReceiveFolder, 'RopSetReceiveFolder', (r) => { const i = r.u8(); r.u64(); r.asciiZ(); return i; }),
  notSupported(RopId.SeekStream, 'RopSeekStream', input(1 + 8)),
  notSupported(RopId.SetStreamSize, 'RopSetStreamSize', input(8)),
  notSupported(RopId.AbortSubmit, 'RopAbortSubmit', input(8 + 8)),
  notSupported(RopId.QueryColumnsAll, 'RopQueryColumnsAll', input(0)),
  notSupported(RopId.Abort, 'RopAbort', input(0)),
  // Source/Dest, WantAsynchronous, WantSubObjects, CopyFlags, ExcludedTags.
  notSupported(RopId.CopyTo, 'RopCopyTo', (r) => { const s = r.u8(); r.bytes(1 + 1 + 1 + 1); tags(r); return s; }),
  // Source/Dest, ByteCount; every failure carries ReadByteCount + WrittenByteCount.
  notSupported(RopId.CopyToStream, 'RopCopyToStream', input(1 + 8), Z(16)),
  notSupported(RopId.CloneStream, 'RopCloneStream', output(0)),
  notSupported(RopId.GetRulesTable, 'RopGetRulesTable', output(1)),
  notSupported(RopId.ModifyPermissions, 'RopModifyPermissions', modifyRows((r) => readTaggedValue(r))),
  notSupported(RopId.ModifyRules, 'RopModifyRules', modifyRows(skipRuleValue)),
  notSupported(RopId.GetOwningServers, 'RopGetOwningServers', input(8)),
  notSupported(RopId.PublicFolderIsGhosted, 'RopPublicFolderIsGhosted', input(8)),
  notSupported(RopId.OpenEmbeddedMessage, 'RopOpenEmbeddedMessage', output(2 + 1)),
  notSupported(RopId.SpoolerLockMessage, 'RopSpoolerLockMessage', input(8 + 1)),
  notSupported(RopId.TransportSend, 'RopTransportSend', input(0)),
  notSupported(RopId.FastTransferSourceCopyMessages, 'RopFastTransferSourceCopyMessages', (r) => { r.u8(); const o = r.u8(); ids(r); r.bytes(1 + 1); return o; }),
  notSupported(RopId.FastTransferSourceCopyFolder, 'RopFastTransferSourceCopyFolder', output(1 + 1)),
  // Level, CopyFlags (4 bytes here), SendOptions, PropertyTags.
  notSupported(RopId.FastTransferSourceCopyTo, 'RopFastTransferSourceCopyTo', (r) => { r.u8(); const o = r.u8(); r.bytes(1 + 4 + 1); tags(r); return o; }),
  notSupported(RopId.Progress, 'RopProgress', input(1)),
  notSupported(RopId.TransportNewMail, 'RopTransportNewMail', (r) => { const i = r.u8(); r.bytes(8 + 8); r.asciiZ(); r.u32(); return i; }),
  notSupported(RopId.GetValidAttachments, 'RopGetValidAttachments', input(0)),
  notSupported(RopId.FastTransferDestinationConfigure, 'RopFastTransferDestinationConfigure', output(1 + 1)),
  // TransferStatus, InProgressCount, TotalStepCount, Reserved, BufferUsedSize follow ReturnValue.
  notSupported(RopId.FastTransferDestinationPutBuffer, 'RopFastTransferDestinationPutBuffer', (r) => { const i = r.u8(); sized(r); return i; }, Z(2 + 2 + 2 + 1 + 2)),
  notSupported(RopId.FastTransferDestinationPutBufferExtended, 'RopFastTransferDestinationPutBufferExtended', (r) => { const i = r.u8(); sized(r); return i; }, Z(2 + 4 + 4 + 1 + 2)),
  notSupported(RopId.UpdateDeferredActionMessages, 'RopUpdateDeferredActionMessages', (r) => { const i = r.u8(); sized(r); sized(r); return i; }),
  notSupported(RopId.EmptyFolder, 'RopEmptyFolder', input(1 + 1), [0]),
  notSupported(RopId.ExpandRow, 'RopExpandRow', input(2 + 8)),
  notSupported(RopId.CollapseRow, 'RopCollapseRow', input(8)),
  notSupported(RopId.LockRegionStream, 'RopLockRegionStream', input(8 + 8 + 4)),
  notSupported(RopId.UnlockRegionStream, 'RopUnlockRegionStream', input(8 + 8 + 4)),
  notSupported(RopId.QueryNamedProperties, 'RopQueryNamedProperties', (r) => { const i = r.u8(); r.u8(); if (r.u8() !== 0) r.bytes(16); return i; }),
  notSupported(RopId.GetPerUserGuid, 'RopGetPerUserGuid', input(24)),
  notSupported(RopId.ReadPerUserInformation, 'RopReadPerUserInformation', input(24 + 1 + 4 + 2)),
  // ReplGuid follows when DataOffset is 0 on a private logon; RopLogon accepts private logons only.
  notSupported(RopId.WritePerUserInformation, 'RopWritePerUserInformation', (r) => {
    const i = r.u8();
    r.bytes(24 + 1);
    const offset = r.u32();
    sized(r);
    if (offset === 0) r.bytes(16);
    return i;
  }),
  notSupported(RopId.SetReadFlags, 'RopSetReadFlags', (r) => { const i = r.u8(); r.bytes(1 + 1); ids(r); return i; }, [0]),
  notSupported(RopId.CopyProperties, 'RopCopyProperties', (r) => { const s = r.u8(); r.bytes(1 + 1 + 1); tags(r); return s; }),
  notSupported(RopId.FastTransferSourceCopyProperties, 'RopFastTransferSourceCopyProperties', (r) => { r.u8(); const o = r.u8(); r.bytes(1 + 1 + 1); tags(r); return o; }),
  notSupported(RopId.GetCollapseState, 'RopGetCollapseState', input(8 + 4)),
  notSupported(RopId.SetCollapseState, 'RopSetCollapseState', (r) => { const i = r.u8(); sized(r); return i; }),
  notSupported(RopId.ResetTable, 'RopResetTable', input(0)),
  notSupported(RopId.TellVersion, 'RopTellVersion', input(6)),
  notSupported(RopId.FreeBookmark, 'RopFreeBookmark', (r) => { const i = r.u8(); sized(r); return i; }),
  // Response as RopWriteStream: WrittenSize (2) after ReturnValue.
  notSupported(RopId.WriteAndCommitStream, 'RopWriteAndCommitStream', (r) => { const i = r.u8(); sized(r); return i; }, Z(2)),
  notSupported(RopId.WriteStreamExtended, 'RopWriteStreamExtended', (r) => { const i = r.u8(); sized(r); return i; }, Z(4)),
  notSupported(RopId.HardDeleteMessages, 'RopHardDeleteMessages', (r) => { const i = r.u8(); r.bytes(1 + 1); ids(r); return i; }, [0]),
  notSupported(RopId.HardDeleteMessagesAndSubfolders, 'RopHardDeleteMessagesAndSubfolders', input(1 + 1), [0]),
];
