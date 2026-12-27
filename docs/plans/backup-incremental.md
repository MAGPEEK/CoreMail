# Plan: incremental mailbox backup with deduplication

Status (2026-12-26): proposal, nothing built. Written against 10.25.0 (released) and against
`docs/plans/backup-lifecycle-item-restore.md` (called "the lifecycle plan" below), which the user
has approved in parts and which lists incremental backup as a non-goal with a plan of its own —
this file. Version numbers are left open ("next MINOR"); the lead assigns them at release time.

Starting idea given for this plan, to be tested and not a decision: *one encrypted object per
message, keyed by its SHA-256 and shared by all runs, plus a small snapshot manifest per mailbox
and run that doubles as the browse index.* Verdict after the research: **keep it, with four
changes** — the object name is a keyed hash and not the plain SHA-256, the snapshot is committed
by writing its index last, shared objects are removed only by a two-pass mark-and-sweep, and the
Object Lock date of shared objects is extended by every run that still needs them. The user
confirmed the one-object-per-message layout on 2026-12-26 (see "Decisions"). Details below.

## Where backups stand today

- **Every run is a full copy.** A full backup is a master `BackupJob` plus one child job per
  mailbox (`scheduler/index.ts` `runFullBackup`). For each mailbox `export/zip.ts` reads every
  message through `loadRawMessage`, writes one ZIP into the container's temp directory
  (`mail/<folder>/<uid>.eml`, contacts, calendars, notes, tasks, `coremail-manifest.json` with
  folder, flags, dates, size and SHA-256 per message), and `upload/s3.ts` `uploadToS3` stores it
  encrypted as `full-backup/<day>/<runId>/[shared/]<email>.zip.enc` in `BACKUP_BUCKET`.
- **Encryption**: AES-256-GCM in 64 KiB frames, a fresh random salt and so a fresh key per file
  (`crypto/backup-crypto.ts`); the master key comes from `BACKUP_ENCRYPTION_KEY` or is derived.
  Two encryptions of the same bytes never look alike.
- **Expiry**: per schedule by age (`purgeExpiredScheduleBackups`); the lifecycle plan replaces
  this with tiers by run, pinning, `expiresAt` and `keepReasons`. A job's objects are
  `downloadUrl` plus `progressMeta.extraKeys` (`jobObjectKeys`).
- **Object Lock**: optional retention per object at upload (`upload/object-lock.ts`); deletes of
  locked objects are refused, an unreadable lock state refuses the delete as well.
- **Restore**: the whole archive is downloaded and decrypted into the temp directory (limit
  20 GiB), then every message goes through `storeRawMessage` + message-store `createMessage`
  (`restore/engine.ts`). The lifecycle plan adds a per-backup index, ranged reads and item
  restore.
- **A fact this plan builds on**: the mail object store is already content-addressed. A
  message row's `storagePath` is `raw/<aa>/<sha256>.eml` (`rawContentKey` in `@coremail/storage`),
  so the SHA-256 of almost every message is known from the database without reading it. Rows
  written before raw-always storage have no such key and are rebuilt on read.

What this costs today: storage and run time grow with *mailbox size × number of kept runs*. With
the tiers of the lifecycle plan (7 daily + 4 weekly + 6 monthly) up to 17 full copies are kept.
Every night every byte of every mailbox is read, compressed, written to temp and uploaded again.

## Research summary (public documentation, no product named here)

**Chains or snapshots.** Two families exist.

- *Full plus incremental chains*: a full copy, then files that hold only the changes since the
  previous run (incremental) or since the last full (differential). A restore needs the full and
  every link after it; one damaged link breaks everything later; expiry can only remove a chain
  from its old end, so keeping "one backup per month" keeps whole chains. A *synthetic full*
  builds a new full on the storage side from the last full and the increments, so the source is
  not read again — it still copies or re-links the data.
- *Content-addressed store with snapshots*: every piece of data is stored once under a name
  derived from its content. A run writes only the pieces the store does not have yet and a
  **snapshot manifest** that lists everything the source held at that moment. Every snapshot is
  complete on its own — there is no chain, each one is a "full" for the price of an increment,
  and any snapshot can be removed without touching the others. This is the usual design on
  object storage and the one that fits tiered retention by run.

**Expiry when snapshots share data.** Deleting a snapshot deletes only its manifest. Data nobody
references any more is found afterwards. Two methods:

- *Reference counting*: a counter per object, changed on every snapshot write and delete. Fast,
  but the counters are a second copy of the truth; a crash between "write manifest" and "change
  counters" makes them wrong, and a counter that is too low deletes live data.
- *Mark and sweep (garbage collection)*: read all live manifests, collect every referenced name
  (mark), list the store, delete what is not marked (sweep). Slower, but it has no state that can
  drift: the manifests are the only truth. Known hazards and the documented answers:
  - *A backup running at the same time* may decide "this object exists, I do not upload it"
    while the collector decides "nobody references it". Answers: run the collector exclusively,
    and delete only objects that were unreferenced in two passes a safe time apart (grace
    period, minimum object age).
  - *An unreadable manifest* must stop the collector — sweeping with an incomplete mark set
    deletes live data.
  - *A commit order*: a writer uploads data first and its manifest last, so a manifest never
    points at data that is still on its way; a crashed run leaves unreferenced data, never a
    broken snapshot.
  - A brake on absurd results (the pass wants to delete a large part of the store) and a dry
    run.

**Integrity.** Three levels are common: structure (every manifest readable, every referenced
object present with a plausible size), data (objects are read, authenticated, decompressed and
their hash compared — all of them or a rotating share per run), and a real restore test.
"Incremental forever" has a weak point the chain model does not have: an object that is lost
after it was uploaded is never uploaded again, because every later run sees "already there".
The answers are a scheduled check, re-upload from the source while the source still has the
data, and an independent second copy.

**Encryption of deduplicated data.** Two questions are separate:

- *How is equal data recognised?* By a hash of the plaintext. If that hash is the object name, the
  storage operator learns which contents are stored and can test "is this known message in the
  backups?" (confirmation attack). Systems with one trust domain therefore name objects by a
  **keyed** hash (HMAC with a secret derived from the master key).
- *How is the object encrypted?* *Convergent* encryption (key derived from the content) makes
  equal plaintexts equal ciphertexts and is needed only when parties that do not share a key
  must deduplicate against each other. With one key holder — CoreMail's case — ordinary
  randomised encryption stays; the server compares hashes before it encrypts.
- A key change starts a new, separate set of objects; reusing objects of the old key would leave
  the new backups readable with the old key.

**Write-once retention and shared objects.** Object-level retention is set per object version
with a "retain until" date; it can be extended at any time and (in the strict mode) never
shortened. A delete without version id on a versioned bucket only adds a delete marker; the data
stays and stays billed until that version is removed. For deduplicated stores this means:

- A snapshot is only as protected as its *oldest* shared object. An object uploaded a year ago
  with a 30-day lock is unprotected today although tonight's snapshot needs it.
- The documented answer is to **extend** the retention of every object the new snapshot
  references. To keep the number of requests down, extensions are grouped into periods
  ("generations"): each object is extended once per period to "end of period + lock time"
  instead of on every run.
- Unreferenced objects are not extended and are collected once their lock has run out, so
  garbage lingers for up to lock time + one period.

**Many small objects.** Object stores bill and limit by request as well as by byte: one write
request per object, 1,000 keys per listing call, and "infrequent access" or archive tiers bill a
minimum size and a minimum storage time per object. Deduplicating tools therefore often bundle
small pieces into pack files of several MiB. Packs cut the object count by orders of magnitude
but make deletion a rewrite (repacking), which fights write-once retention, they need an extra
index from piece to pack position, and one lost pack takes hundreds of pieces with it.

**Granularity.** Whole-file deduplication (here: whole message) is simple and exact. Chunk-level
deduplication also finds the same attachment inside different messages, at the price of a chunk
index, more objects and a more complex restore.

## Goals

- **Guiding rule of the user (2026-12-26): backups must always be space-optimised.** Where two
  ways are equally safe, the one that needs less storage is taken; where space stands against
  safety or against an earlier decision, the conflict is shown and the user decides (section
  "Checked against the space rule").
- A backup run that reads and uploads only what the backup store does not have yet; run time and
  upload volume follow the daily change, not the mailbox size.
- Every kept run stays a complete, independent restore point; storage grows with the change
  between runs.
- Everything the lifecycle plan builds keeps working unchanged in meaning: tiers by run,
  pinning, `expiresAt` / `keepReasons`, the per-backup index and browse API, the guided restore
  flow with item restore, Object Lock, the calendar and the overview.
- The backup bucket alone plus the key is enough to restore — no dependency on the database
  that is being backed up.
- Old ZIP backups stay restorable, browsable and downloadable; any snapshot can still be handed
  out as one ZIP with evidence hashes and case reference.
- Deleting shared data is the most guarded operation in the backup-service.

## Non-goals

- Chunk-level or attachment-level deduplication (same attachment in different messages). The
  format leaves room for it (object kinds), nothing is built.
- Pack files for small messages. Decided by measurement after stage 1 (see risks and
  decisions), not built up front.
- Incremental **system** backups (`pg_dump`) and MBOX. The database dump stays a full file per
  run.
- Replacing the volume backup of the mail object store (docs/backup.md section 5 stays true).
- General replication of the incremental store to a second target. (An external target for the
  monthly ZIP copy **is** planned — section N.)
- Deduplication across installations or tenants with different keys.

## Design

### A. Store layout

Everything stays in `BACKUP_BUCKET`, written through `upload/s3.ts`, encrypted with the existing
frame format (`CMBK` version 1 — no change to `crypto/backup-crypto.ts` besides one derived
secret). New key spaces:

| Key | Content |
|---|---|
| `objects/<keyId>/<aa>/<name>` | one message (or one task attachment), deflate-compressed, then encrypted. `<keyId>` = the 8-byte id of the master key (hex), `<name>` = HMAC-SHA-256(name secret, plaintext SHA-256) in hex, `<aa>` = its first two characters |
| `full-backup/<day>/<runId>/[shared/]<email>.snap.enc` | snapshot index of one mailbox in one run (section B) |
| `full-backup/<day>/<runId>/[shared/]<email>.pim.zip.enc` | the non-mail part: contacts, groups, calendars, notes, tasks as a ZIP exactly as today |
| `mailbox/<userId>/<epochMs>.snap.enc` / `.pim.zip.enc` | the same for a single-mailbox backup |
| `store/gc-pending.enc`, `store/repair.enc` | work lists of the collector and the check (section D, E) |

Decisions inside this layout:

- **One object per message.** A message is the unit the mail store already hashes, the unit of
  item restore and the unit of deletion. Deleting is a plain delete, the lock date is per
  object, a single message is one GET — no ranged read, no repacking.
- **Keyed name.** Name secret = HKDF(master key, "coremail-backup-v2 object name"). The storage
  operator sees neither the plaintext hash nor which mails are equal to known ones. The
  plaintext SHA-256 stays in the (encrypted) snapshot index as the evidence hash.
- **Key domain.** The `<keyId>` level makes a key change a clean break: runs under a new key
  write into a new domain and upload everything once; older snapshots keep reading their domain
  through the keyring. Each snapshot names its domain in the index header and references only
  objects of that domain.
- **Compression**: every object is compressed before it is encrypted — see "Compression" below.
- **The run and day prefix is kept** for the per-run objects, so `archiveKeyInfo`
  (`restore/source.ts`), the run grouping of the lifecycle plan, the calendar and the listing
  rules need only the two new suffixes.
- Listing code for the BCP (`listBackups`, "Alle Objekte") must skip `objects/` and `store/` —
  otherwise the 10,000-key cap is filled with message objects.

### Compression (requirement of the user, 2026-12-26: backups are to be compressed)

**What happens today.** The ZIP format compresses: `export/zip.ts` uses deflate level 6, each
entry on its own (ZIP method 8), and the finished archive is then encrypted. The database dump
is compressed by `pg_dump` itself (`--compress=6`). Not compressed today: MBOX exports and the
object list of the system backup (`objects-manifest.tsv`) — both are only encrypted.

**What the new format does.** Compress, then encrypt — the only order that works, because
encrypted bytes look random and do not compress.

- **Unit**: each message object (and each task attachment object) is compressed on its own. No
  shared dictionary and no stream across messages: every object stays readable alone, and
  nothing about one message can leak through the size of another.
- **Algorithm**: raw deflate, level 6, from `node:zlib` (asynchronous, so the work runs in the
  thread pool and not on the event loop). Why this one of the three in the Node standard
  library:
  - It is what the ZIP format uses today — same ratio, same CPU cost, known behaviour on this
    code base, and every tool on every system can read it (matters for the offline script and
    for a recovery without CoreMail).
  - Brotli compresses text 15–20 % better but at that quality is several times slower; at a
    speed comparable to deflate the gain is small. On mail it hardly matters, see "Expected
    saving".
  - Zstandard is the fastest, but it is not a stable part of `node:zlib` in every Node 22
    release the image may run on (`engines` allows Node 20). Not usable without a new
    dependency.
- **How an object says how it is packed**: the plaintext of an object starts with a 10-byte
  object header — format byte (1), method byte (0 = stored, 1 = raw deflate; 2 and 3 reserved
  for Brotli and Zstandard), raw length (8 bytes) — followed by the data. The header is inside
  the encryption, so it is authenticated by GCM and invisible to the storage operator.
  The `CMBK` frame header is **not** changed and its reserved flags byte stays 0: today's
  decryptor does not look at that byte, so an older tool would hand out compressed bytes without
  any hint. With the marker inside the plaintext `crypto/backup-crypto.ts` and
  `scripts/decrypt-backup.mjs` stay as they are; the offline script
  `scripts/export-snapshot.mjs` reads the object header.
- **Stored instead of compressed**: when deflate saves less than 3 %, the object is written
  with method 0 (already compressed content gains nothing and would only cost CPU on every
  read).
- **A later change of algorithm or level** needs no migration: the method byte says how each
  object is read, old objects stay as they are, new ones use the new method.

**Effects on the rest of the design.**

- *Deduplication keys*: unchanged. The SHA-256 and the keyed object name are computed from the
  **raw, uncompressed** message — never from compressed bytes, which differ between library
  versions and levels. The same message is therefore the same object whatever method wrote it,
  and changing the method later creates no duplicates.
- *Ranged reads*: none are needed in this format — a message is one object and is fetched
  whole; a deflate stream cannot be entered in the middle, and it does not have to be. The
  ranged read of the lifecycle plan stays what it is for ZIP archives (it fetches one compressed
  ZIP entry and inflates it). If pack files are ever added (stage 7), each piece is compressed
  on its own, so a range always covers whole pieces.
- *Integrity*: three checks in a row on every read — GCM authenticates the stored (compressed)
  bytes frame by frame, inflating must end exactly at the raw length of the object header, and
  the SHA-256 of the inflated bytes must equal the hash in the snapshot index. Inflating is
  capped at that raw length and at `BACKUP_RESTORE_MAX_MESSAGE_BYTES`, so a manipulated or
  damaged object cannot blow up memory. The rotating data check (level 2) inflates and hashes
  too.
- *Size as a side channel*: compression makes the stored size depend on the content. Someone
  who sees object sizes learns roughly how compressible a message is — nothing more, because
  each message is compressed alone and at rest. Accepted; the same is true of today's ZIP.
- *Other objects*: the snapshot index is gzip NDJSON, the `.pim.zip` is a deflate ZIP, both then
  encrypted. Everything the new format writes is compressed.
- *CPU*: as today's ZIP run per byte, but only for new messages. First run: 500 GB through
  deflate, well under an hour of CPU per core used at typical speeds; nightly: negligible.

**Expected saving.** Mail is mostly attachments by volume, and attachments are base64 text of
files that are already compressed (PDF, Office documents, images, archives). Base64 carries
6 bits in every 8-bit character, plus line breaks; deflate wins that redundancy back and
nothing more. So:

| Content | Stored size after deflate |
|---|---|
| base64 of already compressed files (most of the bytes) | about 75–77 % of raw |
| headers, plain text, HTML | about 25–40 % of raw |
| typical mailbox as a whole | about **78 %** of raw (range 70–85 %) |

Compression therefore saves about a fifth to a quarter — in the example below 500 GB of mail
become about 390 GB. That figure was already used in the estimate (it is what today's ZIP
achieves too); it is not an additional saving on top of it. A better algorithm would not change
much: the 75 % floor of base64 is information that is really there, so Brotli would gain only a
few points on the small text share (roughly 1–2 % of the total). The large saving of this plan
comes from deduplication between runs, not from compression.

**MBOX backups and the object list of the system backup (decision 21).** Both are compressed
too, as a small change of its own that does not depend on any stage of this plan:

- They are gzip-compressed (`node:zlib`, level 6) **before** encryption, as a stream.
- **Nothing changes for whoever downloads**: the download and the restore decrypt and
  decompress, so an MBOX export still arrives as a plain `.mbox` file that every mail program
  opens. Only the stored object is smaller. No route, file name or format handed out changes →
  **MINOR**.
- Old, uncompressed objects stay readable: after decryption the reader looks at the first two
  bytes (gzip starts with `1f 8b`, an MBOX with `From `, the list with a text line) and
  inflates only then. No flag in the `CMBK` header, no migration.
- `scripts/decrypt-backup.mjs` gets the same check, so the offline path also hands out the
  plain file; an older copy of the script hands out a `.gz` that any tool unpacks —
  `docs/backup.md` says so.
- The recorded hash of an MBOX backup (`BackupJob.sha256`, used with a case reference) stays
  the hash of the plain file that is handed out, taken before compression.
- Expected saving: as for mail in general, about a fifth to a quarter for MBOX; the object list
  (text lines of keys and hashes) shrinks by more than half. Not measured.
- Tests: round trip for both; old uncompressed object still restores; the download is
  byte-identical to the MBOX that was written; inflate is streamed and capped by the restore
  size limit; offline script on old and new objects.

### B. Snapshot index = manifest = browse index

One gzip NDJSON object per mailbox and run, encrypted like every backup object. It is **version
2 of the catalogue format of the lifecycle plan** (`coremail-backup-index`), so there is one
format and one reader:

- Header line: format, version 2, kind `snapshot`, created, mailbox id, owner address, key
  domain, folder list with counts, the SHA-256 and size of the `.pim.zip`, totals (messages,
  logical bytes, new objects, new bytes), case reference when given, warnings.
- One line per message: folder index, UID, flags, internal date, `Date`, size, **SHA-256**,
  Message-ID, subject, from, to (capped), has-attachments — the fields of catalogue version 1 —
  and no ZIP position. The object key is not stored; it follows from SHA-256, key domain and name
  secret. (Because a line holds no position, a later move to pack files would not touch any
  snapshot.)
- Every index is **complete**: it lists the whole mailbox, not the difference to the previous
  run. No snapshot needs another snapshot.
- It holds everything `coremail-manifest.json` holds for messages, so the restore engine needs no
  second file.

Readers: the browse API of the lifecycle plan serves pages from version 1 (ZIP archive,
`readPlainRange`) and version 2 (one GET per message) through one small interface
("give me the bytes of line n"). Subjects and senders in the index are covered by the same
rights and audit rows as there.

Size: roughly 120–150 bytes per message after gzip (hashes and Message-IDs do not compress).
30,000 messages ≈ 4 MB per mailbox and run. This is the part of a snapshot that is *not*
deduplicated; see the estimate.

### C. A backup run

`runFullBackup` and `runSingleMailboxBackup` branch on the format: `zip` as today, new value
`snapshot`. Per mailbox:

1. Read the message rows in pages from the database (the query `export/mbox.ts` uses, without
   loading the raw message). SHA-256 = parsed from `storagePath` when it is a content-addressed
   key; otherwise (legacy row, or a path that is not content-addressed) the message is loaded
   with `loadRawMessage(…, { persist: false })` and hashed.
2. Load the newest completed snapshot index of the same mailbox in the same key domain, if any
   ("known set"). Hashes on the repair list (section E) are removed from it.
3. For every hash not in the known set: HEAD the object; when missing, load the raw message,
   **check that its SHA-256 matches** (a mismatch means the mail store object is damaged: it is
   stored under its real hash and reported as a warning of the run), compress, encrypt, PUT with
   "only if absent" where the store supports conditional writes. Uploads run with a small fixed
   concurrency.
4. Task attachment bytes go the same way (`objects/…` by their SHA-256); the `.pim.zip` then
   holds everything `exportZip` writes today except `mail/` and `tasks/files/` — `exportZip`
   gets a switch for that, no second exporter.
5. Extend lock dates when Object Lock is on (section F).
6. Upload `.pim.zip.enc`, then **the index last**. The index is the commit: a run that dies
   before leaves unreferenced objects (reused by the next run or collected), never a half
   snapshot.
7. Child job row as today: `format: 'snapshot'`, `downloadUrl` = index key, `extraKeys` = the
   `.pim.zip.enc` key, `messageCount`, `sizeBytes` = bytes this run wrote (new objects + index +
   pim), `logicalBytes` = size of the mailbox as a full copy, `sha256` = hash of the index
   plaintext.

What a run no longer needs: the per-mailbox temp ZIP (a message is streamed from the mail store
to the backup store), and reading messages that are already stored.

Not a point-in-time copy of a mailbox — as today, rows are read in pages while mail arrives.

### D. Expiry and garbage collection

**Expiry stays what the lifecycle plan defines and needs no change**: rules select runs; a run
expires as a whole; the job's `downloadUrl` and `extraKeys` are deleted — for a snapshot these
are the index and the pim archive, a few MB. Pinning, `keepReasons`, `expiresAt`, "newest archive
of every mailbox is kept", "nothing expires after a failed run" and the Object Lock skip work on
runs and do not see shared objects at all. A schedule may hold ZIP runs and snapshot runs side by
side; the tier module counts both as runs.

**Shared objects are removed only by the collector** (`store/gc.ts`, pure decision functions +
thin I/O, unit-tested), mark and sweep without counters:

1. *Exclusive.* A Redis lock; the collector does not start while any backup, restore or check
   runs, and those wait for it. Started after the daily expiry at most once a day, and by hand.
2. *Mark.* List every `*.snap.enc` **in the bucket** (not from job rows — an index that exists
   protects its objects even when the database lost the row or was restored to an older state).
   Read each one and collect the object names. **Any index that cannot be read, decrypted or
   parsed aborts the pass.** No partial mark set ever reaches the sweep.
3. *Candidates.* List `objects/`. Unmarked objects are written to `store/gc-pending.enc` with
   the time they were first seen unreferenced.
4. *Sweep.* An object is deleted only when it is unmarked in this pass **and** was already a
   candidate in a pass at least `BACKUP_GC_GRACE_DAYS` (default 7) earlier **and** its lock
   allows it (`assertDeletable`, fail-closed as today). A candidate that is referenced again
   leaves the list.
5. *Brake.* When a pass would delete more than a set share of the store's objects (default
   20 %), it deletes nothing, ends `FAILED` and notifies the admins like a failed backup; an
   ORGANIZATION_MANAGEMENT admin can confirm that one pass by hand after looking at the dry run.
6. *Dry run* returns counts and bytes per step without writing anything.
7. Each pass writes a `BackupStoreRun` row and the audit row `backup.store.gc` (objects, bytes,
   candidates, skipped as locked).

Why no reference counters and no object table in the database: they would be a second truth
that can disagree with the bucket, and the database is the very thing a backup must survive
losing. The price is that a pass reads every live index (see costs).

### E. Integrity

- **On write**: the store's upload checksum; the source hash check of step C.3.
- **On read** (restore, download, export): GCM authentication per frame, then the SHA-256 of the
  decompressed bytes against the index. A mismatch fails that message, never silently.
- **Check, level 1 — structure** (daily, after the run; listing only): every index of a kept run
  is readable and every object it references exists with a size above the frame header.
- **Check, level 2 — data** (rotating): a share of all objects is downloaded, decrypted and
  hashed per day so that every object is read once per `BACKUP_VERIFY_CYCLE_DAYS` (default 90;
  0 switches it off).
- **Repair**: a missing or damaged object goes onto `store/repair.enc`. The next run of a
  mailbox that still holds a message with that hash uploads it again (step C.2). When no mailbox
  has it any more, the affected snapshots are marked "beschädigt: n Nachrichten nicht lesbar" —
  they stay restorable for everything else, and the overview goes to *Fehler*.
- Results: `BackupStoreRun` rows (kind `check` / `verify`), shown in the overview; a failed check
  notifies the admins.
- **Second copy** (decision 3): the recommended setup creates a monthly classic ZIP full backup
  next to the incremental schedule, because a deduplicated store holds each message exactly once
  by design. The ZIP shares nothing with `objects/`. Replicating the bucket off-site stays a
  recommendation in the docs.

### F. Object Lock

- Index and pim archive are locked at upload exactly as archives today.
- New message objects get `retain until = end of the current lock period + lock days` at upload.
  A lock period is a fixed window (`BACKUP_LOCK_PERIOD_DAYS`, default 30).
- **Extension**: the first snapshot of a mailbox in a lock period extends every object it
  references to that same date (one retention request per object); later runs in the same
  period extend only what the previous index of that period did not contain. A run counts as
  locked only when its extension pass finished; a failed pass fails the mailbox's backup
  (fail-closed, like an upload to a bucket that lost the capability).
- Result: every snapshot is protected for at least the configured lock days from its creation,
  in both modes, including all shared objects it needs. Extensions only ever move dates
  forward; the date is capped by the validated setting (max 3650 days), which matters because
  the strict mode cannot be undone.
- The collector skips locked objects and takes them in a later pass. Garbage therefore stays for
  up to lock days + one lock period after its last snapshot expired.
- On a versioned (lock-enabled) bucket the collector deletes the **object version**, not the
  key, and also removes superseded versions of live keys once unlocked. Otherwise deleted data
  would stay billed behind delete markers. (Whether today's archive delete already does this is
  to be checked in stage 3 and fixed there if not. Checked: it did not; fixed in stage 3.)
- The form of the lifecycle plan that warns "lock shorter than the longest tier" stays valid:
  the lock protects a snapshot for lock days, the tier may keep it longer unprotected.

### G. Restore, browse, download

- **Restore** (`restore/job.ts`, `restore/engine.ts`): a new item source next to `zipItems` and
  `mboxItems` — `snapshotItems(indexKey, selection)` reads the index and yields `RestoreItem`s
  (raw bytes from the object, folder, flags, internal date). Everything after that is the
  existing path: `restoreItems()` → `storeRawMessage` + message-store `createMessage`,
  duplicate skip by content, `restoredAt`, quota check, per-mailbox lock, realtime. The pim
  archive goes through the existing ZIP readers (`address-book.ts`, `notes.ts`, `tasks.ts`; task
  attachment bytes from `objects/`). **No new message writer.**
- A whole-mailbox restore streams message by message; the 20 GiB temp limit no longer applies to
  snapshots.
- **Guided flow of the lifecycle plan**: "Von wann?" lists restore points of a mailbox — ZIP
  runs and snapshot runs in one list, newest first. "Was?" browses index version 1 or 2. "Wohin?"
  and "Prüfen" are untouched. `POST /restore` and `POST /restore-items` accept a snapshot job or
  key like an archive.
- **Download as one file**: the download of a snapshot job assembles a ZIP on the fly in today's
  layout — `mail/<folder>/<uid>.eml`, the entries of the pim archive, `coremail-manifest.json`
  (format version 1, built from the index) and `coremail-manifest.sha256`. Each message is
  hash-checked while it is added. The result restores through the existing upload path and reads
  with every ZIP tool. Audit `backup.job.download` as today.
- **Download as EML** (decision 16; the action "Als EML herunterladen" and the route
  `POST /archives/download-items` are defined in the lifecycle plan, section C): the same route
  accepts a snapshot job or index key. For every selected message the object is fetched,
  decrypted (GCM checked), inflated up to its raw length, and its SHA-256 compared with the hash
  in the index — only then are the bytes handed out, and they are the **original bytes** of the
  message, the same that a download from a ZIP backup gives. One message → `.eml`; several or a
  folder → a ZIP of `.eml` files, streamed message by message (no temp file, no size limit of
  the restore path). A message that fails a check is not delivered: a single download answers
  with an error, a ZIP download leaves it out and lists it in `download-errors.txt` inside the
  ZIP, and the audit row counts it. No ranged read and no whole archive are needed, so one
  message out of a 5 GB mailbox costs one small request. Same role (`backupMailboxData`), same
  audit action (`backup.download.items`), same limits on the number of items as for ZIP
  backups. A legacy message without stored original is handed out as it was rebuilt at backup
  time (the index marks it). Ships with **stage 4**.
- **Evidence export**: the manual mailbox export with case reference (10.13) is unchanged — it
  exports the live mailbox as a ZIP. New: "Als Archiv exportieren" on a snapshot creates an
  ordinary ZIP backup job from that snapshot (stored in the bucket, `caseReference`,
  `BackupJob.sha256` of the archive, per-message hashes in the manifest, audit
  `backup.snapshot.export`). The stored archive has one fixed hash, however often it is
  downloaded; an on-the-fly download does not (ZIP timestamps and compression are not
  reproducible), its per-message hashes are the stable evidence.
- **Offline**: `scripts/decrypt-backup.mjs` keeps working for any single object.
  `scripts/export-snapshot.mjs` builds the ZIP from a copy of the bucket and the key without a
  running CoreMail.

### H. Old ZIP backups

By themselves ZIP archives are left alone: they keep their keys, their restore path, their
download, their catalogue (lifecycle plan) and expire through the same tier rules. The format
`zip` stays available through the API and the CLI and for the monthly second copy. Switching a
schedule to `snapshot` changes only future runs; the first snapshot run uploads everything once.

The user decided (decision 11) that old ZIP backups are **taken over into the new store** so
their space is freed at once — section M.

### L. The monthly ZIP second copy (decisions 3, 8, 9)

- Created by the recommended setup as its own schedule: scope `full`, format `zip`, once a
  month, **only the newest copy is kept** (`keepLast: 1`).
- **Order of operations**: the new copy is written first. Then each of its archives is read
  back from the store, decrypted, and its SHA-256 compared with the hash taken while it was
  written. Only after that is the previous copy removed. So two copies exist for the length of
  one run plus its check (some hours); the form says so next to the size.
- A mailbox whose archive failed or did not verify keeps its previous archive (the existing rule
  "newest archive of every mailbox is kept"); the run ends `PARTIAL` and notifies the admins.
- The check costs one full download of the copy per month. It is what makes the copy a second
  copy and not a hope.
- **Under Object Lock** the previous copy cannot be removed before its lock date. It stays, is
  shown as "Gesperrt bis …", and is removed by the first expiry pass after that date. With a
  lock of *n* days about 1 + ⌈n ÷ 30⌉ monthly copies exist at the same time (two at 30 days,
  four at 90) — 390 GB each in the example. The Object Lock form shows that figure before the
  admin saves. Nothing tries to bypass the lock.
- Expiry of this schedule never touches snapshot runs or `objects/`, and the import (section M)
  never touches this schedule's archives.

### M. Import of old ZIP backups into the new store (decision 11)

**What it does.** Each old ZIP backup of a mailbox becomes a snapshot with its original date,
its messages go into `objects/` (almost all of them are there already or are shared between the
old runs), and the ZIP is deleted. 17 old full copies shrink to about one.

**Which backups.**

- Imported: ZIP backup jobs of schedules that have been switched to incremental, and manual ZIP
  backups — archives with or without manifest (without: folders from paths, flags unknown, the
  rule the restore uses today).
- **Not imported, left exactly as they are**:
  - archives of schedules that are still `zip` — above all the monthly second copy, which is a
    ZIP on purpose;
  - **MBOX backups**: they hold no folders and no flags and are an export format; they stay
    files and expire by their rules;
  - **backups whose key is no longer available**: they cannot be read, so they cannot be
    imported. They are listed as "Schlüssel fehlt", are never deleted by the import, and stay
    restorable the day the key is supplied. (A backup written with another key that *is* in the
    keyring is imported and stored under the current key.)
  - **archives with a case reference** (evidence exports): the recorded hash is the hash of that
    file; deleting the file would make the record unverifiable;
  - **pinned archives**: a pin means "keep this file", so the import never deletes it. Skipped with the
    reason "angeheftet"; an archive that is unpinned is taken over by the next import;
  - archives larger than the restore limit (`BACKUP_RESTORE_MAX_BYTES`) and archives that
    expire within 7 days anyway.
- **Under Object Lock**: a locked ZIP cannot be deleted before its date. Importing it earlier
  would add data without freeing any, against the space rule. It is therefore skipped with
  "wartet bis <Datum>" and taken up by itself once the lock has ended; the import stays
  pending until then. The lock is never bypassed.

**Per archive, in this order.**

1. Download and decrypt into the temp directory (the existing restore path).
2. For every message: compute the SHA-256, compare it with the manifest where the manifest has
   one (a mismatch stops this archive: not imported, kept, reported as damaged), store the
   object when the store does not have it. Task attachment files go the same way.
3. Build the `.pim.zip` from the archive's non-mail entries and the snapshot index (version 2)
   from the manifest and the message headers — or from the archive's catalogue when the
   lifecycle plan has already written one. Index header: `created` = **the original backup
   date**, `importedFrom` = archive key and archive SHA-256, the case reference is not needed
   (such archives are not imported).
4. Write pim and index next to the old archive, under the **same day and run prefix**, so the
   run stays the same run in every list and in the calendar.
5. **Verify**: read the index back; every hash it lists exists in the store with a plausible
   size; the number of messages equals the number of mail entries of the ZIP; every object
   *newly written* for this archive is downloaded, decrypted, inflated and hashed once.
6. Only now change the **same job row** to the snapshot: `format`, `downloadUrl` (index),
   `extraKeys` (pim, and the old ZIP key until it is gone), `logicalBytes`, `sizeBytes`.
   `createdAt`, `completedAt`, `scheduleId`, `parentJobId`, `pinnedAt` / `pinNote`,
   `keepReasons` and `expiresAt` are not touched — because it is the same row with the same
   date, **tier rules, pins and keep reasons carry over without any extra rule**. The archive's
   old SHA-256 is kept in `progressMeta.importedArchiveSha256`.
7. Delete the ZIP and its catalogue object (`deleteObject`, with the lock check). A delete that
   fails leaves the key in `extraKeys`; it is tried again on later passes and goes with the run
   at the latest.

A crash at any step leaves either the untouched ZIP job or the complete snapshot job. Running
an archive twice is harmless (objects are written "only if absent", the index is rewritten).

**How it is started.**

- One button, "Alte Sicherungen in den neuen Speicher übernehmen", in Einstellungen and offered
  right after "Auf inkrementell umstellen". ORGANIZATION_MANAGEMENT only — it deletes backups.
- It opens with a **dry run**: number of archives that will be imported, skipped (with the
  reason: locked until, key missing, MBOX, case reference, too large), the space they use today
  and the space freed. The freed space is computed from the hashes in the manifests, read with
  the ranged read of the lifecycle plan without downloading the archives; for archives without
  hashes (before 10.13) it is given as a range.
- After confirmation it runs **in the background**, one archive at a time, newest first, as a
  `BackupStoreRun` of kind `import` with progress (archives done / total, bytes freed) in the
  Übersicht. It gives way to scheduled backups between archives and counts as a writer for the
  collector's exclusivity.
- **Resumable**: its state is the job rows themselves — a ZIP job that is still a ZIP job has
  not been done. After a restart, a stop ("Anhalten") or a failure it continues with what is
  left; locked archives are picked up when their date has passed.
- Audit: `backup.import.start`, `backup.import.stop`, one row `backup.import.archive` per
  archive (job, mailbox, bytes before, bytes written, result).

**What it costs.** Every imported archive is read once — 6.6 TB of download and temp-file
traffic in the example, spread over hours or days in the background. The space is freed archive
by archive while it runs.

### I. Data model (additive only)

- `BackupJob.format` and `BackupSchedule.format` (both `String`) get the value `snapshot`. No
  column, no enum change.
- `BackupJob.logicalBytes BigInt?` — size of the mailbox as a full copy (snapshot jobs).
- New model `BackupStoreRun` (`backup_store_runs`): `id`, `kind` (`gc` | `check` | `verify` | `import`), `progress Json?`,
  `status`, `dryRun`, `startedAt`, `finishedAt`, `objectsTotal`, `bytesTotal`,
  `objectsReferenced`, `objectsDeleted`, `bytesDeleted`, `objectsMissing`, `objectsDamaged`,
  `errorMsg`, `triggeredBy`. The newest rows feed the overview (store size, deduplication
  factor = sum of `logicalBytes` of kept runs ÷ `bytesTotal`).
- Columns of the lifecycle plan that this plan relies on: `parentJobId`, `pinnedAt`,
  `keepReasons`, `expiresAt`, rows kept as `EXPIRED`.
- Tunables as environment variables with defaults, no settings UI: `BACKUP_GC_GRACE_DAYS` (7),
  `BACKUP_GC_MAX_DELETE_PERCENT` (20), `BACKUP_VERIFY_CYCLE_DAYS` (90),
  `BACKUP_LOCK_PERIOD_DAYS` (30), `BACKUP_UPLOAD_CONCURRENCY` (8).

### J. API and BCP

Below `/api/v1/admin/backups`, organisation-wide like the rest (`requireUnscoped`, scope entry
in `docs/rbac.md`):

| Route | Purpose | Rights |
|---|---|---|
| `GET /store` | store size, objects, deduplication factor, last check and collector results | area servers (read) |
| `POST /store/check` | start a check now | area servers (write) |
| `POST /store/gc` (`?dryRun=1`, `?confirm=<run id>` after a brake) | start the collector | dry run: area servers (read); real pass: ORGANIZATION_MANAGEMENT |
| `POST /jobs/:id/export` | ZIP export job from a snapshot (`caseReference`) | `backupMailboxData` (mailbox content) |
| `POST /store/import` (`?dryRun=1`), `GET /store/import`, `DELETE /store/import` | import of old ZIP backups: dry run, start, state, stop (section M) | dry run and state: area servers (read); start and stop: ORGANIZATION_MANAGEMENT |

No route is removed or changed in meaning. `isMailboxDataRoute()` gets the export route.

BCP (inside the page the lifecycle plan designs): **the schedule form gets no field "Art der
Sicherung"** (decision 5) — see "Existing ZIP schedules, API and CLI" below; the card "Speicherplatz der Sicherungen" shows stored size and, once measured, "spart
n × gegenüber vollständigen Kopien"; the storage estimate of the retention form uses the measured
daily growth instead of "n × current size"; a backup's row shows "Inkrementell" and its logical
size; the status rules of `backupHealth` get: last check failed or objects missing → Fehler,
check older than 14 days or collector braked → Warnung. The primary button still reads
"Sicherung starten".

### K. Existing ZIP schedules, API and CLI (decision 5: "Nur neues")

The user decided that the form "Neuer Zeitplan" offers no choice of format: a new schedule
backs up only what is new. What this means, and what it costs:

- **BCP, from stage 5**: "Neuer Zeitplan", "Sicherung starten" and "Empfohlene Sicherung
  einrichten" create incremental backups, without a field to choose. The only classic ZIP full
  backup the BCP creates is the monthly second copy of the recommended setup (decisions 3
  and 8). A ZIP schedule cannot be created in the BCP any more.
- **BCP, stages 1–4**: the form is unchanged and creates ZIP schedules as today. The
  incremental format is reachable through the API and the CLI only, for testing in the field,
  until the collector and Object Lock have shipped.
- **Schedules that already exist are never changed by an update.** A ZIP schedule keeps running
  as a ZIP schedule, with its retention and its history. Its row shows "Vollständige Kopie
  (ZIP)" and one button **"Auf inkrementell umstellen"** with the expected saving next to it;
  the Übersicht shows a notice while such a schedule runs nightly ("schreibt jede Nacht eine
  vollständige Kopie"). Switching changes future runs only; the old ZIP runs stay and expire by
  the rules. Editing such a schedule in the form keeps its format.
- **API and CLI keep everything.** `format` stays a field of the schedule and backup routes with
  the values `zip`, `mbox` and the new `snapshot`; a request without `format` gets what it gets
  today. Removing the field, a value, or changing that default would be an incompatible change
  → **MAJOR**, not planned. Scripts and the CLI keep working unchanged.
- **The cost, stated plainly**: two formats are maintained for good (writer, restore, browse,
  download, tests for both). An admin who wants a nightly ZIP schedule has to use the API or the
  CLI. And an installation that never presses the switch button keeps using full space — the
  space rule is honoured by offering the switch visibly, not by switching silently (decision 14).
- The manual mailbox export with case reference stays a ZIP: it is a file to hand out, not a
  backup run.

### N. The ZIP copy follows the available storage; external target (decision 15)

Requirement of the user: the ZIP copies must fit the storage that is available — otherwise
there must be a way to attach external storage.

**Why this needs something new.** An object store does not say how much room is left; a bucket
simply refuses writes when its quota is reached — and then the nightly backups fail too. So the
room has to be told to CoreMail.

- **Storage budget**: one new setting, "Verfügbarer Speicher für Sicherungen" (GB, empty = not
  known). Where the target reports a quota or free space (a mounted folder does), the form
  proposes that figure. The Übersicht shows used / budget for the store and for the ZIP copy.
- **Check before every monthly copy** (and before the first one is set up): expected size = size
  of the last copy, or for the first one the logical size of the newest snapshots × 0.78.
  Needed = expected size + what stays next to it (the previous copy until the new one is
  verified; with Object Lock every copy still locked). The incremental store keeps a reserve of
  its own (growth of 30 days, at least 10 % of the budget) that the copy may never use.
- **When it does not fit**, in this order:
  1. an **external target** is configured → the copy goes there (below);
  2. otherwise the copy is **not written**: the run ends `SKIPPED` with the reason, the previous
     copy stays, the admins are notified, the Übersicht shows "Zweite Kopie ausgesetzt: zu wenig
     Speicher (fehlen … GB)" with the two ways out (more storage, external target). Nightly
     incremental backups are never touched by this.
  Never done: deleting the previous copy first to make room (decision 17), and
  never a partial copy presented as complete.
  The same holds when the external target has no room either (its own budget or the free space
  it reports): the copy is skipped with the warning and is **not** written to the main bucket.
  While no copy has ever succeeded, the Übersicht says "Keine zweite Kopie vorhanden" instead.
- **Without a budget** (setting empty, nothing reported): the copy runs as planned and the form
  says that CoreMail cannot see how much room is left.
- The same check guards "Empfohlene Sicherung einrichten" and the Object Lock form: both show
  the room the copies will need before the admin saves.

**External target for the ZIP copy.** A second place only for the monthly ZIP copy — which also
makes it a better second copy: other hardware, other credentials.

- **Kinds of target** (decision 18: "WebDAV, API, everything a network storage box can do").
  All sit behind one small interface — write a file, read a file (with range), delete, list,
  free space if the target can tell — so the copy, its check, download and restore are written
  once:

  | Kind | How | Free space | New dependency |
  |---|---|---|---|
  | **Object store API** (S3-compatible bucket) | endpoint, bucket, region, access key, secret; the existing client | not reported → budget setting | none |
  | **WebDAV** (RFC 4918) over HTTPS | URL, user, password; `PUT` / `GET` with `Range` / `DELETE` / `PROPFIND` / `MKCOL` with the built-in HTTP client | `quota-available-bytes` (RFC 4331) where the server gives it | none |
  | **Mounted folder** | a path mounted into the container; atomic temp + rename | read from the file system | none |

  - **Network shares (SMB, NFS)** are used through the mounted folder: the share is mounted on
    the host or as a container volume and handed in as a path. Speaking these protocols from
    inside the application would need extra privileges in the container or large new
    dependencies; `docs/backup.md` gets the compose and chart examples for both.
  - **SFTP** is not built for now (decision 19); the interface leaves room for it.
  - **Not offered**: plain FTP and WebDAV over plain HTTP (password and data unprotected on the
    wire; plain HTTP only to loopback for tests), and sync protocols that need a program on the
    other side.
  - Secrets (access secret, password, private key) are encrypted at rest like other stored
    secrets and never returned by the API. The address is set by ORGANIZATION_MANAGEMENT only
    (the server connects to it).
  - WebDAV uploads go to a temporary name and are renamed (`MOVE`) when complete, so a
    broken upload never looks like a copy.
- Set in the BCP, Einstellungen → "Externer Speicher für die ZIP-Kopie", with "Verbindung
  prüfen" (write, read back, delete a test object) before it can be saved. Its own budget is
  optional; a folder reports its free space itself.
- The copy is written, read back and verified there exactly as in section L; download, restore
  and browse of those archives read from that target (the job row records the target). Archives
  are encrypted as everywhere; the target never needs the key.
- Target unreachable at run time → the run fails with that reason and is retried by the normal
  rule; it does **not** fall back to the main bucket (that would fill it unasked).
- Object Lock on the external bucket is honoured with the same rules; a folder and WebDAV have
  none. The form says so when such a target is chosen: "Kopien auf diesem Ziel sind nicht
  schreibgeschützt" — also when Object Lock is on for the main bucket.
- Not included: the incremental store on the external target, more than one external target.

Data model (additive): `BackupSettings.storageBudgetBytes BigInt?`, `BackupSettings.copyTarget
Json?` (kind, address, encrypted secret, optional budget), `BackupJob.target String?` (null =
main bucket), new value `SKIPPED` in the enum `JobStatus` (adding a value loses no data).

## Estimate of storage saved

Assumptions, written out so they can be replaced by measured values:

| | Value |
|---|---|
| Mailboxes | 100 |
| Average mailbox | 5 GB raw, 30,000 messages (about 170 KB per message) |
| Live mail data | 500 GB, 3 million messages |
| Compression (deflate, as today) | stored ≈ 78 % of raw — attachments are base64 of mostly compressed files and shrink by about a quarter, text shrinks more but is a small share of the bytes |
| Retention | 7 daily + 4 weekly + 6 monthly → up to 17 kept runs, the oldest about 180 days old |
| New mail that is still there at the next nightly run | 0.15 % of the mailbox size per day (range used below: 0.05 %–0.5 %) |
| Messages shared between mailboxes (one delivery to several local recipients) | not counted as a saving (it lowers the base by a few percent) |

| | Full copies (today) | Incremental (this plan) |
|---|---|---|
| One run | 390 GB | first run 390 GB, then about 0.6 GB a night |
| 17 kept runs, message data | 17 × 390 GB ≈ **6.6 TB** | base + 180 days × 0.15 % ≈ 1.27 × 390 GB ≈ **495 GB** |
| Indexes (not deduplicated) | in the archives | 17 × 100 × 4 MB ≈ 7 GB |
| Total | ≈ 6.6 TB | ≈ **0.5 TB** |

Saving ≈ **92 %** (factor 13). With 0.05 % daily change: ≈ 0.43 TB (93 %); with 0.5 %:
≈ 0.75 TB (89 %). A small installation (20 mailboxes of 2 GB) goes from about 530 GB to about
40 GB. The saving grows with the number of kept runs and shrinks with churn; with a single kept
run there is none.

The monthly ZIP second copy (decisions 3 and 8) next to the incremental store — it is the
largest single space cost of the whole design:

| Part | Size | Share |
|---|---|---|
| Incremental store: 17 restore points, with indexes | ≈ 0.5 TB | 56 % |
| Monthly ZIP second copy, one kept | 390 GB | 44 % |
| **Total** | ≈ **0.9 TB** | about 86 % less than today's 6.6 TB |
| Peak while the next monthly copy is written (old one not yet removed) | + 390 GB for some hours | ≈ 1.3 TB |
| Each further monthly copy kept | + 390 GB | — |

The monthly run reads and uploads everything once a month, as every nightly run does today.

Run time and traffic: the nightly upload falls from 390 GB to under 1 GB; the nightly work
becomes one database scan of 3 million rows plus the new messages. The **first** run is slower
than a ZIP run: 3 million single uploads instead of 100 large ones — at 100–200 objects per
second with the planned concurrency that is 4–8 hours.

What it costs in requests (order of magnitude from public price lists of metered object stores;
nothing on the bundled store): 3 million writes once for the first run, a few thousand a night
afterwards; a collector or structure check lists 3 million keys in 3,000 calls and downloads all
live indexes (about 7 GB in this example); a lock extension is one request per referenced object
per lock period. Tiers with a minimum billable object size or minimum storage time are a bad
home for `objects/` — most messages are far below such a minimum; the docs say so.

## Checked against the space rule

Every decision and every open point was held against "must always be space-optimised". No
decision was changed here; conflicts are listed for the user.

| Point | Space effect | State |
|---|---|---|
| One object per message (decision 1) | No dead space: a deleted message is one deleted object. Pack files would hold dead space until repacked | fits the rule |
| Compression with deflate (decisions 4, 6) | Saves about a fifth to a quarter; a stronger method would save about 1–2 % more | fits; the user chose the existing method |
| New schedules always incremental, no format field (decisions 2, 5) | Nobody creates a nightly full copy by accident | fits the rule |
| **Monthly ZIP second copy** (decisions 3, 8) | + 390 GB, 44 % of all backup storage in the example | **conflict, decided by the user: it stays**, and only the newest is kept (decision 9) — the fewest that still give an independent copy |
| **Existing nightly ZIP schedules** | Keep writing a full copy every night until an admin switches them — 6.6 TB instead of 0.5 TB in the example | **conflict**: an update never changes a schedule. Decided by the user (decision 14): an update never changes a schedule; visible switch button with the expected saving and a notice (section K) |
| **Old ZIP backups after the switch** | Up to 17 old full copies would stay until the tier rules let them go — the last after about 6 months | **resolved for space** (decision 11): they are imported into the store and deleted (section M). Left over: archives under Object Lock until their date, MBOX, archives without key, evidence archives |
| **Grace time before shared data is deleted** | Unreferenced data stays that long: about 0.6 GB per day of grace in the example — 4 GB at 7 days, 18 GB at 30 | decided: 7 days (decision 10) |
| Snapshot indexes are not deduplicated | ≈ 7 GB of 0.5 TB (1.4 %) | accepted for now; reusing the index of an unchanged mailbox is noted as a later saving |
| Object Lock | Unreferenced data cannot be deleted before its lock ends: up to lock days + one lock period of garbage | inherent to write-once protection; only when the admin switches Object Lock on |
| **Object Lock stays on ZIP until stage 3** (decision 13) | An installation with Object Lock keeps writing full copies until stage 3 has shipped | **conflict, decided by the user**: safety of the lock first; ends with stage 3 |
| **Monthly ZIP copy larger than the storage that is left** | The copy, its overlap while the next one is written, and locked older copies can fill the bucket and then stop the nightly backups too | **requirement of the user (decision 15)**: the copy follows the available storage, or goes to an external target — section N |
| Key change | The store doubles until the snapshots of the old key have expired | inherent: sharing data with the old key would defeat the change |
| Pinned backups, retention tiers | Kept on purpose; with deduplication a further kept run costs only its changes | by the user's choice in the lifecycle plan |
| Full read every 90 days (decision 12) | none — it costs traffic and time, not storage | no conflict |
| MBOX backups and the object list of the system backup were not compressed | small; MBOX is used for manual exports | resolved (decision 21): compressed in storage, download unchanged |

## Stages

Each stage ships alone. All are new, backwards-compatible features → **MINOR**: no route, key
layout, format or setting is removed or changes its meaning; `zip` stays the default of the
API and the CLI for good; stage 5 changes only what the BCP creates.

| Stage | Content | SemVer |
|---|---|---|
| 1 | Store layout, keyed names, snapshot run for full and single-mailbox backups (`format: 'snapshot'`, through the API and the CLI only — the BCP form is unchanged), index version 2, whole-mailbox restore from a snapshot through the existing engine, on-the-fly ZIP download, structure check, `BackupStoreRun`, `GET /store`, listing rules. **Nothing in `objects/` is ever deleted in this stage.** Refused with a clear message while Object Lock is on. Includes a measurement against the bundled store with 1 million small objects (run time, listing time, disk use) — the go/no-go for pack files | MINOR |
| 2 | Collector (mark, two-pass sweep, brake, dry run, audit), data verification with repair list, store figures and health rules in the overview, storage estimate from measured growth | MINOR |
| 3 | Object Lock for snapshots: lock periods, extension pass, version-aware delete; snapshot format allowed with Object Lock on | MINOR |
| 4 | Browse and item restore from snapshots in the guided flow (index version 2 behind the browse API), "Als EML herunterladen" from a snapshot, export job with case reference, `scripts/export-snapshot.mjs`. Part of stage 1 when the lifecycle plan's stages 3–4 have shipped before | MINOR |
| 5 | The BCP creates incremental backups only, without a format field ("Neuer Zeitplan", "Sicherung starten"); "Empfohlene Sicherung einrichten" creates incremental schedules and a monthly ZIP full backup as second copy (only the newest kept, read back before the previous one is removed — section L; only what is missing, as today); existing schedules keep their format and get the button "Auf inkrementell umstellen" with the expected saving (section K); API and CLI unchanged | MINOR |
| 5b | Storage budget and check before every ZIP copy; external target for the ZIP copy (section N). Ships with stage 5 — the monthly copy is not offered without the check | MINOR |
| 6 | Import of old ZIP backups into the store (section M): dry run, background run, resumable, `POST /store/import`; offered after the switch button of stage 5. Needs stages 1–3; can ship together with stage 5 | MINOR |
| 7 (only if stage 1 measures it necessary) | Pack files for small messages, as a new object kind next to single objects | MINOR |

Order against the lifecycle plan: its stages 1–2 (tiers, pinning, `parentJobId`, rows kept as
`EXPIRED`) should ship first — this plan's saving comes from keeping many runs, and expiry by
run is what makes snapshots go away. Its stages 3–4 and this plan's stage 1 are independent;
whoever ships second adapts the shared index reader.

## Tests per stage

- **1**: name derivation (fixed vectors, different keys give different names, key domain in the
  path); compression (round trip for methods 0 and 1; incompressible input is stored with
  method 0; the name of an object does not depend on the method; unknown method, wrong raw
  length, output beyond the raw length and trailing bytes are refused; an object that inflates
  to other content fails the hash check); snapshot round trip against an in-memory store (export → index → restore into an empty
  mailbox: byte-exact, folders, flags, internal dates, contacts, groups, notes, tasks and task
  attachment bytes — the assertions of `restore/restore-roundtrip.test.ts`, second restore all
  duplicates); second run with no change uploads zero objects; one new, one moved, one re-flagged
  and one deleted message → one upload, index reflects all four; the same message in two
  mailboxes is stored once; legacy row without content key; mail-store object whose bytes do not
  match its key → warning and stored under the real hash; crash before the index → no snapshot,
  next run completes; key change → new domain, old snapshot still restores; on-the-fly ZIP equals
  an `exportZip` of the same mailbox entry by entry and restores through the upload path;
  structure check finds a removed object; listing skips `objects/`; `archiveKeyInfo` for the new
  suffixes; refusal while Object Lock is on. e2e step `backup`: incremental backup of B, new mail,
  second run, restore into A, IMAP sees everything byte-exact with flags and INTERNALDATE.
- **2**: collector decisions as pure tests — referenced object never a candidate; candidate
  deleted only after the grace time and a second unmarked pass; candidate referenced again is
  dropped; unreadable index aborts with nothing deleted; index present in the bucket without a
  job row still protects; brake; dry run writes nothing; locked object skipped; orphan of a
  crashed run collected after grace; a backup cannot start during a pass and the reverse.
  Expiry of a run followed by two passes frees exactly the objects no other snapshot holds
  (property test over random mailbox histories: after any sequence of runs, expiries and passes,
  every kept snapshot restores completely). Verification: tampered frame, truncated object,
  wrong content → damaged; repair re-uploads from a mailbox that still has the message; snapshot
  marked damaged when none has. `backupHealth` rules.
- **3**: lock date arithmetic (period borders, cap, never earlier than an existing date);
  first run of a period extends all, second only the new ones; failed extension fails the
  mailbox; collector deletes versions and leaves locked ones; test against a lock-enabled bucket
  of the bundled store in e2e (step `backup-lock`).
- **4, EML download**: bytes equal the stored original for one message, several, a folder; the
  same message downloaded from a ZIP backup and from a snapshot is byte-identical; stored and
  deflated objects; damaged object, wrong hash, wrong raw length → not delivered, listed in
  `download-errors.txt`, audit row; file names inside the ZIP safe and unique; role check and
  domain scope as for ZIP backups; key not in the keyring → clear error.
- **4**: browse pages identical for index version 1 and 2 of the same mailbox; item restore of 3
  of n from a snapshot; export job: archive hash stored, manifest hash file verifies, case
  reference in manifest and audit; `isMailboxDataRoute` for the export route; offline script
  against a bucket copy on disk.
- **5**: recommended setup creates `snapshot` schedules only when none exist; existing ones
  untouched; a schedule created in the BCP is `snapshot`; an existing ZIP schedule survives an
  update and an edit in the form with its format; the switch button changes only the format and
  leaves old runs alone; API requests with `format: 'zip'`, `'mbox'` and without `format` behave
  as before this plan (regression test of `scheduler/schedule-input.test.ts`); the monthly ZIP schedule is created once, keeps exactly one run, and its expiry
  never touches snapshot runs or `objects/`.
- **5, monthly second copy**: the previous copy is removed only after every archive of the new
  one was read back with the right hash; a mailbox whose new archive failed or does not verify
  keeps its previous one; a locked previous copy is skipped and removed by the first pass after
  its date; the figure "copies at the same time" for lock periods of 0, 30 and 90 days.
- **5b, storage**: expected size for a first and a later copy; copy fits / does not fit with
  and without Object Lock; does not fit and no external target → `SKIPPED`, previous copy
  untouched, notification, nightly run unaffected; does not fit and external target → written
  there; reserve of the store is never used; no budget → runs; every kind of external target (object store, WebDAV against a test server incl. quota and range, mounted folder): interrupted upload leaves no file under the final name; TLS required; 
  write, verify, download, restore, expiry, "Verbindung prüfen"; unreachable target → failed,
  nothing written to the main bucket; secret never returned by the API and encrypted in the
  database; folder path validated against traversal.
- **6, import**: an imported archive restores to exactly what the ZIP restored (byte-exact,
  folders, flags, internal dates, contacts, notes, tasks — compared entry by entry); the job row
  keeps id, dates, schedule, parent, pin, keep reasons and expiry, so the tier module gives the
  same verdict before and after; 17 runs of one mailbox imported → the store holds each message
  once; the ZIP is deleted only after the verify step, and a crash before, between and after
  every step leaves either the ZIP job or the complete snapshot job; second run of the same
  archive changes nothing; manifest hash mismatch → not imported, ZIP kept, reported; skipped
  and untouched: locked archive (picked up after its date), MBOX, key not in the keyring,
  archive with case reference, archive of a schedule that is still `zip` (the monthly copy),
  archive over the size limit, archive about to expire; archive without manifest; archive
  written with another key of the keyring ends in the current key domain; dry run writes and
  deletes nothing and its freed-space figure matches a real run on the test data; stop and
  resume; a scheduled backup is not blocked for longer than one archive; rights of the three
  routes; audit rows. e2e: two ZIP backups of B, switch, import, restore the older one into A.
- Every stage: `pnpm -r exec tsc --noEmit`, `pnpm -r test`, e2e, independent cross-check before
  release (the collector additionally by a second reviewer who gets the code and not the design).

## Risks

- **A lost or damaged shared object hits many backups.** Today a broken archive costs one
  mailbox of one run; here one object is the only copy of that message for every snapshot that
  lists it. Mitigations: source hash check before upload, authenticated encryption, daily
  structure check, rotating full read, repair from the live mailbox, damaged snapshots flagged
  instead of failing as a whole, Object Lock extension, and the monthly ZIP full backup of the
  recommended setup as a second independent copy (decision 3). Residual risk: a message
  deleted from the mailbox long ago whose single backup object rots is gone — in the full-copy
  model up to 17 copies of it existed.
- **The collector deletes too much.** The first code in CoreMail that removes backup data by
  reachability. Mitigations: stage 1 ships without any delete; mark from the bucket, not from
  the database; abort on any unreadable index; two passes and a grace time; exclusivity;
  brake; dry run; property test; with Object Lock on, a wrong delete is impossible until the
  lock ends.
- **Many small objects.** Slow first run, long listings, request charges on metered stores,
  many inodes on the bundled store, unsuitable for minimum-size storage tiers. Mitigations:
  upload concurrency, measurement in stage 1, pack files as an optional later stage. If the
  measurement fails for the 500-mailbox end of the target range, stage 7 moves before stage 5.
- **Index volume.** The index is rewritten for every mailbox in every run; for mailboxes with
  hundreds of thousands of messages it becomes the dominant nightly write. Acceptable at the
  estimate above; a later option is to reuse the previous index when a mailbox did not change.
- **Collector and check read every live index.** Traffic and time grow with kept runs ×
  mailboxes. A local cache of mark sets per index key is a later optimisation, not a second
  truth.
- **Object Lock cost and finality.** One retention request per object per lock period; garbage
  stays up to lock days + one period; in the strict mode an extension cannot be taken back.
- **Key change doubles the store** until the snapshots of the old key expire. Stated in the docs
  and in the key-change hint of the BCP.
- **Database older than the bucket** (after a restore of the dump): job rows of later runs are
  missing. Their indexes still exist and still protect their objects; a "Sicherungen aus dem
  Speicher einlesen" action that recreates job rows from the bucket listing belongs to stage 2.
- **Legacy rows** are rebuilt and hashed in every run (no content key). Correct but slow where
  many exist; the stage-1 measurement reports their count.
- **Privacy** is unchanged against the lifecycle plan: the index holds subjects and senders,
  encrypted, readable only through the `backupMailboxData` routes. The keyed object name removes
  a leak the plain hash would have added.
- **The import destroys originals.** It is the second piece of code that deletes backups, and
  what it deletes are the only backups from before the switch. Mitigations: the ZIP goes only
  after the snapshot is complete, counted and its new objects read back; the same job row is
  kept, so nothing about retention has to be translated; everything doubtful is skipped and left
  as it is (lock, key, MBOX, evidence, hash mismatch); dry run first; ORGANIZATION_MANAGEMENT
  only; ships after the store, the check and the collector have run in the field (stages 1–3).
  Residual risk: after the import these restore points depend on the shared store like all
  others — the monthly ZIP copy is the independent one.
- **Import traffic.** Every old archive is downloaded once (6.6 TB in the example) and needs the
  temp space of the restore path; on a metered store that is a one-time download charge.
- **Two formats to maintain** (ZIP and snapshot), permanently — by decision 3, the monthly
  second copy is a ZIP.

## Decisions (user)

1. **2026-12-26 — one object per message.** The user first chose pack files from the start,
   then changed the decision the same day: one encrypted object per message as proposed, with
   the measurement in stage 1. Pack files stay an optional later stage (7) and are built only if
   that measurement shows the object count to be too slow or too costly.
2. **2026-12-26 — incremental becomes the default.** Newly created recommended schedules are
   incremental; this ships as stage 5, after the collector (2) and Object Lock (3). Existing schedules keep their format and get a notice
   with a button to switch.
3. **2026-12-26 — a monthly ZIP as second copy.** The recommended setup also creates a monthly
   classic ZIP full backup of all mailboxes as an independent copy (stage 5). It keeps one run
   (`keepLast: 1`; the previous one goes after the next has succeeded). Consequence: the format
   `zip` stays a permanent, supported format.
4. **2026-12-26 — backups are compressed.** Requirement of the user. Every object of the new
   format is compressed before encryption (section "Compression").
5. **2026-12-26 — no format field; new schedules back up only what is new.** Asked whether the
   form "Neuer Zeitplan" gets a field "Art der Sicherung", the user answered "Nur neues". Read
   as (the reading of the sibling session that planned the backup page, not the user's words): no choice field in the BCP; a new
   schedule is always incremental; the classic ZIP full copy runs only as the monthly second
   copy. Existing ZIP schedules, the API and the CLI keep working — section K.
6. **2026-12-26 — the existing compression is enough.** Asked whether "compressed" means the
   existing compression, the user answered "ZIP". Deflate as planned; no stronger method.
7. **2026-12-26 — guiding rule: "Muss immer Platzoptimiert sein".** Recorded as a goal; every
   decision and open point is held against it in "Checked against the space rule".
8. **2026-12-26 — the monthly ZIP second copy stays** although it is the largest single space
   cost ("Ja, ZIP-Kopie bleibt"). How many monthly copies are kept: decision 9.

9. **2026-12-26 — only the newest monthly ZIP copy is kept** ("Nur die neueste"). The previous
   copy is removed only after the new one is complete and read back; under Object Lock it stays
   until its lock date (section L).
10. **2026-12-26 — grace time 7 days** ("Wartezeit 7 Tage") before unreferenced shared data is
    deleted (`BACKUP_GC_GRACE_DAYS` default 7).
11. **2026-12-26 — old ZIP backups are taken over into the new store** ("In den neuen Speicher
    übernehmen") instead of being left to expire. Planned in section M, stage 6.
12. **2026-12-26 — full read of all backup data every 90 days** ("Ja, alle 90 Tage";
    `BACKUP_VERIFY_CYCLE_DAYS` default 90).

13. **2026-12-26 — with Object Lock, backups stay ZIP until stage 3** ("Ja, bis Stufe 3 bei
    ZIP"). The incremental format is refused while Object Lock is on until stage 3 has shipped.
14. **2026-12-26 — existing ZIP schedules get only the switch button with a notice** ("Nur
    Umstell-Knopf mit Hinweis"). An update never changes a running schedule.
15. **2026-12-26 — the ZIP copies follow the available storage, or external storage can be
    attached** ("Wichtig zip Kopien müssen sich an den verfügbaren Speichen richten sonst muss
    es ein Möglichkeit geben externen speich anzudocken"). Planned in section N, stage 5b.
16. **2026-12-26 — messages can be downloaded from a backup as EML** ("Mann soll auch die
    Möglichkeit haben EML Daten aus dem Backup zu laden"). Defined in the lifecycle plan
    (section C); from snapshots in section G of this plan, stage 4.
17. **2026-12-26 — a ZIP copy that does not fit is skipped with a warning** ("Aussetzen und
    warnen"), when no external storage is attached. The previous copy stays and is never
    deleted first to make room. Consequence: the copy gets older every month until storage is
    added; the Übersicht shows its age and the warning stays until a copy has succeeded.
18. **2026-12-26 — external storage: WebDAV, API, everything a network storage box can do**
    ("Möglichkeiten webdav api alles was auch ein NAS kann"). Planned as object store API,
    WebDAV and mounted folder (SMB and NFS shares through the mount); plain FTP is not offered;
    SFTP: decision 19. Section N, stage 5b.
19. **2026-12-26 — no SFTP for now** ("Erst mal ohne SFTP"). External storage ships with
    object store API, WebDAV and mounted folder; SFTP can be added later without a format change.
20. **2026-12-26 — manual ZIP backups are imported too** ("Ja, mit übernehmen"). Section M as
    written: only archives with a case reference, and pinned ones, stay files. The backup stays restorable and
    downloadable as a ZIP built on the fly; the original file is gone.
21. **2026-12-26 — MBOX backups and the object list of the system backup are compressed too**
    ("Ja, komprimieren"). Compressed in storage, handed out uncompressed as before (section
    "Compression"); a small change of its own, MINOR.

## Contradictions between the decisions (checked after decision 21)

- *Space rule ↔ monthly ZIP copy, Object Lock on ZIP until stage 3, no automatic switch of old
  schedules*: three places where the user knowingly chose safety or stability over space
  (decisions 8, 13, 14). Not contradictions any more, but the rule "always" has these three
  exceptions.
- *"Only the newest copy" ↔ "delete the old one only after the new one is verified" ↔ storage
  budget*: for some hours two copies exist, with Object Lock more. Solved by the check of
  section N; when even that does not fit, the copy is skipped with a warning (decision 17).
- *"Only the newest copy" ↔ Object Lock*: a locked older copy cannot go. The lock wins; the
  budget check counts those copies.
- *Old non-goal "no second backup target" ↔ decision 15*: the non-goal was changed; an external
  target is planned for the ZIP copy only.
- *Decision 2 said "after stage 2"*: the default ships as stage 5, after Object Lock (stage 3);
  wording corrected, no change of content.
- *Import (decision 11) ↔ Object Lock (decision 13)*: an installation with Object Lock has
  locked ZIPs; they are imported only after their date. Consistent, but for such installations
  the saving comes late.
- *Skip with a warning (decision 17) ↔ the copy as safety net (decisions 3, 8) and incremental
  as default (decision 2)*: the copy can get older month after month, and when even the first
  one does not fit there is no second copy at all — while the store holds every message once.
  The user chose this over a full bucket. The Übersicht therefore tells "Zweite Kopie
  ausgesetzt" (with its age) apart from "Keine zweite Kopie vorhanden"; both stay until a copy
  has succeeded (section N).
- *External storage (decision 18) ↔ Object Lock (decision 13, section F)*: only an object store
  target can lock. A copy on WebDAV or in a mounted folder is not write-protected, also when
  Object Lock is on for the main bucket. No contradiction, but the form has to say it (added
  to section N).
- *External storage ↔ skip (decision 17)*: the plan did not say what happens when the external
  target is full as well. Now: skipped with the same warning, never back to the main bucket
  (added to section N).
- *External storage ↔ "only the newest copy" (decision 9)*: a copy goes to the external target
  only when it does not fit in the main bucket, so the previous copy can lie in the other
  place. It is removed there after the new one is verified, as in section L; the job row
  records the place. Consistent.
- *External storage ↔ encryption*: archives are encrypted before they leave, the target never
  gets the key, and its address and secret are set by ORGANIZATION_MANAGEMENT only. Consistent.
  The copy on other hardware helps after a loss only when the backup key is kept apart from the
  server too — the existing rule of `docs/backup.md`.
- *"Everything a network storage box can do" (decision 18) ↔ what is offered*: SFTP is left out
  by the user (decision 19). Plain FTP and WebDAV without TLS are left out by this plan, not by
  a decision (password and data unprotected on the wire); SMB and NFS only through a mounted
  folder. Three limits to "everything", the last two for safety.
- *Manual ZIPs are imported (decision 20) ↔ evidence, pins, the independent copy*: archives
  with a case reference stay files, so no recorded evidence hash loses its file. A pinned
  ZIP stays a file too: whoever pinned it asked for this backup to be kept, and the file with its
  fixed hash may be the only copy, so no automatic step deletes it. For every other manual ZIP the
  one file with one fixed hash is gone — its old hash is kept in the row, and a later download
  is built on the fly and has no fixed hash (per-message hashes stay). And after the import a
  manual backup depends on the shared store like every snapshot: the monthly copy is then the
  only copy that does not. Known consequences of the decision, not contradictions.
- *Compressed MBOX (decision 21) ↔ import (decisions 11, 20)*: MBOX backups are never imported,
  old or new, manual or scheduled; they stay files. Old uncompressed ones are not rewritten and
  go by their expiry — a small, shrinking exception to the space rule.
- *Compressed MBOX ↔ evidence hash*: an MBOX export can carry a case reference. Its recorded
  hash must stay the hash of the file that is handed out, not of the compressed object (added
  to section "Compression").
- *Compressed MBOX ↔ "the existing compression is enough" (decision 6)*: gzip is deflate.
  Consistent.
- *EML download (decision 16)*: reads only. Works for imported backups (they are snapshots),
  for ZIP copies on the external target (the target interface has a ranged read), under Object
  Lock, and with the same role and audit as every item download. What an MBOX backup offers is
  defined in the lifecycle plan. No conflict found.
- Nothing else found.

## Open questions for the user

None. All questions raised by this plan are answered (decisions 1–21). Still to be found out by
measurement, not by a decision: object count and listing time at the large end (stage 1), and
whether a delete on a versioned bucket removes the version (stage 3).
