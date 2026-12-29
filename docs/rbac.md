# Admin roles and management scopes (RBAC)

CoreMail's admin API (`/api/v1/admin/*`) and the BCP are guarded by **roles**
(enum `UserRole`) mapped to **areas**. Since 9.5 a role assignment can also be
limited to one or more **domains** — a *management scope* (for example a help
desk admin for `a.example` only).

Code: `packages/api-gateway/src/lib/rbac.ts` (role → area → action maps),
`lib/admin-scope.ts` (scope rules, pure), `middleware/admin-scope.ts` (scope
guards), `middleware/auth.ts` (`requireArea` / `requireAction` / `requireRole` /
`requireAdmin`). BCP: `packages/admin-panel/src/lib/permissions.ts`,
`hooks/usePermissions.ts`, `pages/RbacPage.tsx`.

## Roles and areas

| Area           | write                 | read (GET/HEAD)                                          |
|----------------|-----------------------|----------------------------------------------------------|
| `dashboard`    | —                     | every admin role                                         |
| `organisation` | —                     | SERVER_MANAGEMENT, VIEW_ONLY_ORG                         |
| `identity`     | —                     | VIEW_ONLY_ORG                                            |
| `servers`      | SERVER_MANAGEMENT     | VIEW_ONLY_ORG                                            |
| `recipients`   | RECIPIENT_MANAGEMENT  | HELP_DESK, VIEW_ONLY_ORG                                 |
| `domains`      | —                     | RECIPIENT_MANAGEMENT, SERVER_MANAGEMENT, VIEW_ONLY_ORG   |
| `hygiene`      | HYGIENE_MANAGEMENT    | VIEW_ONLY_ORG                                            |
| `compliance`   | COMPLIANCE_MANAGEMENT | —                                                        |

ORGANIZATION_MANAGEMENT has write on every area. Narrow actions (HELP_DESK
password reset / enable-disable / sign-out of USER accounts,
`backupMailboxData`) are listed in `lib/rbac.ts` (`ADMIN_ACTIONS`). Only
ORGANIZATION_MANAGEMENT assigns roles and changes admin accounts
(`canAssignRole`, `canManageAccount`).

## Management scopes (9.5)

### Model

- Table `admin_scopes` (Prisma `AdminScope`): one row per admin and domain,
  `@@unique([userId, domainId])`. Additive schema change.
- **No rows = organisation-wide** — every admin of a pre-9.5 installation keeps
  its access unchanged.
- ORGANIZATION_MANAGEMENT is always organisation-wide (rows are ignored).
- Scopable roles: HELP_DESK, RECIPIENT_MANAGEMENT, COMPLIANCE_MANAGEMENT,
  HYGIENE_MANAGEMENT, VIEW_ONLY_ORG. SERVER_MANAGEMENT works only on
  server-wide areas, a scope would leave it nothing to write; it is refused
  (`400 ROLE_NOT_SCOPABLE`).
- `PUT /organisation/role-assignments/:id` sets role and scope together, in one
  transaction. On `PUT /mailboxes/:id { role }`, which has no domain choice, the
  rows are deleted when the new role is USER or ORGANIZATION_MANAGEMENT and kept
  otherwise: a limited admin is never widened silently (a limited account that
  becomes SERVER_MANAGEMENT this way keeps only the dashboard and the domains of
  its scope until the scope is cleared).
- Last admin: demoting, deactivating or deleting the last active ORGANIZATION_MANAGEMENT
  account is refused (`409 LAST_ORG_ADMIN`). These routes lock the rows of these
  accounts (`lib/role-assignment.ts`), so two admins who demote or delete each other at the
  same time cannot leave none.
- A user's rows are deleted with the user. A domain that still scopes an admin
  cannot be deleted (`409 DOMAIN_SCOPES_ADMINS`, FK `Restrict`): a vanished last
  row would silently widen the admin to the whole organisation. Rows left on USER
  or ORGANIZATION_MANAGEMENT accounts limit nobody and are deleted with the domain.

### What a scoped admin can do

1. **Server-wide areas are closed**: `organisation`, `identity`, `servers`
   (`UNSCOPED_ONLY_AREAS`). This covers services, certificates, storage, server
   and global settings, branding, LDAP/SSO, queues, system logs, connectors,
   SMTP configuration, backups (also the per-mailbox `backupMailboxData`
   action), the server level of protocol access and webmail policies. The
   guards refuse with `403 FORBIDDEN_ROLE`, also through narrow `extra`
   predicates of `requireArea`; `requireRole()` never passes.
2. **Server-wide routes of the other areas** answer `403 SCOPE_ORG_ONLY`
   (`requireUnscoped`), see the route table.
3. **Lists** contain only objects of the scope's domains.
4. **An object of another domain addressed by id → `404 {"error":"Not found"}`**
   — the same status and body as an unknown id. The scope check runs before the
   handler (`router.param` / `requireInScope`), so there is no existence oracle.
5. **A write that would place something in another domain → `403 OUT_OF_SCOPE`**
   (create a mailbox / shared mailbox with a domain or address of
   another domain, an alias address in another domain, a GLOBAL or other-domain
   sender-list entry). Domain names are public DNS facts, so this reveals
   nothing; the 404 rule applies to object ids.
6. Domains are never moved: no admin route changes the `domainId` of an
   existing mailbox, shared mailbox or alias, and a domain with
   mailboxes cannot be renamed (existing rule).

The admin guard reads the scope from the database together with the current
role (cached 15 s per user, dropped on every auth invalidation event of the
user) and puts it on `req.apiUser.adminScope` — never from the token.
`scopeOf(req)` fails closed: a request without a resolved scope sees nothing.

### Escalation rules

- Only ORGANIZATION_MANAGEMENT assigns or clears scopes
  (`scopeAssignmentError`). It is organisation-wide itself, so no admin can hand
  out a role or scope beyond its own; nobody can widen its own scope.
- Scoped admins cannot change, reset, sign out or delete admin accounts
  (`canManageAccount`: admin accounts are ORGANIZATION_MANAGEMENT-only), so an
  organisation-wide admin account inside their domain is out of reach too.
- Grants outside the scope (`mayManageAccount` / `refuseManageAccount` in
  `lib/rbac.ts`): a scoped admin cannot change, reset, change the sign-in of or
  delete a USER of its domain who holds a delegation, folder permission,
  shared-mailbox permission or calendar share on a mailbox or calendar of
  another domain (`403 OUT_OF_SCOPE_ACCESS_HOLDER`) — taking over that user
  would read the other domain's mail. A mailbox counts as inside only when its
  owner (user or shared mailbox) is provably in the scope. Organisation-wide
  admins are not affected; grants on an admin's mailbox or calendar stay
  `ADMIN_ACCESS_HOLDER` (ORGANIZATION_MANAGEMENT only) for every other role.
  Task list and notebook shares (10.23) count the same way, decided on the
  share's owner: an owner with an admin role → `ADMIN_ACCESS_HOLDER`, an owner
  outside a scoped actor's domains → `OUT_OF_SCOPE_ACCESS_HOLDER`.
- Scoped admins create USER accounts only (`canAssignRole`).
- Delegations and shared-mailbox permissions: the grantee must be inside the
  scope as well (`404 Grantee not found` / `User not found`), and an admin other
  than ORGANIZATION_MANAGEMENT never grants mailbox access to itself
  (`403 FORBIDDEN_ROLE`; applies to organisation-wide recipient admins too).
- Devices (block / wipe / deregister) and aliases (create / change / delete) of
  an admin account are a change of that account: ORGANIZATION_MANAGEMENT only
  (`403 FORBIDDEN_ROLE`), so a scoped admin cannot wipe the phone of an
  organisation-wide admin of its domain.
- No address oracle: a create in another domain is refused (`OUT_OF_SCOPE`)
  before the address is looked up (mailbox create, sender-list targets incl.
  CSV import), so taken and free addresses of other domains answer alike.

### API

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/api/v1/admin/me/permissions` | every admin | `{ role, areas, actions, scope, mfaVerified }` — `scope` = `{ kind: 'organisation' }` or `{ kind: 'domains', domains: [{ id, name }] }`; areas / actions without the server-wide ones for scoped admins |
| GET | `/api/v1/admin/organisation/role-assignments` | organisation readers | every account with `role` and `scope`; for ORGANIZATION_MANAGEMENT readers admin accounts also have `secondFactor` (below) |
| PUT | `/api/v1/admin/organisation/role-assignments/:id` | ORGANIZATION_MANAGEMENT | body `{ role, domainIds }`, both required (`[]` = organisation-wide); `400 ROLE_NOT_SCOPABLE` / `UNKNOWN_DOMAIN`, `409 LAST_ORG_ADMIN`; answers `{ id, role, scope, changed }` |
| PUT | `/api/v1/admin/organisation/role-assignments/:id/scope` | ORGANIZATION_MANAGEMENT | body `{ domainIds: string[] }` (`[]` = organisation-wide); `400 ROLE_NOT_SCOPABLE` / `UNKNOWN_DOMAIN`; answers `{ id, role, scope, changed }` |

`secondFactor` says whether the account has what the admin MFA rule accepts: an
authenticator app, a passkey or a security key (`getAuthFactorsMany()`; backup codes
alone do not count). `null` = an account of an external identity provider (OIDC)
without a factor in CoreMail: the provider may ask for one, CoreMail cannot know. Other
readers do not get the field, it would tell them which admin is easier to attack.

A role change is audited as `user.role.change`, a scope change as
`user.role.scope` (always logged, also with the audit log switched off; `changes: { role,
before: { domains }, after: { domains } }`). Both end the admin's web/API sessions
(`revokeAllSessions`, reason `role-change` / `scope-change` → `publishUserAuthChange`;
mail-protocol logins are not affected).

CLI (`packages/cli`, docs/cli.md): `coremail role list [--admins]`,
`coremail role set <user> <ROLE>`, `coremail role scope <user> <domain...>`,
`coremail role scope <user> --organisation`, `coremail role me`.

### BCP

- `GET /admin/me/permissions` → `usePermissions().scope` / `.scoped`.
- Sidebar and 403 page: the organisation-wide pages of otherwise reachable
  areas (`transport-rules`, `retention`) are hidden for scoped admins
  (`UNSCOPED_ONLY_PATHS`); server-wide areas are absent from `areas` anyway.
- Protection page: a scoped admin sees only the sender lists, and the entry
  form offers no "Global" scope (`creatableScopes` in `lib/senderLists.ts`); the
  audit-log statistics are not loaded.
- Domain pickers (mailbox / shared-mailbox dialogs) list `/admin/domains`,
  which the API already limits to the scope.
- Permissions page ("Berechtigungen"): lists only accounts with an admin role, with
  role, area and a hint for a missing second factor. ORGANIZATION_MANAGEMENT (shown
  as "Vollzugriff" / "Full access") adds, changes and removes admins in one dialog.

## Route decisions

Legend: **filter** = list limited to the scope · **404** = object outside the
scope answers like an unknown id · **OUT_OF_SCOPE** = 403 for a target domain
outside the scope · **org** = organisation-wide admins only (403
`SCOPE_ORG_ONLY`, or `FORBIDDEN_ROLE` through the area) · **role** = the role
matrix already limits the route to ORGANIZATION_MANAGEMENT (never scoped) ·
**unchanged** = not bound to a domain, same for scoped admins.

### recipients

| Route | Decision |
|---|---|
| `GET /mailboxes` | filter (domainId) |
| `GET /mailboxes/quota-defaults` | unchanged (server default percentages, read only) |
| `PUT /mailboxes/quota-defaults`, `POST /mailboxes/recalculate-all-quotas`, `POST /mailboxes/bulk-provision` | org |
| `POST /mailboxes` | OUT_OF_SCOPE unless `domainId` is in the scope (the address must match the domain — existing rule); role ≠ USER → `FORBIDDEN_ROLE` |
| `GET/PUT/DELETE /mailboxes/:id`, `POST /:id/recoverable/purge`, `/:id/recalculate-quota`, `/:id/revoke-sessions`, `/:id/provision`, `GET/PUT /:id/mail-flow`, `GET/POST /:id/delegates`, `DELETE /:id/delegates/:granteeId` | 404 (`router.param('id')`); delegate grantee outside → 404 `Grantee not found`; listed grantees of other domains redacted; admin accounts → `FORBIDDEN_ROLE` |
| `GET /mailboxes/:id/folder-permissions`, `GET/PUT /:id/folders/:folderId/permissions` and the same under `/shared-mailboxes/:id` (w3) | 404 (`router.param('id')`); a new grantee outside the scope answers exactly like an unknown user (400 `UNKNOWN_GRANTEE`, also with role "none"), existing entries stay editable by id; no rights to oneself or to Default below ORGANIZATION_MANAGEMENT (403 `FORBIDDEN_GRANTEE`); admin accounts → `FORBIDDEN`; grantees of other domains redacted |
| `GET /shared-mailboxes` | filter |
| `POST /shared-mailboxes` | OUT_OF_SCOPE (domainId) |
| `GET/PUT/DELETE /shared-mailboxes/:id`, `/:id/provision`, `/:id/mail-flow`, `/:id/permissions…` | 404; permission grantee outside → 404 `User not found`; listed grantees of other domains redacted |
| `GET /aliases` | filter (alias domain and target domain) |
| `GET/POST /mailboxes/:id/aliases`, `GET/POST /shared-mailboxes/:id/aliases` | 404 for the owner; alias address in another domain → OUT_OF_SCOPE; list filtered |
| `PATCH/DELETE /aliases/:aliasId` | 404 unless alias domain and target are in the scope |
| `GET /mobile/devices` | filter (device user's domain) |
| `GET /mobile/devices/:id`, `PATCH /:id/status`, `POST /:id/wipe`, `DELETE /:id` | 404; writes on a device of an admin account → `FORBIDDEN_ROLE` |
| `GET/PUT /protocol-access/users/:id`, `GET/PUT /webmail-policies/users/:id` | 404 |
| `GET /mailboxes/:id/passkeys` (10.6, docs/passkeys.md) | 404 (`router.param('id')` of the passkey router); recipients read (HELP_DESK, VIEW_ONLY_ORG included) |
| `DELETE /mailboxes/:id/passkeys`, `DELETE /:id/passkeys/:pid`, `PUT /:id/passkey-policy` (10.6) | 404; recipients write; admin accounts → `FORBIDDEN_ROLE` unless ORGANIZATION_MANAGEMENT; the acting session must be MFA-verified (`403 MFA_NOT_VERIFIED`, also without `requireMfaForAdmins`); always audited (`passkey.admin_*`, `mailbox.passkeys.remove-all`, `mailbox.passkey-policy.update`); remove-all ends every session of the user |
| `POST /:id/mfa-reset`, `POST /:id/passkey-recovery` (10.6 review: account recovery) | 404 out of scope; **ORGANIZATION_MANAGEMENT only** (`403 FORBIDDEN_ROLE` for every other role, also for plain user accounts); the acting session MFA-verified (`403 MFA_NOT_VERIFIED`); **never the caller's own account** (`403 OWN_ACCOUNT`); security notice to the user's mailbox AND its confirmed recovery address; the reset ends every session of the user; always audited (`mailbox.mfa.reset`, `passkey.admin_*`) |
| `GET /smime/mailboxes/:id`, `/smime/shared-mailboxes/:id` (12.8, docs/plans/smime-security.md) | 404; recipients read; aliases in other domains redacted |
| `POST /smime/mailboxes/:id/issue`, `/import` and the same under `/smime/shared-mailboxes/:id` (12.8) | 404; recipients write; admin accounts → `FORBIDDEN_ROLE` unless ORGANIZATION_MANAGEMENT; `/import` needs an MFA-verified session (`403 MFA_NOT_VERIFIED`, also without `requireMfaForAdmins`); always audited (`smime.*`) |
| `POST /smime/keys/:keyId/revoke` (12.8) | the mailbox of the certificate decides: 404 outside the scope, for an unknown id and for the certificate of a deleted mailbox; recipients write; admin accounts → `FORBIDDEN_ROLE` |
| `POST /smime/keys/:keyId/export`, `DELETE /smime/keys/:keyId/key` (12.8) | **ORGANIZATION_MANAGEMENT only**, MFA-verified session; 404 for an unknown id or a deleted mailbox; an export is audited before the file is sent, a refused one too, and the mailbox gets a notice |
| `POST /smime/issue-all` (12.8) | recipients write; a scoped admin only with a `domainId` of its scope, else OUT_OF_SCOPE |
| `/ems/mailboxes…`, `/ems/mailbox-statistics` | org (cmdlet bridge addresses objects organisation-wide) |
| `GET/PUT /self-registration/settings`, `GET/POST /self-registration/invites`, `DELETE /self-registration/invites/:inviteId` (10.6, docs/self-registration.md) | org (`requireUnscoped`: the switch, the allowed domains and the invite codes are server-wide); writes need recipients write |
| `GET /self-registration/pending` (10.6) | filter (domain of the registered account); recipients read (HELP_DESK, VIEW_ONLY_ORG see the list) |
| `POST /self-registration/pending/:id/approve`, `/reject` (10.6) | 404 (`router.param('id')`, user id); recipients write; only an inactive-pending USER account is a registration (admin accounts → 404) |

### domains

| Route | Decision |
|---|---|
| `GET /domains` | filter (count and list) |
| `GET /domains/:id`, `/:id/dkim-record`, `/:id/dns-check` | 404 |
| `POST /domains`, `PUT/DELETE /domains/:id`, `PATCH /:id/toggle`, `POST /:id/make-primary`, `/:id/regenerate-dkim` | role (write = ORGANIZATION_MANAGEMENT); `DELETE` → 409 `DOMAIN_SCOPES_ADMINS` while an admin is scoped to the domain (leftover rows of USER / ORGANIZATION_MANAGEMENT accounts are deleted) |
| `GET /protocol-access/domains/:id`, `GET /webmail-policies/domains/:id` | domains readers: read inside the scope, 404 outside; `PUT` needs servers write (org) |
| `/ems/accepted-domains` | org |

### hygiene

| Route | Decision |
|---|---|
| `GET /security/sender-lists`, `GET /export.csv` | filter: DOMAIN entries of the scope's domains, USER entries of their mailboxes (GLOBAL not listed) |
| `POST /security/sender-lists` | GLOBAL or a target outside → OUT_OF_SCOPE |
| `POST /security/sender-lists/import` | rows outside the scope are row errors (nothing written) |
| `PATCH/DELETE /security/sender-lists/:id` | 404 |
| `GET /quarantine`, `GET /quarantine/stats` | filter by the first recipient (`toAddr`); other recipients / senders of other domains redacted |
| `GET /quarantine/:id` | 404; other recipients of other domains redacted |
| `POST /quarantine/:id/release`, `DELETE /quarantine/:id` | 404 outside; OUT_OF_SCOPE unless EVERY envelope recipient is in the scope (a release delivers to all) |
| `DELETE /quarantine` (bulk) | org |
| `/security/settings`, `/security/status`, `/security/rspamd/*`, `/security/dnsbl*`, `/security/dns-check`, `/security/clamav*`, `/security/capabilities`, `/security/spoofing`, `/security/attacks*`, `/transport-rules*`, `/ems/transport-rules*` | org. 10.12: `PUT /security/settings` (hygiene area) also writes `SmtpSettings.greylistWhitelist` — the same column the servers-area `PUT /smtp-config/settings` writes; both validate it alike (IP, CIDR, domain or sender address, at most 1000 entries of 253 characters) |
| `/security/protection/*` (10.5 attack protection: `GET /locks`, `POST /locks/release`, `GET/POST /rules`, `DELETE /rules/:id`, `GET/PUT /settings`) | org (`requireUnscoped`) — client IPs, locks of every domain's accounts and the server-wide block list are not partitionable by domain; reads VIEW_ONLY_ORG, writes HYGIENE_MANAGEMENT; every write audited (`security.lock.release`, `security.ip-rule.create/delete`, `security.protection.settings.update`, always logged); BCP page `/attack-protection` is in `UNSCOPED_ONLY_PATHS` |

### compliance

| Route | Decision |
|---|---|
| `GET /audit-log`, `/export.csv`, `/export.json`, `/export.pdf`, `/export.jsonl` (10.13) | filter: entries whose `targetId` is an object of the scope (user, its mailbox, shared mailbox and its mailbox, alias, domain), whose `targetName` names an address of the scope's domains, or whose actor is the admin itself; addresses of other domains redacted (see "Addresses of other domains") |
| `GET /audit-log/filters` (12.3) | the actions and actors that occur in the entries of the scope; actor e-mails of other domains redacted |
| `GET /audit-log/stats`, `GET /audit-log/anomalies` | org |
| `POST /audit-log/verify-export` | unchanged (checks a file, returns no data) |
| `GET /message-trace`, `GET /message-trace/export` (mail-flow log) | filter: sender or a recipient in the scope's domains (always the filtered scan, `TRACE_SCAN_LIMIT`); addresses of other domains redacted |
| `GET /message-trace/:id` (10.2 detail) | by id: an entry whose sender and recipients are all outside the scope answers 404 like an unknown id; related entries are filtered the same way; the stored original for the delivery path is only read from a mailbox (user / Shared Mailbox) of the scope's domains; addresses of other domains redacted |
| `/compliance/retention*` | org |
| `POST /compliance/retention/:id/preview` (10.13: dry run of one policy) | org (part of `/compliance/retention*`; area compliance write) |

### dashboard

| Route | Decision |
|---|---|
| `GET /dashboard/version` | unchanged |
| `GET /dashboard` | user, domain, shared-mailbox and storage figures filtered; audit, sign-in, error and attack widgets off; anonymous server counters (message volume, queue, sessions, host metrics) unchanged |

### event stream

| Route | Decision |
|---|---|
| `GET /api/v1/events` | the organisation-wide admin feed (`security:attack`) only for admins confirmed organisation-wide (the stream joins it after the lookup of the current database role and scope — not the token role; a scoped admin or a failed lookup never gets it) |

### organisation, identity, servers (server-wide)

Every route of `/settings` (except the public `GET /settings/public`),
`/organisation` (incl. role assignments and scopes), `/branding`, `/ldap`,
`/sso`, `/servers`, `/services`, `/certificates`, `/queues`, `/logs`,
`/backups` (incl. per-mailbox backups), `/connectors`, `/smtp-config`,
`/storage`, `GET/PUT /protocol-access`, `/protocol-access/overview`,
`GET/PUT /webmail-policies`, `GET /webmail-policies/exceptions` (mailboxes only for recipients readers), `PUT /mcp/settings`, `/setup-state` (10.4.2: the dashboard card
"Zertifikat einrichten"; area servers — read for the state, which read-only roles always get
without the card, write for "Später"), `GET /smime`, `PUT /smime/settings` (12.8: mail CA, area servers): **org**.

12.8: `POST /smime/ca`, `POST /smime/ca/renew` and `DELETE /smime/ca` (the mail CA itself) need
ORGANIZATION_MANAGEMENT and an MFA-verified session (`403 MFA_NOT_VERIFIED`, also without `requireMfaForAdmins`).

10.13: `POST /backups/mailbox/:userId` takes an optional `caseReference` (≤ 100 characters) and `GET /backups/download/:jobId` writes its own
audit row `backup.job.download` (job owner, case reference, archive SHA-256).

Tab "Schutz" of the backup settings: no new route. `GET /backups/encryption` (added fields `cipher`, `stored`) stays
part of `/backups` → **org**, area servers (read: ORGANIZATION_MANAGEMENT, SERVER_MANAGEMENT,
VIEW_ONLY_ORG; not COMPLIANCE_MANAGEMENT, not scoped admins). `stored` counts the backup jobs of all mailboxes: less than
`GET /backups/jobs` shows the same roles, so no scope filter. Reads write no audit row.

Backup lifecycle routes, all part of `/backups` → **org**, area servers (checked in the
api-gateway and again in the backup-service). A domain-scoped admin gets 403 on them, like on the
rest of `/backups`:

| Route | Decision |
|---|---|
| `GET /backups/runs`, `GET /backups/overview` | read on servers, plus COMPLIANCE_MANAGEMENT (picks backups for case work) |
| `PUT/DELETE /backups/jobs/:id/pin` | write on servers, plus COMPLIANCE_MANAGEMENT; audit `backup.pin` / `backup.unpin` |
| `POST /backups/schedules/:id/retention-preview` | read on servers (VIEW_ONLY_ORG too): a dry run, POST only because of its body |
| `PUT /backups/schedules/:id` (keep rules) | unchanged: write on servers |
| `GET /backups/settings/retention` | read on servers |
| `PUT /backups/settings/retention` | ORGANIZATION_MANAGEMENT only (enforced by the backup-service); audit `backup.retention.update` |
| `DELETE /backups/settings/storage/moved` | ORGANIZATION_MANAGEMENT only (enforced by the backup-service): takes back the note that the backups were put on another storage, so older backups expire and are checked as usual again; audit `backup.store.moved.reset` (always written) |
| `DELETE /backups/jobs/:id?discard=1` | ORGANIZATION_MANAGEMENT only (enforced by the backup-service): removes the entries of a backup whose archives lie on a storage the server no longer uses, never a file; refused (409) while any archive of it is on the current storage; audit `backup.job.discard` (always written) |
| `GET /backups/restore-points` | mailbox data: ORGANIZATION_MANAGEMENT and COMPLIANCE_MANAGEMENT only |
| `GET /backups/archives/browse/folders`, `GET /backups/archives/browse/messages` | mailbox data (senders and subjects; with `kind` the titles of notes and tasks, or the names, e-mail addresses, companies and phone numbers of contacts), same two roles although it is a GET; audit `backup.archive.browse`, one row per admin, archive, kind and hour |
| `POST /backups/restore-items` | mailbox data (messages, or with `kind` contacts, notes, tasks), same two roles; audit `backup.restore.items` |
| `POST /backups/archives/download-items` | mailbox data, same two roles; audit `backup.download.items` |
| `GET /backups/store` | **org**, read on servers: figures of the deduplicated store, no mailbox content |
| `POST /backups/store/check` | **org**, write on servers; audit `backup.store.check` |
| `POST /backups/store/gc` | **org**. Dry run: read on servers (VIEW_ONLY_ORG too). Real pass (`?confirm=<runId>`): ORGANIZATION_MANAGEMENT only. Audit `backup.store.gc` for both, not affected by the audit switch |
| `GET /backups/store/import` | **org**, read on servers: progress and the list of archives that stay, with mailbox addresses |
| `POST /backups/store/import` | **org**. Dry run (`?dryRun=1`): read on servers (VIEW_ONLY_ORG too). Real run: ORGANIZATION_MANAGEMENT only, it deletes ZIP files. Audit `backup.import.start` and one `backup.import.archive` per archive, not affected by the audit switch |
| `DELETE /backups/store/import` | **org**, ORGANIZATION_MANAGEMENT only; audit `backup.import.stop` |
| `GET /backups/settings/storage` | read on servers |
| `PUT /backups/settings/storage` | ORGANIZATION_MANAGEMENT only (enforced by the backup-service); audit `backup.budget.update` |
| `GET /backups/settings/copy-target` | read on servers; the secret is never returned |
| `POST /backups/settings/copy-target/check` | **org**, as the two below: checks the storage that is set up (write, read back, delete), at most once in ten seconds; audited as `backup.copy-target.check` with the result of the check (success false and the code when it failed or was refused) |
| `POST /backups/settings/store-move/leave` | **org**: write on servers at the gateway and ORGANIZATION_MANAGEMENT only in the backup-service. Gives up an external storage with all backups on it that no longer answers: the storage of the configuration is used again, nothing is deleted, the backups there stay listed as lying elsewhere. Only `confirm: true` goes on from the request. Refused while the storage answers. Audited as `backup.store-move.leave`, always, with success false and the code when refused |
| `POST /backups/settings/store-move`, `DELETE /backups/settings/store-move`, `POST /backups/settings/store-move/cleanup` | **org**: write on servers at the gateway and ORGANIZATION_MANAGEMENT only in the backup-service. Copies all backups to the external storage (or back) and switches over, stops that before the switch, and clears the storage the backups left once the one in use holds every known backup (only with `confirm: true`). The body carries only `to` (`target` or `default`) or `confirm`: no address, path or key comes from the request. Audited as `backup.store-move.start` / `.cancel` / `.cleanup`, always, with success false and the code of the backup-service when it refused |
| `PUT /backups/settings/copy-target`, `DELETE /backups/settings/copy-target` | **org**, write on servers at the gateway and ORGANIZATION_MANAGEMENT only in the backup-service (the server connects to the address that is entered; not COMPLIANCE_MANAGEMENT). Only the known fields are forwarded. Audit `backup.copy-target.update` (fields without the secret, `secretChanged`) and `backup.copy-target.remove` |
| `POST /backups/settings/storage/detect` | **org**, write on servers (not VIEW_ONLY_ORG, not COMPLIANCE_MANAGEMENT): asks the storage again how much room it has. No body or query is forwarded; path and address come from the configuration of the backup-service. Audit `backup.storage.detect` |

10.12: `PUT /smtp-config/settings` (area servers) also writes `ServerSettings.maxMessageSizeMb`
together with `SmtpSettings.maxMessageSizeMb` — one shared maximum message size for SMTP, IMAP
APPEND and REST / JMAP / EAS / MAPI submission — and `SmtpSettings.greylistWhitelist`, which the
hygiene-area `PUT /security/settings` writes too (same validation in both routes).

10.12: `POST /logs/:id/acknowledge` and `POST /logs/acknowledge` (`{ ids }` max. 100 or
`{ all: true, before }`; the dashboard widget "Letzte Fehler" and the log viewer): part of
`/logs` → **org**, area servers write (SERVER_MANAGEMENT, ORGANIZATION_MANAGEMENT; read-only
roles get 403). Only ERROR/WARN entries the caller may read are acknowledged: MAIL_FLOW entries
need compliance access like in `GET /logs`; an id outside that answers 404 like an unknown id,
bulk requests skip it. Idempotent (the first acknowledger stays); audited as `logs.acknowledge`
with the count.

10.6: `GET/PUT /authentication/passkeys` and `GET/PUT /authentication/passkeys/domains/:id`
(passkey switch, sign-in without a password, related origins, domain level; docs/passkeys.md):
area organisation + `requireUnscoped` → **org** (write ORGANIZATION_MANAGEMENT; read
SERVER_MANAGEMENT, VIEW_ONLY_ORG); every change is audited as `settings.passkey-policy.update`
(always logged). The per-user level is the mailbox route `PUT /mailboxes/:id/passkey-policy`
(recipients, above).

10.5: the MFA policy is part of `PUT /settings/security` (`requireMfaForAdmins`,
`requireMfaForAllUsers`, `mfaEnforcementGraceDays`, `mfaEnforcementBlocksPrimaryPassword`):
organisation write, i.e. ORGANIZATION_MANAGEMENT only (SERVER_MANAGEMENT / VIEW_ONLY_ORG read
it); every change is audited as `settings.mfa-policy.update` with a from/to diff
(docs/user-settings.md, "MFA enforcement"). 10.6: `GET/PUT /settings/mfa-policy` (the
Authentifizierung page, docs/mfa-policy.md) — same area and audit action; the legacy fields of
`PUT /settings/security` keep working and write the new columns too.

10.13: the log retention fields (`systemLogRetentionDays`, `mailFlowRetentionDays`,
`dnsblHitRetentionDays`, `auditLogRetentionDays`) are part of `PUT /settings/security` — no new
route, same organisation write decision; every change is audited as
`settings.log-retention.update` with a from/to diff (always logged, docs/audit-log.md).

### MFA exceptions and remembered devices (10.6, docs/mfa-policy.md)

| Route | Decision |
|---|---|
| `GET /user-mfa`, `GET /user-mfa/:id` | recipients read (HELP_DESK, VIEW_ONLY_ORG, RECIPIENT_MANAGEMENT) → **scoped**: the list holds only accounts of the admin's domains; other ids `404` (`scopeParam('user')`) |
| `PUT /user-mfa/:id` (per-user exception) | recipients write → **scoped**; 10.6 review: never the caller's own account (`403 MFA_POLICY_OWN_ACCOUNT`), the acting session MFA-verified (`403 MFA_NOT_VERIFIED`), an admin account only by ORGANIZATION_MANAGEMENT (`canManageAccount` → `403 FORBIDDEN_ROLE`, also when strengthening); the grace start of an admin account is never cleared (no restart / extension of a grace period); audit `mfa.policy.override` (always logged) |
| `DELETE /user-mfa/:id/trusted-devices` | recipients write → **scoped**; admin accounts ORGANIZATION_MANAGEMENT only (`canManageAccount`); audit `mfa.trusted-devices.revoke` |
| `GET /mfa-status` | every admin role (`requireAdmin`), the caller's own state only → **personal** (no organisation data) |

The admin MFA rule (admin rule of the policy or an admin's own "Pflicht" exception) runs in every
admin guard: an admin without a factor passes during the admin grace period (≤ 14 days, header
`X-CoreMail-Mfa-Grace-Until`), afterwards `403 MFA_REQUIRED`; MCP tokens get no grace.

10.6: `GET/PUT /settings/password-reset` (self-service password reset — switch, methods,
admin exclusion, counts; BCP → Authentifizierung → Passwort-Zurücksetzung, route
`/password-reset`, page area organisation): **org** — organisation read
(SERVER_MANAGEMENT, VIEW_ONLY_ORG) / write (ORGANIZATION_MANAGEMENT only); the counts are
organisation-wide and never shown to a scoped admin. Every change is audited as
`settings.password-reset.update` with a from/to diff (always logged). The user's own recovery
address (`/api/v1/user/recovery-email`) and the public reset routes under `/auth` are outside
`/api/v1/admin` (docs/password-reset.md).

Outside `/api/v1/admin`: the setup wizard's `GET /api/v1/setup/secrets-download` and
`POST /api/v1/setup/finish` (10.4.2, docs/setup-wizard.md) — `requireRoleInSetupWindow()`, i.e.
ORGANIZATION_MANAGEMENT only and never for a scoped admin: **org**. 10.5: this is
`requireRole()` without the admin-MFA rule — fresh installations start with
`requireMfaForAdmins` on and the wizard's session has no second factor yet; both routes only
work inside the setup window. 10.6: the same decision (**org**, `requireRoleInSetupWindow()`,
setup window only) for the wizard's certificate step `GET /api/v1/setup/certificate/status`,
`POST /api/v1/setup/certificate/preflight` and `POST /api/v1/setup/certificate/issue`; the admin
certificate routes keep the admin-MFA rule.

| Route | Decision |
|---|---|
| `GET /servers/restart` (10.4.2: can this gateway restart its container?) | servers read → **org** |
| `POST /servers/restart` (10.4.2: restart the coremail container, docs/deploy.md) | servers write (ORGANIZATION_MANAGEMENT, SERVER_MANAGEMENT) + `requireUnscoped` → **org** (a scoped admin gets `403` — area guard, plus `requireUnscoped` as a second check — even if a scope row were attached to a SERVER_MANAGEMENT account); admin MFA as for every admin route; audit `server.restart` (always written, `ALWAYS_AUDIT`) before the shutdown; one per 2 minutes server-wide |

### admin MCP interface (10.3, docs/mcp.md)

| Route | Decision |
|---|---|
| `GET /mcp/settings` | every admin role, scoped too (switch state, endpoint URL, limits); the IP allowlist and the open-session count only with read access to `servers` (never for a scoped admin) |
| `PUT /mcp/settings` (switch, IP allowlist) | servers write → **org** |
| `GET /mcp/tokens` | own tokens only, scoped too; `?all=true` → ORGANIZATION_MANAGEMENT (`FORBIDDEN_ROLE` otherwise) |
| `POST /mcp/tokens`, `DELETE /mcp/tokens/:id` | every admin role incl. VIEW_ONLY_ORG (own personal credential — `PERSONAL_ADMIN_WRITES` in `routes/admin/index.ts`); creating needs re-authentication (`currentPassword`, `mfaCode` or a passkey assertion, `403 REAUTH_REQUIRED` / `REAUTH_FAILED`, `429 REAUTH_LOCKED`); `mode: write` only for a role with a write area or a narrow write action (VIEW_ONLY_ORG: read tokens); another admin's token answers 404 unless the caller is ORGANIZATION_MANAGEMENT |
| `/mcp` (the MCP endpoint itself, not under `/api/v1/admin`) | every tool call runs the admin routes above **as the token's admin**: current role, management scope, redaction and the decisions of this table apply unchanged; read tokens list and call read tools only; `tools/list` hides tools the role can never use |

## Tests

- `api-gateway/src/lib/admin-scope.test.ts` — scope rules, `where` builders,
  scope-aware areas/actions, `scopeAssignmentError`, fail-closed `scopeOf`.
- `api-gateway/src/routes/admin/admin-scope.test.ts` — every router family
  (mailboxes, domains, shared, aliases, mobile, sender lists,
  quarantine, audit, message trace, protocol access / webmail policies,
  server-wide routes), 404 = unknown id, OUT_OF_SCOPE creates, scope
  assignment (audit, session revocation, cache) and escalation.
- `admin-panel/src/lib/permissions.test.ts` — scope parsing, hidden pages.
- `api-gateway/src/routes/admin/scope-redaction.test.ts` (w3) — redaction of
  other domains' addresses in every detail view and export, no search oracle;
  `lib/admin-scope.test.ts` covers `addressRedactor`.
- `cli/src/commands/role.test.ts`; e2e step `scopes` (docs/e2e.md).
- `api-gateway/src/routes/admin/passkeys.test.ts` (10.6) — passkey policy (organisation,
  unscoped), mailbox passkey routes (recipients read / write, MFA-verified acting admin, admin
  accounts only by ORGANIZATION_MANAGEMENT); `permissions.test.ts` probes their areas.
- `api-gateway/src/routes/admin/smime.test.ts` (12.8) — mail CA and mailbox certificates: role, scope,
  MFA, unknown and foreign ids, admin accounts, audit.

## Addresses of other domains (redaction)

A scoped admin never reads an address of another **hosted** domain (a row of
the Domain table outside its scope — another tenant of the server) in a detail
view of an in-scope object. One helper does it everywhere:
`addressRedactor()` in `lib/admin-scope.ts`, loaded per request by
`redactorOf(req)` in `middleware/admin-scope.ts` (organisation-wide admins:
`NO_REDACTION`, no query; a failed domain lookup answers 500, never an
unredacted view).

- Such an address — bare or with its display name — reads `(andere Domain)`;
  a run of several in a list becomes one label with their count,
  `(andere Domain, 3 Adressen)`. A person row (`{ email, displayName }`) gets the
  label in both fields; ids stay (a grant of another domain's user can still be
  revoked).
- Addresses of external domains stay visible (quarantine senders, mail-flow
  partners, forwarding targets — the correspondents of the scope's mailboxes),
  and so does the viewer's own address.
- Text filters of a scoped admin run on the redacted data, so a search for a
  hidden address finds nothing (no search oracle).
- Domains are compared in their canonical form (lower-case A-label, storage
  `idn.ts` `canonicalDomain`): a Unicode, punycode, upper-case or decomposed
  spelling of a hidden domain, and the IDNA full stops (U+3002, U+FF0E, U+FF61),
  are hidden as well; the quarantine search excludes both spellings of a hidden
  sender domain (and a trailing root dot).

| View | Redacted |
|---|---|
| `GET /mailboxes/:id/delegates` | grantees |
| `GET /shared-mailboxes`, `GET/PUT /shared-mailboxes/:id`, `GET /:id/permissions` | permission grantees |
| `GET …/folder-permissions`, `GET/PUT …/folders/:folderId/permissions` (mailboxes, shared mailboxes) | folder-permission grantees (own and inherited entries) |
| `GET /quarantine`, `GET /quarantine/:id` | other recipients (`details`), the sender, preview headers; `search` never matches a hidden sender |
| `GET /message-trace`, `GET /message-trace/export` | metadata (sender, recipients, …) and message text; the sender / recipient / subject filters match the redacted row |
| `GET /message-trace/:id` | the whole answer: metadata, message text, every processing stage detail, related entries, Received hops (`for`, …) and the Authentication-Results summary |
| `GET /audit-log`, `/export.csv`, `/export.json`, `/export.pdf`, `/export.jsonl` (10.13) | actor e-mail, target name, error text and every string, list element and key of `changes`; `actorEmail` / `searchText` filters run on the redacted entries over the newest 5000 entries of the scope (`truncated: true` in the list when the scan was capped) |

**Audit log scope filter**: an entry belongs to the scope when its `targetId` is
an object of the scope, when its actor is the admin itself, or when its
`targetName` contains an address of the scope's domains anywhere — one address,
a `", "` list (`…@a.example,`) or the angle form (`…@a.example>`), matched on the
domain boundary (`x@a.example.other` is not `a.example`). Every other address of
such an entry is redacted (above), so a list ending in an in-scope address no
longer shows the addresses before it. `GET /audit-log/stats` and `/anomalies`
remain organisation-wide only.

## Known limits

- Admin mail-flow forwarding (`PUT /mailboxes/:id/mail-flow` `forwardTo`) of an
  in-scope USER mailbox accepts any address, the admin's own included — like the
  password reset a recipient admin already holds, it is part of the role.
- The mail-flow settings of an in-scope mailbox (`GET …/mail-flow`: accept /
  reject lists, forwarding target) are shown as stored, not redacted — they are
  configuration the scoped admin may set itself, they say where the scope's mail
  goes, and the BCP saves the whole form (`PUT`), so a redacted value would come
  back as an invalid entry (review decision).
- Display names are redacted where they stand next to a hidden address (person
  rows, `Name <a@b>`, iCalendar `CN`); a display name stored in a separate
  field of an audit entry's `changes` is not linked to its address and stays.
- The quarantine search compares the stored sender in the database: a hidden
  sender domain written in decomposed Unicode (NFD) is not excluded there (the
  listed row still shows it redacted).
- Redaction works on address syntax: an identifier that looks like an address of
  a hosted domain (a Message-ID such as `<id@b.example>`) reads
  `(andere Domain)` as well.

- `GET /api/v1/user/me` → `adminAreas` (fallback for pre-8.x BCPs) is not
  scope-aware; the BCP uses `/admin/me/permissions`, the API enforces anyway.
- Per-mailbox backups (`backupMailboxData`) stay organisation-wide: the backup
  service lists jobs and archives without a mailbox owner filter.
