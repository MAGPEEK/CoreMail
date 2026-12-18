# Retention policies (messaging records management)

BCP → Compliance → Aufbewahrung. The retention worker lives in
`packages/backup-service/src/retention/worker.ts` and runs once a day (scheduler, Redis lock) or
on "Jetzt anwenden".

## Tags and policies

- **DPT** (default policy tag): applies to every folder without a more specific tag.
- **RPT** (retention policy tag): applies to one default folder (Inbox, Sent Items, …).
- **PERSONAL**: a user puts it on a folder or message in the webmail.
- Actions: move to archive, delete with recovery (Recoverable Items, 30 days), delete
  permanently, mark as past the retention limit.

A policy bundles tags and is assigned to **GLOBAL**, a **DOMAIN** or a **USER**.

## Which policy applies (conflict rule)

The tags of **every** enabled policy that reaches a mailbox (GLOBAL, its DOMAIN, its USER
assignment) are merged **per slot**. A slot is the DPT, or the RPT of one default folder (Inbox,
Sent Items, Junk, …); slots are independent (`mergePolicyTags` in the backup-service retention
worker). For each slot:

1. **Most specific assignment wins:** a tag from a USER assignment beats one from a DOMAIN
   assignment, which beats one from GLOBAL.
2. Same level: the **longest period** wins (nothing is removed earlier than any applicable policy
   at that level allows), then the smaller tag id (deterministic).

A more specific policy therefore only replaces the slots it fills itself. Example: a USER policy
with only a Junk RPT changes the Junk folder of that user; the DPT and every other RPT still come
from the DOMAIN or GLOBAL policies. A mailbox without any tag for a slot is not processed for it.
Shared mailboxes follow their domain and GLOBAL (USER assignments name user accounts).

### Inactive accounts and shared mailboxes

DOMAIN and USER assignments reach deactivated (and pending) accounts and inactive shared mailboxes.
A **GLOBAL** assignment reaches only active ones, unless the policy sets
**"Auch deaktivierte Konten und inaktive freigegebene Postfächer"**
(`RetentionPolicy.includeInactive`, 10.13, default off — existing policies keep their reach). The
switch only matters for GLOBAL assignments.

## Counting from the deactivation (10.13)

A policy can set **"Bei deaktivierten Konten ab der Deaktivierung zählen"**
(`RetentionPolicy.countFromDeactivation`; for a GLOBAL assignment together with `includeInactive`,
which makes it reach deactivated accounts at all). For a deactivated account the age of an item is then
counted from `max(delivery date, User.deactivatedAt)` — the period starts at the deactivation at the
earliest. Active accounts are not affected. `User.deactivatedAt` is set by every writer that
switches `active` off (BCP mailbox edit, EMS `Set-Mailbox -IsEnabled`, LDAP sync) and cleared when
the account is activated again. Accounts deactivated before 10.13 have no date; for them the
delivery date counts.

## Preview (dry run, 10.13)

The eye icon on a policy runs `POST /api/v1/admin/compliance/retention/:id/preview`
(area compliance, write; organisation-wide). The worker evaluates the policy **as if it were
enabled**, merged with the other enabled policies, over the mailboxes it reaches — without any
write and without the recovery sweep. It counts every matching item (writes happen in batches of
500; the count is not capped):

- counts per action, per mailbox (largest first, at most 500 listed) and per folder — complete;
- a sample of at most 200 items (mailbox, folder, delivery date, due date, action, tag);
- the run is stored with `dryRun = true` and `policyId` and appears in the run history with the
  badge "Probelauf".

The request is synchronous and bounded by `RETENTION_PREVIEW_MAX_SEC` (backup-service, default
240 s); when the bound is hit the response is marked `throttled` and the figures are incomplete.
One preview per policy runs at a time (Redis lock `backup:retention:preview:<policyId>`, across
instances): a second request while one runs answers 409 `PREVIEW_RUNNING`.
The environment variable `RETENTION_DRY_RUN=true` still turns every scheduled run into a dry run.

## Evidence

- **Audit batches:** every written batch adds one audit-log row, actor `System`, action
  `retention.batch.delete` (mode `recoverable`, `permanent` or `purge`), `retention.batch.move` or
  `retention.batch.mark`, target the mailbox (`targetName` = owner address), `changes` = run id,
  count, tag, folder and the message ids (first 200, plus `messageIdsTotal` when more). The rows are
  written by the worker directly, independent of the audit-log switch, and forwarded as `audit`
  log events. Dry runs write no audit rows.
- **Run history:** `ManagedFolderRun` keeps the counts, `itemsMarked`, `dryRun`, `policyId`,
  `throttled` and the error text; the BCP shows the last 30 runs.
- **Failure alert:** a run with errors (or a run that fails as a whole) mails the organisation and
  compliance administrators — like a failed backup, at most once every 6 hours.

## Tests

`packages/backup-service/src/retention/worker.test.ts` (planner caps, preview without writes,
audit batches with the id cap, deactivation age, GLOBAL reaching inactive accounts only with
`includeInactive`).
