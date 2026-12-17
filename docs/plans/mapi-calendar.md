# Plan: calendar over MAPI for desktop clients (Outlook 2021/2024 LTSC)

Status: draft, 2026-12-17 — waiting for approval. Base: 10.10.17 (main). Blocked until Outlook LTSC connects over MAPI at all (user test 2026-12-17 failed).
Target version: **10.11.0** (MINOR: new, backwards-compatible protocol function; MAPI stays opt-in).

## Goal

A desktop client connected as an Exchange account over MAPI/HTTP shows and edits the user's
CoreMail calendars like any other client (webmail, CalDAV, ActiveSync). First scope (agreed
2026-11-19): own calendars read/write, series + exceptions, reminders, meeting invite / accept,
colleagues' free/busy. Later: contacts / tasks over MAPI, shared calendars.

## Where we start

- `packages/mapi-server` serves mail only. Folders come from the mail `Folder` table
  (`MailStore.listFolders`), messages are addressed by message-store UID, IDs in `ids.ts`.
- Named property IDs are registered per mailbox in memory (`props/named.ts`); their **values are
  not stored** ("accepted but not stored"). A calendar cannot work like that: Outlook writes many
  appointment properties and expects to read them back.
- Calendar data: `Calendar` / `CalendarEvent`; `icalData` is the source of truth, the columns are
  derived from it. Writers today: api-gateway `routes/calendar.ts`, CalDAV, ActiveSync
  `pim/calendar.ts` + `calendar-ical.ts`, `itip-inbound.ts`; each calls `announceCalendarChange`.
- Reusable: `@coremail/core/calendar` (parser), ActiveSync `pim/recurrence.ts`, `pim/timezone.ts`,
  `pim/calendar-ical.ts` (patch iCal + derive columns), storage `itip-reply.ts`, api-gateway
  `lib/imip.ts`. Old v5.2 code in git history (`packages/ews-server/src/mapi/rop/recurrence-pattern.ts`,
  `pim-properties.ts`, before 0d15c099) as a starting point only — the Open Specifications decide.
- Every spec statement below must be checked against MS-OXOCAL / MS-OXOSRCH / MS-OXCFXICS while
  building (the peer session can look up sections).

## Work packages

### P1 — Calendar folders in the hierarchy
- The user's own calendars appear below the IPM subtree: the default calendar as "Calendar"
  (container class `IPF.Appointment`), the others as subfolders of it.
- The store / Inbox / root carry `PidTagIpmAppointmentEntryId` (and the related special-folder
  entry IDs Outlook reads, MS-OXOSFLD) so Outlook finds the calendar instead of creating its own.
- Folder IDs: same scheme as database folders (hash of the calendar id, `ids.ts`).
- Create / rename / delete a calendar folder over MAPI = create / rename / delete a `Calendar`
  (the default calendar cannot be deleted).
- Shared / delegated logons: no calendar folders yet (later scope).

### P2 — Appointments readable
- Event message IDs: a new counter range (hash of the event id, like folders) — no schema change.
- Contents table + `OpenMessage` + `GetProperties*` for `IPM.Appointment`: subject, body, location,
  start / end (`PidLidAppointmentStartWhole` / `EndWhole`, `PidTagStartDate` / `EndDate`),
  all-day, busy status (`showAs`), sensitivity (`classification`), organizer / attendees
  (recipient table), `PidLidGlobalObjectId` / `CleanGlobalObjectId` from the iCal UID,
  sequence, reminders (`PidLidReminderSet` / `Delta` / `SignalTime` from VALARM), categories.
- Time zones: `PidLidTimeZoneStruct`, `PidLidAppointmentTimeZoneDefinitionStartDisplay` / `EndDisplay`
  / `Recur` from the iCal TZID (reuse `pim/timezone.ts`).
- Series: `PidLidAppointmentRecur` (RecurrencePattern + AppointmentRecurrencePattern) from RRULE,
  EXDATE and overrides; exceptions as embedded-message attachments (MS-OXOCAL exceptions).
  This is the hardest part and gets its own tests with byte fixtures.
- Named properties are resolved through the existing registry; the values are computed from the
  event, so restarts lose nothing.

### P3 — Appointments writable
- `CreateMessage` / `SetProperties` / `ModifyRecipients` / `SaveChangesMessage` / `DeleteMessages`
  / move between calendars in calendar folders → iCal object → `CalendarEvent` (columns derived the
  same way as ActiveSync / CalDAV), `announceCalendarChange` for owner + grantees.
- Exception attachments written by Outlook → overrides (RECURRENCE-ID) / EXDATE.
- **Property bag for what iCal cannot hold** (Outlook-only properties): additive schema —
  `MapiObject` gets `calendarEventId` (unique, cascade) and `props Bytes?` (the extra properties,
  serialized). The bag is dropped when another client changes the event (stored `changeKey` /
  `updatedAt` differs), so a webmail / CalDAV edit always wins over stale Outlook data.
- One writer for MAPI calendar writes in storage (`calendar/event-store.ts` or next to the
  ActiveSync code moved to storage) — no hand-built rows in the MAPI package.

### P4 — Cached mode and notifications
- ICS download / upload for calendar folders (Outlook runs cached by default, so this is part of
  the first scope). Change numbers for events: derived from `updatedAt` per event — design to be
  checked against the CnsetSeen rules (must grow monotonically; a separate counter column if not).
- Deletions: calendar events are hard-deleted today → tombstones needed for `IdsetDeleted`, or
  the "no longer in scope" path. Decision while building (additive table if needed).
- Notifications: subscribe to the `user:<id>:events` channel (`calendar`) → TableChanged /
  ObjectModified for calendar folders.

### P5 — Meetings
- Outgoing: Outlook submits `IPM.Schedule.Meeting.Request` / `.Canceled` / `IPM.Schedule.Meeting.Resp.*`
  through the Outbox → the submit path builds the iMIP mail (text/calendar METHOD REQUEST / CANCEL /
  REPLY, existing `lib/imip.ts` / `itip-reply.ts` logic) and updates the organizer's event.
- Incoming: an iMIP mail in the Inbox is served with the matching message class and the appointment
  properties, so Outlook shows Accept / Tentative / Decline; `itip-inbound.ts` already updates
  the calendar on REPLY.
- Accepting in Outlook creates / updates the attendee's own event (through the P3 writer).

### P6 — Free/busy of colleagues
Desktop clients with an Exchange account ask for colleagues' availability through the EWS
Availability service (address from Autodiscover), not over MAPI — to verify against the client's
behaviour and MS-OXWAVLS. EWS was removed in 7.0.0. Options:
- **a)** a minimal `/EWS/Exchange.asmx` that answers only `GetUserAvailability` (data from the
  existing free/busy logic, same domain only, Basic auth over TLS, MAPI switch governs it),
  everything else 404 / SOAP fault. New public endpoint → still MINOR.
- **b)** no free/busy in 10.11.0; the scheduling view shows "no information".

### P7 — Docs, tests, release
- `docs/mapi.md` (calendar section, limits), `docs/calendar*.md` cross-links, CHANGELOG `[Unreleased]`.
- Tests: memory store + `testing/mapi-client.ts` round trips (create → read → change in webmail →
  read again), recurrence / time zone byte fixtures, ICS state tests; e2e step `mapi` extended.
- Field test with a real Outlook 2021/2024 LTSC profile (user), then gate + independent review
  (protocol + permissions) + release after OK.

## Order and agents

P1 → P2 → P3 → P4 → P5 → P6 → P7. P2 (recurrence / exceptions) and P4 (ICS) on Opus xhigh;
P3 writer + review on Opus high; docs / gate on cheaper models.
A test release `10.11.0-rc.N` after P4 lets the user try Outlook with plain appointments early.

## Out of scope (10.11.0)

Shared / delegated calendars over MAPI, contacts / tasks / notes over MAPI, calendar permissions
dialog, rooms (removed in 10.0.0), RTF bodies.
