# MAPI over HTTP

Since 9.4 CoreMail serves MAPI over HTTP, the protocol Windows desktop mail programs use for a
MAPI server account. It is implemented from the public Open Specifications
(MS-OXCMAPIHTTP, MS-OXCRPC, MS-OXCROPS, MS-OXCDATA, MS-OXCSTOR, MS-OXCFOLD, MS-OXCTABL, MS-OXCMSG,
MS-OXCPRPT, MS-OXCNOTIF, MS-OXNSPI, MS-OXOABK, MS-OXDSCLI, MS-OXPROPS) in the service
`packages/mapi-server` (port 3007, loopback only). The api-gateway forwards `/mapi/*` to it.

**Status:** the mailbox endpoint (`/mapi/emsmdb`: connect, log on, folders, tables, reading,
composing, sending, notifications), the address book endpoint (`/mapi/nspi`) and the Autodiscover
announcement (`mapiHttp` block) work, so a desktop client with MAPI over HTTP can create a MAPI
account against CoreMail. Since 9.5 the mailbox endpoint also speaks incremental change
synchronization (ICS, MS-OXCFXICS), the protocol of the client's cached mode (the OST file), see
[Cached mode](#cached-mode-ics) and [Limits](#limits).

## Set up a desktop client

Prerequisites:

1. **MAPI switched on** for the account (server, domain or mailbox level, see below).
2. **HTTPS with a trusted certificate** on the public host name: the integrated HTTPS proxy serves a
   Let's Encrypt (production) or uploaded certificate (BCP → SSL/TLS, *aktiv für HTTPS*), or an
   external reverse proxy terminates TLS with a trusted certificate — then set
   `MAPI_HTTPS_TRUSTED=true` (the server cannot see that certificate). Self-signed and Let's Encrypt
   staging certificates are not enough: Autodiscover then announces no MAPI.
3. **Autodiscover reachable** (DNS `autodiscover.<domain>` or the SRV record, see
   [autodiscover.md](autodiscover.md)).

Then in the mail program (in Outlook: *File → Add account*), enter the address, *Connect*. The client asks Autodiscover
(with `X-MapiHttpCapability`), gets the `mapiHttp` block (mailbox and address book URLs, the
account's LegacyDN) and creates a MAPI over HTTP account. It asks for the password once
(Windows security dialog, Basic authentication — tick *Remember my credentials*). Accounts with MFA
enter an **app password** (Webmail → Einstellungen → Sicherheit), as on every mail protocol.

The client turns cached mode on for new accounts and builds its OST through ICS
(see [Cached mode](#cached-mode-ics)); online mode (*Account settings → Change*, cached mode off)
works as well.

With MAPI off for the account (or no trusted HTTPS), Autodiscover announces IMAP + SMTP as before
and the client creates an IMAP account.

## Enable it

MAPI is off by default. It is the protocol switch `mapi` (see [protocol-access.md](protocol-access.md)):

```bash
coremail protocol set --scope user alice@example.com --mapi on    # one mailbox
coremail protocol set --scope domain example.com --mapi on         # a domain
coremail protocol set --mapi on                                    # the whole server
```

or in the BCP (*Protokolle & Clients*, *Domain bearbeiten*, mailbox dialog). With the switch
off the endpoint answers 403 (no password prompt) after a correct password; turning it off ends the
running MAPI sessions of the affected accounts at once.

Clients reach `https://<host>/mapi/emsmdb/` (mailbox) and `https://<host>/mapi/nspi/` (address book);
Autodiscover announces exactly these URLs (host: the https webmail URL of BCP → Server, else the
public host name).

## Authentication

**Basic over TLS** — the only scheme. Every request carries `Authorization: Basic`, checked by the
shared mail-protocol check (MFA accounts: app passwords, shared lockout, LDAP verifier, the `mapi`
switch after the password). A request over a connection the gateway verified as plain HTTP is refused
(403); `MAPI_ALLOW_PLAIN_HTTP=true` only for test setups. The challenge is
`WWW-Authenticate: Basic realm="CoreMail"` — no `NTLM` or `Negotiate` is offered, and a request that
sends one of them gets the Basic challenge again; the client then uses Basic (it asks for the password
once and can store it). Autodiscover uses the same rule (`Basic realm="CoreMail Autodiscover"`).

Why no NTLM / Negotiate:

- **NTLM** (MS-NLMP) needs the NT hash (MD4 of the UTF-16 password) on the server. CoreMail stores
  passwords only as `bcrypt(sha256(password + pepper))` and never keeps a reversible or
  password-equivalent secret — an NT hash is password-equivalent (pass-the-hash), so storing one would
  weaken every account, and it would not exist for existing passwords and app passwords anyway.
- **Negotiate / Kerberos** (MS-SPNG) needs an Active Directory realm, a service principal and a keytab
  for the MAPI host. That belongs to a directory-integrated deployment (LDAP/AD connector) and is not
  part of 9.4; Negotiate is not announced.

Consequence: the client shows a password prompt (Windows security dialog) instead of signing in with the
Windows account. Passwords only travel inside TLS.

Successful checks are cached for up to 60 s per credential and dropped at once when the account's
credentials, MFA, app passwords, role or active state change (auth invalidation bus). A cached
check is also dropped when the account got a "revoke all" mark after it (the Redis mark of a
deactivation, deletion or password reset, shared by every instance), so a deactivated account
loses MAPI access at once even on an instance that missed the invalidation message.

Refusals before a session exists:

| Situation | HTTP | X-ResponseCode | Notes |
|-----------|------|----------------|-------|
| No / wrong credentials, NTLM / Negotiate header | 401 + `WWW-Authenticate: Basic` | 8 Anonymous Not Allowed | the only answer that makes the client ask for the password |
| MAPI switched off, plain HTTP | 403 | 11 No Privilege | |
| Per-account request limit (`MAPI_RATE_LIMIT`), account locked by the shared mail-login lockout, temporary failure | 503 + `Retry-After` | 1 Unknown Failure | MS-OXCMAPIHTTP has no throttling code (2.2.3.3.3) and reserves non-200 statuses for authentication and exceptional conditions (2.2.2.2): throttling is a 5xx with `Retry-After`, never 401 (no password prompt) and never a misused X-ResponseCode |

## Autodiscover

Autodiscover v1 (mail account schema) adds the block below when **all** hold: the client sends
`X-MapiHttpCapability` ≥ 1 (MS-OXDSCLI 3.2.5.1; version 1 is served), the account's `mapi` switch is
on, a public host name is configured and HTTPS has a trusted certificate (see prerequisites). The
IMAP / POP3 / SMTP blocks stay as before; `EXCH` / `EXPR` blocks are never sent.

```xml
<Protocol Type="mapiHttp" Version="1">
  <MailStore>
    <InternalUrl>https://mail.example.com/mapi/emsmdb/</InternalUrl>
    <ExternalUrl>https://mail.example.com/mapi/emsmdb/</ExternalUrl>
  </MailStore>
  <AddressBook>
    <InternalUrl>https://mail.example.com/mapi/nspi/</InternalUrl>
    <ExternalUrl>https://mail.example.com/mapi/nspi/</ExternalUrl>
  </AddressBook>
</Protocol>
```

`<User><LegacyDN>` is the DN the MAPI `Connect` names (storage `legacyDnFor`). The version 1 format
has only `MailStore` and `AddressBook` (MS-OXDSCLI 3.2.5.1), so no `ServerExclusiveConnect` element.
Autodiscover v2 answers `Protocol=MapiHttp` with `{ "Protocol": "MapiHttp", "Url": "<mailbox URL>" }`
while `mapi` is on for the mail domain and HTTPS is trusted, else `404 NoSuchProtocol` (anonymous,
domain level only, as every v2 answer). Details: [autodiscover.md](autodiscover.md).

## What works

| Area | Details |
|------|---------|
| Envelope | POST only; `X-RequestType` `Connect`, `Execute`, `Disconnect`, `NotificationWait`, `PING` (mailbox) and the 19 address book request types; `X-RequestId` / `X-ClientInfo` echoed; `X-ResponseCode`, `X-PendingPeriod`, `X-ExpirationInfo`, `X-ServerApplication`; streamed `PROCESSING` / `PENDING` / `DONE` with `X-ElapsedTime` and `X-StartTime` |
| Sessions | Mailbox: cookies `MapiContext` / `MapiSequence` (path `/mapi/`); address book: `NspiContext` / `NspiSequence` (path `/mapi/nspi`, created by `Bind`, ended by `Unbind`). The sequence cookie rotates per request (a replayed or concurrent request gets 15 "Invalid Sequence"); a session is bound to its endpoint and the credentials it was created with (else 10 "Context Not Found"; PING refreshes only the caller's own session); idle timeout 30 min (`MAPI_SESSION_IDLE_MS`); at most 16 sessions per account (both endpoints) across every MAPI server instance — a new session beyond it ends the least recently used one, wherever it lives (Redis index `mapi:user-ctx:<userId>`); a failure after `PROCESSING` still ends with `DONE` and X-ResponseCode 1 (a malformed address book body: 12) |
| Execute | RPC_HEADER_EXT payloads, also XOR-obfuscated and LZ77/DIRECT2-compressed requests; an empty body or ROP buffer only fetches notifications; responses uncompressed; output limited to `MaxRopOut` and 32 KB, `RopBufferTooSmall` when a response does not fit |
| Logon | Own mailbox; shared and delegated mailboxes the account may read (Essdn = their legacy DN), read-only ones refuse writes. Revoking the permission or delegation (or deactivating / deleting the owner) ends that logon in open sessions at once — its folders, tables, messages and synchronization contexts are released and no further notification of that mailbox arrives; a permission reduced to read-only applies to the next write. The revocation event is not the only path (10.12.1): an Execute re-checks the access of a session's shared / delegated logons when the last check is older than 30 s, so a lost event ends the access at the latest 30 s later, and a revocation that arrives while a Logon is still being set up makes it check again (refused with `ecLoginPerm`) |
| Folders | Root, Top of Information Store, Outbox and the other special folders, the CoreMail folders below; open, create (subfolders `Parent.Name`), delete (mail moves to Deleted Items; default folders cannot be deleted), hierarchy tables (with depth). The default folders always carry the names MAPI clients expect — Inbox, Drafts, Sent Items, Deleted Items, Junk Email, Archive — whatever display name the folder row has (it depends on how the mailbox was created: admin API, setup wizard, older versions); they cannot be renamed over MAPI. The special folders Calendar, Contacts, Journal, Notes and Tasks (below Top of Information Store) and the Reminders search folder (below Finder) exist so a desktop client starts; Calendar shows the calendars and takes appointments (see *Calendar*), Contacts shows the contacts (10.16.0, see *Contacts*); Journal, Notes and Tasks hold no items and take no new items (folder associated messages excepted). Their entry IDs are on the root folder and the Inbox (MS-OXOSFLD). Folder pointers the client sets there itself (`PidTagAdditionalRenEntryIds`, `PidTagAdditionalRenEntryIdsEx`, `PidTagFreeBusyEntryIds`) are kept per mailbox (Redis hash `mapi:folder-pointers:<mailboxId>`) and returned on both folders, so the client does not create its helper folders again on every start. The folders for sync issues and, since 12.6.3, for Quick Step and conversation action settings that these pointers name are marked `Folder.clientHidden`: webmail and IMAP do not list them. 10.14.0: the delegate data folder **Freebusy Data** (MS-OXODLGT 2.2.1) is a hidden special folder below Root; `CreateFolder` of that name below Root opens it (`OpenExisting`; without it `ecDuplicateName`), any other new folder there is still `ecAccessDenied`. It takes normal messages — the Delegate Information object `LocalFreebusy` (`IPM.Microsoft.ScheduleData.FreeBusy`, MS-OXODLGT 2.2.2, 3.1.4.2) — kept as property bags like folder associated messages (same caps), listed, opened, saved again, deleted and synchronized in cached mode. It has no folder row, so webmail, IMAP, ActiveSync and JMAP never list it |
| Store and transport | `GetReceiveFolder`, `GetReceiveFolderTable` (every message class → Inbox), `GetStoreState` (0), `GetPerUserLongTermIds` (empty), `GetAddressTypes` (`SMTP`, `EX`), `SetSpooler`, `GetTransportFolder` (Outbox), `OptionsData` (no options); these keep no state. 10.16.3: `TransportSend` sends a message (see *Sending*) |
| Search folders | `SetSearchCriteria` / `GetSearchCriteria`: criteria are kept with the logon, the search reports complete; the folders hold no items yet |
| Tables | `SetColumns`, `SortTable`, `Restrict` (and/or/not, content, property, compare, bitmask, size, exist), `QueryRows` (forward/backward), `SeekRow`, `QueryPosition`, `FindRow` (from the cursor or a predefined bookmark; a custom bookmark starts at the cursor); 10.14.0: a miss (`ecNotFound`) logs at debug level the table and the restriction (property tags, operators; only folder names and message classes as text). 10.14.1: `SetColumns`, `QueryRows`, `FindRow` and `GetPropertiesSpecific` log at debug level the object or table, the requested tags and which of them are missing (tags, IDs and classes only). After `SaveChangesMessage` the open message has the server-assigned IDs, keys, change key, PCL, times and size; messages report `PidTagAccess` / `PidTagAccessLevel`. 10.15.0: contents rows carry `PidTagDepth` 0 and `PidTagMessageStatus`; sort categories, cursor moves and positions are logged at debug level. `GetPermissionsTable` lists the reserved default and anonymous entries without rights (10.15.0); `GetRulesTable` (10.14.0) gives an empty table |
| Messages | Open (recipients, subject; `ReadRecipients` returns the recipients that did not fit into the `OpenMessage` response), properties (specific/all, large values via streams, `GetPropertiesList`), read flag, delete (tombstones, recoverable 30 days), move/copy (also between logons), attachments (table, open, create, save) |
| Calendar | Webmail calendar module of the mailbox's user on (as for ActiveSync), online mode: the default calendar is the Calendar folder (same folder ID as before), every other calendar a subfolder of it (`IPF.Appointment`); calendars of other users, see *Shared calendars*. Events are `IPM.Appointment` messages (MS-OXOCAL, mapped as MS-OXCICAL describes): subject, body, location, start/end (`PidLidAppointmentStartWhole` / `EndWhole`, `PidTagStartDate` / `EndDate`, `PidLidClipStart` / `ClipEnd` for date-range filters), all-day (floating, midnight UTC), busy status, sensitivity, categories (`Keywords`), sequence, `GlobalObjectId` / `CleanGlobalObjectId`, meeting state and own response, organizer and attendees as recipients, reminder for the next instance not yet started, time zone (`TimeZoneStruct`, `TZDefinition*`, key name = the IANA zone; since 10.15.0 the display definitions (`PidLidAppointmentTimeZoneDefinitionStartDisplay` / `EndDisplay`) a client wrote are returned as written until the event is changed elsewhere). A series whose rule fits the MS-OXOCAL patterns (daily, weekly, monthly by day or by weekday, yearly; count / until / no end) has `PidLidAppointmentRecur` with deleted and modified instances; a modified instance is a hidden exception attachment whose embedded message (`RopOpenEmbeddedMessage`, its own message ID) has its own subject, location, busy status and times. Other rules (RDATE, BYSETPOS lists, sub-daily …) show the first instance as a single appointment. The organizer recipient has `recipOrganizer` in `PidTagRecipientFlags`, attendees their response in `PidTagRecipientTrackStatus` |
| Shared calendars (10.12) | **Calendars shared with the user** (webmail sharing, `CalendarShare` READ / WRITE) appear on the own logon as further subfolders of Calendar named `[Geteilt] <name>` — the name CalDAV shows them under; ` (<owner>)` is added when two have the same name — after the user's own calendars, never as the Calendar folder itself. Decision: subfolders of the own store rather than the owner's mailbox opened as a second store, because a share grants one calendar, not a mailbox: the logon sees exactly the shared calendars, never the owner's other calendars or folders, and the owner's mailbox is not opened (no delegation needed). **Delegated mailboxes** (Full Access / Read only) show the delegator's calendars as on the delegator's own logon; **shared mailboxes** have no calendars (calendars belong to users). Who is not the owner sees events as REST and CalDAV show them to grantees (`granteeView`): `PRIVATE` → busy (`Beschäftigt`, times only: no description, location, attendees or alarms), `CONFIDENTIAL` (column or `CLASS` in the object) → not there at all — a change to `CONFIDENTIAL` is a deletion for the grantee, also in cached mode. Writes: a READ share and a read-only delegation are read-only folders (`PidTagAccess` / `PidTagRights` read) and refuse every write with `ecAccessDenied`; a WRITE share and a Full Access delegation write events like the owner's own (same storage writer, re-checked on every write, so a revoked or reduced share counts at once), except a masked event (opened read-only, never changed, deleted or moved). Events never leave their owner (a move between a shared calendar and another owner's calendar → `PartialCompletion`); a shared calendar is never renamed, deleted or given subfolders. Calendars themselves are created, renamed and deleted by their owner only (own logon, as in 10.11): a delegated logon, also with Full Access, gets `ecAccessDenied` for `CreateFolder` below Calendar, renaming and `DeleteFolder` of the delegator's calendars, and keeps the event rights of its grant; the delegator's calendar folders advertise editor rights only (`PidTagRights` without CreateSubFolder / FolderOwner / FolderContact, `PidTagAccess` without Delete / CreateHierarchy), so the client offers no new, renamed or deleted calendar there. Client-assigned IDs of shared calendars and their events are not kept (they belong to the owner's mailbox): the client's ID is replaced by the server's |
| Calendar writes | Own calendars, WRITE shares and Full Access delegations (see *Shared calendars*; read-only calendars and logons, and appointments opened read-only, get `ecAccessDenied`). `CreateMessage` in a calendar folder, `SetProperties` / `DeleteProperties` / `ModifyRecipients`, exception attachments (`CreateAttachment` / `OpenEmbeddedMessage` with Create / `DeleteAttachment`; an embedded message is committed to its attachment by its own `SaveChangesMessage`) and `SaveChangesMessage` write the event through the storage calendar writer (`@coremail/storage` `calendar/event-store.ts`: same derived columns and realtime announcement as webmail and CalDAV). A stored event is **patched, never rebuilt**: only what the client changed since the appointment was served goes into the current calendar object (summary, description — a save without `PidTagBody` leaves it as it is —, location, times and zone from `TZDefinitionStartDisplay` / `TZDefinitionRecur`, all-day, busy status → `X-MICROSOFT-CDO-BUSYSTATUS` / `TRANSP`, sensitivity → `CLASS`, reminder → `VALARM`, categories, attendees by address); everything else (other attendees' parameters, other alarms, `X-` properties, overrides) stays, and a save without changes writes nothing. `PidLidAppointmentRecur` changes become `RRULE` / `EXDATE` / `RECURRENCE-ID` changes (a deleted instance → `EXDATE`, a modified one → override; a new pattern drops the old overrides; a pattern outside the iCalendar mapping → `ecNotSupported`; a time zone under another name with the same rules over the series' range, at most 10 years, is no new pattern). The client's properties the mapping does not compute are kept in a per-event property bag (table `mapi_calendar_props`, at most 64 KB, a larger bag is not kept) and served again — computed values win except the reminder times the client moves itself; the bag belongs to the event version it was saved with and is dropped as soon as another client changes the event. `DeleteMessages` deletes events (a hard delete: nothing is kept); `MoveCopyMessages` moves or copies between calendars of one owner (a copy is a new event with a new UID, without the bag), a move to Deleted Items keeps the appointment there (see *Deleted appointments*), every other target → `ecNotSupported`. Calendar folders (own logon only; delegates → `ecAccessDenied`): `CreateFolder` below Calendar creates a calendar (deeper levels → `ecAccessDenied`), `PidTagDisplayName` / `MoveFolder` within the Calendar folder renames it, `DeleteFolder` deletes it with its events (`DEL_MESSAGES` needed when it has some); 10.17.1: `MoveFolder` into Deleted Items (how a desktop client deletes a folder) deletes it with its events for good, as webmail does — Deleted Items keeps no calendars, so it cannot be restored from there; any other target → `ecAccessDenied`; the default calendar (the Calendar folder itself) cannot be renamed, moved or deleted. Appointments are never sent (`SubmitMessage` → `ecNotSupported`); meeting messages, see *Meetings* |
| Deleted appointments (10.12) | An appointment moved to Deleted Items (online `MoveCopyMessages`, cached mode `RopSynchronizationImportMessageMove`) is stored there as a read message carrying its calendar object (`appointment.ics` part, keyword `$MapiAppointment`), then the event is deleted; when the mailbox is full the move fails with `ecQuotaExceeded` and the event stays. The message is served as the appointment it was (`IPM.Appointment` in tables, `OpenMessage` and downloads, properties computed from the calendar object; the client's property bag is not kept), goes to Recoverable Items when Deleted Items is emptied, and moved (or copied) back into a calendar the logon may write it becomes the event again (the same UID; the message goes unless copied; a UID already in that calendar → `ecCollidingNames`; other mail into a calendar → `ecNotSupported`). The keyword grants nothing: restoring needs write access to the target calendar. The deleted appointment of a shared calendar lands in the Deleted Items of the user who deleted it |
| Meetings (10.11) | Own logon only. **Sending** (`SubmitMessage`, same path, limits and sender-identity check as other mail): `IPM.Schedule.Meeting.Request` → iMIP `METHOD:REQUEST`, `.Canceled` → `METHOD:CANCEL` (`STATUS:CANCELLED`), `.Resp.Pos` / `.Resp.Tent` / `.Resp.Neg` → `METHOD:REPLY` with one `ATTENDEE` (`ACCEPTED` / `TENTATIVE` / `DECLINED`); the calendar object goes inline (`text/calendar; method=…`) and as `invite.ics` (`@coremail/storage` `buildRfc822FromFields` `calendar`). A request / cancellation is the MS-OXCICAL export of the submitted message (`objects/meeting.ts`): UID from `PidLidGlobalObjectId` (the own event's UID exactly when one matches, case-insensitively), `ORGANIZER` = the checked sender, attendees = the recipients, busy status from `PidLidIntendedBusyStatus`, `SEQUENCE` = the higher of the message's and the own event's, no `VALARM`; the organizer is not mailed; a newer `SEQUENCE` is written into the organizer's event (its content is the client's own appointment save — the event is not created here). A response answers from the attendee's event (UID, `ORGANIZER`, `SEQUENCE`) or, without one, from the message; after the submit the event's own `PARTSTAT` is updated (storage writer, the property bag stays). One instance of a series needs `PidLidExceptionReplaceTime` (`RECURRENCE-ID`). Refused (`ecNotSupported`): counter proposals (`PidLidAppointmentCounterProposal`), forward notifications and every other meeting class, no GOID, all-day instances or instances without `PidLidExceptionReplaceTime`, meetings on shared / delegated logons. **Receiving**: a mail with an iMIP part (`METHOD` REQUEST / CANCEL / REPLY) is served (`OpenMessage`, properties, cached-mode download) as `IPM.Schedule.Meeting.Request` / `.Canceled` / `.Resp.Pos` / `.Tent` / `.Neg` (any other `PARTSTAT` → `.Neg`) with the appointment properties of its calendar object (GOID / CleanGOID, start / end, location, recurrence, sequence) and `PidLidMeetingType` (`mtgRequest` for `SEQUENCE:0`, else `mtgFull`), `PidLidIntendedBusyStatus` (`BusyStatus` tentative), `PidLidWhere`, `PidLidAppointmentMessageClass`, `PidTagResponseRequested` (any `RSVP=TRUE`), `PidTagOwnerAppointmentId` (`X-MICROSOFT-CDO-OWNERAPPTID`); a request / cancellation has the organizer (`recipOrganizer`) and attendees as recipients, so the client offers Accept / Tentative / Decline and copies them into the meeting object. Other methods (PUBLISH, COUNTER …) stay ordinary mail; contents-table rows keep `IPM.Note` (the class is computed from the MIME when the message is opened or downloaded). No free/busy publishing over MAPI; colleagues' free/busy comes from the availability service (10.12, see [Free/busy](#freebusy-availability)) |
| Contacts (10.16.0) | Webmail contacts module of the mailbox's user on (as for ActiveSync). The Contacts folder (`IPF.Contact`) shows the address book of the mailbox's user: on an own logon the user's contacts, on a delegated logon the delegator's (read-only for a read-only delegation); a shared mailbox has none. CoreMail keeps one address book per user, so there are no contact subfolders. Contacts are `IPM.Contact` messages (MS-OXOCNTC; a row has what the opened contact has); the vCard is the source of every property: display name, name parts (`PidTagGivenName`, `PidTagMiddleName`, `PidTagSurname`, `PidTagDisplayNamePrefix`, `PidTagGeneration`), nickname, "file as" (`PidLidFileUnder`; `PidLidFileUnderId` 0xFFFFFFFF only for an explicit one), company / department / job title / office location, e-mail 1–3 (`PidLidEmailNEmailAddress` with address type SMTP, display name `Name (address)`, original display name and one-off entry ID; `PidLidAddressBookProviderEmailList` / `…ArrayType`), the phone properties (business, business 2, home, home 2, mobile, pager, business fax, home fax, company main, car, radio, assistant, other), postal addresses work / home / other (the parts and the composite `PidLid…Address`; PO box included, the extended address has no MAPI property), web page (`PidTagBusinessHomePage`), IM address, birthday and anniversary (`PidTagBirthday` at 11:59 UTC and `PidLidBirthdayLocal` at 0:00 of the date, MS-OXOCNTC 2.2.1.5; a date without a year is not shown; a client's `PidTagBirthday` without `PidLidBirthdayLocal` is read as 11:59 UTC or as a local midnight of UTC−10 … UTC+13, so in UTC−11/−12 and UTC+14 it names the neighbouring day), notes (`PidTagBody`), categories (`PidNameKeywords`), phonetic names, spouse / assistant / manager names and children. As in ActiveSync, every MAPI slot shows one entry of the vCard's typed lists (the first three e-mail addresses, the first two work numbers …); entries no slot shows (a fourth address, a third work number, an MMS number) are never changed. **Writes** (own logon and Full Access delegations; read-only ones get `ecAccessDenied`): `CreateMessage` in Contacts, `SetProperties` / `DeleteProperties`, `SaveChangesMessage` — a new contact is created, a stored one gets only the fields whose properties the client changed since it was served, patched into the stored vCard (its other properties, parameters and `X-` properties stay; nothing changed: no write), through the storage contact writer (derived columns, CardDAV tombstones, realtime `contacts` event to webmail and the other clients). A vCard over 10 MB (the CardDAV limit) and any create or change while the mailbox is over its hard quota get `ecQuotaExceeded`; deletes still work. Delegates' writes are audited like their calendar writes (`mailbox.foreign.folder.update` / `.message.delete` with `contacts: true`; there is no contact-specific action). A logon keeps its contacts' message IDs between requests and adds contacts created since; a deletion or a later client ID reads them all again. `DeleteMessages` deletes; a move to Deleted Items deletes the contact as well (the address book keeps no deleted contacts, so it cannot be restored from there); other moves and copies are `ecNotSupported`. Contact groups (`IPM.DistList`) are not shown and not taken: online `SaveChangesMessage` is `ecNotSupported`; a cached-mode upload is saved without a write (the group stays only in that client, which does not send it again on every sync). Changes made in webmail, CardDAV and ActiveSync reach open sessions as ObjectModified / TableChanged of the Contacts folder. Not served: the contact picture, `PidLidPostalAddressId` and the mailing address properties, fax numbers in the address book provider lists |
| Associated messages | Folder associated (FAI) messages — view settings and configuration messages of the client — in any folder of a writable logon: created, saved (the client's properties as one bag per message, table `mapi_associated_messages`), listed by the associated contents table, opened, saved again, deleted; counted in `PidTagAssociatedContentCount`. Writes in a shared or delegated mailbox are mailbox access audit events (`mailbox.foreign.folder.update`). Recipients and attachments of them are not kept |
| Streams | Read the plain-text and HTML body and attachment data; write bodies and attachment data of new messages |
| Composing | `CreateMessage` in Drafts (saved as a draft, visible to every client) or in the Outbox (see below), `SetProperties`, `ModifyRecipients` (SMTP addresses, X500 DNs of CoreMail accounts), `SaveChangesMessage`, `SubmitMessage`. 10.16.0: a new mail message has `PidTagSearchKey` (MS-OXCMSG 3.2.5.2) and a provisional `PidTagChangeKey` from the create on; the search key is derived from a Message-ID the server assigns at the create, which the draft, a re-saved draft and the sent mail with its Sent Items copy keep, so the search key does not change (MS-OXCPRPT 2.2.1.9). Only a Message-ID the sending logon assigned is sent, and only once: a copied draft, a draft another protocol stored, or one reopened in a later session is sent with a new Message-ID. A `PidTagInternetMessageId` the client writes is never stored or sent (a copied one would duplicate another message's ID). A message saved in the Outbox is written as a Drafts row (MS-OXCMSG 3.2.5.3: a save commits the message) that the Outbox of that logon lists, counts (PidTagContentCount) and opens by its folder and message ID until it is sent; the send, or a delete in the Outbox, removes the row (meeting messages and reports saved there stay in the session as before). Without a Drafts folder, or with a full mailbox, it stays in the session as before: it gets its entry ID, record key and source key at the save but cannot be opened again. If the send is refused (rate limit, sender not allowed) the Drafts row stays while the client still holds the Outbox message; once the mail is queued its Drafts row is removed (one retry, then a warning with the mailbox and draft IDs). Rows left by a session that ended between save and send are ordinary drafts (in Drafts, no longer in the Outbox). Appointments and folder associated messages get no search key before their first save |
| Sending | Same rules as webmail, SMTP submission, JMAP and ActiveSync: the submission limits of the user (storage `submissionLimitsForUser` — recipients: BCP SMTP *max. recipients* → `ecTooManyRecips`; size: the stricter max. message size → `ecMaxSubmissionExceeded`, also reported as `PidTagMaximumSubmitMessageSize`; a per-mailbox value of the user's mail flow policy replaces either), send quota, sender identity (own address, aliases, shared mailboxes with Send As / Full Access), queue `smtp-outbound`, copy in Sent Items unless `PidTagDeleteAfterSubmit`, the draft is removed; folder associated messages are never sent. 10.16.3: `TransportSend` (MS-OXOMSG 2.2.5.4) sends through the same path. A desktop client in cached mode is its own spooler: it creates a copy of the message in the transport folder (the Outbox), sends that with `TransportSend` on the message handle, then files its own item in Sent Items. So the server keeps no Sent Items copy for `TransportSend`; the client's move from its Outbox to Sent Items is `ecNotFound` (the server has no Outbox copy) and the client then uploads the item as a new one (MS-OXCFXICS 3.3.4.3.3.2.1.2). The answer carries no properties; the same message is not sent twice (a repeated `TransportSend` succeeds without sending). A refused send fails with the codes above, which the client reports in its own non-delivery report (the server writes none) |
| Attached messages (10.11.2) | An attachment with `PidTagAttachMethod` = afEmbeddedMessage (5) — its embedded message made with `OpenEmbeddedMessage` (Create; on any writable message, at most 8 levels deep, deeper → `ecTooComplex`) or uploaded with FastTransfer — is saved and sent as a `message/rfc822` part (MS-OXCMAIL), unencoded (7bit / 8bit, RFC 2046 5.2.1; base64 only for octets with lines over 998 bytes or NUL): file name `PidTagAttachLongFilename`, else `PidTagDisplayName`, else the embedded subject, always ending in `.eml` (10.12.1: appended unless the name already ends in `.eml`, so a subject such as "news from example.com" is no file type; a re-opened draft shows the name without it); built from the embedded message's subject, From (`PidTagSentRepresenting*`, else `PidTagSender*`, SMTP only), To / Cc, date (`PidTagClientSubmitTime`, else `PidTagMessageDeliveryTime`), `PidTagInternetMessageId`, body (text / HTML / RTF as for the message itself) and its own attachments, nested attached messages included. A stored draft opened again shows its `message/rfc822` parts as attached messages: `OpenEmbeddedMessage` reads the part (one level at a time, within the session memory budget), and while the client does not change it the part's original octets are saved and sent unchanged; a change rebuilds it from its properties. Received and sent mail keep `message/rfc822` parts as file attachments (by value). Exception attachments of meeting messages are not sent as parts (they travel in the iCalendar object) |
| Named properties | `GetPropertyIdsFromNames` / `GetNamesFromPropertyIds` (registered IDs from 0x8001, kept per mailbox for good — table `mapi_named_properties`, 10.16.1: a client keeps the IDs it resolved across service restarts, and an ID is stored before a response hands it out; PS_MAPI LIDs are the property ID; only internet header names are case-insensitive; a read-only mailbox registers nothing; no names on the store object lists every ID) |
| Notifications | `RopRegisterNotification` (whole store or one folder) and every open hierarchy / contents table (unless opened with `NoNotifications`) get events of every client and protocol (Redis `mailbox:changes`, [realtime.md](realtime.md)): **NewMail** for each message that appeared in a folder (not in Sent Items / Drafts; at most 50 per change), **ObjectModified** with the new total / unread counts of a changed folder (counts, or the commit values of a calendar / Contacts folder), **TableModified / TableChanged** for tables showing the change (their snapshot is dropped, the client re-reads); 10.16.2 / 10.16.4: a hierarchy table whose rows the client read (columns set, no sort, no restriction) is told exactly what changed in them instead (MS-OXCNOTIF 3.1.4.3) — **TableRowModified** with the new row of each folder whose row changed (counts, commit values, name, `PidTagHierRev`; mail folders too since 10.16.4), **TableRowAdded** for a new folder and **TableRowDeleted** for one that left (a folder moved under another parent: deleted, then added) — and nothing when no row changed; the table's snapshot follows. A cached-mode client keeps this table as its watch and does not read it again after TableChanged. A row over 4 KB gets TableChanged. `NotificationWait` returns at once when something is queued, else when an event arrives (typically within a second) or after 5 minutes; the next `Execute` carries the events as `RopNotify` (and `RopPending` when they do not all fit). One outstanding `NotificationWait` per session: a second one is answered at once with `ecRejected` (0x7EE, MS-OXCRPC 3.3.4.1); ending the session (Disconnect, idle timeout, credential change, MAPI switched off) ends a waiting request with EventPending 0. Up to 512 notifications are queued per session (newer replace older ones of the same object) |
| Cached mode (ICS) | Download and upload of incremental change synchronization, see [Cached mode](#cached-mode-ics); `RopLongTermIdFromId` / `RopIdFromLongTermId` |
| FastTransfer copy (10.11.1) | MS-OXCFXICS copy operations. **Download**: `RopFastTransferSourceCopyTo` / `CopyProperties` on a message, attachment or folder and `CopyMessages` on a folder give a stream for `RopFastTransferSourceGetBuffer` (`messageContent` with recipients and attachments, `attachmentContent`, folder properties, `messageList`); the property list excludes (CopyTo) or includes (CopyProperties) by property ID, *Level* ≠ 0 leaves out the subobjects, *UseCpid* strings go as code page 1200, properties 0x6600–0x67FF and properties in error are not sent; CopyTo with *Move* → `ecInvalidParameter`, a folder with its messages or subfolders and `CopyFolder` → `ecNotSupported`. **Upload**: `RopFastTransferDestinationConfigure` (CopyTo / CopyProperties) on a writable message or attachment, then `PutBuffer` / `PutBufferExtended` (chunks may split atoms anywhere): properties, recipients (`FXDelProp` replaces them) and attachments (an embedded message becomes the attachment's attached message, see *Attached messages*) land on the open object as `SetProperties` / `ModifyRecipients` / `CreateAttachment` would, so `SaveChangesMessage` / `SubmitMessage` store and send them as before; named properties are mapped to this mailbox, properties 0x6600–0x67FF and `MetaTagDnPrefix` / `MetaTagEcWarning` are ignored. A malformed or over-limit stream fails with `ecCorruptData` / `ecOutOfMemory`, restores the object as it was before the upload and keeps failing; while it (or an unfinished stream) is open, `SaveChangesMessage` / `SubmitMessage` of the message are refused. Folder targets take only properties (ignored); messages or subfolders into a folder → `ecNotSupported`. `RopTellVersion` is accepted on both contexts |
| Address book code page | `Bind` names the session's 8-bit code page (`STAT.CodePage`): CP_WINUNICODE (1200) or a code page the server does not serve is refused with `InvalidCodepage` (0x8004011E) and no session. Strings requested as `PtypString8` are converted into the request STAT's code page, or the session's when the STAT asks for Unicode (MS-OXNSPI 3.1.4.3.3); characters the code page cannot represent become `?`. Served: the Windows and ISO single-byte code pages, 932 / 936 / 949 / 950, UTF-8 (65001), US-ASCII (20127) and CP_TELETEX (20261, ASCII) |
| Address book | One container, the Global Address List (ContainerID 0, `GetSpecialTable` with version 1): the active users and Shared Mailboxes of the account's own domain (the GAL scope of every CoreMail directory lookup), sorted by display name. Entries are addressed as type `EX` with their legacy DN; `PidTagSmtpAddress` and `PidTagAddressBookProxyAddresses` carry the SMTP addresses (`SMTP:` primary, `smtp:` aliases). Minimal Entry IDs are derived from the directory id — stable across sessions and restarts. `QueryRows` (paged, STAT positioning incl. fractional), `SeekEntries` (display name), `UpdateStat`, `CompareMIds`, `ResortRestriction`, `GetMatches` (restriction filter, ANR on `PidTagAnr`, more matches than requested → `TableTooBig`), `ResolveNames` (ANR: an exact address or alias, else prefixes of the display name, its words and the local parts; MID_UNRESOLVED / MID_AMBIGUOUS / the entry's MID), `DNToMId`, `GetProps` (permanent or — `fEphID` — ephemeral EntryIDs), `GetPropList`, `QueryColumns`, `GetMailboxUrl` / `GetAddressBookUrl` (the announced URLs). Mailboxes hidden from the address list (mail flow policy) are not listed and never found by name, but a known DN still resolves (`DNToMId`) and the session may then read that entry by its MID (`GetProps`, `GetPropList`, explicit `QueryRows`) — the client needs its own entry even when hidden, and the own entry is always readable. A MID alone never reveals a hidden entry (MIDs are 31-bit and could be enumerated). Result bounds: at most 100 000 cells (rows × columns) per answer — paged reads (`QueryRows`, `SeekEntries`) return fewer rows, explicit MID lists, `GetMatches` and `ResolveNames` answer `TableTooBig`; at most 1000 names per `ResolveNames`, 256 nodes per `GetMatches` filter (else `TooComplex`). The sessions of one domain share one snapshot, reloaded after 60 s |

## Free/busy (availability)

Since 10.12 the scheduling view of a desktop client with a MAPI account shows colleagues'
free/busy. The client asks the availability service (MS-OXWAVLS `GetUserAvailability`, SOAP 1.1)
at the URL Autodiscover names:

```xml
<Protocol Type="WEB">
  <ASUrl>https://mail.example.com/EWS/Exchange.asmx</ASUrl>
</Protocol>
```

The block is sent together with the mapiHttp block only (same switch, capability header and HTTPS
conditions), in the account's own answer, never in the answer for a shared mailbox. It is the only
EWS operation CoreMail answers — EWS stays removed (7.0.0): the gateway passes **only**
`POST /EWS/Exchange.asmx` to the mapi-server (`src/ews/`); every other method or path below `/EWS`
and `/OAB` is 404, every other SOAP operation a SOAP fault `ErrorInvalidRequest`. No EWS URL is
announced.

- **Access**: as `/mapi` — HTTP Basic, `verifyMailCredentials` with protocol `mapi` (MFA accounts
  need an app password, shared lockout), HTTPS only (`MAPI_ALLOW_PLAIN_HTTP` for tests), the `mapi`
  switch decides after the password (403), the per-account MAPI request limit (503). Credentials are
  checked before the body is read. One request, one answer: no session, no live connection (a
  revoked credential is refused from the next request on). The gateway's per-IP API limit does not
  count this request (like `/mapi`); other requests below `/EWS` are counted per IP.
- **Parsing**: at most 32 KB (10.12.1; a request for 50 mailboxes is about 15 KB); a document type declaration is refused (no DTD, no entities); only
  XML is parsed — after an optional BOM and leading white space the body must start with `<`
  (the XML library would otherwise read JSON or YAML); at most 32 levels of nesting and at most 2000
  attributes (10.12.1), both measured by one linear scan before the parser runs; the request limits are checked before any data is read: 1–50 mailboxes
  (an empty list is the fault the specification defines, more → `ErrorMailboxDataArrayTooBig`),
  a time window of at most 42 days (`ErrorTimeIntervalTooBig`; the REST free/busy allows 90), a merge
  interval of 5–1440 minutes, a valid `RequestedView` (`None` refused). Faults are HTTP 500.
- **Data**: the REST free/busy rules (`@coremail/storage` `free-busy.ts`, shared with
  `POST /api/v1/calendar/freebusy` and the meeting-time suggestions, see
  [calendar.md](calendar.md#show-as-and-freebusy)). An address is looked up only in the caller's own
  domain address list — users and Shared Mailboxes (plus the caller and users who shared a calendar
  with the caller); anything else — unknown, another domain, hidden from the address list,
  inactive — gets the same answer `ErrorMailRecipientNotFound` (the specification's text, echoing
  only the requested address), so the answer tells nothing about addresses outside the address
  list. Every colleague of the caller's domain shows busy time (10.12): the busy blocks of all
  their own calendars at the **free/busy level** — a `Detailed` / `DetailedMerged` request is
  answered as `FreeBusy` / `FreeBusyMerged`, without `CalendarEventDetails`. Details (subject,
  location, meeting / recurring / exception flags) come only from the caller's own calendars and
  calendars shared with the caller; `PRIVATE` events of others there are busy time only (times and
  busy type, no `CalendarEventDetails`). A Shared Mailbox of the domain has no calendar and is free. Users of other domains
  show only calendars they shared with the caller; `ErrorNoFreeBusyAccess` remains for a mailbox
  with nothing visible. `CONFIDENTIAL` events of others are always left out, free time (show-as
  free) and cancelled events are not busy; busy type from status and show-as: tentative →
  `Tentative`, out of office → `OOF`, else `Busy`.
- **Answer**: one `FreeBusyResponse` per requested mailbox in request order (a mailbox asked for
  more than once, in any case, is read and answered once and repeated); `MergedFreeBusy`
  (one digit per interval, 0 free, 1 tentative, 2 busy, 3 OOF, the strongest wins; computed in one
  pass, intervals + blocks) for `MergedOnly`, `FreeBusyMerged` and `DetailedMerged`;
  `CalendarEventArray` for every view but `MergedOnly`, with `CalendarEventDetails` (subject,
  location, meeting / recurring / exception flags) for the `Detailed` views. At most 2000 busy
  blocks per mailbox are answered — no fitting error code of the specification was identified for more, so the earliest
  2000 are kept and the cut is logged (info). Times are local times of the request's `TimeZone`
  (bias plus standard / daylight change rules). No working hours, no meeting suggestions
  (`SuggestionsViewOptions` gets a `SuggestionResponse` error, the free/busy part is answered),
  only SMTP addresses (an `EX` address is not found).

## Cached mode (ICS)

A desktop client in cached mode keeps an OST file and synchronizes it with incremental change
synchronization (MS-OXCFXICS). The server keeps no per-client state: the client uploads its
**ICS state** before each round and gets the new one at the end.

**Download** (`RopSynchronizationConfigure` on a folder, contents or hierarchy →
`RopSynchronizationUploadStateStreamBegin / Continue / End` → `RopFastTransferSourceGetBuffer`
until TransferStatus Done):

| Stream element | What CoreMail sends |
|----------------|---------------------|
| messageChange (`IncrSyncChg` header, `IncrSyncMessage`, properties, recipients, attachments with their data) | messages the client has not seen in this state, oldest first (newest first with *OrderByDeliveryTime*); the header carries PidTagSourceKey, PidTagLastModificationTime, PidTagChangeKey, PidTagPredecessorChangeList, PidTagAssociated and on request PidTagMid, PidTagMessageSize, PidTagChangeNumber |
| `IncrSyncRead` (MetaTagIdsetRead / IdsetUnread) | messages the client has whose only change is the read state (*ReadState* flag) |
| `IncrSyncDel` (MetaTagIdsetDeleted / IdsetNoLongerInScope) | messages of the client's IdsetGiven no longer in the folder (deleted — tombstoned / recoverable or purged —, moved away); messages that left the restriction of the synchronization (no longer in scope) |
| folderChange | new and changed folders below the synchronization root (parents first; the root's children have a zero-length PidTagParentSourceKey), with display name, container class and hidden flag; the Inbox also carries the special-folder entry IDs and the stored folder pointers (a change to the pointers changes the Inbox's change number, so the client downloads them) |
| `IncrSyncStateBegin` … `IncrSyncStateEnd`, `IncrSyncEnd` | the final ICS state: MetaTagIdsetGiven, MetaTagCnsetSeen and — for contents — MetaTagCnsetSeenFAI and MetaTagCnsetRead |

The stream is produced message by message and handed out in buffers of the size the client asks
for (also `0xBABE` + maximum, bounded by the output buffer): TransferStatus Partial until the last
buffer, then Done. A buffer ends between two atoms or inside a variable-size value, never inside a
property tag or fixed-size value. `RopSynchronizationGetTransferState` returns the uploaded state
before the download, the state of what was handed out completely during it (checkpoint) and the
final state afterwards.

An uploaded state property may be at most 16 MB; decoded, its ranges count against the session's
memory budget (`MAPI_SESSION_MEMORY_MB`, about 96 bytes per range, at most 1 000 000 ranges per
property): a larger state ends `RopSynchronizationUploadStateStreamEnd` with `ecMAPIOOM`, a malformed
IDSET with `RpcFormat` (MS-OXCFXICS 3.1.5.4.3.2); the context stays usable.

Identifiers: IDs are those of online mode (message ID = UID, folder ID from the folder id);
PidTagSourceKey = replica GUID + the ID's 6-byte counter. The **change number** of a message is its
modSeq (the message store gives every changed row the mailbox's next modSeq); folders have no
modSeq — their change number is derived from what the hierarchy shows (name, parent, class, hidden).
Such a change number recurs when a folder returns to an earlier state (renamed or moved back), so
the final hierarchy state's MetaTagCnsetSeen names exactly the change numbers of the folders in
scope rather than every one ever seen — a folder renamed back is sent again. A folder that left the
synchronized subtree (deleted, or moved elsewhere) is reported deleted.
PidTagChangeKey = replica GUID + the change number; PidTagPredecessorChangeList holds that change
key. IDSETs (MetaTag*) are encoded as GLOBSETs (Push / Range / Pop / End; Bitmask is understood when
decoding).

**Calendar folders and FAI messages (10.11)**: the hierarchy download carries every calendar of the
logon (the default one stays the Calendar folder, counter 11 — its change number does not change;
the others are its subfolders, 10.12 shared calendars included; renames and deletions flow like
folders, a revoked share as a deletion, a changed access as a folder change). A calendar folder's contents
download sends its appointments as full messages — the property set of online mode, recipients, and
each exception as an attachment with its embedded message (`StartEmbed` … `EndEmbed`); named
properties are written with their name (property set GUID + LID or string, MS-OXCFXICS 2.2.4.1.1).
Every contents download (with the *FAI* flag) also sends the folder's associated messages first
(PidTagAssociated set), recorded in MetaTagCnsetSeenFAI; without the flag they are neither sent nor
reported deleted. **Change numbers** of appointments and FAI messages share one number space with
message modSeqs (storage `allocateModSeqs`; counter = max(`Mailbox.highestModSeq`,
`Mailbox.highestChangeNumber`), 10.11.1), so they rise strictly per mailbox and the compact
CnsetSeen range stays correct; they raise only `highestChangeNumber`, so IMAP HIGHESTMODSEQ, the JMAP
Email state and the ActiveSync sync window do not move when only calendar or FAI data changed (the next
message modSeq skips the numbers given out meanwhile): a MAPI write takes the next number in its transaction (table
`mapi_event_changes` for events: version = calendar + `updatedAt`, change number, uploaded PCL; 10.12: an event of a
calendar shared with the user numbers in the grantee's mailbox, table `mapi_event_views` per event and mailbox, and a
MAPI write in one mailbox makes the event's numbers in every other mailbox stale, so each gets a new one on its next read;
column `changeNumber` of `mapi_associated_messages`); a change by another writer (webmail, CalDAV,
ActiveSync) gets its number when MAPI next reads the event (`updatedAt` alone is not used: equal
milliseconds, restores with older times and the mail modSeqs would break the ordering). Deletions need
no tombstones: an ID of the client's IdsetGiven that is no longer in the folder is reported deleted
(3.2.5.3); a deleted FAI message's, appointment's or contact's client ID stays known in `mapi_objects`. 10.16.0: contacts are versioned the same way (table `mapi_contact_changes`: version = `updatedAt`, change number, uploaded PCL; the CN comes from the owner's mailbox counter); a Contacts download sends them as full messages (no read state), uploads create, change (the whole message against the version it was based on: only what differs is patched into the vCard) and delete contacts, keep the client's ID of a new one (`MapiObject.contactId`), and a contact moved to Deleted Items is deleted, and the ID the client gave its copy there is remembered as replaced, so the next download of Deleted Items reports that copy deleted (moving the copy back before then is `ecNotFound`).
Uploads into a calendar folder write appointments (create / change through the appointment writer —
the import carries the whole message: without `PidTagBody` the description is the text of `PidTagHtml`, else of `PidTagRtfCompressed`, and is removed without any body —, delete, move between calendars, a move to Deleted Items keeps a deleted appointment there as online (it takes the destination ID the client assigned), a deleted appointment moved back into a calendar is the event again (the client's destination ID), calendar subfolders created,
renamed, deleted — 10.17.1: an own calendar subfolder moved into Deleted Items (`RopSynchronizationImportHierarchyChange` with Deleted Items as the parent) is deleted with its events like `DeleteFolder` and the next hierarchy download reports it deleted; the Calendar folder itself and shared calendars stay, `ecAccessDenied`); FAI uploads go to `mapi_associated_messages`; both keep client IDs like messages
(`mapi_objects` binds calendar folders and events as well) and use the same conflict detection.

10.18.0: until its next hierarchy download the client still believes a folder the server deleted or replaced for one of its uploads exists (a calendar moved into Deleted Items, online `MoveFolder` or cached-mode upload; a new folder whose name exists), and a new session may sync that folder's contents first. Those folder IDs (server or client assigned) are remembered per mailbox (Redis sorted set `mapi:deleted-folders:<mailboxId>`, same 90-day / 100 000-entry bounds as `mapi:replaced-ids`), and `OpenFolder` on one that is no longer in the mailbox opens an empty deleted placeholder: `SynchronizationConfigure` (contents only) and `FastTransferSourceGetBuffer` give an empty contents download (no messages, no FAI messages left under the counter; deletions of what the client's state names), so the client no longer fails that sync with `ecNullObject`. Every other ROP on the placeholder (hierarchy sync, collectors, tables, create message / folder, properties, notifications, as a move target) is `ecNotFound`; unknown IDs and IDs deleted in another mailbox stay `ecNotFound` as before. Redis rather than the retired `mapi_objects` rows: those know only client IDs and not whether one named a folder; a lost set only brings back the previous `ecNotFound`.

Read state: CoreMail never rewrites a stored message (saving a draft again, a move or a copy gives
a new UID, so a new ID — a draft saved again may keep its ID, but it carries `\Draft`); an ID the
client has can therefore only change its flags. Such a change is
sent as a read-state change, unless the message carries `\Answered`, `$Forwarded` or `\Draft` (the
icon or the draft state may have changed too) — then it is a full message change. Clearing one of
these flags (another client removes `\Answered`) is not detected: the message store keeps no
separate change number for the read state, see [Limits](#limits).

**Upload** (`RopSynchronizationOpenCollector` on a folder): every write goes through the message
store and the folder helpers, like online mode.

| ROP | Effect |
|-----|--------|
| `RopSynchronizationImportMessageChange` + `SetProperties` / `ModifyRecipients` / attachments + `SaveChangesMessage` | a new message is stored as raw MIME — as a draft when PidTagMessageFlags has *Unsent* (unread when *Read* is clear), else as a regular message with the uploaded read state and date; a change to a stored draft replaces the draft (the message keeps its ID); a change to a received message applies its read state (CoreMail keeps the original MIME); a change to a message the server no longer has (deleted, moved away) is dropped (the deletion wins); appointments and folder associated information: see *Calendar folders and FAI messages* above. Conflict detection, see below |
| `RopSynchronizationImportReadStateChanges` | read / unread (`\Seen` through the message store) |
| `RopSynchronizationImportDeletes` | messages: tombstoned like `RopDeleteMessages` (recoverable 30 days, also with *HardDelete*); folders: deleted with their subfolders, mail to Deleted Items; default and special folders → `ecAccessDenied`; objects already gone are ignored |
| `RopSynchronizationImportMessageMove` | move through the message store (new UID in the target); the moved message takes the destination ID the client assigned; appointments: see *Calendar folders and FAI messages* above (mail ↔ calendar → `ecNotSupported`, deleted appointments excepted) |
| `RopSynchronizationImportHierarchyChange` | new folder; rename / move of a stored folder (default and special folders keep name and place → `ecAccessDenied`; an unchanged one is accepted) |
| `RopGetLocalReplicaIds`, `RopSetLocalReplicaMidsetDeleted` | ID ranges for objects the client creates offline (above every UID and every client ID the mailbox's objects keep, Redis counter `mapi:local-ids:<mailboxId>`, seeded from the clock; at most 0x10000 per request and 256 × 0x10000 per session, beyond that `ecQuotaExceeded`); unused ranges need nothing on the server |

**Client-assigned IDs** (MS-OXCFXICS 3.3.5.2.1): a folder or message the client created keeps the
ID it assigned — when that ID comes from a range `RopGetLocalReplicaIds` handed out for the
mailbox and no object has used it yet. The binding is stored in the database (`mapi_objects`,
model MapiObject: mailbox, client ID, message or folder row) and survives restarts: the object
answers to that ID at once (`RopOpenFolder` / `RopOpenMessage`, tables, downloads, a collector on a
folder the client just created), a later change updates it, and a draft saved again — by the
client or online — keeps it (the new row takes over the binding). A message moved to another
mailbox shows its UID there. When the object goes, the row stays (its object reference becomes
empty), so the retired ID is still reported deleted to clients that have it. An ID that cannot be
kept (outside the handed-out ranges, already used, a new folder whose name exists) is replaced: the
object is stored under a server ID, the client ID is remembered (`mapi:replaced-ids:<mailboxId>`,
90 days, the newest 100 000 per mailbox) and the next download reports it deleted and sends the
server's copy. Read-only (shared / delegated) logons refuse every import with `ecAccessDenied`.

**Upload state**: every change an import writes is recorded in the collector's ICS state —
the change number in MetaTagCnsetSeen (message changes, moves, folder changes) or MetaTagCnsetRead
(`ImportReadStateChanges`), 3.2.5.9.4.3–3.2.5.9.4.6 — which `RopSynchronizationGetTransferState` on
the collector returns. The client merges it into its download state, so the next download sends
none of its own changes back (a change number in CnsetRead that the client has is skipped as its
own read-state change). A replaced ID's object is not recorded: its server copy has to come down.

**Conflict detection** (`ImportMessageChange`, 3.1.5.6.1): the uploaded
PidTagPredecessorChangeList is compared with the PCL of the stored version — the PCL the client
uploaded with it, else the row's creation (CoreMail never rewrites a stored message, a read flag
is no new version). The stored version includes the client's → the server already has the change
(`IgnoreFailure` 0x80040801; exactly the same version again → its change number still goes into the upload state, 10.24.14); the client's includes the stored one → the change applies and its PCL
is kept with the message (downloads send it merged with the current change key, so the uploading
client sees the server version as a successor of its own); neither → **conflict**: with
*FailOnConflict* the ROP fails with `SyncConflict` (0x80040802), otherwise the ROP succeeds, the
server version is kept and the client receives it with its next download (CoreMail's resolution:
the server wins; no conflict resolve message, no last-writer-wins comparison).

## Limits

- Cached mode: an appointment changed twice by other writers within one millisecond, with a MAPI read in
  between, is not sent again (the event version is calendar + `updatedAt`, as for CalDAV ETags); a restricted calendar download reads every
  event of the calendar; no partial
  message changes, no progress elements (*Progress* flag), no RTF bodies (*BestBody* is the
  default: plain text and HTML as stored); `RopFastTransferSourceCopyFolder` is not implemented and
  the other FastTransfer copy ROPs work as described under *FastTransfer copy*; strings for a client without the *Unicode* flag are Latin-1. Changes of received
  messages other than the read state (categories, follow-up flags of the client) are not uploaded.
  Conflicts of message changes are resolved for the server version (no conflict resolve message);
  hierarchy changes have no conflict detection (the last change wins). A flag cleared by another
  client (`\Answered`, `$Forwarded`, `\Draft`) keeps the old icon / draft state in the client until the
  message changes otherwise (the message store keeps no separate change number for flags). A draft's attached
  message (10.11.2) downloads as a `message/rfc822` file attachment (by value), not as an embedded message; uploaded
  again it is still saved and sent as a `message/rfc822` part.
- Unknown ROPs fail the whole Execute with `ecRpcFormat` (as the specification requires) — client
  operations that need further ROPs (rule and permission changes, bookmarks …) do not
  work yet. A failed ROP is logged at debug level with the request's scalar fields (sizes, not content, of buffers).
- Timings (10.11.1): every Execute logs one debug line `MAPI Execute` (ROP names, ms, folder/message-list loads);
  an Execute over 500 ms logs `slow MAPI request` at info level (its five slowest ROPs with ms, ROP count, loads,
  request bytes). One Execute loads a logon's folder tree once; any store write in it loads it again.
  10.16.3: `MAPI Execute` and `MAPI notifications queued` name the session (first 8 hex digits of its cookie
  digest), `MAPI Execute` also the bytes of `RopNotify` it carried (`notifyBytes`); every ICS download logs
  `ICS download planned` at debug level (folder, contents / hierarchy, the highest change number of the client's
  CnsetSeen, the mailbox change number, the number of changes with up to 20 of their change numbers, deletion ranges).
- Calendar: meetings as described under *Meetings* (no counter proposals, no forward notifications, no delegate meeting handling, no meetings on shared / delegated logons), no free/busy publishing (10.14.0: the client's local Delegate Information object in Freebusy Data is stored; other users get free/busy from the availability service). Adding a delegate in the client is not supported (`ModifyRules` for the delegate rule and `ModifyPermissions` for the Editor role on Freebusy Data are `ecNotSupported`). Delegates see `PRIVATE` events of the delegator masked and `CONFIDENTIAL` ones not at all (as grantees). Journal,
  Notes, Tasks and Reminders are empty placeholders (no items, no writes); for contacts see *Contacts*. A folder holds at most
  256 associated messages of at most 256 KB each (serialized; else `ecQuotaExceeded` at `SaveChangesMessage`); the same holds for the messages of Freebusy Data. Inbox rules are managed in webmail: the rules table over MAPI is empty and `ModifyRules` is `ecNotSupported`, so a delegate rule (MS-OXODLGT 2.2.3) is not stored. Client-set folder pointers live in Redis only: after a Redis loss the client creates its
  helper folders once more.
- The address book is read-only (`ModProps` / `ModLinkAtt` → NotSupported), has no address creation
  or details templates (`GetTemplateInfo` → NotFound; the client shows its built-in details page) and no
  distribution lists.
- S/MIME: signing and encrypting in the client is not supported when sending: the sent message is built from the
  submitted fields, a signature or encryption made by the client is not kept.
- Notifications carry no per-message ObjectCreated / ObjectDeleted / ObjectModified events: views
  refresh through TableChanged (hierarchy rows: TableRowModified).
- 10.16.2: calendar folders and the Contacts folder have `PidTagLocalCommitTimeMax` /
  `PidTagDeletedCountTotal` (MS-OXCFOLD 2.2.2.2.1.14 / .15): the newest change or deletion of an
  item and the number of DAV tombstones of the collection. A cached-mode client compares them with what
  it kept from its last synchronization of a folder to decide whether to synchronize its contents again
  (MS-OXCFXICS 3.1.5.3: the folder change number does not move when items change), and watches them in
  its root hierarchy table. Tombstones older than 30 days are pruned server-wide (storage dav-tombstones), so the
  deleted count of a folder can drop without a change of its own: one extra synchronization of that
  folder.
- 10.16.4: every other folder has them too, with `PidTagHierRev` (MS-OXCFOLD 2.2.2.2.1.9, on every
  folder) and `PidTagFolderFlags` (2.2.2.2.1.5): a mail moved, flagged or deleted and a folder created,
  renamed or deleted by another client (webmail, IMAP, ActiveSync) reach a cached-mode client without a
  restart. The store keeps no change time per message or folder, so these values are when the service
  first saw the folder in its present state (newest message modSeq, counts, subfolders) and the
  deletions it saw; they are kept per mailbox in the process. After a restart of the service every
  folder looks changed once, and a client synchronizes each folder at its next start, as before.
- Bodies are served as plain text and HTML (no RTF; an appointment returns the RTF its client wrote from its property
  bag, which is dropped whole above 64 KB); categorized views are returned flat. An appointment body written
  as `PidTagRtfCompressed` only (10.11.1, MS-OXRTFCP compressed or uncompressed, at most 8 MB decompressed) gives the
  description: the HTML of `\fromhtml1` RTF as text, the text of `\fromtext` RTF, the readable text of other RTF
  (font code pages, `\uN`; no tables, pictures, objects or field codes); an online save uses it when the client changed
  the RTF but not `PidTagBody`, an unreadable RTF leaves the description. A mail message with an RTF body only (no
  `PidTagBody`, no `PidTagHtml`) is saved and sent with its text or `\fromhtml1` HTML (10.11.1); a re-opened draft
  whose body is changed only in RTF keeps its old body.
- Properties CoreMail has no column for (flags, categories, custom properties of received mail) are
  accepted but not stored; saving an opened received message does not change it.
- Requests are limited per mail account (`MAPI_RATE_LIMIT` requests per `MAPI_RATE_WINDOW_SEC`, default
  3000 per 5 minutes; above it HTTP 503 with `Retry-After`). The api-gateway's global API limit (per user / per IP,
  [api-gateway-security.md](api-gateway-security.md)) does not count `/mapi` (MAPI clients are chatty and often share a NAT address); password guessing stays
  bounded by the shared mail-login lockout.
- Each session holds its open messages, attachments and streams in memory, at most
  `MAPI_SESSION_MEMORY_MB` (64) — beyond it writes fail (`STG_E_MEDIUMFULL` / `ecMAPIOOM`); a single
  stream holds at most 32 MB; a message at most 250 attachments (`ecMaxAttachmentExceeded` at `RopCreateAttachment`) and
  10 000 recipients (`ecTooManyRecips` at `RopSubmitMessage`; `RopModifyRecipients` has no count error,
  the session memory budget bounds it); a table filter
  at most 1024 restriction nodes (`ecTooComplex`, also for `GetMatches`). An address book request
  names at most 10 000 MIDs / names, a `QueryRows` answer holds at most 1000 rows, an address book at
  most 20 000 users and 20 000 Shared Mailboxes.

## Operations

- Service: supervisord program `mapi-server`; health `GET http://127.0.0.1:3007/health`.
- Environment: `MAPI_PORT` (3007), `MAPI_SESSION_IDLE_MS` (1 800 000), `MAPI_PENDING_MS` (15 000),
  `MAPI_ALLOW_PLAIN_HTTP` (false), `MAPI_RATE_LIMIT` (3000, 0 = off), `MAPI_RATE_WINDOW_SEC` (300),
  `MAPI_SESSION_MEMORY_MB` (64), gateway `MAPI_SERVICE_URL` (`http://localhost:3007`);
  `MAPI_HTTPS_TRUSTED` (false; read by Autodiscover — `true` when an external TLS terminator presents
  a trusted certificate for the public host).
- Rate-limit counters: Redis `ratelimit:mapi:<userId>:<window>` (in-process fallback while Redis is down).
- Session records: Redis `mapi:ctx:<sha256(cookie)>` with the idle TTL (both endpoints) and the
  per-account index `mapi:user-ctx:<userId>` (sorted set by last use, the session cap across
  instances); the open server objects, notification queues, synchronization contexts and address
  book snapshots live in the service process, so after a restart clients connect / bind again
  ("Context Not Found").
- Cached mode: database tables `mapi_objects` (client-assigned IDs and uploaded PCLs, additive
  schema) and `mapi_event_changes` (change numbers of event versions, 10.11) / `mapi_event_views` (the same for a grantee's mailbox, 10.12) / `mapi_contact_changes` (change numbers of contact versions, 10.16.0); online and cached mode: `mapi_named_properties` (the named-property IDs of a mailbox, 10.16.1), Redis `mapi:local-ids:<mailboxId>` (next client ID; recreated above every kept ID when
  lost) and `mapi:replaced-ids:<mailboxId>` (client IDs replaced by server IDs, 90 days).
- The service subscribes to the auth invalidation bus: credential changes and deactivations end
  sessions, `permission-change` (and a deactivated owner) end the affected shared / delegated logons —
  on the event, or at the latest 30 s later at the session's next Execute (10.12.1).
- The service subscribes to Redis `mailbox:changes` and `user:*:events` (one connection) for notifications; a calendar change (webmail, CalDAV, ActiveSync) gives the owner's own and delegated logons and the grantees' own logons ObjectModified / TableChanged for the calendar folders concerned; 10.16.0: a contacts change (webmail, CardDAV, ActiveSync, MAPI) does the same for the Contacts folder of the user's own and delegated logons.
- e2e: step `mapi` (`scripts/e2e/steps/mapi.mjs`); the client used by the tests and the e2e step is
  `packages/mapi-server/src/testing/mapi-client.ts`.
