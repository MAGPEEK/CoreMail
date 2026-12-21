# Plan: JMAP for Contacts and Calendars

Status: draft for decision, 2026-12-21. Basis: RFC 9610 (JMAP for Contacts, Proposed Standard),
draft-ietf-jmap-calendars-36 (1 Dec 2026, not yet an RFC), RFC 8984 / draft-ietf-calext-jscalendarbis-24
(JSCalendar), RFC 9553 / RFC 9555 (JSContact and its vCard mapping), RFC 9670 (Sharing), RFC 5546 / 6047 (iTIP / iMIP).
Only these specifications are used, no other implementation.

## Where we stand

- jmap-server serves Core, Mail, Submission, Vacation, WebSocket, Blob, Quota, Principals and Web Push.
  `docs/jmap.md` lists calendars and contacts as not included.
- Calendar events are stored as iCalendar text (`CalendarEvent.icalData`) plus derived columns
  (`storage/src/calendar/event-ical.ts` `columnsOf`). Exceptions are overriding VEVENTs in the same text.
  Parser, patcher, recurrence expansion and grantee masking exist in `core/src/calendar/`.
- Contacts are vCards with one writer (`storage/src/contacts/contact-store.ts`); every user has one
  implicit address book; contact groups have their own model but no single writer.
- Every protocol versions an item by `updatedAt` and records deletions as `DavTombstone` rows.
  CalDAV, ActiveSync and MAPI already follow this; JMAP must too, so a change in one client shows in all.

## Gaps that come first (stage 0)

These are needed by both features and are worth doing on their own:

1. **Principals leak other domains.** `Principal/get|query` lists the users and shared mailboxes of
   every hosted domain; GAL and the share dialogs show only the caller's domain. Limit principals to
   the caller's domain (plus what the caller already has access to). This is a fix for today, not
   only for calendars: release it as a PATCH right away.
2. **One calendar writer in storage.** Events are written in six places (REST routes, user route,
   CalDAV, ActiveSync calendar and meeting response, iTIP inbound; MAPI has `event-store.ts`).
   Move create / update / delete / move into `storage/src/calendar/event-store.ts` (columns via
   `columnsOf`, `updatedAt` guard, tombstones, `announceCalendarChange`, uid clash) and switch the
   callers. Same for contact groups (`contact-groups.ts` as the only writer).
3. **Access rules in storage.** `canAccessCalendar` / `listAccessibleCalendars` (api-gateway), the
   CalDAV copy (`getDavAccess`) and the MAPI copy (`calendarGrants`) become one storage module; the
   masking rule is core `granteeView` only (drop the weaker `maskEventForViewer`).
4. **iMIP sending in storage.** `api-gateway/src/lib/imip.ts`, `isOrganizerCopy` and the invitation
   send-rate check move to storage, so JMAP (and later CalDAV scheduling) can send invitations,
   updates and cancellations the same way the webmail does.
5. **Push for calendars and contacts.** `push/bus.ts` also subscribes to `user:<id>:events` and maps
   `calendar` / `contacts` events to JMAP type states; the Web Push type filter learns the new types.
6. **Feature switches.** JMAP honours `isWebmailFeatureEnabled(…, 'calendar' | 'contacts')` like
   CalDAV, ActiveSync and MAPI: capability absent from the session and account when off, no pushes.

Version: stage 0 is internal refactoring plus one fix, PATCH releases (10.24.x).

Status: items 1 (10.24.9) and 2-4 (10.24.10) are done. Items 5 and 6 need the JMAP contact and calendar
types that do not exist yet, so they are built with stage 1 (contacts) and stage 2 (calendars).

## Stage 1: JMAP for Contacts (RFC 9610)

The standard is final, so this can start after stage 0.

- **Capability** `urn:ietf:params:jmap:contacts` on the user's own account only (shared and
  delegated mailbox accounts get none in stage 1; contacts cannot be shared in CoreMail today).
  `maxAddressBooksPerCard: 1`, `mayCreateAddressBook: false`.
- **AddressBook**: one synthetic book per user, id `default`, name "Kontakte", `isDefault: true`,
  `isSubscribed: true`, `myRights` all true except `mayShare`/`mayDelete`, `shareWith: null`.
  `AddressBook/set` creates and destroys are refused with `forbidden`; name and sortOrder updates are
  refused too (no column) until a real address book model exists.
- **ContactCard**: get, changes, query, queryChanges, set, copy.
  - New converter `storage/src/contacts/jscontact.ts`: JSContact Card ↔ the stored vCard per RFC 9555,
    built on `contact-vcard.ts` (`applyContactCard` patches and keeps unknown vCard properties).
    Unknown JSContact properties with valid syntax are kept (as `JSPROP` per RFC 9555).
  - Contact groups appear as cards with `kind: "group"` and `members` (uids); unresolvable uids are
    kept.
  - Photos: `media` with `blobId` via the existing profile-photo checks (image type check is a MUST).
  - Writes only through `contact-store` / the group writer with the `updatedAt` guard.
  - `/changes` like CalDAV sync: count + newest `updatedAt` + tombstones of `contacts:<userId>`,
    30-day horizon, older states → `cannotCalculateChanges`.
  - Query filters and sorts of RFC 9610 section 3.3/3.4 (`created`, `updated` MUST; names SHOULD).
- **Tests**: converter round trips (vCard → JSContact → vCard keeps every property), CardDAV and JMAP
  editing the same card, groups, changes across deletes.

Version: new feature, MINOR (10.25.0).

## Stage 2: JMAP for Calendars, core

Built against draft-ietf-jmap-calendars-36. Decision A below says whether this waits for the RFC.

- **Capability** `urn:ietf:params:jmap:calendars`: limits `maxCalendarsPerEvent: 1`,
  `maxParticipantsPerEvent` = the existing attendee limit, `mayCreateCalendar: true` on the own account.
- **Accounts**: own calendars in the user's own account. Calendars shared with the user
  (`CalendarShare`) appear in a calendars-only account of the owner (RFC 9670 model: shared data
  lives in the sharer's account), with `myRights` from READ/WRITE. Shared mailbox accounts get no
  calendars; a delegated mailbox account shows the owner's calendars masked, as MAPI does.
- **Calendar**: get, changes (hash state, the table has no `updatedAt`), set (create / rename / color /
  sortOrder / destroy with `onDestroyRemoveEvents`, `calendarHasEvent` otherwise). `shareWith` maps to
  `CalendarShare` (READ → mayReadItems, WRITE → mayWriteAll), limited to the owner's domain like the
  webmail share dialog.
- **CalendarEvent**: get, changes, set, query (with `expandRecurrences`, bounded by
  `maxExpandedQueryDuration`), queryChanges, copy.
  - New converter `core/src/calendar/jscalendar.ts`: JSCalendar ↔ the stored iCalendar per
    draft-ietf-calext-jscalendar-icalendar, using `patchVEvent` so VTIMEZONE, X-properties and e-mail
    alarms survive; recurrence overrides ↔ RECURRENCE-ID VEVENTs via `core/src/calendar/exceptions.ts`.
  - Privacy: CLASS PRIVATE ↔ `private`, CONFIDENTIAL ↔ `secret`, with the existing `granteeView` masking.
  - `isOrigin` from `isOrganizerCopy`; the server sets `updated`/`sequence` on origin events.
  - Writes through the stage-0 event writer with the `updatedAt` guard.
- **ParticipantIdentity**: read-only list from the user's address and aliases (`set` → `forbidden`).
- **Not in stage 2**: per-user properties (alerts, `useDefaultAlerts`, keywords, colour per event),
  `CalendarEvent/parse`, availability, notifications, alerts push, scheduling messages (stage 3).
  Events created over JMAP in stage 2 send no invitations; the session says so via
  `sendSchedulingMessages` being refused with `invalidArguments`.

Version: MINOR (10.26.0).

## Stage 3: scheduling and the rest

- `sendSchedulingMessages`: REQUEST / CANCEL / REPLY through the stage-0 iMIP module, with the
  invitation send rate. Origin rules of the draft section on scheduling.
- `CalendarEventNotification` for changes made by others (not for private / secret events of others).
- `Principal/getAvailability` on `storage/src/free-busy.ts`, limited to the own domain.
- `CalendarAlert` push and per-user alerts / `useDefaultAlerts` (needs a per-user table: decision C).
- Optional: `CalendarEvent/parse` (`urn:ietf:params:jmap:calendars:parse`).

Version: MINOR (10.27.0).

## Decisions for the user

- **A. Calendars before the RFC?** draft-36 is in the RFC Editor queue but may still change; it also
  depends on two drafts (JSCalendar 2.0, the iCalendar mapping). Recommendation: do stage 0 and
  stage 1 (contacts) now; build stage 2 when the calendars RFC is out. Alternative: build stage 2
  now against draft-36, off by default behind its own switch, and adjust when the RFC appears.
- **B. Invitations over JMAP in the first calendar release?** Recommendation: no, stage 3. Clients
  that need invitations keep CalDAV or the webmail until then.
- **C. Own alarms per user on shared calendars?** The draft keeps alerts per user; CoreMail stores
  alarms in the shared iCalendar text. Recommendation: yes, but in stage 3 with a new table
  (user × event → alerts JSON); until then JMAP shows the stored alarms read-only.

## Risks

- The calendars draft can still change; code against it must be easy to adjust (converter isolated).
- Round trips must not lose data other clients wrote: every converter gets round-trip tests against
  real CalDAV / ActiveSync / MAPI payloads from the existing test fixtures.
- Recurrence expansion in queries must stay bounded (existing limits in `core/src/calendar/recurrence.ts`).
- The `jmap` protocol switch stays the gate; the new capabilities appear only when calendar / contacts
  are on for the user.
