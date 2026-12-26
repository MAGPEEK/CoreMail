// Measurement for the incremental backup (docs/plans/backup-incremental.md, stage 1): how
// does the backup store cope with many small objects? Writes COUNT objects of SIZE bytes
// under objects/measure-<time>/, lists them, prints the times and removes them again.
// Disk use is read on the store itself (for example `du -sh` of its data directory before
// and after — keep the objects with KEEP=1 for that).
//
//   S3_ENDPOINT=http://localhost:9000 S3_ACCESS_KEY=… S3_SECRET_KEY=… BACKUP_BUCKET=coremail-backups \
//   COUNT=1000000 SIZE=20000 node scripts/measure-store.mjs
//
// Use a test bucket or a test installation: the run loads the store for many minutes.
import { randomBytes } from 'node:crypto';
import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';

const env = process.env;
if (!env.S3_ACCESS_KEY || !env.S3_SECRET_KEY) throw new Error('S3_ACCESS_KEY and S3_SECRET_KEY are required');
const client = new S3Client({
  endpoint: env.S3_ENDPOINT || 'http://minio:9000', region: env.S3_REGION || 'us-east-1', forcePathStyle: true,
  credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
});
const Bucket = env.BACKUP_BUCKET || 'coremail-backups';
const count = Number(env.COUNT || 1_000_000);
const size = Number(env.SIZE || 20_000);
const concurrency = Number(env.BACKUP_UPLOAD_CONCURRENCY || 8);
const prefix = `objects/measure-${Date.now()}/`;
const seconds = (t) => ((Date.now() - t) / 1000).toFixed(1);

// random bodies: like encrypted objects, they do not compress on the store's side
let next = 0;
let t = Date.now();
await Promise.all(Array.from({ length: concurrency }, async () => {
  for (let i = next++; i < count; i = next++) {
    const name = randomBytes(32).toString('hex');
    await client.send(new PutObjectCommand({ Bucket, Key: `${prefix}${name.slice(0, 2)}/${name}`, Body: randomBytes(size) }));
    if (i > 0 && i % 50_000 === 0) console.log(`${i} objects written after ${seconds(t)} s`);
  }
}));
const writeSeconds = seconds(t);
console.log(`write: ${count} objects of ${size} bytes in ${writeSeconds} s (${Math.round(count / Number(writeSeconds))} per second, ${concurrency} at a time)`);

t = Date.now();
const keys = [];
for (let token; ;) {
  const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }));
  for (const o of page.Contents ?? []) keys.push(o.Key);
  if (!page.IsTruncated) break;
  token = page.NextContinuationToken;
}
console.log(`list: ${keys.length} objects in ${seconds(t)} s (this is what one structure check costs)`);

if (env.KEEP === '1') {
  console.log(`kept under ${prefix} — measure the disk use, then delete the prefix`);
} else {
  t = Date.now();
  for (let i = 0; i < keys.length; i += 1000) {
    await client.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true } }));
  }
  console.log(`cleanup: ${seconds(t)} s`);
}
