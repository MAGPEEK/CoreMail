// Step: backups in a bucket with Object Lock.
//  - creates the bucket BACKUP_BUCKET=coremail-e2e-lock with Object Lock and restarts the app on it
//  - incremental and ZIP backup of B with a lock of one day: every version in the bucket is locked, deleting is
//    refused (409) and the job stays; the import of old ZIP backups leaves the locked ZIP alone
//  - with the setting off again: deleting a backup leaves neither a version nor a delete marker of it
//  - at the end the app runs on its former bucket again; the locked bucket stays until the volumes are removed
// Needs the backup bucket (bundled MinIO) — skipped with E2E_STORAGE=filesystem (no MinIO there).
import { check, record, assert, creds, http, session, waitFor, dockerExec, compose, BASE, STORAGE_MODE } from '../lib.mjs';

const B_URL = '/api/v1/admin/backups';
const BUCKET = 'coremail-e2e-lock';

/** Runs `body` (async, with `s3`, the client package `S3` and `Bucket`) in the app container with the credentials of the backup service; returns its JSON. */
function inBucket(body) {
  const script = `
    const { execFileSync } = require('node:child_process');
    const S3 = require('node:module').createRequire('/app/packages/backup-service/package.json')('@aws-sdk/client-s3');
    const env = { ...process.env };
    for (const l of execFileSync('/usr/local/lib/coremail/init-secrets.mjs', ['--export-env', '--dir', '/secrets'], { encoding: 'utf8' }).split('\\n')) {
      const i = l.indexOf('=');
      if (i > 0) env[l.slice(0, i)] = l.slice(i + 1);
    }
    const s3 = new S3.S3Client({
      endpoint: env.S3_ENDPOINT, region: env.S3_REGION || 'us-east-1', forcePathStyle: true,
      credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
    });
    const Bucket = ${JSON.stringify(BUCKET)};
    (async () => { ${body} })().then((r) => console.log(JSON.stringify(r ?? null)), (e) => { console.error(e); process.exit(1); });`;
  return JSON.parse(dockerExec(['node', '-e', script]).trim().split('\n').at(-1));
}

/** Every version and delete marker of the bucket below `prefix`, with the end of its lock. */
const versions = (prefix) => inBucket(`
  const out = [];
  let at = {};
  do {
    const p = await s3.send(new S3.ListObjectVersionsCommand({ Bucket, Prefix: ${JSON.stringify(prefix)}, ...at }));
    for (const v of p.Versions ?? []) {
      const h = await s3.send(new S3.HeadObjectCommand({ Bucket, Key: v.Key, VersionId: v.VersionId }));
      out.push({ key: v.Key, mode: h.ObjectLockMode ?? null, until: h.ObjectLockRetainUntilDate ?? null });
    }
    for (const m of p.DeleteMarkers ?? []) out.push({ key: m.Key, marker: true });
    at = p.IsTruncated ? { KeyMarker: p.NextKeyMarker, VersionIdMarker: p.NextVersionIdMarker } : null;
  } while (at);
  return out;`);

/** Recreates the app container with this backup bucket (null = the one of the env file) and waits until it answers. */
async function useBucket(state, bucket) {
  compose(['up', '-d', '--no-deps', 'coremail'], {
    env: { ...(bucket ? { BACKUP_BUCKET: bucket } : {}), ...(state.storageMigrated ? { OBJECT_STORAGE: 'filesystem' } : {}) },
  });
  const admin = await waitFor(async () => {
    const h = await fetch(`${BASE}/healthz`).catch(() => null);
    if (h?.status !== 200) return null;
    const token = await session(state, 'admin', state.adminEmail, creds().admin).catch(() => null);
    return token && (await http('GET', `${B_URL}/object-lock`, { token })).status === 200 ? token : null;
  }, { timeout: 180000, interval: 2000, what: `app on backup bucket ${bucket ?? '(default)'}` });
  return admin;
}

export async function run(state) {
  if (STORAGE_MODE === 'filesystem') {
    record('backup-lock: backups under Object Lock', 'SKIP', 'E2E_STORAGE=filesystem runs without MinIO — no backup bucket');
    return;
  }
  const B = state.users.b;
  const made = [];
  let admin;
  const setLock = async (enabled) => {
    const r = await http('PUT', `${B_URL}/object-lock`, { token: admin, body: { enabled, mode: 'GOVERNANCE', days: 1 } });
    assert(r.status === 200, `object lock ${enabled}: ${r.status} ${r.text.slice(0, 200)}`);
  };
  const backup = async (format) => {
    const r = await http('POST', `${B_URL}/mailbox/${B.id}`, { token: admin, body: { format } });
    assert(r.status === 202, `${r.status} ${r.text.slice(0, 200)}`);
    made.push(r.json.jobId);
    const job = await waitFor(async () => {
      const j = ((await http('GET', `${B_URL}/jobs?limit=200`, { token: admin })).json ?? []).find((x) => x.id === r.json.jobId);
      return j && ['COMPLETED', 'FAILED'].includes(j.status) ? j : null;
    }, { timeout: 300000, interval: 2000, what: `${format} backup` });
    assert(job.status === 'COMPLETED' && job.downloadUrl, `${format}: ${job.status} ${job.errorMsg}`);
    return job;
  };

  try {
    await check('backup-lock: app runs on a bucket with Object Lock, the setting can be switched on', async () => {
      inBucket(`await s3.send(new S3.CreateBucketCommand({ Bucket, ObjectLockEnabledForBucket: true }))
        .catch((e) => { if (e.name !== 'BucketAlreadyOwnedByYou') throw e; });`);
      admin = await useBucket(state, BUCKET);
      const r = await http('GET', `${B_URL}/object-lock`, { token: admin });
      assert(r.json.bucket?.available === true, JSON.stringify(r.json));
      await setLock(true);
      return BUCKET;
    });
    if (!admin) return;

    for (const format of ['snapshot', 'zip']) {
      await check(`backup-lock: ${format} backup — everything stored is locked, deleting is refused and the job stays`, async () => {
        const started = Date.now();
        const job = await backup(format);
        const all = [...versions(job.downloadUrl), ...(format === 'snapshot' ? versions('objects/') : [])];
        assert(all.length >= (format === 'snapshot' ? 2 : 1), `${all.length} versions`);
        const free = all.filter((v) => v.mode !== 'GOVERNANCE' || !(new Date(v.until).getTime() >= started + 86_400_000 - 1000));
        assert(free.length === 0, `not locked for a day: ${JSON.stringify(free.slice(0, 3))}`);
        for (const path of [`jobs/${job.id}`, `archive?key=${encodeURIComponent(job.downloadUrl)}`]) {
          const r = await http('DELETE', `${B_URL}/${path}`, { token: admin });
          assert(r.status === 409 && r.json?.retainUntil, `DELETE ${path} → ${r.status} ${r.text.slice(0, 200)}`);
        }
        const list = (await http('GET', `${B_URL}/jobs?limit=200`, { token: admin })).json ?? [];
        assert(list.find((j) => j.id === job.id)?.downloadUrl === job.downloadUrl, 'the job is gone or names no archive');
        return `${all.length} locked versions`;
      });
    }

    await check('backup-lock: the import of old backups leaves a locked ZIP alone', async () => {
      const zip = async () => ((await http('GET', `${B_URL}/jobs?limit=200`, { token: admin })).json ?? []).find((j) => j.id === made[1]);
      const before = await zip();
      const r = await http('POST', `${B_URL}/store/import`, { token: admin, body: {} });
      assert(r.status === 202, `${r.status} ${r.text.slice(0, 200)}`);
      const run = await waitFor(async () => {
        const s = (await http('GET', `${B_URL}/store/import`, { token: admin })).json?.run;
        return s?.id === r.json.runId && s.status !== 'RUNNING' ? s : null;
      }, { timeout: 300000, interval: 2000, what: 'import' });
      assert(run.items.some((i) => i.jobId === before.id && i.reason === 'locked' && i.until), JSON.stringify(run).slice(0, 400));
      const after = await zip();
      assert(after.format === 'zip' && after.downloadUrl === before.downloadUrl && versions(before.downloadUrl).length >= 1, JSON.stringify(after).slice(0, 300));
      return `locked until ${run.items.find((i) => i.jobId === before.id).until}`;
    });

    await check('backup-lock: a backup without a lock is deleted with all its versions', async () => {
      await setLock(false);
      const job = await backup('zip');
      const prefix = job.downloadUrl.replace(/\.enc$/, '');
      assert(versions(prefix).length >= 1, 'nothing stored');
      const r = await http('DELETE', `${B_URL}/jobs/${job.id}`, { token: admin });
      assert(r.status === 200, `${r.status} ${r.text.slice(0, 200)}`);
      const left = versions(prefix);
      assert(left.length === 0, `left: ${JSON.stringify(left)}`);
      return 'no version, no delete marker';
    });
  } finally {
    await check('backup-lock: back on the former backup bucket, setting off', async () => {
      if (admin) await setLock(false);
      admin = await useBucket(state, null);
      // These jobs name objects of the other bucket. The service noticed the change of the bucket: such a backup is
      // never deleted from here (409 BACKUP_ELSEWHERE), only its entry can be discarded — the files stay over there.
      const listed = async () => ((await http('GET', `${B_URL}/jobs?limit=200`, { token: admin })).json ?? []).filter((j) => made.includes(j.id));
      for (const job of await listed()) {
        const refused = await http('DELETE', `${B_URL}/jobs/${job.id}`, { token: admin });
        assert(refused.status === 409 && refused.json?.code === 'BACKUP_ELSEWHERE', `DELETE ${job.id} → ${refused.status} ${refused.text.slice(0, 200)}`);
        const r = await http('DELETE', `${B_URL}/jobs/${job.id}?discard=1`, { token: admin });
        assert(r.status === 200 && r.json?.discarded >= 1, `discard ${job.id} → ${r.status} ${r.text.slice(0, 200)}`);
      }
      assert((await listed()).length === 0, 'jobs of the locked bucket are still listed');
      // the bucket is the one from before the step again: the note of the change goes, so the steps after this one
      // find the backups of this bucket treated as usual
      const reset = await http('DELETE', `${B_URL}/settings/storage/moved`, { token: admin });
      assert(reset.status === 200 && reset.json?.moved === null && reset.json?.placeKnown === true, `reset → ${reset.status} ${reset.text.slice(0, 200)}`);
      return 'entries discarded, note of the change taken back';
    });
  }
}
