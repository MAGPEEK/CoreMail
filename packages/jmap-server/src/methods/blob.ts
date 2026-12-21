/**
 * Blob/* (RFC 9404): upload (inline), get (content via method), lookup.
 */
import { createHash } from 'node:crypto';
import { registerMethod } from '../dispatcher.js';
import { CAP_BLOB } from '../capabilities.js';
import { MethodError, requestTooLarge, setError } from '../errors.js';
import { LIMITS } from '../settings.js';
import { MAX_BLOB_GET_BYTES } from '../limits.js';
import { lookupBlobReferences, resolveBlob, storeUpload } from '../blobs.js';
import { UploadQuotaError } from '../request-limits.js';
import type { JsonObject } from '../types.js';

registerMethod('Blob/upload', CAP_BLOB, async (args, ctx) => {
  const account = ctx.account(args['accountId']);
  // v8.1: no uploads into read-only accounts.
  if (account.readOnly) throw new MethodError('accountReadOnly');
  const create = (args['create'] ?? {}) as Record<string, JsonObject>;
  if (typeof create !== 'object' || Array.isArray(create)) throw new MethodError('invalidArguments', 'create must be an object');
  if (Object.keys(create).length > LIMITS.maxObjectsInSet) throw requestTooLarge();
  const created: JsonObject = {}; const notCreated: JsonObject = {};
  for (const [cid, obj] of Object.entries(create)) {
    try {
      const sources = obj['data'];
      if (!Array.isArray(sources)) throw setError('invalidProperties', 'data must be an array', ['data']);
      if (sources.length > 64) throw setError('tooLarge', 'too many data sources');
      const chunks: Buffer[] = [];
      let total = 0;
      const reserve = (n: number): void => {
        if (total + n > LIMITS.maxSizeUpload) throw setError('tooLarge');
        total += n;
      };
      const push = (chunk: Buffer): void => { reserve(chunk.length); chunks.push(chunk); };
      for (const s of sources as JsonObject[]) {
        if (typeof s['data:asText'] === 'string') push(Buffer.from(s['data:asText'], 'utf8'));
        else if (typeof s['data:asBase64'] === 'string') push(Buffer.from(s['data:asBase64'], 'base64'));
        else if (typeof s['blobId'] === 'string') {
          const src = await resolveBlob(account, ctx.resolveId(s['blobId']));
          if (!src) throw setError('blobNotFound', `blob ${s['blobId']} not found`);
          const off = typeof s['offset'] === 'number' ? Math.max(0, Math.trunc(s['offset'])) : 0;
          if (off > src.buffer.length) throw setError('invalidProperties', 'offset beyond blob size', ['data']);
          const end = typeof s['length'] === 'number' ? Math.min(src.buffer.length, off + Math.max(0, Math.trunc(s['length']))) : src.buffer.length;
          const slice = src.buffer.subarray(off, end);
          reserve(slice.length);
          // copy a partial slice so a small piece does not pin the whole source buffer
          chunks.push(slice.length < src.buffer.length ? Buffer.from(slice) : slice);
        } else throw setError('invalidProperties', 'data source needs data:asText, data:asBase64 or blobId', ['data']);
      }
      const buf = Buffer.concat(chunks);
      const stored = await storeUpload(account, buf, typeof obj['type'] === 'string' ? obj['type'] : 'application/octet-stream');
      ctx.createdIds.set(cid, stored.blobId);
      created[cid] = { id: stored.blobId, type: stored.type, size: stored.size };
    } catch (e) {
      notCreated[cid] = e instanceof UploadQuotaError
        ? setError('overQuota', e.message)
        : e && typeof e === 'object' && 'type' in e ? (e as JsonObject) : setError('serverFail', e instanceof Error ? e.message : undefined);
    }
  }
  return {
    accountId: account.accountId,
    created: Object.keys(created).length ? created : null,
    notCreated: Object.keys(notCreated).length ? notCreated : null,
  };
});

registerMethod('Blob/get', CAP_BLOB, async (args, ctx) => {
  const account = ctx.account(args['accountId']);
  const ids = args['ids'];
  if (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string')) throw new MethodError('invalidArguments', 'ids must be Id[]');
  if (ids.length > LIMITS.maxObjectsInGet) throw requestTooLarge();
  const props = [...new Set(Array.isArray(args['properties']) ? (args['properties'] as string[]) : ['data', 'size'])]; // RFC 9404 §4.2 default
  const offset = typeof args['offset'] === 'number' ? Math.max(0, Math.trunc(args['offset'])) : 0;
  const length = typeof args['length'] === 'number' ? Math.max(0, Math.trunc(args['length'])) : null;
  const list: JsonObject[] = []; const notFound: string[] = [];
  let emitted = 0;
  for (const id of new Set(ids as string[])) {
    const blob = await resolveBlob(account, ctx.resolveId(id));
    if (!blob) { notFound.push(id); continue; }
    const slice = blob.buffer.subarray(offset, length === null ? undefined : offset + length);
    // bytes this entry emits; `data` is charged at the base64 worst case
    const cost = props.reduce((n, p) => n + (p === 'data:asText' ? slice.length : p === 'data:asBase64' || p === 'data' ? Math.ceil(slice.length / 3) * 4 : 0), 0);
    if (emitted + cost > MAX_BLOB_GET_BYTES) throw requestTooLarge();
    emitted += cost;
    const isTruncated = offset + slice.length < blob.buffer.length || offset > blob.buffer.length;
    const out: JsonObject = { id };
    for (const p of props) {
      switch (p) {
        case 'data:asText': {
          const text = slice.toString('utf8');
          const ok = !text.includes('�');
          out[p] = ok ? text : null;
          if (!ok) out['isEncodingProblem'] = true;
          break;
        }
        case 'data:asBase64': out[p] = slice.toString('base64'); break;
        case 'data': {
          const text = slice.toString('utf8');
          if (text.includes('�')) { out['data:asBase64'] = slice.toString('base64'); out['isEncodingProblem'] = true; }
          else out['data:asText'] = text;
          break;
        }
        case 'digest:sha': out[p] = createHash('sha1').update(slice).digest('base64'); break;
        case 'digest:sha-256': out[p] = createHash('sha256').update(slice).digest('base64'); break;
        case 'size': out[p] = blob.buffer.length; break;
        default: throw new MethodError('invalidArguments', `unknown property ${p}`);
      }
    }
    if (isTruncated) out['isTruncated'] = true;
    list.push(out);
  }
  return { accountId: account.accountId, list, notFound };
});

registerMethod('Blob/lookup', CAP_BLOB, async (args, ctx) => {
  const account = ctx.account(args['accountId']);
  const ids = args['ids']; const typeNames = args['typeNames'];
  if (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string')) throw new MethodError('invalidArguments', 'ids must be Id[]');
  if (!Array.isArray(typeNames) || !typeNames.every((t) => typeof t === 'string')) throw new MethodError('invalidArguments', 'typeNames must be String[]');
  for (const t of typeNames as string[]) if (!['Email', 'Mailbox', 'Thread'].includes(t)) throw new MethodError('unknownDataType', `unsupported type ${t}`);
  const list: JsonObject[] = []; const notFound: string[] = [];
  for (const id of ids as string[]) {
    const matched = await lookupBlobReferences(account, id, typeNames as string[]);
    if (!matched) { notFound.push(id); continue; }
    list.push({ id, matchedIds: matched });
  }
  return { accountId: account.accountId, list, notFound };
});
