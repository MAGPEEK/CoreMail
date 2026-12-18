# Audit log: owner actions and log retention

This page covers two 10.13.0 additions to the audit log (BCP → Audit-Log): the audit
of what account owners do in their own mailbox, and the configurable retention of
the server's logs.

## Owner actions

Admin actions and access to someone else's mailbox (`mailbox.foreign.*`,
docs/mailbox-management.md) were audited before 10.13.0. Since 10.13.0, these actions
of an account owner in their own mailbox are audited as well:

| Action | When | `changes` |
|---|---|---|
| `mailbox.owner.rule.create` / `.update` / `.delete` | An inbox rule that forwards or redirects is created, changed (including switching it on or off) or deleted. A rule counts if it forwards before or after the change. | `ruleId`, `before` / `after`: name, enabled, number of conditions and exceptions, action types, `forwardTo` (`forward:addr` / `redirect:addr`) |
| `mailbox.owner.delete-permanent` | Emptying Trash or Junk, deleting a message permanently, a bulk or conversation delete of items already in Trash, `DELETE /user/folders/:id/empty` | `source` (`empty-folder`, `message`, `bulk`), folder, `count` |
| `mailbox.owner.purge` | "Recover deleted items" → remove permanently | `purged`, `ids` (number requested) |
| `user.app-password.create` / `.revoke` | An app password is created or revoked | `appPasswordId`, the name (on create) |
| `user.mfa.totp.enable` / `.disable` | The authenticator app is set up (confirmed) or removed | — |
| `user.mfa.backup-codes.generate` | Backup codes are regenerated | — |

Passkey and security-key registration and removal were already audited by the
sign-in code (`passkey.register`, `passkey.security_key_register`, `passkey.remove`)
and are not repeated.

Every row has the user as the actor and the user's own mailbox as the target
(`targetType` `mailbox`, `targetId` = Mailbox id), so the audit filters, domain
scoping and redaction work as they do for the mailbox access audit. `changes` never
contains message content, condition values, passwords, hashes, TOTP secrets or
backup codes.

Credential actions (`user.*`) are always written. `mailbox.owner.*` follows the
global audit switch (`auditLogEnabled`). Every written row is also handed to log
forwarding (category `audit`).

Writer: `recordOwnerAction()` in `packages/storage/src/owner-audit.ts`. It never
throws, so an audit failure never breaks the user's action. The REST helpers are in
`packages/api-gateway/src/lib/owner-audit.ts`.

## Log retention

BCP → Einstellungen → "Aufbewahrung der Protokolle". These are `ServerSettings`
columns, saved through `PUT /api/v1/admin/settings/security`:

| Field | Applies to | Default |
|---|---|---|
| `systemLogRetentionDays` | `SystemLog` rows except category `MAIL_FLOW` | 0 |
| `mailFlowRetentionDays` | `SystemLog` rows of category `MAIL_FLOW` (including message trace) | 0 |
| `dnsblHitRetentionDays` | `DnsblHit` rows | 0 |
| `auditLogRetentionDays` | `AuditLog` rows | 0 |

A value of `0` keeps entries forever, and every default is `0`: an updated
installation deletes nothing until an admin sets values (the BCP shows a hint while
all three log periods are `0`; 90 days is a common choice).
When a value is set, it must be at least 365 days: the API refuses less, and the
purger raises a stored lower value to 365.

The general audit retention never deletes mailbox access rows (`mailbox.foreign.*`).
They keep their own retention (`mailboxAccessAuditRetentionDays`). Attack events
keep `ATTACK_EVENT_RETENTION_DAYS` (docs/attack-protection.md).

The api-gateway purges once a day (`startLogRetentionPurger`, Redis lock
`storage:log-retention-purge:lock`). It deletes in batches of 5,000 rows, with at
most 200 batches per table and run; anything left is deleted the next day. A run
that deleted anything writes one `SystemLog` line ("Log retention: N expired entries
removed") with the counts per kind.

Every change of these fields is audited as `settings.log-retention.update`, with a
from/to diff. It is always logged, whatever the audit switch says.

Upgrade note: on an existing installation, the first daily run after the update
deletes system log and mail-flow entries older than 90 days and DNSBL hits older
than 30 days. The first run starts about 11 minutes after the api-gateway starts. To
keep older entries, set the fields to `0` before then.
