# Backup and restore

CoreMail has two layers of backup. Use both:

| Layer | What | Where | Restore |
|---|---|---|---|
| **Built-in backups** (backup-service, BCP → Backup & Restore) | Mailboxes (original messages with attachments, folders, flags, received times; contacts, contact groups, calendar files; 10.20 notebooks and notes; task lists, tasks and task attachments) and the database (`pg_dump`) | Bucket `coremail-backups` (bundled MinIO or `S3_*`), AES-256-GCM encrypted | Mailboxes: BCP → Wiederherstellen. Database: `pg_restore` (below) |
| **Volume / infrastructure backup** (you) | The mail object store (`coremail-data` volume or S3 bucket), the `.env` file with all secrets, optionally an off-site copy of the backup bucket | wherever your backup tool writes | [docker-compose.md → Backup and restore](docker-compose.md#backup-and-restore), [storage.md](storage.md#backup-and-restore) |

Nothing in the first layer copies the `.env` secrets. Keep `BACKUP_ENCRYPTION_KEY` (and
`JWT_SECRET`, `PEPPER`, `MFA_ENCRYPTION_KEY`, the database password) **off the server** — without
`BACKUP_ENCRYPTION_KEY` the encrypted backups cannot be read, and without `MFA_ENCRYPTION_KEY` (or
`JWT_SECRET` + `PEPPER` when it is not set) a restored database has unreadable 2FA secrets and
certificate private keys ([certificates.md](certificates.md#private-keys-at-rest)), and encrypted S/MIME mail cannot be opened any
more ([smime.md](smime.md#keys-backup-and-restore)). A mailbox backup has encrypted mail as received and no key for it.

## 1. Automation (schedules)

Nothing is backed up automatically until a schedule exists. Create the schedules in **BCP → Backup & Restore →
Einstellungen → Zeitpläne → "Zeitplan erstellen"**. For all mailboxes and for the database the dialog offers a suggestion
("Vorschlag") that fills in the values below. **A new installation needs at least the first two**:

| Schedule | Scope | Suggested time | Suggested retention |
|---|---|---|---|
| Mailbox backup (all mailboxes) | `full`, incremental (section 5a) | daily 03:00 | 7 days, plus 7 daily, 4 weekly and 6 monthly backups (section 1a) |
| System backup (database) | `system` (section 4) | daily 01:30 | 30 days |
| Monthly ZIP copy (optional) | `full`, ZIP | one day of the month | only the newest copy (section 5b) |

When a schedule of the kind exists, the suggestion is 30 minutes after the latest one. The monthly ZIP copy is a kind of its own in
the dialog ("Art der Sicherung"); the dialog names the room it needs. Retention is changed in the tab "Aufbewahrung".

For scripts, `POST /api/v1/admin/backups/schedules/recommended` still creates what is missing of the three at once, and never
changes a schedule that exists. Its times and retention: system backup 30 minutes before the mailbox backup, mailbox backup at
`BACKUP_SCHEDULE` (default `0 2 * * *`), both kept for `BACKUP_RETENTION_DAYS` (compose default 30, else 14) plus the 7 daily,
4 weekly and 6 monthly backups, the copy on the first of the month. The copy is left out while an enabled schedule writes full ZIP backups.

The admin panel creates incremental schedules and backups only. A schedule that writes ZIP or MBOX keeps its format,
also when it is edited; its "…" menu offers "Auf inkrementell umstellen". Nothing is
switched by an update. "Postfach als Datei exportieren" still makes a ZIP or MBOX file, with a case reference if wanted.
The API and the CLI keep the choice of the format, and ZIP as the default.

`BACKUP_SCHEDULE` and `BACKUP_RETENTION_DAYS` are only the defaults of that API route, not of the dialog (before 9.3
they were documented as "daily full backup" but nothing read them). The Zeitpläne tab names what has no schedule yet
(all mailboxes, users and settings). Never part of a backup: the object storage as a whole (a system backup holds
only the list of its objects) and the keys and credentials of the server; keep both separately. The page warns when no enabled full backup
schedule exists; the backup-service logs the same warning at start.

Scopes: `full` (one encrypted archive per mailbox: every user mailbox, also of deactivated users, and
every shared mailbox — since 10.9.3; before: active users only), `user` (one mailbox), `system`
(database dump + object-store manifest). Schedules run once per cron fire across all instances
(Redis lock).

**Time zone (12.6):** `timeZone` of a schedule is the IANA zone its cron expression is read in; the dialog stores the zone
of the browser, so a backup at 03:00 stays at 03:00 in summer and winter. In the night the clocks change a run is neither left out nor
doubled. `null` = UTC: schedules made before 12.6, by `/schedules/recommended` or by an API client that does not send the
field. A `PUT` without the field keeps the stored zone: send `null` with a cron expression meant in UTC. The page shows such a time in the zone of the browser and offers "Uhrzeit fest einstellen"; editing it does the
same. Own cron expressions, and a monthly day that would become another one, stay UTC. `GET /schedules` answers with
`nextRunAt`. Retention counts days in that zone too; the calendar of the overview counts them in UTC.

**Missed runs (12.6):** one minute after the start of the backup-service every enabled schedule that was due since its last
change (run, edit, switched on) is started, one per schedule and one after the other, however many runs were missed. A backup
that ended with the server is not started again; it is marked `FAILED`.

**Status and notification:** `lastStatus` is the status of the finished job — `COMPLETED`,
`PARTIAL` (some mailboxes of a full backup failed), `FAILED`. When a scheduled run ends `PARTIAL`
or `FAILED`, every active ORGANIZATION_MANAGEMENT / SERVER_MANAGEMENT admin gets a notice in the
INBOX (internal notification, no SMTP; at most once per schedule every 6 hours).

**Watchdog:** running jobs write a heartbeat every minute (`progressMeta.heartbeatAt`); a job
without heartbeat for 15 minutes is marked `FAILED`. Jobs of the restarted host are marked
`FAILED` at start-up. (Before 9.3 every job still running after 30 minutes was failed.)

## 1a. Retention of backups

A backup **run** is one execution: a full backup with all its mailbox archives, one mailbox backup
or one database backup. After each run of a schedule that did not fail, the runs of that schedule
that no rule keeps are removed. The rules add up — one of them is enough to keep a run:

| Rule (field of the schedule) | Keeps |
|---|---|
| `retentionDays` | every run younger than this many days |
| `keepLast` | the last n runs |
| `keepDaily` / `keepWeekly` / `keepMonthly` / `keepYearly` | the newest complete run of each of the last n days / ISO weeks / months / years that have a run |
| pin | a pinned run, until it is unpinned |

The `keep…` fields are 1–3650 or `null` (rule off); all `null` = `retentionDays` alone. Days, weeks,
months and years are those of the time zone of the schedule (12.6; UTC without one). A partial run (some mailboxes failed or incomplete) takes the place of
a day, week, month or year only when that has no complete run; a run whose main job was deleted is
treated like a partial one. A failed run is kept by `retentionDays` only. Every kept ZIP or MBOX run is a full copy; incremental
runs share their messages (section 5a).

A mailbox is **incomplete** when messages of it could not be read: its backup is stored without them,
the job stays `COMPLETED` with `errorClass` `PARTIAL` and says how many are missing, and `/runs` counts
and lists it with the failed mailboxes (`mailboxes.failed`, `failures`). When not one message is
readable, the backup of the mailbox fails. This applies to ZIP, MBOX and incremental backups.

Always kept, whatever the rules say: the newest archive of every mailbox (also when the rest of its
run expires) and, if that one is incomplete, the newest complete one too, an archive whose delete failed (tried again
after the next run), and backups made before retention was first enforced on this installation.

- **Expired runs** lose their archives; the job rows stay as `EXPIRED` for the backup calendar and
  go after 400 days, like failed scheduled jobs. Each expired run writes one audit row
  `backup.expire` (actor System; schedule, date of the run, number of archives, bytes).
- **Preview:** `POST /backups/schedules/:id/retention-preview` answers which runs the given rules
  would remove and why the others stay. Nothing is saved or deleted, and the audit log
  has no row for it. It judges the stored runs as the pass after the next run will (`includesNextRun: true`): older
  by then, and with that run, which takes a place in every `keep…` rule itself. Without a complete run yet it judges
  them as of now (`false`). The panel asks before it saves rules or a time zone that delete backups the stored rules keep.
- **When nothing is deleted:** a paused schedule has no runs of its own, so its backups stay; "run now" applies its rules like any run. The backups of a deleted schedule stay
  until they are deleted by hand; no rule applies to them any more (exception: the monthly ZIP copy, section 5b).
- **Admin panel:** the tab "Aufbewahrung" has one row per schedule and one for the manual backups, with the rule, how many
  are stored and about how many stay in the long run. The dialog shows what the rules would delete while they are typed.
- **Pin:** `PUT /backups/jobs/:id/pin` (`{ note }`, at most 200 characters) and `DELETE`. The pin
  belongs to the whole run, also when it is set through one mailbox archive. A pinned
  backup cannot be deleted by hand either (409 `BACKUP_PINNED`): unpin it first.
- **Manual backups** are kept until they are deleted. `PUT /backups/settings/retention`
  (`{ manualRetentionDays }`, 1–3650 or `null`; ORGANIZATION_MANAGEMENT) removes older ones once a
  day (04:30 UTC) with the same safety rules. Only backups made after it was switched on expire;
  switching it off and on again starts anew. A backup started with "run now" belongs to its schedule.
- **State:** `GET /backups/overview` (cached for 60 seconds) reports `ok`, `warning` or `error` with
  the reasons. Error: storage not reachable, unusable key, no enabled full schedule, last run of a
  schedule failed, newest full backup older than two intervals. Warning: last run partial,
  mailboxes without a backup, key derived from other secrets, no database schedule, little free
  space in the temp directory (under 1 GiB or twice the largest archive).

No lifecycle rule of the storage removes backups: the 365-day rule CoreMail sets applies to the
prefix `backups/` of the mail object store, which is unused, not to the backup bucket.

## 2. Mailbox backups

- **ZIP** (`mail/<folder>/<uid>.eml` = the original raw message, `contacts/<id>.vcf`,
  `calendar/<name>/*.ics`, and since 9.3 `coremail-manifest.json` with the exact folder name and
  the flags of every message). Since 9.5 the manifest also holds the **internal date** of every
  message (`internalDate`, when it arrived in the mailbox) and the display names of the plain-address
  members of contact groups (`contactGroups`); both are optional, so older archives stay valid.
- **Address book (9.5):** `contacts/<id>.vcf` holds every contact **and every contact group** as
  CardDAV serves it — the stored vCard verbatim; a group is a vCard 4 `KIND:group` +
  `MEMBER:urn:uuid:<uid>` / `MEMBER:mailto:<address>` card, or the
  `X-ADDRESSBOOKSERVER-KIND:group` form when the group was created that way (see
  [contacts.md](contacts.md#groups)).
- **Notes and tasks:** `notes/notebooks.json` + `notes/<id>.json`; `tasks/lists.json` (only the
  task lists the mailbox owner owns, never lists shared with them, with their shares as addresses),
  `tasks/<id>.json` (one per task of the owner, with its attachment metadata) and
  `tasks/files/<sha256>` (the bytes of each task attachment, once per content).
- **MBOX** (mboxrd, original messages of all folders; no folders, no flags). Since 9.5 the
  `From ` separator line carries the internal date (before: the Date header).
- Object keys: `mailbox/<userId>/<epochMs>.zip|mbox.enc`, full backups
  `full-backup/<day>/<runId>/<email>.zip.enc`, shared mailboxes
  `full-backup/<day>/<runId>/shared/<email>.zip.enc` (restored into the shared mailbox by default).
- Download in the BCP (decrypted on the fly) or offline:
  `BACKUP_ENCRYPTION_KEY=<64 hex> node scripts/decrypt-backup.mjs in.zip.enc out.zip`.
- **Evidence (10.13):** the ZIP manifest lists a `sha256` for every message and a `files` array
  (`path`, `sha256`) for contacts, groups and calendars; `coremail-manifest.sha256` holds the hash
  of `coremail-manifest.json` (`sha256sum -c coremail-manifest.sha256` checks it). The job stores
  the SHA-256 of the whole archive (`BackupJob.sha256`). An optional **case reference**
  ("Aktenzeichen", at most 100 characters, no control characters) is stored on the job and in the
  manifest (`caseReference`). Starting an export writes the audit row `backup.mailbox.trigger`
  (format, case reference), downloading it `backup.job.download` (owner, case reference, archive
  hash); an archive download stays `backup.archive.download`. The restore ignores the hash file.
- **Index:** next to every ZIP archive lies `<archive>.zip.index.enc`, encrypted with the same key. It lists every message with folder, flags, dates, sender, first
  recipients, subject, size, SHA-256 and its position in the ZIP — never message text. It is deleted
  with its archive. An archive without index (older backups) is read once when it is opened for the
  first time; a job builds the index meanwhile. Without a manifest the folders come from
  the paths in the ZIP. An index that cannot be written never fails the backup.

## 3. Restore (BCP → Backup & Restore → Wiederherstellen)

Two ways, both run as a job (scope `restore`, progress and result under „Jobs"):

1. **Aus dem Backup-Archiv** — pick a stored archive (single-mailbox backups and the per-mailbox
   parts of full backups; also the ↺ button in the Jobs and Backup-Archiv tabs). The target is
   the original mailbox by default, or any other mailbox. Encrypted archives are decrypted with
   the configured key; a missing or different key is reported before anything is written
   („Das Backup wurde mit einem anderen Schlüssel verschlüsselt (Schlüssel-ID …)").
2. **Datei hochladen** — a downloaded CoreMail backup (ZIP or MBOX, also `.zip.enc` /
   `.mbox.enc`) or any MBOX file (Thunderbird, another server). Max. `BACKUP_IMPORT_MAX_BYTES`
   (500 MiB). The format is detected from the content.

Target modes:

| Mode | Where the messages go |
|---|---|
| `subfolder` (default) | `Wiederhergestellt <YYYY-MM-DD>` (date of the backup) with the original folder structure below it — nothing is mixed into the live folders |
| `original` | the original folders (created when missing); messages already there are skipped |
| `folder` | everything into one chosen folder of the target mailbox |

Rules:

- Every message is stored with its **original raw octets** and created through the message
  store (UID/modSeq), attachments are indexed as on delivery.
- **Idempotent:** a message is skipped when the target folder already holds a non-deleted message
  with the same content (content-addressed raw object) or the same Message-ID and size. Running
  the same restore again restores nothing twice (`duplicates` in the job result).
- Flags from the ZIP manifest are restored except `\Deleted` and `\Recent`; archives without
  flag information (MBOX, ZIPs from before 9.3) restore as `\Seen`.
- One restore per target mailbox at a time (409 otherwise).
- **Contacts and contact groups (9.5)** of a ZIP backup go into the address book of the target
  mailbox's owner; a shared mailbox has no address book, so a restore into it (10.9.3: the default
  target of a shared mailbox's archive, modes `subfolder` / `original`) restores mail only. The address book has no folders, so
  the restore mode does not apply to it: also a restore into the restore folder
  („Wiederhergestellt <Datum>") or into a chosen folder puts the cards into the one address book —
  safe, because nothing that is already there (same UID) is added or changed. Restored cards get
  new resource ids (never the ids or names from the archive). Like a CardDAV PUT the vCard decides
  (group vCard → group); each entry must hold exactly one vCard (≤ 1 MiB), stored verbatim with its
  columns derived by the storage contact mapping. Contacts are restored first, then the groups:
  members reference cards by UID and the restored contacts keep their UIDs, so the members resolve
  again — also to a contact the target already had with that UID. Address members get their names
  from the manifest. **Idempotent:** an object whose UID the address book already uses (contact or
  group) is skipped, one without UID when the identical vCard is already stored; an existing
  contact is never overwritten. Job result: `contactsImported`, `contactsDuplicates`,
  `contactGroupsImported`, `contactGroupsDuplicates`, `addressBookFailed`; the BCP job list shows
  „Kontakte wiederhergestellt: n, Kontaktlisten: m, übersprungen (bereits vorhanden): k".
- **Notes (10.20)**: `notes/notebooks.json` (the notebooks) and `notes/<id>.json` (one per note,
  the trash included: subject, text, rich text, colour, categories, notebook, pin, trash and creation
  time) go back to the mailbox owner through storage `note-store.ts` — the rich text is sanitized
  again, the per-user limits apply. Notebooks are matched by name and parent (the archive's default
  notebook is the target's default notebook), ids are always fresh; a note whose notebook is missing
  lands in the default notebook. **Idempotent:** a note with the same subject and creation time is a
  duplicate. Job result: `notesImported`, `notesDuplicates`, `notesFailed`.
- **Tasks**: `tasks/lists.json`, `tasks/<id>.json` and `tasks/files/<sha256>` go back to the
  mailbox owner through the storage task writers only (`task-lists.ts`, `task-store.ts`
  `createTaskWithRules`, `task-attachments.ts`), so the list, subtask and status rules and the
  limits apply. Lists are matched by name (the archive's default list is the target's default list),
  ids are always fresh, shares come back like notebook shares. Every task column of the task form
  comes back (status, % complete, completion date, dates, reminder, recurrence, categories, order,
  My Day, effort and billing fields), subtasks under their restored parent; a task whose list is
  missing lands in the default list. Attachment bytes are checked against their SHA-256.
  **Idempotent:** a task whose iCal UID (its `uid`, or its id when it had none — the restored task
  keeps it) the target already has is a duplicate, its attachments are skipped. Not restored:
  comments, assignees, the creation time. Job result: `tasksImported`, `tasksDuplicates`,
  `tasksFailed`.
- Calendar files of ZIP backups are **not** restored (counted as `otherEntries`) — import them in
  a client.
- **Received time (9.5):** a restored message keeps its original internal date (IMAP
  INTERNALDATE, the webmail's received time). Order: the date in
  the archive (ZIP manifest `internalDate`; MBOX separator line) → the date of the topmost
  `Received` header → the `Date` header → the restore time. A date before 1970 or more than one
  day in the future is skipped. (Before 9.5 every restored message got the restore time.) A second
  restore still adds nothing — duplicates are found by content, not by date.
- **Signed mail (12.8):** the signature of a restored message is judged at the time of the restore, not at its
  received time. When the certificate has expired or was revoked since, the mail is shown as not confirmed
  ([smime.md](smime.md#server-limits)).
- **Retention after a restore (9.5):** retention policies count a message's age from its received
  time, which for a restored message may lie beyond the retention period. So that the Managed Folder
  Assistant does not delete or archive restored mail on its next run, the restore marks each
  message (`Message.restoredAt`) and a restored message expires at
  max(received time + retention period, restore time + 30 days) (`RESTORE_RETENTION_GRACE_DAYS`,
  backup-service `retention/expiry.ts`). The policy still applies — 30 days after the restore at
  the earliest; move or tag messages that must be kept longer within that time.
- Limits: `BACKUP_RESTORE_MAX_BYTES` (decrypted archive, default 20 GiB — the container's temp
  directory needs that much space), `BACKUP_RESTORE_MAX_MESSAGE_BYTES` (default 150 MiB per message).
- MBOX cannot represent a message without a final line break; such messages come back with CRLF
  appended (messages received over SMTP/IMAP always end with one).

### Single messages, folders, contacts, notes and tasks

Messages can be picked from a ZIP backup instead of restoring all of it. All paths below
`/api/v1/admin/backups`; a backup is named by `job` (job id) or `key` (archive key):

| Route | Purpose |
|---|---|
| `GET /restore-points?mailboxId=` | the backups that contain a mailbox (id of the mailbox or its user), newest first; also for a deleted mailbox |
| `GET /archives/browse/folders` | folders with message counts; 202 `{ status: "preparing", jobId, progress }` while the index is being built |
| `GET /archives/browse/messages?folder=&q=&from=&to=&cursor=` | 100 messages per page, newest first; `q` searches subject, sender and recipients, `from` / `to` are UTC days (both included) of the received time |
| `POST /restore-items` | `{ job \| key, paths \| folder \| all, target, kind? }` → 202 with the restore job |
| `GET /archives/browse/messages?kind=&q=&cursor=` | with `kind` = `contacts`, `notes` or `tasks`: these entries by title, with their notebook, list or address; `q` searches what is listed |
| `POST /archives/download-items` | the same selection of messages: one message as `.eml`, several as a ZIP of `.eml` files in their folders |

- **Target** (required): `original` = the original folders, missing ones are created again;
  `restore-folder` = `Wiederhergestellt <date of the backup>` in the original mailbox; `mailbox` with
  `mailboxId` = that restore folder in another mailbox, never its own folders. When that is not the mailbox
  of the backup, the answer is 409 `RESTORE_TARGET_MISMATCH` until `confirmTarget` names the target
  (address, user id or mailbox id). A mailbox that was deleted and created again with the same
  address is another mailbox when the backup recorded the id of the old one.
- Messages that cannot be read while the index of an older backup is built are not listed; their number is
  `skipped` in the folder list, in the result of a restore of a folder or everything, and in the header
  `X-Backup-Skipped` of a download.
- The rules above apply unchanged (original bytes, received time, flags, no duplicates, one restore per
  mailbox, quota check with `force`). Without `kind` only messages are restored: `all` does not bring back
  contacts, notes or tasks.
- **Contacts, notes and tasks** (`kind`, ZIP and incremental backups): `paths` or `all`, target `original` or
  `mailbox`; `folder` and `restore-folder` do not exist for them (400). They are written like in a restore of the
  whole archive: a contact or task with the same UID, or a note with the same subject and creation time, is
  skipped and counted, **even if it was changed after the backup**; nothing is overwritten or deleted. A note
  that lies in the trash of the target does not count as existing. Only the notebooks and task lists the
  selected entries need are created (`all`: every one of the backup), and shares of a new notebook or list are set again only with `original`.
  A subtask returns below its parent task when that exists in the target, otherwise as a task of its own.
  A contact list keeps its members, but contacts it refers to appear in it only when they exist in the target,
  so select them as well. Contacts, notes, tasks and task attachments do not count towards the mailbox quota.
  Calendars are not restored. A shared mailbox has none of these: 409 `TARGET_NOT_PERSONAL`. An entry that
  cannot be read is left out and counted (`skipped` in the list, failed in the restore). More than 256 MiB
  of one kind (attachments not counted): 413 `ITEM_LIST_TOO_LARGE`, restore the whole archive instead. Only one
  such list or restore reads a backup at a time; another one waits up to 20 seconds, then the answer is
  409 `RESTORE_BUSY`.
- Every message is compared with the SHA-256 in the index before it is stored or delivered. A
  download that meets a changed message is broken off, so an incomplete file never looks complete.
- At most 1000 single messages per request; a folder or `all` has no such limit, only
  `BACKUP_RESTORE_MAX_BYTES`. A restore of up to 100 messages reads them one by one from the
  backup storage, a larger one downloads the archive once; a download to the browser always reads one by one.
- MBOX backups cannot be browsed; restore them as a whole.
- **Privacy:** listing a backup shows senders and subjects, the titles of notes and tasks, or the names,
  e-mail addresses, companies and phone numbers of contacts to an administrator. Only
  ORGANIZATION_MANAGEMENT and COMPLIANCE_MANAGEMENT can do it, there is no route that shows the text
  of a message, note or task, and every look is in the audit log (`backup.archive.browse`, one row per administrator, backup,
  kind and hour), like every restore (`backup.restore.items`) and download (`backup.download.items`). Where a
  works council exists, agree with it on who may browse backups and on what occasion.

### API of the whole-archive restore

API: `POST /api/v1/admin/backups/restore` `{ jobId | key, targetUserId?, mode, folderId? }` →
202 `{ jobId, targetFolder }`; `POST /api/v1/admin/backups/import/:userId?mode=subfolder|original|folder&folderId=`
(raw body) → 202 `{ jobId, format, encrypted }`. Audit action `backup.restore`. Rights:
ORGANIZATION_MANAGEMENT and COMPLIANCE_MANAGEMENT (mailbox content).

## 4. System backup (database)

Scope `system` writes, encrypted, to `system/<day>/<jobId>/`:

- `coremail-db.dump.enc` — `pg_dump --format=custom` of the CoreMail database: users, password
  hashes, settings, certificates and their private keys, DKIM keys, rules, calendars, contacts,
  contact groups, mail metadata (every table). Connection data come from `DATABASE_URL` (as PG* environment variables, never on
  the command line). The app image ships `pg_dump` 18 — a newer PostgreSQL server (≥ 19)
  cannot be dumped with it (the job fails with the pg_dump message).
- `objects-manifest.tsv.enc` — key and size of every object in the mail object store at that
  time, to verify a restored `coremail-data` volume / bucket.

Download (decrypted): BCP → Jobs, **ORGANIZATION_MANAGEMENT only** (also not COMPLIANCE_MANAGEMENT:
the dump contains private keys and password hashes).

**Full server recovery** (new host):

1. Restore `.env` (all secrets, especially `BACKUP_ENCRYPTION_KEY`, `JWT_SECRET`, `PEPPER`).
2. Restore the object store (`coremail-data` volume or S3 bucket) from your volume backup.
3. Start only PostgreSQL and restore the dump with the **version 18** client tools
   (download the dump decrypted from the BCP of a running instance, or
   `node scripts/decrypt-backup.mjs coremail-db.dump.enc coremail-db.dump` with the key).
   Since 11.0.0 `pg_restore` in the bundled `postgres:16` container cannot read it
   ("unsupported version (1.16) in file header"), so a one-off container that shares the
   network of the database runs it. It connects through 127.0.0.1, where the bundled database
   asks for no password.

   Docker Compose:

   ```bash
   docker run --rm -i --network container:coremail-postgres postgres:18-alpine \
     pg_restore -h 127.0.0.1 -U coremail -d coremail --clean --if-exists < coremail-db.dump
   ```

   Kubernetes (bundled PostgreSQL, release `coremail`; the temporary container ends after an hour):

   ```bash
   kubectl -n coremail scale deploy/coremail --replicas=0
   kubectl -n coremail debug pod/coremail-postgresql-0 --image=postgres:18-alpine -c pg-restore -- sleep 3600
   # once the container runs:
   kubectl -n coremail exec -i coremail-postgresql-0 -c pg-restore -- \
     pg_restore -h 127.0.0.1 -U coremail -d coremail --clean --if-exists < coremail-db.dump
   kubectl -n coremail scale deploy/coremail --replicas=1   # step 4
   ```

   External PostgreSQL: the same `pg_restore` options with its host and user (`-W` asks for the password).

   One error is expected on a server before version 17 and ignored: `unrecognized configuration
   parameter "transaction_timeout"`. `pg_restore` then ends with "errors ignored on restore: 1" and
   exit code 1; any other error needs a look. Do not add `--exit-on-error` or
   `--single-transaction`: both stop at that error.
4. Start CoreMail; `coremail storage check` must report no missing objects (compare with
   `objects-manifest.tsv`).

If only mailboxes are lost, a restore from the mailbox backups (section 3) is enough.

## 4a. Deleting: buckets that keep versions, and deletes the storage refuses

- **A bucket that keeps versions** (versioning on, or suspended): deleting a backup, by hand, by the keep rules or
  by the clean-up of the store, removes **every version** of its objects for good, the older ones first, and their
  delete markers. A plain delete would only hide the object and free nothing. Since 12.0 this applies to every such
  bucket; before, only to one with Object Lock. When the versions cannot be listed, nothing is deleted.
- On such a bucket the storage account needs, besides reading, writing, listing and deleting objects, the rights to
  list object versions and to delete them. It should also be allowed to read the versioning state of the bucket
  (`GetBucketVersioning`, cached 5 min); without it the service looks at each object before it deletes it, and
  replaced copies in the store stay.
- **Locked objects:** since 12.0 CoreMail sets no locks (Object Lock was removed). A lock that is already set on an
  object, or a retention rule of the bucket, runs in the storage until its date. Until then the storage refuses the
  delete.
- **Encryption state for the panel** (`GET /api/v1/admin/backups/encryption`, area servers, no audit row): `encrypted`,
  `cipher`, `keySource` (`env` = `BACKUP_ENCRYPTION_KEY`, `derived` = from `JWT_SECRET` + `PEPPER`), `keyId` (the 8-byte id
  of every archive header as 16 hex characters: an HMAC of a fixed label under the key, never a part of the key), `decryptKeys`
  and `stored` (`total`, `unencrypted`, `newestUnencryptedAt`): completed backup jobs that hold a stored backup, unencrypted =
  stored key without `.enc`. Files in the bucket without a job row are not counted. The key itself never leaves the service.
- When the storage refuses to delete a backup, the job stays and the request answers an error (502
  `BACKUP_DELETE_FAILED`). If only a companion file (index, contacts and calendars) is left over, the job
  is `EXPIRED`, still names that file, and the daily expiry tries again.
- When the keep rules cannot delete a backup, the organisation and server
  administrators get a notice (at most one every 6 hours) and the overview warns (`expiry-failed`) until it
  works. A job row is only removed after 400 days when nothing it names is stored any more.

## 5. What is not covered by the built-in backups

| Not covered | Do this |
|---|---|
| The object store as a whole (needed with the database dump for a full recovery) | Volume backup of `coremail-data` / bucket replication — [docker-compose.md](docker-compose.md#backup-and-restore) |
| `.env` secrets | Copy to a password manager / safe off the server |
| An off-site copy of the backups | With bundled MinIO the bucket is on the same host: copy `miniodata` off-site or use an external `S3_ENDPOINT` |
| Redis (sessions, greylisting, outbound queue) | Optional, see docker-compose.md |

## 5a. Incremental backup (format `snapshot`)

The format the admin panel uses ([plans/backup-incremental.md](plans/backup-incremental.md)): every message
is stored **once**, and a later run uploads only what is new. Through the API it is chosen with `format`.

```
POST /api/v1/admin/backups/full               { "format": "snapshot" }
POST /api/v1/admin/backups/mailbox/:userId    { "format": "snapshot" }
POST /api/v1/admin/backups/schedules          { …, "format": "snapshot" }   scope full or user
GET  /api/v1/admin/backups/store              figures of the store, last check
POST /api/v1/admin/backups/store/check        structure check (202 { runId }, 409 while one runs)
POST /api/v1/admin/backups/store/gc           clean-up, dry run (202 { runId, dryRun: true })
POST /api/v1/admin/backups/store/gc?confirm=<runId>   real clean-up, lifts the brake once
GET  /api/v1/admin/backups/store/import       newest import and newest dry run
POST /api/v1/admin/backups/store/import?dryRun=1      count only (202 { runId, dryRun: true })
POST /api/v1/admin/backups/store/import       take over old ZIP backups (409 STORE_IMPORT_RUNNING while one runs)
DELETE /api/v1/admin/backups/store/import     stop after the current archive (409 STORE_IMPORT_IDLE)
GET  /api/v1/admin/backups/settings/storage   storage available and used, room for the monthly copy; `storageBudgetBytes`
                                              (the limit), `budgetBytes` (what is checked against), `detection`
                                              { totalBytes, freeBytes, usedBytes, source: volume | endpoint | manual | unknown,
                                              detectedAt, detail? }, `copy.storedBytes`, `peakBytes`
PUT  /api/v1/admin/backups/settings/storage   { "storageBudgetBytes": number | null }, at least 1 GiB
POST /api/v1/admin/backups/settings/storage/detect   ask the storage again (no body is used); answers like the GET
```

- **Store** (in the backup bucket): `objects/<key id>/<aa>/<name>` holds one object per distinct
  content (a raw message, a task attachment). The name is an HMAC-SHA-256 of the content's SHA-256
  with a secret derived from the backup key: the store operator cannot test whether a known message
  is in the backup. The content is deflated when that saves at least 3 %, then encrypted like every
  backup.
- **Per run and mailbox**: `….snap.enc`, the index of the backup (the same format as the index of a
  ZIP backup, version 2), and `….pim.zip.enc` with contacts, calendars, notes and tasks. The keys
  are those of a ZIP backup with another ending. The index is written last: a run that breaks off
  leaves no backup, and the next run reuses the objects it stored.
- **Runs**: an incremental run is a run like any other in `/runs`, `/overview`, the keep rules,
  pinning and the retention preview. `sizeBytes` = what the run wrote, `logicalBytes` = the size of
  all messages in it. Expiry, deleting the job and deleting the archive remove the index and the
  pim archive, never an object; the preview counts only what is really freed. The storage figure of
  `/overview` contains the measured size of the store, so it does not drop when a run expires.
- **Restore**: whole backup (`POST /backups/restore`), browsing and single messages work as for a
  ZIP. Every message is checked against its SHA-256; a missing or damaged one counts as failed.
- **Download**: a ZIP archive in the layout of a ZIP backup, assembled on the fly. A missing or
  damaged object breaks the download off, so the file never looks complete. The file has no fixed
  hash: the `sha256` of the job is the hash of the index (audit row of the download:
  `indexSha256`), the hash of every message is in the index and in the manifest of the ZIP. Use the
  ZIP format when an export needs one recorded file hash.
- **Warnings**: what a run left out or found damaged is in `progressMeta.warnings` of the job
  (messages that could not be read: section 1a).
- **Structure check**: every index is readable and every object it lists exists (listing only,
  nothing is downloaded). It runs after every incremental backup, full or of one mailbox, and on
  request. Problems notify the organisation and server administrators; the next backup stores a lost
  object again while a mailbox still holds the message. A run trusts the previous backup's list of
  stored messages only when a clean check started after that backup; otherwise it looks up every one.
- `BACKUP_UPLOAD_CONCURRENCY` (default 8, 1–64): messages checked and uploaded at a time.

**Clean-up of the store.** Expiry and deleting remove only the index of a backup. The clean-up runs
every day after the expiry (04:30 UTC) and deletes the objects no backup lists any more. An object is
deleted only when all of this is true:

- no index in the bucket lists it: every index counts, also of a pinned backup, of a run without a
  job entry and of an expired backup whose index could not be deleted;
- an earlier pass at least `BACKUP_GC_GRACE_DAYS` ago (default 7, 1–365) already found it unlisted,
  and so did every pass since;
- it was not stored again since then, so it is itself older than that; its date is read again right
  before the delete. A run stores an object that
  waits for its deletion again, so the wait starts from the beginning;
- the pass deletes no more than `BACKUP_GC_MAX_DELETE_PERCENT` of the installation's objects (default 20, 1–100).
  Above that it deletes nothing and notifies the administrators. An administrator of the
  organisation then checks the numbers (`GET /backups/store` → `lastGc`, or a dry run) and confirms
  with `?confirm=<id of that pass or dry run>`, at most 24 hours later. The confirmation covers the
  number of objects that pass reported, not more. Later dry runs do not matter; it is void after another
  real pass, after an incremental backup and when any index changed;
- its name was made with a key of this installation; any other file under `objects/` stays.

An object the storage refuses to delete is counted (`failed`) and reported; the pass goes on with the others and a later one
tries again. Until then such objects count towards the limit above.

On a bucket that keeps versions the clean-up deletes an object with all its versions. It also deletes copies
that a newer one of the same object, or of the clean-up's own lists, replaced more than
`BACKUP_GC_GRACE_DAYS` ago (`versions` and `versionBytes` in the result) —
of a message only after the current copy was read and found intact. These are not part of the
limit and not of a dry run. Those the storage does not let go (a lock or a retention rule of the bucket, or a missing
right) are counted in `versionsRefused` with one warning in the log; the pass does not fail because of them. A pass spends at most about an hour on them, so that backups do not wait too
long; the next pass goes on where it stopped (`versionCursor`).

A pass ends without deleting anything when an index cannot be read, decrypted or is incomplete, when
the index of a known backup is missing, when a listing fails or is cut off, or when a new index
appears during the pass. When it loses its lock it stops before the next 20 objects. When the store
does not answer a delete, it stops too and leaves its lock to expire (15 minutes), so that a late delete
cannot meet a new backup; the database row of the pass blocks as well, should Redis lose its data. A
backup looks up every object it renewed or reused from the clean-up list right before it writes its
index, and fails when one is missing. It does not
start while a backup, check,
data check or restore uses the store (409 `STORE_BUSY`; the daily pass tries again for six hours).
Backups, checks and restores that start during a pass wait for it. The lock is in Redis: without
Redis neither a pass nor an incremental backup starts. The row of a pass whose process is gone is closed
after 30 minutes. A failed delete is tried again by the next
pass. Every pass writes one audit row `backup.store.gc` (candidates, deleted objects and bytes, reason
of an abort). A dry run writes its numbers to the database and the audit log, nothing to the bucket.

**One installation per bucket.** Two CoreMail installations must never share a backup bucket. Each has
its own Redis and database, so neither knows that the other is writing a backup. With the same backup key
their objects have the same names: the clean-up of one could delete an object between the moment the
other decides to reuse it and the moment that one writes its index. The date check before each delete
makes this unlikely, not impossible. App containers of one installation (same database and Redis) may
share the bucket.

**Data check.** Every day a part of the store is downloaded, decrypted and compared with its name, so
that every object is read once in `BACKUP_VERIFY_CYCLE_DAYS` (default 90, 0 = off). A missed day is
caught up, seven at most at a time. Damaged objects go on a repair list: the next backup of a mailbox
that still holds the content stores it again. A backup with damaged messages that no mailbox holds
any more is marked: `damaged` in `/runs`, “n messages not readable” in the run list. An object that
cannot be reached counts as an error of the check, not as damaged; objects of a removed key are only
counted. The structure check also runs once
a day.

**State.** `/overview` reports the store in `storage.store` (size, objects, deduplication factor, last
check, last clean-up) and these states: `store-check-failed` (error), `store-check-stale` (no check for
14 days), `store-verify-failed`, `store-gc-braked` and `store-gc-stale` (no complete clean-up for 3 days)
(warnings). `storage.bytes` = archives + index and pim archives of the incremental backups + the store
as the last check measured it. The retention preview of an
incremental schedule contains `growth`: size of the store and measured bytes per day, without the
first run.

Limits of this stage:

- A confirmation of the clean-up and the dry run have no button in the admin panel.
- A lifecycle rule of the bucket must not delete below `objects/`: it would remove messages that
  newer backups still need.
- Each message exists once in the store: one damaged object affects every backup that lists it. That is what
  the monthly ZIP copy is for (section 5b).
- `packages/backup-service/scripts/measure-store.mjs` measures how the configured store copes with
  many small objects. It has not been run yet; run it on a test installation before you use the
  format for large mailboxes.

## 5b. Monthly ZIP copy and storage budget

A schedule with `secondCopy` (in the dialog: "Monatliche ZIP-Kopie") writes a complete ZIP of every mailbox once a month, independent
of the store. Only the newest copy is kept. Over the API:

```
POST /api/v1/admin/backups/schedules   { "name": "Monthly ZIP copy", "cron": "0 5 1 * *", "secondCopy": true }
```

- Scope `full`, format `zip`, no target, `retentionDays` 1 and `keepLast` 1 are set by the server. A body that names
  another value is refused (400 `BACKUP_COPY_FIXED`), on create and on update; name, time and `enabled` can be changed.
- It runs once a month: `cron` is one time on one day from 1 to 28 (400 `BACKUP_COPY_MONTHLY`).
- Only one such schedule can exist, a disabled one counts (409 `BACKUP_COPY_EXISTS`). Creating it, also with
  `/schedules/recommended`, needs Redis (503 `SCHEDULE_LOCK_UNAVAILABLE`, try again later).
- When the schedule is deleted, its newest copy stays. After a new schedule has written a copy, the daily pass removes
  the old one; a pinned copy stays, and so does the newest archive of a mailbox the new copy does not have.
- `secondCopy` cannot be switched on an existing schedule (400 `BACKUP_COPY_SWITCH`). The schedule list returns it.

- The previous copy of a mailbox is removed only after the new archive of that mailbox was read back with the right
  SHA-256. A mailbox whose copy failed keeps its previous one. A copy the storage does not
  delete is tried again by every daily pass. A pinned copy stays.
- So two copies exist during a run.
- The storage available for backups is read from the storage where it tells (section 5d). An administrator of the
  organisation can also set a limit (settings, "Speicher"); the smaller of the two counts, and where the storage tells
  nothing the limit is the budget. A copy then starts only when used + expected copy + reserve fit. The reserve for the incremental
  backups is the growth of 30 days, at least 10 % of the budget; the first incremental run and backups taken over from
  a ZIP do not count as growth. Otherwise the run is `SKIPPED`, the previous copy
  stays, and the overview warns: `copy-skipped`, or `copy-missing` when there is no copy at all. The incremental
  backups go on. Without a budget nothing is checked.
- The expected size is that of the last complete copy, or of the newest one when that is larger; before the first
  complete one it is estimated from the messages.
- The copy is in the same bucket as the other backups. It does not replace an off-site copy (section 5).

## 5d. Storage available for backups

The S3 protocol has no call for capacity or free space. CoreMail therefore asks up to three sources. All of them are
named by the configuration of the backup-service only; nothing of a request reaches a path or an address.

| Deployment | What is read without any setting | What it needs otherwise |
|---|---|---|
| Docker Compose with the bundled object store | total and free bytes, from the metrics of the bundled object store at `S3_ENDPOINT`, with the credentials the backups already use | nothing |
| Kubernetes with the chart and the bundled object store | the same | nothing |
| A self-hosted S3-compatible store that offers metrics in the Prometheus text format | nothing | `BACKUP_STORAGE_METRICS_URL` (and a token if the store wants one); the address must be reachable from the app container |
| A store whose data directory is on a volume of the same host | nothing | mount that volume read-only into the app container and set `BACKUP_STORAGE_PATH` |
| An external S3-compatible provider | nothing: it cannot be read | set the limit in the settings; the tab says that the size cannot be read |

Settings (environment of the app container, all optional):

| Variable | Meaning |
|---|---|
| `BACKUP_STORAGE_PATH` | Directory on the volume that holds the backups. Read with `statfs`: size of the volume or of its quota, and what is free. Asked first. |
| `BACKUP_STORAGE_METRICS_URL` | `http://` or `https://` address that answers metrics in the Prometheus text format. Replaces the look at `S3_ENDPOINT`. No user name or password in the address. |
| `BACKUP_STORAGE_METRICS_TOKEN`, `BACKUP_STORAGE_METRICS_TOKEN_FILE` | Bearer token for that address, as a value or as a file (for a mounted secret). |
| `BACKUP_STORAGE_METRICS_TOTAL`, `BACKUP_STORAGE_METRICS_FREE` | Names of the two metrics (bytes) when the store uses other names than the known ones (`minio_cluster_capacity_usable_total_bytes` / `..._free_bytes`, `garage_local_disk_total` / `garage_local_disk_avail`). Set both. Each must have exactly one sample in the answer; a name with several samples (one per mount, for example) is not used. |
| `BACKUP_STORAGE_ASK_ENDPOINT` | `true` = ask `S3_ENDPOINT` for the metrics of the bundled object store also when its address is not inside the own network (see the rules). |

Rules:

- The figures are those of the **whole** volume or storage. Where other data shares it (mail objects, another
  application), the free space is shared too. The room for backups is therefore "used by backups + free": only the
  free space decides whether the monthly copy fits.
- Without a limit, an installation that was never checked before is checked now: the copy is skipped when it and the
  reserve (at least 10 % of the room) do not fit into the free space.
- **A store with several nodes.** A metrics address whose name stands for several addresses (the nodes of a store,
  as behind a headless service) is asked at every one of them (plain HTTP only, at most 32), and the node with the
  least free space counts, with its total: a store that keeps a copy of everything on every node is full when its
  fullest node is. One request to the name would show whichever node answered. With fewer copies than nodes the
  figure is lower than the truth, never higher. A node that does not answer, or that left the name (a
  headless service drops a pod that is not ready), could be the fullest one. While fewer nodes answer than the
  largest set that answered completely, the smallest figure of the others counts, but never more than what was free
  then, and the tab says how many answer (`detection.nodes`: `asked`, `answered`). A store that was made smaller
  on purpose is taken as it is after 24 hours in which all remaining nodes answer, or at once with "Neu ermitteln".
  The set is kept in memory: after a restart of the backup service the smallest node that answers is an upper
  bound (with the same note in the tab while one is silent), and a node that is missing from the name at that
  moment is not known to be missing. Each node is asked by its address with the configured name as `Host` header.
  IPv4 and IPv6 addresses of one name count as the same nodes: the address family that answers is used.
  Over HTTPS, or with a name that stands for one address, the address is asked as it is written.
  The figures are those of the disks the nodes write to. With volumes that are a directory of the node disk, the
  size named in the volume claim says nothing, and the free space is that of the whole node disk.
- **Recommended per deployment.** Docker Compose with the bundled store: nothing to set. Docker Compose with a
  store of your own: mount its data volume read-only and set `BACKUP_STORAGE_PATH`, or name its metrics with
  `BACKUP_STORAGE_METRICS_URL`. Kubernetes: set `BACKUP_STORAGE_METRICS_URL` to the metrics port of the **headless**
  service of the store, so every node is asked; a normal service answers with one node at random. No access to the
  cluster API, to the node agents or to the container runtime is used or needed.
- `BACKUP_STORAGE_PATH` must be a mounted volume. When the mount is missing, the directory below it answers with the
  size of the container's own disk.
- Budget = the smaller of that room and the limit of the settings. Nothing readable: the limit alone, as before this
  feature. Neither: nothing is checked, as before.
- An answer is used only when it can be true (total > 0, 0 ≤ free ≤ total). Each step of the look takes at most 5 seconds
  (a directory, also on a network mount that does not answer; the lookup of a name; each request, with all nodes
  asked at the same time), reads at most 2 MB, follows no redirect and
  is cached for 5 minutes. "Neu ermitteln" and the start of a monthly copy ask again, at most every 10 seconds. It
  never fails a backup: what cannot be read is "unknown", logged once per change.
- `detection.detail` of `GET /settings/storage` says why nothing was read: `path-not-readable`, `bad-address`,
  `unreachable`, `timeout`, `http-<status>`, `answer-too-large`, `no-capacity-metrics`, `implausible`,
  `token-file-not-readable`, `bad-metric-names`, `not-asked`, `storage-not-configured`,
  `too-many-nodes`, each with its source in front
  (`volume:`, `endpoint:`).
- The look at `S3_ENDPOINT` sends a token that is signed with the secret key of the backups and valid for one
  minute; the key itself is never sent. It is sent only to an address inside the own network: a name without a dot
  (a Compose or Kubernetes service), a name ending in `.svc`, `.svc.cluster.local`, `.local`, `.internal`, `.lan`,
  `.home.arpa` or `.localhost`, or a private or loopback IP address. Any other address is not asked (`not-asked`)
  unless `BACKUP_STORAGE_ASK_ENDPOINT=true`. With `BACKUP_STORAGE_METRICS_URL` set, nothing derived from those
  credentials goes anywhere.

Example: a store in another namespace of the same cluster, metrics on port 3903 of its headless service.

```yaml
# 1. In the namespace of the store: let the CoreMail app pods reach the metrics port.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-coremail-storage-metrics
  namespace: <namespace of the store>
spec:
  podSelector:
    matchLabels: { <labels of the store pods> }   # kubectl -n <namespace> get pods --show-labels
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels: { kubernetes.io/metadata.name: coremail }
          podSelector:
            matchLabels: { app.kubernetes.io/component: app }   # labels of the CoreMail app pod
      ports:
        - { port: 3903, protocol: TCP }
```

```yaml
# 2. Chart values (or the same two variables in the environment of the container "coremail").
app:
  backup:
    storageMetricsUrl: "http://<headless service>.<namespace>.svc.cluster.local:3903/metrics"
    # only when the store asks for a token on its metrics:
    storageMetricsTokenSecret: { name: coremail-storage-metrics, key: token }
```

Where the namespace of the store also restricts egress or the CoreMail namespace has its own egress policy, the same
port must be allowed there. The chart's own policy leaves the egress of the app pod open.

## 5c. Taking over old ZIP backups

After a schedule was switched, its old ZIP backups can be moved into the store (settings, "Alte Sicherungen
übernehmen"). The dry run comes first and says how many archives, how much room is freed and which ones stay. Every
reader of the servers area can run it; only ORGANIZATION_MANAGEMENT can start and stop the import.

- Taken over: ZIP backups of schedules that are incremental now, and manual ZIP backups. The entry keeps its id, date,
  retention and place in its run; only the archive behind it changes.
- **A ZIP is deleted only when** its hash and every file in it match its manifest, the new index, every object it
  lists and the contacts, calendars, notes and tasks were read back completely and match, and the ZIP is at that
  moment not pinned, not read by a restore and not used by another backup. The entry points to the new backup before the ZIP is
  deleted, so at every moment one of the two is complete.
- Left alone and listed with the reason:

| Reason | Meaning |
|---|---|
| `mbox` | MBOX has no folders and flags |
| `schedule-zip`, `schedule-deleted`, `second-copy` | the schedule still writes ZIP, no longer exists, or is the monthly copy |
| `case-reference` | the file itself is the evidence |
| `pinned` | pinned |
| `locked` | taken over, but the storage refuses to delete the ZIP (locked there, or a right is missing); tried again |
| `key-missing`, `damaged`, `file-missing`, `too-large`, `shared-file` | cannot be read completely, or belongs to several backups |
| `expires-soon` | goes by itself within 7 days |
| `changed`, `failed` | changed meanwhile, or an error; tried again |

- One archive after the other; it uses the same lock of the store as a backup, so the clean-up cannot remove what was
  just stored, and it gives way to backups and to a restore that reads the same archive. Archives that failed are tried
  last. After a restart (up to 35 minutes later: until then the old process may still be alive), and daily for archives whose lock ended, it goes on by
  itself within what was agreed to, unless it was stopped. An archive that was half done is read and checked again.
- Audit: `backup.import.start`, `backup.import.stop` and one `backup.import.archive` per archive.

## 5e. External storage for the monthly ZIP copy

When the storage for backups is not enough, the monthly ZIP copy can be kept in a second place. The nightly
incremental backups and their store always stay in the main bucket.

Set in the BCP: Backup & Restore → Einstellungen → Speicher → "Externer Speicher". Only ORGANIZATION_MANAGEMENT
can change it (the server connects to the address that is entered).

| Kind | What is entered | Free space known | Notes |
|---|---|---|---|
| Object storage (S3-compatible API) | endpoint, region, bucket, access key, secret key | no | path-style requests; HTTPS only (see below); a bucket that keeps versions is refused: a deleted copy would only be hidden there and every old copy would stay |
| Synology C2 Object Storage | region, bucket, access key, secret key | no | a preset of the form: the region gives the endpoint, and it is saved as object storage (S3-compatible API); see "Synology C2 Object Storage" below |
| Blob container (Azure Blob REST API) | address of the container (`https://…/container`), shared access signature | no | HTTPS only; the signature needs read, write, delete and create on the container (a signature with read only, the usual default when one is generated, fails the check); the whole SAS URL may be pasted into either field and is taken apart; block blobs of 16 MB, so one archive can be up to 800 GB |
| SFTP server | server, port, user, folder, password or private key | no | the host key is pinned: the first check shows its SHA-256 fingerprint, an admin confirms it, any other key is refused afterwards. A server that later shows another key is named as such, and its password or key has to be entered again with the new fingerprint. Private keys in PEM or OpenSSH format; a key the server cannot read is refused when it is entered, and **keys with a passphrase are not supported** |
| Mounted folder | nothing — the folder is `BACKUP_COPY_PATH` of the configuration | yes (`statfs`) | for a NAS share (SMB, NFS): mount it on the host or as a volume and hand the path in; a request never names a path. The folder must exist and be a mount of its own (another device than `/`): a folder on the disk of the system is refused, because a share that is not mounted looks exactly like that. The folder must be **writable by the user the service runs as** (in the container: `node`, not root): a share owned by root fails the check with `422 COPY_TARGET_NOT_WRITABLE` — give that user write access (`chown` or the export options of the share). **Mount the share before setting it up**: inside a container the path is always a mount of its own, so a share that was not mounted on the host when the container started cannot be told from the disk of the host. The card therefore shows the size and free space of what lies at the path — compare it with the share |

**When it is used** — one setting of the target:

- *Only when the main storage is not enough* (default): a copy that fits the main storage is written there as before;
  one that does not fit (section 5d) goes to the external storage instead of being skipped.
- *Always*: every monthly copy goes to the external storage — a second copy on other hardware with other credentials.

**Rules**

- Saving checks the target first: a small object is written, read back (also a range of it) and deleted. Only a target
  that passed is saved. A failed check answers with one text for everything before the storage let the server in
  (not reachable, wrong credentials, no permission); the reason is in the log of the backup service.
- **Where the server connects to.** Never to itself (loopback), to a link-local address or to a metadata service —
  checked on the address the name resolves to, for the check and for every run alike. Private networks stay allowed
  (a NAS in the own network). An S3-compatible storage is only reached over HTTPS; plain HTTP needs
  `BACKUP_STORAGE_ALLOW_INSECURE=true` in the configuration (a store in the own network without a certificate).
- While a ZIP copy is being written the target cannot be changed or removed (`409`): the run would be cut or split
  over two places.
- A value that already looks encrypted (`enc:v1:…`) is never accepted as a secret.
- The secret is stored encrypted (like the private keys of certificates), is never returned by the API and never
  written to the audit log. Left empty in the form, the stored one is kept — only while kind and address are the
  same; it is never sent to another address.
- A copy is written, read back and compared with its SHA-256 there exactly as in the main bucket; only then the
  previous copy is removed, wherever it lies. Download, browse and restore of such a copy read from the external
  storage. Archives are encrypted before they leave the server; the target never needs the backup key.
- The copy is never written to the main bucket instead: a target that cannot be reached fails the run, and a mounted
  folder with too little free space ends it `SKIPPED` with the reason. The check of a mounted folder leaves the
  file `.coremail-copies` in it; in a folder without that file (a share that is not mounted) nothing is written,
  read or deleted, and no copy counts as gone.
- An upload is first written under `<name>.part` on an SFTP server and under `<name>.<random>.part` in a folder.
  The job names `<name>` and `<name>.part` before the upload starts, and a folder removes its random names with
  `<name>.part`, so what a crash leaves behind is removed with the job. An upload to an SFTP server or a
  folder that takes no byte for ten minutes fails; a connection to an S3-compatible storage or a blob container
  that stands still ends its request (five and two minutes). A read from an SFTP server that sends nothing for
  five minutes ends, and any other SFTP request that is not answered within a minute. A mounted folder whose share
  died has no such limit: the run ends when the system gives the call up, or with the watchdog. The run of the copy then stops at once instead of
  trying every other mailbox against a storage that does not answer.
- A copy on a storage that was removed or replaced cannot be opened or deleted from here, and expiry leaves it
  alone. Its run is marked "lies on a former storage". When that storage is gone for good, the organization
  management can discard the entry (`DELETE /admin/backups/jobs/:id?discard=1`, audit `backup.job.discard`): only
  the entries go, no file is deleted anywhere. Refused with `409 BACKUP_NOT_ELSEWHERE` while any archive of the run
  is on the current storage.
- CoreMail sets no lock on the external storage. A lock or a retention rule the target has by itself is not
  known to CoreMail: deleting the previous copy then fails and is tried again by the daily expiry.
- Copies on the external storage do not count as used storage of the main bucket.
- Removing the target, or replacing it by another place, leaves its files where they are. Every key names the
  storage it lies on, so such a copy is never read from, or "deleted" on, another one: it stays listed, the storage
  tab counts these copies, and they can be downloaded, restored and deleted again once the same place is set up
  again. They do not expire meanwhile.
- The archive of a mailbox is named on its job before it is written, so a restart in the middle of an upload leaves
  no file nobody knows.
- Not included: the nightly incremental store on the external storage, more than one external storage.

Keys of such copies carry `.ext.` and the id of the storage (ten hex digits from kind and place) after the run id:
`full-backup/<day>/<runId>.ext.<id>/<mailbox>.zip.enc`.

**Synology C2 Object Storage**

1. At the service: create a bucket, with versioning and object lock off (a bucket that keeps versions is refused with
   `COPY_TARGET_VERSIONED`), and an access key with read and write access to it.
2. In the BCP choose "Synology C2 Object Storage" as the kind of storage, then the region: the first part of the
   endpoint shown on the page of the bucket (`https://eu-001.s3.synologyc2.net` → `eu-001`). A region that is not in the
   list goes under "Anderer Code".
3. Enter bucket, access key and secret key, then "Prüfen und speichern".

- It is saved as kind `s3` with the endpoint `https://<code>.s3.synologyc2.net`. A stored target with exactly such an
  endpoint is shown as this option, also when it was entered as object storage (S3-compatible API).
- The S3 region string equals the code (confirmed with `eu-005`, assumed for the others). If the check fails although key and bucket are right, choose
  "Objektspeicher (S3-kompatibel)" and enter the endpoint and the region the service names.
- The service does not report how much is free. Enter the booked size ("Größe in GB", API field `sizeGb`, whole GB, optional,
  also for the other object storages and blob containers): free = size less what the backups use there. Other data in the
  same bucket is not counted. The value is used like measured free space, so a monthly copy or a move of all backups that
  does not fit is refused: raise it when you book more.
- Tested against the real service: the check (write, read back, delete) passed with `eu-005`. A monthly copy or a move of
  all backups to it has not been measured.
- Uploads to every external S3-compatible storage go without the additional CRC32 checksums of the SDK, which older
  stores do not know. That an archive arrived whole is proven by reading it back (see "Rules").

Mounted folder with Docker Compose (the share is mounted on the host):

```yaml
services:
  app:
    environment:
      BACKUP_COPY_PATH: /mnt/backup-copies
    volumes:
      - /mnt/nas/coremail-copies:/mnt/backup-copies
```

With the Helm chart: `app.backup.copyPath` plus the volume in `app.extraVolumes` / `app.extraVolumeMounts`.

API: `GET /admin/backups/settings/copy-target` (everything but the secret, `folderPath`, and `elsewhere` = copies
on a storage that is not the one set up now), `PUT` (checks, then saves) and `DELETE`. Answers of `PUT`:
`400` with `code` `COPY_TARGET_INVALID`, `COPY_TARGET_INSECURE`, `COPY_TARGET_SECRET` or `COPY_TARGET_KEY`;
`409` with `id` = the fingerprint of an SFTP server that is not confirmed yet — send it back as `hostKey` (with
`code` `COPY_TARGET_HOST_CHANGED` when it replaces a confirmed one: the secret has to be sent again too);
`409 COPY_TARGET_BUSY` while a copy is written (also for `DELETE`); `422` when the check failed, with `code`
`COPY_TARGET_FAILED` (not reachable, refused, or no storage at all — one answer for all of them),
`COPY_TARGET_VERSIONED`, `COPY_TARGET_NOT_MOUNTED`, `COPY_TARGET_NOT_WRITABLE` or `COPY_TARGET_NO_DELETE` (the
storage took the test file and returned it, but did not delete it). `GET` also returns `folder` (size and free space of what
lies at `BACKUP_COPY_PATH`).

**Check on demand.** `POST /admin/backups/settings/copy-target/check` (organization management) checks the storage
that is set up again: it writes a small file, reads it back and deletes it. It answers `200` with the view also when
the check failed; `check` in it tells: `at`, `ok`, the steps `write`, `read`, `delete` (true, false, or null = not
reached or not told) and the `code` of a failure. The result is stored (saving a storage stores the check that
saving ran), so `GET` shows it after a reload, together with `lastTransfer` (`at`, `ok`): the newest archive that
arrived there, or the newest one the storage did not take. At most one check in ten seconds
(`429 COPY_TARGET_CHECK_SOON`); `404 COPY_TARGET_NONE` without a storage. Every check is in the audit log as
`backup.copy-target.check` with its result.
The steps are told one by one only once the storage returned what was written to it, or where the target itself
said what is wrong (versions, a folder that is no mount or cannot be written). Before that the answer is one failed
step and `COPY_TARGET_FAILED`, whatever happened: it must not tell what runs at an address. The one exception is
an SFTP server that shows another key than the confirmed one (`COPY_TARGET_HOST_CHANGED`). A delete that is not
answered in time is a failed step; only a delete the storage refuses is `COPY_TARGET_NO_DELETE`. A storage that
was changed or removed while its check ran answers `409 COPY_TARGET_CHANGED`, and nothing is noted.
"Letzte Übertragung" counts archives that arrived at the storage set up now and failures since it was saved at
this place; a failure at a storage that was replaced is not shown for the new one.
`GET /admin/backups/settings/storage` names the target in `external` (`kind`, `mode`, `id`, `next` = the next copy
goes there, `storedBytes`, `freeBytes`).

## 5f. All backups on a storage of their own

By default the backup bucket lies on the same object store as the mail data. When that store is not large enough,
all backups — the nightly incremental store, system backups, manual backups and the monthly ZIP copy — can lie on
another S3-compatible storage. This section describes the way by configuration; section 5g describes the way in
the BCP, which also moves the existing backups. The configuration wins: with `BACKUP_S3_ENDPOINT` set, the BCP
shows the choice read-only.

| Setting | Meaning |
|---|---|
| `BACKUP_S3_ENDPOINT` | Address of the storage (`https://…`). Empty = the store of the mail data (`S3_ENDPOINT`), as before. Plain HTTP only with `BACKUP_STORAGE_ALLOW_INSECURE=true`. |
| `BACKUP_S3_ACCESS_KEY`, `BACKUP_S3_SECRET_KEY` | Its own keys. Required with the address: the keys of the mail store are never sent to another address. Keys without the address stop the backups with a clear message instead of using the store of the mail data unseen. |
| `BACKUP_S3_REGION` | Region, default `us-east-1`. |
| `BACKUP_S3_BUCKET` (compose), `app.backup.s3.bucket` (chart) | Name of the bucket there, default `coremail-backups`. It must exist or the keys must be allowed to create it. The compose files pass it to the service as `BACKUP_BUCKET`; a `BACKUP_BUCKET` in an `.env` is not read, so an upgrade never changes the bucket unseen. |

- Only an S3-compatible storage works here. A blob container or a mounted folder can hold all backups through the
  BCP (section 5g); an SFTP server can only take the monthly ZIP copy (section 5e).
- Requests are path-style (`https://host/bucket/key`).
- The clean-up of the store and its checks work as before, against the new storage.
- **Existing backups are not moved.** Before switching, copy the whole old bucket to the new one with any S3 tool
  (all keys unchanged, with their versions), then set the address and restart
  the backup service. Without the copy the old runs stay listed but cannot be restored, and the first nightly run
  stores everything again.
- The service notes where the backups lie (address and bucket). At the first start with this version it looks for
  the newest backups on the storage: when none of them is there (address or bucket changed together with the
  upgrade), that counts as a change too. When that changes, the storage tab says since when (`moved` in
  `GET /admin/backups/settings/storage`; its `runs` counts the backups from before, wherever they lie — the list of
  runs marks each one that is not on the current storage). A backup whose archive is not on the new storage is never marked as
  expired or deleted: deleting it there would delete nothing. Its run is marked "lies on a former storage" (keep
  reason `elsewhere`), a delete answers `409 BACKUP_ELSEWHERE`, and the clean-up of the new storage does not wait
  for it. It stays listed until it was copied over, or until the organization management discards the entry
  (`DELETE /admin/backups/jobs/:id?discard=1`): that removes the entry only, the files on the previous storage stay.
- **What the first start checks.** The first start with 11.0.0 asks the storage for the three newest completed
  backups (three `HEAD` requests, nothing is read or changed). At least one is there: the storage is the same as
  before, and everything behaves as in 10.26.0. None is there: the storage counts as changed. No answer (the storage
  was not reachable yet): the place is **not known**. Then no backup expires, no backup can be deleted
  (`503 BACKUP_STORE_UNKNOWN`), and the clean-up stops at a missing index as it always did; the storage tab says so
  (`placeKnown: false`). The service asks again by itself every five minutes (and whenever something needs the answer, at
  most once a minute) and after every restart, until the storage answers. One backup that is found settles it, even
  when the storage refuses to say anything about the others. An answer that cannot be stored counts as not known. The first unanswered start is stored (`backup_settings.storeUnknownSince`), so the late answer only
  judges backups from before it — a backup written meanwhile never makes the old ones look present.
- A change that was noted by mistake (for example because the newest backups had been removed from the bucket by
  hand) can be taken back by the organization management in the storage tab
  (`DELETE /admin/backups/settings/storage/moved`, audit `backup.store.moved.reset`). Older backups then expire
  and are checked as usual again. Another running process of the backup service follows within a minute.
- The structure check does not report backups that stayed on the former storage as unreadable.
- An external provider does not report its free space (section 5d): enter the booked size of the
  external storage (section 5e), or a limit in the BCP.
- With the Helm chart: `app.backup.s3.endpoint`, `.region`, `.bucket`, and the keys from the secret named in
  `app.backup.s3.secret` (`name`, `accessKeyKey`, `secretKeyKey`). `.bucket` only counts together with
  `.endpoint`; `app.backup.allowInsecureStorage` sets `BACKUP_STORAGE_ALLOW_INSECURE`.

## 5g. All backups on the external storage, set in the BCP

The external storage of section 5e can hold **all** backups instead of only the monthly ZIP copy: third choice
"Alle Sicherungen" under "Was dorthin geht" in the card "Externer Speicher". Organization management only.

| Kind | All backups | Note |
|---|---|---|
| S3-compatible | yes | the bucket must not keep versions (the check of section 5e refuses it) |
| Azure Blob | yes | the signature also needs the right to list |
| Mounted folder | yes | every object is one file; slow on network mounts with very many objects |
| SFTP | no | it cannot list what it holds reliably; the BCP says so |

**What happens after "Umziehen"** (`POST /admin/backups/settings/store-move { to: 'target' }`):

1. Every backup object of the current storage is copied to the external one and **read back and compared**. Only
   what this service stores is taken (`objects/`, `store/`, `full-backup/`, `mailbox/`, `system/`), without the
   archive copies that already lie on the external storage. Only these five prefixes are listed; anything else at
   the top level of a shared bucket or folder is never read, copied or deleted, and the card names it (up to 20
   names), so that data which stays behind is visible.
   Before anything starts, the external storage is checked again (write, read, delete; a bucket that keeps
   versions is refused: `STORE_MOVE_CHECK`), and a check object is written to it and looked for at the current
   storage: when it shows there, both are the same place (the same bucket under another name), and the move is
   refused (`STORE_MOVE_ONE_PLACE`). Where the destination tells how much is free (a folder; a bucket or
   container only with its booked size entered, section 5e) and it holds no backups yet, less room than the backups use
   refuses the move (`STORE_MOVE_SPACE`). A destination that holds backups of another installation under the five
   prefixes is refused (`STORE_MOVE_FOREIGN`): an object of the store named with a key that is not of this
   installation, or an archive no job knows whose header names such a key. The first 200 objects per prefix are
   looked at. One rule keeps a backup in one piece, asked again in every pass (also when a move goes on after a
   stop) and before a storage is cleared: every folder below `objects/` at the storage the backups leave is
   either ours or not. Ours are the configured keys, the keys every move before noted (also one that was stopped,
   or given up), and every other one that the index of a listed incremental backup names, on either storage
   (`BACKUP_ENCRYPTION_KEY` was replaced since). Their objects move, and are cleared, together with their
   indexes. A folder under any other key is never moved; the card names it, and it blocks the clearing of that storage (`409 STORE_MOVE_SHARED`, nothing is deleted): archives
   and indexes of another installation there cannot be told from expired ones of this one. Give every
   installation a bucket or folder of its own: a neighbour's indexes also refuse the way back, and one with ZIP
   archives only is not recognised. With no other installation there, such a folder is a rest of an earlier key
   whose backups have all expired: delete the folder the card names (`objects/<id>/`) by hand, then clear.
2. Backups keep running on the current storage meanwhile. Further passes take what was added and compare again
   what changed since the move began (an object a backup repaired in place keeps its name and size); a delete
   during the move is done on both sides.
3. When a pass finds nothing new and no backup, restore, check or clean-up runs, the service holds the store
   exclusively, refuses writes (answered as a failed write, the job retries as usual), runs one
   last pass and switches with one database update. The last pass compares the listings of both storages and
   copies only what differs, so it takes seconds. It has **five minutes at most**, however large the store is: after
   that writes are open again, backups run on, and the switch is tried again later (three times, then the move
   stops with the reason and "Fortsetzen" goes on). A backup that starts during the switch waits for its end.
   The switch happens only when both storages are still the ones the move began with and the new one holds every
   backup the database knows; a backup that is listed but was missing already stops it, so delete its entry first.
   A request to a storage that hangs does not keep the store locked: backups run on at once, and the move stops
   with the reason after a minute. From the switch on every part of the service uses the external
   storage: nightly backups, system and manual backups, restore, expiry, structure check, clean-up, import,
   overview and the monthly ZIP copy.
4. **Nothing is deleted at the storage the backups left.** "Vorherigen Speicher leeren"
   (`POST …/store-move/cleanup { confirm: true }`) is a separate action with a confirmation. It first checks that
   the storage in use holds every backup the database knows, and deletes nothing when one is missing. Then
   what the storage in use holds with the same size goes. An archive or index that it no longer holds goes as well
   when no backup names it (it expired since the switch); one that a backup names, or that has another size
   there, stays, and so does every object of the incremental store that is not there; the card shows how
   many were deleted and kept. It works on the two storages of the switch only: when the external storage was set
   up anew since, or both turn out to be one place, it stops and deletes nothing. While it runs, the external
   storage cannot be changed or removed.

The move survives a restart (the place it reached is stored per page; a broken pass is read back again), shows its
progress in the card, stops at the third failure in a row with the reason ("Fortsetzen" goes on) and can be
stopped until the switch begins (`DELETE …/store-move`; what was copied stays where it is). The way back is the
same move in the other direction: choose one of the other two options.


**While all backups lie there**, the external storage cannot be removed or pointed elsewhere
(`409 STORE_MOVE_IN_USE`); only its access data can change. The monthly ZIP copy is then written to that storage
as part of the backups, not sent "out" a second time. The storage tab shows the size of a folder; a bucket or a
container does not report one, so enter its booked size (section 5e). A limit entered in the BCP (section 5d)
is not tied to a storage: one that was meant for the previous storage still applies after a move and can skip the
monthly copy, so set it anew.

**Limits.**
- **When the external storage is gone for good.** The way back needs it, so there is a way out without it:
  "Ohne diese Sicherungen weiterarbeiten" (`POST …/store-move/leave { confirm: true }`), offered and accepted only
  while the storage gives no answer (`409 STORE_MOVE_ANSWERS` otherwise). New backups go to the storage of the
  configuration again. Nothing is deleted; every backup made until then counts as lying on another storage, as
  after a change by configuration (section 5f): marked in the list, never expired, not checked. They cannot be
  restored from there: reads go to the storage in use only. Refused as `STORE_MOVE_BUSY` while a backup is
  at work that made progress within the last hour, or a run on the store that began within it (a job that hangs
  on the dead storage blocks the way out for an hour at most; a job of a version before 9.3, which reports no
  progress, counts for an hour from its start).
  When the external storage is back: take the note back with "Die Sicherungen liegen doch hier" in the storage
  tab and start the move to the external storage again at once. It copies what was made meanwhile, finds the older
  backups there, and after the switch everything can be restored again. Do not wait between the two steps: without
  the note the older backups count as lying on the storage in use, where they are not.
- When the check before the switch (or before clearing) stops because a listed backup has no file, the log of the
  backup-service names the keys (up to 50).
- **A mounted folder in use** must hold `.coremail-copies`, the marker of its first check. "Jetzt prüfen" and the
  start of a move never write it while all backups lie there or move there: an empty folder of the server (a share
  that is not mounted; in a container it looks like a mount of its own) cannot pass and take the backups.
- Errors of a move or a clean-up shown in the card name no address and no key; the log of the backup-service does.
- **No silent way out.** When the external storage holds all backups and cannot be reached, a backup fails with
  "Externer Speicher: …" and the usual notice. Nothing is written to the other storage instead.
- A backup that expires after the switch is deleted on the storage in use only. Its files stay on the previous
  storage until "Vorherigen Speicher leeren" ran. Objects of the incremental store that the clean-up of section 4
  removed since stay there as "kept"; a move back copies them again, and the next clean-up removes them.
- Clear the storage the backups left before you move back to it. Otherwise backups that expired meanwhile still
  lie there after the way back, without an entry; they are never copied over anything, but nothing removes them.
  The same holds for a move that was stopped: what it copied stays at the other storage.
- A store with very many objects may not be listed within the five minutes of the switch (a folder on a slow
  network mount first); the move then stops after three tries and nothing changes. Not measured beyond 1 GB.
- A folder: an upload that broke off can leave a `*.part` file; it is never read as a backup.
- A process that ends in the few seconds of the switch leaves writes refused until its lease runs out (at most
  15 minutes); the next start prepares the switch anew.
- Refusal codes of the start: `STORE_MOVE_FIXED` (set by configuration), `_KIND`,
  `_PLACE` (it is not settled where the existing backups lie, section 5f), `_CHECK` (the storage has not passed
  its check), `_NO_LIST`, `_SPACE`, `_FOREIGN`, `_RUNNING` (a move in the other direction), `_SAME`, `_ONE_PLACE`.

Measured on one machine with both storages in containers (no network in between, 1 GB in 132 objects): 23 s per
GB between two S3-compatible storages, 14 s per GB to a folder, each including the read-back. A real line is
the limit in practice. `scripts/store-move-proof.sh` repeats this: backup, move, new backup, restore byte by
byte, expiry, clean-up, clearing the old place and the way back, against real storages in containers.

Schema (additive): `backup_settings.mainOnTarget`, `backup_settings.storeMove`.

## 6. Tests

- Incremental backup: `store/store.test.ts` (object names, object format, keys, schedule rules),
  `store/snapshot.test.ts` (uploads per run, run list, expiry, pin, delete, browse, item restore,
  download, check), `store/gc.test.ts` (clean-up: every condition and every abort,
  locks, random histories; buckets with versions, refused deletes; data check and repair) and the snapshot test in `restore/restore-roundtrip.test.ts`.
- `upload/store-move.test.ts` (all backups on the external storage: every refusal, the bounded switch, take-over
  by another process, clearing the old place, the way back, an unreachable storage); not in `npm test`:
  `upload/store-move.proof.ts` through `scripts/store-move-proof.sh`.
- `store/import.test.ts` (import of ZIP backups: every condition for deleting a ZIP, stops and restarts at every
  point), `scheduler/second-copy.test.ts` (monthly copy, budget). Admin panel: `lib/backup*.test.ts`; they read the
  codes from the source of the backup-service, so a new code without a text fails.
- `packages/backup-service`: `restore/restore-roundtrip.test.ts` (export → encrypt → restore into an
  empty mailbox, byte-exact, folders, flags, attachments, internal dates, contacts + groups,
  notes, task lists + tasks + task attachment bytes, second run deduplicated), `restore/internal-date.test.ts` (internal date order, mbox separator
  date, manifest additions), `retention/expiry.test.ts` (restore grace period), `restore/readers.test.ts` (ZIP/ZIP64/CRC, mboxrd), `restore/source.test.ts`,
  `scheduler/automation.test.ts` and `scheduler/retention-purge.test.ts`
  (refused deletes; expiry of whole runs, pins, manual backups,
  preview), `scheduler/retention-tiers.test.ts` (keep rules), `scheduler/overview.test.ts` (state
  rules, overview, run list), `restore/items.test.ts` (index, browsing, restore and download of single
  messages against an in-memory S3 server), the 10.13 ZIP evidence test in
  `restore/restore-roundtrip.test.ts` (per-file hashes, manifest hash, case reference).
- e2e step `backup` (docs/e2e.md): mailbox backup of B → restore of the stored archive into A →
  IMAP sees the messages byte-exact with flags and the original INTERNALDATE, re-run and upload add nothing;
  two deleted messages picked from the backup and restored to their folder; recommended schedules,
  system backup run-now (`PGDMP`).
