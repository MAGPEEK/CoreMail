# Version history

> 🇩🇪 [Deutsche Fassung](version-history.de.md)

Highlights of each CoreMail release, newest first. Every change is listed in the [changelog](../CHANGELOG.md); the release notes are in [releases/](releases/).

## Recent releases

- **v12.8.6** — Admin panel: shorter side navigation in SMTP & Routing ([release notes](releases/v12.8.6.md)).
- **v12.8.5** — Security: the block list also covers WebSocket upgrades, updated libraries, virus scanner with less memory in the Helm chart ([release notes](releases/v12.8.5.md)).
- **v12.8.4** — Admin panel: the dashboard leads with the mails of today, counted from midnight ([release notes](releases/v12.8.4.md)).
- **v12.8.3** — Webmail: the S/MIME settings say what each file is for ([release notes](releases/v12.8.3.md)).
- **v12.8.2** — Webmail: clearer message when a certificate for encryption is missing ([release notes](releases/v12.8.2.md)).
- **v12.8.1** — Webmail: larger icons in the settings navigation ([release notes](releases/v12.8.1.md)).
- **v12.8.0** — Signed and encrypted mail (S/MIME) with certificates from the admin panel, right-click menu of calendar events, contacts as vCard ([release notes](releases/v12.8.0.md)).
- **v12.7.2** — Webmail: draft text is kept when the window is resized or a tablet is turned ([release notes](releases/v12.7.2.md)).
- **v12.7.1** — Calendar: meetings cancelled by the organizer disappear, declines reach the organizer, formatted invitation texts, new event by double click ([release notes](releases/v12.7.1.md)).
- **v12.7.0** — Webmail: answer meeting invitations (accept, maybe, decline), right-click menu on free calendar space, invitation texts with working links ([release notes](releases/v12.7.0.md)).
- **v12.6.4** — Webmail: the save button of the signature settings stands at the end of the page ([release notes](releases/v12.6.4.md)).
- **v12.6.3** — Webmail and IMAP no longer list the settings folders of a desktop MAPI client ([release notes](releases/v12.6.3.md)).
- **v12.6.2** — Webmail: browser notifications work without setup; no empty content card while no message is selected ([release notes](releases/v12.6.2.md)).
- **v12.6.1** — Certificates: the domain groups start closed; clearer headings in the admin panel, webmail policies aligned; access rights of a mailbox no longer cut off ([release notes](releases/v12.6.1.md)).
- **v12.6.0** — Backup schedules and retention: clearer pages, a fixed local time in summer and winter, backups missed while the server was off are made up for; server status, multi-factor sign-in, LDAP, attack protection and global settings: clearer pages; password reset mails to outside addresses are delivered ([release notes](releases/v12.6.0.md)).
- **v12.5.0** — Protocols & clients: clearer page that also checks the ports; webmail policies: clearer page, exceptions of domains and mailboxes visible, blocked file types also blocked inside a saved message ([release notes](releases/v12.5.0.md)).
- **v12.4.0** — Clearer pages for permissions, queues, certificates, backup, MCP and self-registration; role and area saved together; queue fixes; new MCP revision ([release notes](releases/v12.4.0.md)).
- **v12.3.0** — Audit log by day in plain words, with views, one search and details with old and new values ([release notes](releases/v12.3.0.md)).
- **v12.2.0** — System logs by day in plain words, with views and grouped refusals; retention runs no longer end with a transaction timeout ([release notes](releases/v12.2.0.md)).
- **v12.1.0** — All backups on the external storage (S3-compatible, Azure Blob or mounted folder): move with read-back and progress, way back, clearing the old storage as a step of its own ([release notes](releases/v12.1.0.md)).
- **v12.0.0** — Breaking: Object Lock for backups removed. Synology C2 Object Storage as external storage, check of the external storage on demand, storage tab tidied to two cards, storage detection over all nodes of a store, deleted backups go with all versions on buckets that keep them ([release notes](releases/v12.0.0.md)).
- **v11.0.1** — Fixes for the external backup storage: no wrong number in the note after a change of the storage, a refused discard is audited as failed, a folder without write access is named as the cause ([release notes](releases/v11.0.1.md)).
- **v11.0.0** — Breaking: log forwarding removed. Backup settings as a page with the tabs schedules, retention, storage and protection; own schedules with a suggestion, the monthly ZIP copy as a schedule of its own; the server finds the storage available for backups by itself; system backup works with PostgreSQL 17 and 18 ([release notes](releases/v11.0.0.md)).
- **v10.26.0** — Backup & Restore rebuilt: keep rules by day, week, month and year, pinning, guided restore of single messages, contacts, notes and tasks, incremental backup with a deduplicated store, monthly ZIP copy, import of old ZIP backups ([release notes](releases/v10.26.0.md)).
- **v10.25.1** — Admin panel: readable small text, the display size follows the browser text size, pressed state on buttons and links, dashboard display menu fixes ([release notes](releases/v10.25.1.md)).
- **v10.25.0** — Admin panel: password generator in the mailbox dialogs, compact attack detection card, menu entry "MCP" ([release notes](releases/v10.25.0.md)).
- **v10.24.15** — IMAP no longer lists the sync helper folders a desktop MAPI client keeps for itself ([release notes](releases/v10.24.15.md)).
- **v10.24.14** — MAPI cached mode: an item uploaded twice is no longer sent back ([release notes](releases/v10.24.14.md)).
- **v10.24.13** — IMAP dot mode: the folder list names the levels above shared folders ([release notes](releases/v10.24.13.md)).
- **v10.24.12** — Certificates for further domains no longer become the default unasked; a running issuance has its own box ([release notes](releases/v10.24.12.md)).
- **v10.24.11** — Calendar saves keep the organizer, guest replies and the recurrence of older appointments ([release notes](releases/v10.24.11.md)).
- **v10.24.10** — One writer for calendar events and contact groups; stricter privacy for shared calendars ([release notes](releases/v10.24.10.md)).
- **v10.24.9** — JMAP principals list only the own domain ([release notes](releases/v10.24.9.md)).
- **v10.24.8** — Audit fixes: unique full-backup archive names, complete archive list, CalDAV/CardDAV write conflicts answer 412, SMTP limits for private addresses, JMAP Email/get budget, admin guard for task list and notebook shares ([release notes](releases/v10.24.8.md)).
- **v10.24.7** — IMAP COPY/MOVE read the flags inside the transaction, so a concurrent flag change is kept ([release notes](releases/v10.24.7.md)).
- **v10.24.6** — Calendar replies released from quarantine update the event again; IMAP COPY/MOVE respect the flag rights ([release notes](releases/v10.24.6.md)).
- **v10.24.5** — Audit fixes: transport rules keep mails intact, calendar replies after the rules, SMTP memory budget, forward loops, send limit, tasks in backups, IMAP APPEND rights ([release notes](releases/v10.24.5.md)).
- **v10.24.4** — Audit fixes: JMAP/CalDAV memory caps, admin re-authentication and domain boundary, shared-mailbox flag races, read receipts once ([release notes](releases/v10.24.4.md)).
- **v10.24.3** — IMAP dot mode: shared folders with a lower-case default name open again; hidden-folder warning once ([release notes](releases/v10.24.3.md)).
- **v10.24.2** — IMAP dot mode: default folders of shared mailboxes under their webmail names, visible in Outlook ([release notes](releases/v10.24.2.md)).
- **v10.24.1** — Sync helper folders always hidden in the webmail; IMAP debug log names the folders ([release notes](releases/v10.24.1.md)).
- **v10.24.0** — Shared mailboxes in Outlook over IMAP: optional "." delimiter for shared and delegated namespaces ([release notes](releases/v10.24.0.md)).
- **v10.23.3** — Audit fixes: no bounce loop through rule forwards, passkeys removed on password change, safer retention, scheduled-send cancel, private tasks hidden in shared lists ([release notes](releases/v10.23.3.md)).
- **v10.23.2** — DKIM record shown in the standard key format ([release notes](releases/v10.23.2.md)).
- **v10.23.1** — A rejected mail is no longer shown as scheduled ([release notes](releases/v10.23.1.md)).
- **v10.23.0** — Share task lists and notebooks, assign and comment tasks; sync helper folders hidden while empty; pasted images sent inline; number fields fixed ([release notes](releases/v10.23.0.md)).
- **v10.22.0** — Notes editor: focus mode, contents, callouts, toggles, code blocks, note links, templates; compose suggestions from sent mail ([release notes](releases/v10.22.0.md)).
- **v10.21.0** — Tasks rework: list header, table view, "Mein Tag", files on tasks, collapsed done section, tasks open from the calendar ([release notes](releases/v10.21.0.md)).
- **v10.20.0** — Notes with notebooks, rich editor, checklists, pinning, trash and backup ([release notes](releases/v10.20.0.md)).
- **v10.19.0** — Task lists with subtasks, smart lists and quick add, server reminders, lists over CalDAV and ActiveSync ([release notes](releases/v10.19.0.md)).
- **v10.18.0** — Larger webmail text, calendar colours, formatting bar on top, new-mail shortcuts, folder delete and MAPI sync fixes ([release notes](releases/v10.18.0.md)).
- **v10.17.1** — MAPI: desktop clients can delete calendars they created ([release notes](releases/v10.17.1.md)).
- **v10.17.0** — Calendar: right-click menu to open or delete events and series ([release notes](releases/v10.17.0.md)).
- **v10.16.5** — Interface polish: dragging with touch and pen, system transparency and contrast settings, calmer motion, consistent login screens and texts ([release notes](releases/v10.16.5.md)).
- **v10.16.4** — Cached-mode desktop clients pick up changes from webmail, IMAP and ActiveSync (folders, moved mail, events) without a restart ([release notes](releases/v10.16.4.md)).
- **v10.16.3** — Cached-mode desktop clients can send over MAPI (RopTransportSend) ([release notes](releases/v10.16.3.md)).
- **v10.16.2** — Cached-mode desktop clients receive events and contacts made in webmail, CalDAV/CardDAV or ActiveSync ([release notes](releases/v10.16.2.md)).
- **v10.16.1** — Desktop calendar over MAPI keeps showing appointments after a server restart (named-property IDs stored per mailbox) ([release notes](releases/v10.16.1.md)).
- **v10.16.0** — Contacts over MAPI (desktop clients, online and cached mode: list, create, change, delete) and sending from the desktop client fixed ([release notes](releases/v10.16.0.md)).
- **v10.15.1** — Code audit fixes: no DKIM-signed junk forwards by transport rules, container ownership hardened, delete right for \Deleted, system folders protected over IMAP, concurrent writes (meeting replies, JMAP, quota) fixed ([release notes](releases/v10.15.1.md)).
- **v10.15.0** — Webmail: "Durchsichtigkeit der Bereiche" setting with a glass effect; desktop calendar over MAPI: message status, depth and the client's own time zone definition ([release notes](releases/v10.15.0.md)).
- **v10.14.1** — Desktop clients over MAPI: a newly saved appointment has its server-assigned IDs right after saving (likely cause of the remaining "calendar cannot be read" message); the debug log names missing properties ([release notes](releases/v10.14.1.md)).
- **v10.14.0** — Desktop clients over MAPI save appointments without the "calendar cannot be read" message (Freebusy Data folder); SSO hardening (single-tenant, https, address checks) and fixes; MFA and passkey sign-in fixes (expired step, re-authentication choices, authenticator setup in the BCP); branding page in three sections; IP countries in attack protection ([release notes](releases/v10.14.0.md)).
- **v10.13.0** — Log forwarding to a SIEM (syslog/webhook, ECS); trace id and schema 2 for mail flow, recorded SMTP rejections; configurable log retention; retention evidence (batch audit, preview, alert mail, export hashes, S3 Object Lock); LDAP bind password encrypted; BCP display size per admin and wider pages ([release notes](releases/v10.13.0.md)).
- **v10.12.1** — Removing a permission takes effect on every protocol (MAPI re-check, JMAP push, IMAP IDLE, owner deactivation); movable BCP dashboard cards; masked failed-login names in logs; Messages attached to drafts in desktop clients over MAPI are sent; tighter limits for the availability endpoint and REST free/busy; legacy events with an unknown classification are private ([release notes](releases/v10.12.1.md)).
- **v10.12.0** — Shared calendars, deleted appointments and colleagues' free/busy for desktop clients over MAPI; acknowledge errors in the admin panel; free/busy visible within the domain; clearer webmail and admin panel ([release notes](releases/v10.12.0.md)).
- **v10.11.1** — Replies and forwards from desktop clients over MAPI, faster folder switch, RTF-only notes, admin panel fixes ([release notes](releases/v10.11.1.md)).
- **v10.11.0** — Calendar for desktop clients over MAPI: own calendars, appointments and series, meetings, cached mode ([release notes](releases/v10.11.0.md)).
- **v10.10.18** — Desktop clients over MAPI start and load mail; shared mailboxes appear automatically; folder deletion and replies work ([release notes](releases/v10.10.18.md)).
- **v10.10.17** — Clearer refusal for help desk on accounts with access to an admin mailbox or calendar ([release notes](releases/v10.10.17.md)).
- **v10.10.16** — Calendar printing prints the whole calendar; security fixes for SMTP, IMAP, ActiveSync, JMAP, admin rights and deployment ([release notes](releases/v10.10.16.md)).
- **v10.10.15** — Conversation view like Outlook and Gmail: one expandable row per conversation, incl. own sent replies; conversations from reply headers ([release notes](releases/v10.10.15.md)).
- **v10.10.14** — Quote-line hint text names the option by its full label in all languages ([release notes](releases/v10.10.14.md)).
- **v10.10.13** — Bounce notices to alias addresses are stored and forwarded once; English quote-line hint ([release notes](releases/v10.10.13.md)).
- **v10.10.12** — Reply and forward options like Outlook (include, indent, quote line, attach, none); POP3 pre-login timeout; fewer outbound lookups; gateway connection knobs passed through ([release notes](releases/v10.10.12.md)).
- **v10.10.11** — Remote wipe reaches the phone at once; JMAP push limits; IMAP FETCH range merge; IMAP/POP3 login and lock fixes; bounce notices retried; Synology Redis AOF ([release notes](releases/v10.10.11.md)).
- **v10.10.10** — IMAP/POP3 survive connection resets and close connections for good; admin reset removes the recovery address; scheduled mails keep attachments; ActiveSync and JMAP request caps ([release notes](releases/v10.10.10.md)).
- **v10.10.9** — Import .ics files (drop on the calendar, button on mail attachments); external images in replies and forwards ([release notes](releases/v10.10.9.md)).
- **v10.10.8** — Port 25 no longer locks up after a connection burst: refused connections are closed for good ([release notes](releases/v10.10.8.md)).
- **v10.10.7** — DKIM key rotation without outage, CalDAV/CardDAV delta sync, safer restores, spam filter resilience, calendar and contacts fixes ([release notes](releases/v10.10.7.md)).
- **v10.10.6** — DNS blocklist works again, MAPI share revocation takes effect at once, S/MIME no longer claims protection it does not give, large restores keep folders and flags ([release notes](releases/v10.10.6.md)).
- **v10.10.5** — Quarantine entries older than 90 days are removed, attempt and rate counters can no longer block for good ([release notes](releases/v10.10.5.md)).
- **v10.10.4** — UIDNEXT per folder (IMAP), renamed folders sync correctly in every client ([release notes](releases/v10.10.4.md)).
- **v10.10.3** — No attachment download from a deactivated delegating owner, no NDRs to forged port-25 senders, locked folder recount on every path ([release notes](releases/v10.10.3.md)).
- **v10.10.2** — Audit fixes: indexes for the stored-file reference check, backup retention and export paging, a new UIDVALIDITY for recreated mailboxes, no relay through port 25 ([release notes](releases/v10.10.2.md)).
- **v10.10.1** — New-mail notice with an envelope instead of the e-mail emoji (drawn like a camera on Windows); settings folder icons as in the folder pane ([release notes](releases/v10.10.1.md)).
- **v10.10.0** — Drag & drop of mails between the own mailbox and shared / delegated mailboxes in the webmail, with rights checks on both sides, quota and audit ([release notes](releases/v10.10.0.md)).
- **v10.9.10** — Folder counters (unread / total) are recounted after every change and repaired at start; the webmail no longer shows read mails as unread ([release notes](releases/v10.9.10.md)).
- **v10.9.9** — Certificate chips show per protocol Standard / per name / off; several mail domains with their own certificates per protocol, client settings per domain and login host, HTTPS checked per name ([release notes](releases/v10.9.9.md)).
- **v10.9.8** — The certificate page no longer warns that IMAP/SMTP serve another certificate when those protocols have their own certificate (imap./smtp.<domain>) ([release notes](releases/v10.9.8.md)).
- **v10.9.7** — Smaller fixes from the 10.9.6 review: no lost Web Push, newly shared mailboxes pushed over WebSocket, database errors no longer count as failed logins, current mailbox sizes in the admin list ([release notes](releases/v10.9.7.md)).
- **v10.9.6** — Fixes from the 2026-12-13 audits: attempt limits no longer bypassable by parallel requests, password change revokes app passwords, S/MIME keeps its header and is virus-scanned, no lost transport-rule redirects, JMAP mailbox delete keeps mail, drafts never overwrite another device, and much lower load for Outlook, IMAP, ActiveSync and greylisting ([release notes](releases/v10.9.6.md)).
- **v10.9.5** — Mail ports choose the certificate by host name (SNI): `imap.` / `smtp.` certificates and the `mail.` certificate work side by side ([release notes](releases/v10.9.5.md)).
- **v10.9.4** — Fixes: a trusted `imap.` certificate on IMAP no longer shows as mismatch (and the fix button no longer moves IMAP back), password change with a lockout against guessing, a database error no longer replaces the loaded certificate, folder delete / EXPUNGE / MOVE never touch mail that changed meanwhile, no SMTP freeze on long lines, identical alert mails no longer dropped ([release notes](releases/v10.9.4.md)).
- **v10.9.3** — Fixes from a code audit: the full backup includes shared and deactivated mailboxes, `/owa/` open redirect closed, EMS mailbox commands apply the mailbox rules, no duplicate mail after storage hiccups, no lost bounces, IMAP loads less per command ([release notes](releases/v10.9.3.md)).
- **v10.9.2** — Fixes for per-protocol certificates: `imap.` / `smtp.` / `pop.` names count as a match on the mail ports, the fix button moves only the protocols that warn, HTTPS stays green when another certificate serves the public name per SNI ([release notes](releases/v10.9.2.md)).
- **v10.9.1** — Security fixes from the 2026-12-12 audit: bounded calendar recurrence, iTIP and IMAP/JMAP/POP3/DAV/ActiveSync limits, bodies read after login; a `JWT_SECRET` with `CHANGE-ME` stops the start — **check before updating** ([release notes](releases/v10.9.1.md)).
- **v10.9.0** — One certificate per protocol (SMTP, IMAP, POP3, HTTPS) with green/grey switch badges, detection of reverse proxies in front of CoreMail with concrete hints, TLS passthrough with PROXY protocol, Helm `ingress.mode` ([release notes](releases/v10.9.0.md)).
- **v10.8.3** — External clients show `imap.<domain>` / `smtp.<domain>` of the mailbox's domain when those names point to the server and the certificate covers them ([release notes](releases/v10.8.3.md)).
- **v10.8.2** — Fixes: two-factor setup behind a shared client address, HTTPS serves the certificate switched on for it, no second Let's Encrypt order, HTTPS warning checks the public endpoint ([release notes](releases/v10.8.2.md)).
- **v10.8.0** — Wait time after failed web logins: from the third failed attempt the login page waits 5, 10 … 30 seconds, counted per account and client address ([release notes](releases/v10.8.0.md)).
- **v10.7.0** — Webmail in three columns: app rail plus folder, list and content cards, no top bar or ribbon, notifications panel, petrol as default colour ([release notes](releases/v10.7.0.md)).
- **v10.6.1** — Fix: Let's Encrypt certificates can be ordered again (setup wizard and BCP) ([release notes](releases/v10.6.1.md)).
- **v10.6.0** — Authentication: MFA policy with per-user exceptions and admin grace, remember device, passkeys, self-service password reset with recovery address, self-registration, Let's Encrypt in the setup wizard ([release notes](releases/v10.6.0.md)).
- **v10.5.0** — Attack protection (lock list with unlock, block list for all services, repeat-offender blocking, notifications), per-account send limits, hardened web server, MFA enforcement and a local first domain in the setup wizard ([release notes](releases/v10.5.0.md)).
- **v10.4.2** — Setup wizard in five steps with a secrets download, a one-click certificate card on the dashboard and a restart button in the admin panel ([release notes](releases/v10.4.2.md)).
- **v10.4.1** — No init container: the main container prepares secrets and configuration itself; the other containers wait for their files ([release notes](releases/v10.4.1.md)).
- **v10.4.0** — Setup assistant: three-command deployment from a single Compose file, secrets generated automatically, a guided setup wizard (domain, administrator, backup of secrets, DNS, certificate) and Compose files without required parameters ([release notes](releases/v10.4.0.md)).
- **v10.3.0** — An admin MCP interface (off by default, personal read/write tokens with the admin's own rights), a regrouped branding page with one logo upload and a favicon made from it, neutral wording throughout, and a shorter README ([release notes](releases/v10.3.0.md)).
- **v10.2.0** — A new webmail shell (one simplified toolbar, floating panes, background pictures, favourites, date groups, mail templates), search suggestions from the whole mailbox, growing tables in mail, calendar events drawn by "show as", retention policy fixes and message trace details in the BCP ([release notes](releases/v10.2.0.md))
- **v10.1.0** — A calmer compose area (raised card, Send as the only accent split button top left, formatting bar at the bottom)
- **v10.0.0** — **room and equipment resources are removed**; use a shared mailbox or a shared calendar instead. Room data is deleted at start after a mandatory backup — **breaking, read the [upgrade notes](releases/v10.0.0.md) before upgrading**.
- **v9.5.1** — Fix for a false MAPI HTTPS warning ([release notes](releases/v9.5.1.md)).
- **v9.5.0** — ActiveSync phones sync calendar, tasks, notes and contacts both ways, a CalDAV task list for Apple Reminders / Thunderbird / DAVx⁵, contacts with several addresses and phone numbers plus contact groups, folder permissions with roles (also as IMAP ACL), admin roles limited to domains, cached mode for desktop clients over MAPI, profile photos, an accessible and responsive webmail and DMARC alignment by the Public Suffix List ([release notes](releases/v9.5.0.md)).
- **v9.4.0** — Desktop mail clients connect again via **MAPI over HTTP** (opt-in, online mode), protocol access switches per server, domain and mailbox, ActiveSync 12.1/14.0/14.1, realtime push with an installable webmail (PWA, Web Push), a redesigned webmail (inline compose with draft tabs, calendar with series exceptions and scheduling assistant, tasks and follow-up flags), mailbox management (auto-mapping, sent copies, mail flow), roaming personal settings, webmail policies, sender lists and spoofing settings, and TLS 1.0/1.1 for old clients as an opt-in ([release notes](releases/v9.4.0.md)).
- **v9.3.0** — Branding (name, colours, logo, login page), Let's Encrypt that works behind NAT with mail certificates applied instantly, shared and delegated mailboxes in the webmail folder pane, backup restore from stored archives plus a recommended backup schedule ([release notes](releases/v9.3.0.md)).
- **v9.2.0** — Accessible dark mode (WCAG 2.2 AA) in webmail and admin panel, every BCP function reviewed and fixed, ClamAV settings with EICAR self-test ([release notes](releases/v9.2.0.md)).
- **v9.1.0** — Shared and delegated mailboxes in IMAP clients (`Shared/`, `Other Users/`), full RFC 5256 REFERENCES threading, recover deleted items in shared mailboxes, Helm chart tested on a real cluster ([release notes](releases/v9.1.0.md)).
- **v9.0.0** — OWASP security hardening (shared lockout, HttpOnly refresh cookies, DMARC enforcement, ReDoS/DoS limits, encrypted backups, fail-closed schema sync); extended mail logic (DSN, CHUNKING, SMTPUTF8, QRESYNC, SORT/THREAD, quota levels, recover deleted items, server drafts with undo send); Thunderbird/Apple auto setup; Docker Compose variants minimal/standard/full; Helm chart 2.0.0; verified end to end in both storage modes ([docs/e2e.md](e2e.md)). **Breaking — read the [upgrade notes](releases/v9.0.0.md) before upgrading**

## Notes

**Note on desktop clients** (since v9.4.0): desktop mail clients can connect via **MAPI over HTTP** — opt-in (protocol switch `mapi`, **off by default**), online and **cached mode** (cached mode since v9.5.0), Basic authentication over HTTPS (no NTLM; an app password when MFA is enabled), setup guide in [docs/mapi.md](mapi.md). EWS stays removed. Without it, set the client up as an **IMAP** account, with calendar + contacts via CalDAV/CardDAV (a CalDAV synchronizer plugin; or Apple Calendar, Thunderbird Lightning).

**Note (since v5.6.0)**: The OAuth2 authorization server under `/oauth2/*` has been removed entirely — in practice, XOAUTH2 has no mainstream client UI support for third-party servers. JWT is back on HS256 (`JWT_SECRET`). REST API + MWA/BCP use session JWTs via `/auth/login`; mail clients use app passwords.

**Note (since v5.6.1)**: Distribution groups have been removed — modern teams use Shared Mailboxes (with aliases) for team mailboxes, or external listserv tools (Mailman, listmonk) for pure outbound distribution lists.

## Highlights by release line

### v10.x

| Version | Highlights |
|---------|-----------|
| **v10.8.3** | **Server names per mail domain.** Webmail → Settings → External clients and the Apple profile show `imap.<domain>` / `smtp.<domain>` for the mailbox's domain when the A record points to this server and the IMAP / SMTP certificate covers the name; otherwise the configured name stays. Follows DNS changes within 5 minutes. |
| **v10.8.2** | **Fixes.** Two-factor setup no longer fails with "too many attempts" when many users share one client address; a replaced setup and a wrong code are explained. With several certificates for one host name HTTPS serves the one switched on for HTTPS; the dashboard no longer offers Let's Encrypt again and a second order for covered names is refused. The HTTPS warning checks what clients get at the public host name, whoever terminates TLS. (10.8.1 was not published.) |
| **v10.8.0** | **Wait time after failed web logins.** From the third failure of one account from one client address the next attempt has to wait 5, 10, 15 … up to 30 seconds (webmail and admin panel, password and MFA step); countdown on the login pages; three new `MAIL_AUTH_DELAY_*` settings. Account and IP locks unchanged. |
| **v10.7.0** | **Webmail in three columns.** App rail with notifications, settings and profile; folder, list and content cards; selection bar, in-card toolbars for calendar and contacts, notifications panel, petrol default colour — [release notes](releases/v10.7.0.md) |
| **v10.6.1** | **Fix.** Let's Encrypt certificate order works again with passkeys loaded (one copy of the ASN.1 libraries) — [release notes](releases/v10.6.1.md) |
| **v10.6.0** | **Authentication.** BCP group Authentifizierung, MFA policy (all users / admins / per user, admin grace ≤ 14 days), remember device, passkeys (passwordless, off by default), password reset with recovery address and second factor, self-registration with approval and invite codes, wizard certificate step, attack-protection page fixes — [release notes](releases/v10.6.0.md) |
| **v10.5.0** | **Attack protection.** Locked IPs/accounts with unlock, block and exception lists for all services, escalating auto-block, admin notifications, all protocols in the attack dashboard, send limit per account, HTTP timeouts and connection caps, MFA enforcement, setup wizard starts with example.local — [release notes](releases/v10.5.0.md) |
| **v10.4.2** | **Slimmer setup wizard and restart button.** Secrets download instead of shell commands, DNS and certificate steps moved to the admin panel, one-click Let's Encrypt card on the dashboard, "CoreMail neu starten" under Server & Health — [release notes](releases/v10.4.2.md) |
| **v10.4.1** | **No init container.** The coremail container creates ./secrets and the bundled configuration on its first start; PostgreSQL, Redis and optional services wait for their files. Update with --remove-orphans — [release notes](releases/v10.4.1.md) |
| **v10.4.0** | **Setup assistant.** Three commands to deploy (download one Compose file, `docker compose up -d`), secrets generated into `./secrets`, setup token in a file, guided setup wizard with DNS check and certificate, every Compose variant without , Helm chart generates missing secrets — [release notes](releases/v10.4.0.md) |
| **v10.3.0** | **Admin MCP interface and branding page.** `/mcp` for MCP clients (switch under Infrastruktur, off by default; personal tokens read or read/write, same role and domain scope as the admin panel, every call audited), branding page with one logo upload, favicon generated from the logo and one save bar, legacy TLS card renamed, neutral wording in texts and docs — [release notes](releases/v10.3.0.md) |
| **v10.2.0** | **New webmail shell.** One simplified toolbar for mail, calendar and contacts, floating panes over optional background pictures, favourites and date groups, mail templates, search suggestions from the whole mailbox (trigram index), table size picker and "+" handles to grow tables, calendar events drawn by "show as" (out of office purple), scheduling assistant removed, retention policy fixes, message trace detail panel (processing steps, MX route, hops) — [release notes](releases/v10.2.0.md) |
| **v10.1.0** | **New compose area.** Raised card, "Senden" as the only accent split button top left (send later, importance, options), quiet icons, address rows with avatar chips, text limited to 72 characters per line, formatting bar at the bottom (can be hidden, remembered). |
| **v10.0.0** | **Room and equipment resources removed** (Breaking). Room and equipment mailboxes, their bookings and their own mailboxes are deleted at start after a mandatory pg_dump to `/data/backups` (retired tables only; any other data loss is still refused); mail to former room addresses gets `550 5.1.1`; room attendees are invited like people; `/admin/resources`, EMS `resource-mailboxes` and `/calendar/rooms` answer 404. Use a shared mailbox or a shared calendar instead. Helm chart 3.0.0 (`app.schemaSync.backupClaim` or `skipBackup` for the rollout when rooms exist). |

### v9.x — Security Hardening & Mail Logic

| Version | Highlights |
|---------|-----------|
| **v9.5.1** | **Bug fix.** "Protocols & services" no longer shows a false MAPI HTTPS warning when port 443 serves a valid certificate by SNI; clearer label for the optional TLS 1.0/1.1 switch. |
| **v9.5.0** | **ActiveSync calendar / tasks / notes / contacts, folder permissions, domain-scoped admins, MAPI cached mode.** ActiveSync Calendar, Tasks, Notes and Contacts classes both ways (EAS 12.1–14.1); CalDAV task list (VTODO); contacts with several values and contact groups (CardDAV), note categories; per-folder permissions (webmail, BCP, REST, IMAP ACL); admin roles limited to domains with redaction of other domains; MAPI cached mode (ICS download / upload, client IDs kept, conflict detection); profile photos; rooms answer mailed invitations, recurring room invitations checked per occurrence; accessible and responsive webmail; BCP edit side panel, IDN display; backups with contact groups, restore keeps the received date; DMARC alignment by the Public Suffix List. Helm chart 2.3.0. |
| **v9.4.0** | **Redesigned webmail, MAPI over HTTP, protocol access switches.** MAPI over HTTP for desktop mail clients (opt-in, online mode, Basic over TLS); protocol access switches per server / domain / mailbox; ActiveSync 12.1 / 14.0 / 14.1; realtime events (IMAP IDLE, JMAP push, webmail live refresh, Web Push, installable webmail); webmail with app rail, command bar, inline compose with draft tabs, slim compose (formatting bar, name check, accessibility check, sensitivity); calendar (series exceptions, scheduling assistant, rooms, show-as, reminders), tasks and follow-up flags; mailbox management (auto-mapping, sent copies, mail flow, access audit); roaming personal settings; webmail policies; sender lists, spoofing and API rate-limit settings; TLS 1.0/1.1 for old clients (opt-in) and device relay; certificate private keys encrypted at rest. The webmail / REST recipient limit now follows the SMTP maximum recipients (default 100). |
| **v9.3.0** | Branding (product name, colours, logos, favicon, login page; SVG sanitiser); Let's Encrypt fixed (no hairpin NAT needed, real error reasons, pre-flight, staging) and mail-protocol certificates applied on assignment with startup repair and per-port served-certificate view; shared/delegated mailboxes in the webmail folder pane; backup restore from stored archives, system backup (pg_dump), recommended schedules; scanner detection hides rspamd/ClamAV settings when not deployed. 2,462 tests; e2e MinIO 166/166, filesystem 153/153. |
| **v9.2.0** | WCAG 2.2 AA colour tokens for light/dark mode in webmail and BCP (theme-guard test); every BCP function reviewed live and fixed (SMTP connection limits applied, last-admin guard, backup retention, partial settings saves); ClamAV policy settings, status and EICAR self-test; release notes from CHANGELOG.md. 2,176 tests; e2e MinIO 135/135, filesystem 130/130. |
| **v9.1.0** | Shared Mailboxes and delegated mailboxes over IMAP (`Shared/`, `Other Users/` namespaces, real ACL rights, live revocation); References header stored + full RFC 5256 THREAD=REFERENCES; recover deleted items in shared/delegated mailboxes; shared mailbox quota; Apple profile ticket for iOS; Helm chart 2.0.1 tested on kind (`scripts/k8s-e2e.sh`); backup RBAC hardening. 2,021 tests; e2e MinIO 135/135, filesystem 130/130. |
| **v9.0.0** | **OWASP hardening + extended mail logic** (breaking). Four-area OWASP/ASVS audit and two review rounds, all findings fixed with tests. Shared web/mail lockout, HttpOnly refresh cookies, SSE tickets, DMARC/SPF on the real session with local-domain anti-spoofing, ReDoS-safe rules, pre-auth DoS limits, SSRF guards, HMAC audit exports, encrypted backups, fail-closed schema sync, hardened containers, signed CI images. SMTP DSN/CHUNKING/SMTPUTF8, 48 h retries with delay DSN; IMAP QRESYNC/SORT/THREAD/ACL/COMPRESS; quota levels, recover deleted items (30 d), OOF once per period, server drafts + undo send; webmail shortcuts, undo, search operators; BCP permission map + list pattern; Thunderbird autoconfig + Apple profile; compose variants minimal/full; Helm 2.0.0. 1,894 tests; e2e MinIO 135/135, filesystem 130/130. |

### v8.x — Protocol Conformance

| Version | Highlights |
|---------|-----------|
| **v8.0.0** | **Protocol conformance** (breaking). Every protocol reviewed against its RFC/MS specification and Clean Code; all findings fixed with tests. SMTP per-recipient relay results, verified smarthost TLS, RFC 3464 bounces; IMAP per-session sequence numbers, modified UTF-7; POP3 atomic QUIT + maildrop lock; JMAP full sender policy, paged `/changes`; CalDAV/CardDAV discovery + filters; ActiveSync 14.1 (AirSyncBase, ItemOperations, Search, MeetingResponse, mandatory policy key, remote wipe). Local storage on a Docker volume, S3 with TLS, `coremail storage migrate`. Credential changes close open sessions immediately. New Helm chart 1.0.0. End-to-end tested (MinIO 131/131, filesystem 126/126). |

### v7.x — Secure by Default

| Version | Highlights |
|---------|-----------|
| **v7.0.0** | **Secure by default** (breaking). Mail clients: app passwords required with two-factor authentication, credentials only after TLS (IMAP STARTTLS, POP3 STLS, SMTP 587), shared brute-force lockout. Web/admin: hashed rotating sessions with revocation, hardened MFA (backup codes, WebAuthn, encrypted TOTP), RBAC per area, setup token, `TRUST_PROXY`, no crashes on bad requests. Original messages stored and served byte-exact, atomic UID/modSeq allocation. New: OIDC SSO, LDAP/AD login + sync, certificate auto-renewal, out-of-office replies, S/MIME verification, IMAP SEARCH/literals, CalDAV REPORT + recurring events, quarantine release. Removed: EWS. MinIO image now `pgsty/minio` (pinned). End-to-end tested (95/95). |

### v6.x — Security & Cleanup

| Version | Highlights |
|---------|-----------|
| **v6.0.0** | **Security and cleanup release** after a full code review. Fixed: token handling (refresh tokens no longer accepted as access tokens, bad tokens no longer crash services), JMAP prototype pollution, Bcc leak and delegation scope, XSS in Shared Mailboxes, cross-mailbox access (inbox rules, EWS ResolveNames), SMTP command injection after oversized DATA, IMAP UID FETCH/STORE/EXPUNGE, lost ActiveSync/EWS mail, DKIM for ports 465/587, spam-filter connection stage, retention by delivery time. Removed: unused storage-api, PowerShell stub, dead BCP pages, OpenTelemetry modules. EWS has its own switch. Automated tests for every fix. |

### v5.x — IMAP4rev2 + RFC Compliance + Stack Slim-down

| Version | Highlights |
|---------|-----------|
| **v5.9.0** | **English-only repository**: README, CHANGELOG, docs, code and infra comments, CLI output in English; German README kept as `README.de.md`. Ships the v5.8.0 features as the first published image (`magpeek/coremail-app:5.9.0`). |
| **v5.8.0** | **Admin CLI `coremail`** (new package `cli`, in the image at `/usr/local/bin/coremail`): list, create and delete users/mailboxes/Shared Mailboxes; enable/disable SMTP/IMAP/POP3/JMAP/EWS connectors, listener ports/TLS; SMTP banner; certificates (self-signed, Let's Encrypt, activate, renew). **New `docker-compose.yml`**: only the necessary parameters, mandatory values with startup-abort check, `setup.sh` generates the `.env`. |
| **v5.7.1** | **JMAP server** — new package `jmap-server` (port 3006): RFC 8620 Core, 8621 Mail (Mailbox/Email/Thread/Identity/EmailSubmission/SearchSnippet/VacationResponse), 8887 WebSocket, 9404 Blob, 9425 Quota, 9670 Principals/Sharing, 9749 VAPID. Discovery `/.well-known/jmap`, push via EventSource + WebSocket, toggle in the BCP (default on). See [docs/jmap.md](jmap.md). |
| **v5.7.0** | Build hardening: pnpm pinned to 11, 70 stale `src/*.js` artifacts removed, `noEmit` in frontend tsconfigs. |
| **v5.6.1** | **Distribution groups (DistributionGroups) removed entirely** — rarely used; the use case is better served by Shared Mailboxes (team mailboxes) or an external listserv tool. Schema drop of 2 tables + enum, BCP page removed, EMS cmdlets removed. |
| **v5.6.0** | **OAuth2 / Modern Auth removed entirely from the stack** (~970 LOC + 4 Prisma tables). XOAUTH2 has no mainstream client UI for third-party servers. JWT back on HS256 (`JWT_SECRET`). Mail clients use app passwords, MWA/BCP session JWTs. |
| **v5.5.0** | **IMAP4rev2** (RFC 9051) compliance: STARTTLS + AUTHENTICATE SASL + UNSELECT + ID. Decision against XOAUTH2 documented. |
| **v5.4.0** | Desktop client setup simplified: IMAP account, calendar/contacts via CalDAV/CardDAV. |
| **v5.3.5** | IMAP FETCH completely rewritten: ENVELOPE bug fixed (NIL lists, RFC 3501 §7.4.2), real BODYSTRUCTURE instead of BODY[TEXT], INTERNALDATE, BODY[]/BODY[HEADER]/BODY.PEEK[*]/RFC822 variants |
| **v5.3.1** | Complete IMAP command suite: CREATE, DELETE, RENAME, APPEND, COPY, UID COPY, MOVE, UID MOVE, SEARCH, UID SEARCH, CLOSE, CHECK. UID compound-dispatcher bug fixed. POP3 app-password + byte-stuffing fix. |
| **v5.2.19** | parseLine empty-quoted-string fix (`LIST "" "*"`) — Mac Mail/iOS Mail/Thunderbird could never fetch their folder list via LIST |
| **v5.2.18** | IMAP SPECIAL-USE + LSUB + NAMESPACE + STATUS for Mac Mail / iOS Mail |

### v3.18.x — Feature Polish & Production Hardening

| Version | Highlights |
|---------|-----------|
| **v3.18.40** | External clients setup page in the webmail (CalDAV synchronizer guide) |
| **v3.18.36** | Generic hostname auto-derive for all domains + image privacy banner hardened |
| **v3.18.30** | BigInt crash fix + audit toggle + audit translations |
| **v3.18.25** | Calendar invitations iMIP/iTIP (RFC 6047/5546) — accept/decline buttons in common mail clients |
| **v3.18.18** | CalDAV URL display in the share dialog + toolbar share button |
| **v3.18.14** | Calendar sharing with READ/WRITE permission + sidebar section "Shared with me" |
| **v3.18.11** | MWA Global Address Book (GAL browser) with tabs "My/Global address book" |
| **v3.18.10** | Image privacy banner — external `<img>` blocked until confirmed |
| **v3.18.7** | Audit log v2: filters + PDF + SHA-256 + stats + anomalies + meta-logging |
| **v3.18.5** | eDiscovery & Legal Hold removed entirely |
| **v3.18.4** | Signature rich-text editor (Tiptap) with images/links/fonts (10 fonts) |
| **v3.18.0** | Inbox rules with conditions, actions and exceptions — forward/redirect via BullMQ |

### v3.17.x — Infrastructure Consolidation

| Version | Highlights |
|---------|-----------|
| **v3.17.0** | Integrated HTTPS proxy (port 443, hot reload via Redis, BCP → SSL/TLS management) |
| **v3.16.6** | Recipient autocomplete in compose + resizable panels + view settings |
| **v3.15.0** | DNS hardening: trusted resolvers (8.8.8.8/1.1.1.1/9.9.9.9) + cross-validation |
| **v3.14.0** | Pentest fixes: SMTP brute-force protection + rate limiting + Fail2Ban + firewall |
| **v3.13.0** | SMTP audit: 5 critical bugs fixed + IANA time zones + webmail renamed to MWA |
| **v3.11.0** | Retention policies: DPT/RPT/personal tags + background retention worker |
| **v3.5.5** | MWA now served directly at `/` (instead of `/owa/`) |
| **v3.2.3** | Admin panel renamed: ECP → BCP, path `/ecp/` → `/bcp/` |
| **v2.1.19** | Grafana + Prometheus removed from the stack; Synology compose extended with rspamd + clamav |
