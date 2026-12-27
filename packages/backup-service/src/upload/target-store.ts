/**
 * An external target that is no bucket (blob container, mounted folder) as the storage of all backups: it answers
 * the few requests upload/s3.ts sends to a bucket, so everything written for the bucket works on it unchanged.
 * Such a storage has no versions.
 */
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { TargetError, type StoreTarget } from './copy-target.js';

const answer = (name: string, status: number): Error => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
/** What a missing object looks like to the callers; everything else (not mounted, refused, no answer) stays the error it is. */
const missing = (err: unknown): boolean => (err as { name?: string })?.name === 'NoSuchKey' && !(err instanceof TargetError);

async function bytes(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
}

/** The requests of upload/s3.ts, carried out on the target. The bucket name in them means nothing here. */
export function commandClient(t: StoreTarget): S3Client {
  const run = async (cmd: { input: Record<string, unknown> }): Promise<unknown> => {
    const i = cmd.input as { Key?: string; Range?: string; Body?: unknown; Prefix?: string; Delimiter?: string; ContinuationToken?: string; StartAfter?: string; VersionId?: string };
    if (cmd instanceof HeadBucketCommand) { await t.list('', { shallow: true }); return {}; }
    if (cmd instanceof HeadObjectCommand) {
      const h = await t.head(i.Key!);
      if (!h) throw answer('NotFound', 404);
      return { ContentLength: h.size, LastModified: h.modified };
    }
    if (cmd instanceof GetObjectCommand) {
      const r = /^bytes=(\d+)-(\d+)$/.exec(i.Range ?? '');
      if (i.Range && !r) throw new Error('unsupported range');
      let body: Readable;
      try {
        body = await t.get(i.Key!, r ? { start: Number(r[1]), end: Number(r[2]) + 1 } : undefined);
      } catch (err) {
        if (missing(err)) throw answer('NoSuchKey', 404);
        throw err;
      }
      return { Body: Object.assign(body, { transformToByteArray: () => bytes(body) }) };
    }
    if (cmd instanceof PutObjectCommand) {
      const b = i.Body;
      await t.put(i.Key!, b instanceof Readable ? b : Readable.from([Buffer.isBuffer(b) ? b : Buffer.from(b as string | Uint8Array)]));
      return {};
    }
    if (cmd instanceof DeleteObjectCommand) { await t.delete(i.Key!); return {}; }
    if (cmd instanceof ListObjectsV2Command) {
      const page = await t.list(i.Prefix ?? '', { shallow: i.Delimiter === '/', ...(i.ContinuationToken ? { after: i.ContinuationToken } : i.StartAfter ? { startAfter: i.StartAfter } : {}) });
      return {
        Contents: page.items.map((o) => ({ Key: o.key, Size: o.size, LastModified: o.modified })), CommonPrefixes: page.prefixes.map((Prefix) => ({ Prefix })),
        IsTruncated: !!page.next, ...(page.next ? { NextContinuationToken: page.next } : {}),
      };
    }
    throw new Error(`this storage has no ${(cmd as object).constructor.name}`);
  };
  /** A share that hangs answers nothing: the caller's time limit ends the wait, as it ends a request to a bucket. */
  const send = (cmd: { input: Record<string, unknown> }, o?: { abortSignal?: AbortSignal }): Promise<unknown> => {
    const work = run(cmd);
    const signal = o?.abortSignal;
    if (!signal) return work;
    work.catch(() => undefined);
    return Promise.race([work, new Promise<never>((_, fail) => {
      if (signal.aborted) fail(signal.reason);
      else signal.addEventListener('abort', () => fail(signal.reason), { once: true });
    })]);
  };
  return { send } as unknown as S3Client;
}
