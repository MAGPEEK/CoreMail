# Calendar

CoreMail stores every event as one calendar object (`CalendarEvent.icalData`, iCalendar) plus a
few indexed columns (`dtStart`, `dtEnd`, `allDay`, `rrule`, `classification`, `showAs`, …). REST
(webmail), CalDAV and the iMIP mail path all read and write the same object, so a change made by
one client is seen by every other one.

## Event form (webmail)

| Field | Stored as |
|-------|-----------|
| Title, location, notes | `SUMMARY`, `LOCATION`, `DESCRIPTION` |
| Start / end, all-day | `DTSTART` / `DTEND` (all-day: dates, end exclusive) |
| Attendees | `ATTENDEE` + `attendees` column; adding one turns the appointment into a meeting (invitations are sent by the server) |
| Wiederholen | `RRULE` (presets or the full editor) |
| Anzeigen als | `TRANSP` + `X-MICROSOFT-CDO-BUSYSTATUS` (`FREE`, `TENTATIVE`, `BUSY`, `OOF`) and the `showAs` column |
| Erinnerung (+ per E-Mail) | `VALARM` `ACTION:DISPLAY` (+ `ACTION:EMAIL` to the owner) |
| Sichtbarkeit (privat) | `CLASS` + `classification` (`PRIVATE`: others see only "Beschäftigt") |
| Categories (event menu, 12.8) | `CATEGORIES` + the `categories` column, names as on contacts and notes; see below |

### Recurrence

The "Wiederholen" field offers presets derived from the chosen start date — *Jeden Tag*,
*Jeden &lt;Wochentag&gt;*, *Jeden Arbeitstag* (Monday–Friday), *Am &lt;n&gt;. Tag jedes Monats*,
*Jeden &lt;n&gt;. &lt;Wochentag&gt; des Monats* (the 5th week day of a month counts as the last one) and
*Jährlich am &lt;Datum&gt;* — and *Benutzerdefiniert …*: interval, week days, monthly/yearly on a
day or on the n-th week day, end never / after N occurrences / on a date. A rule written by
another client that the editor cannot show (e.g. `BYHOUR`) is kept unchanged unless the user
picks another one (`web-client/src/lib/recurrence.ts`).

Occurrences are expanded on the server in the event's time zone (`@coremail/core/recurrence`):
a weekly 10:00 Europe/Berlin meeting stays at 10:00 local time across daylight-saving changes.

### One occurrence or the whole series

Clicking an occurrence asks *Nur dieses Ereignis* / *Die gesamte Serie*.

* **Only this occurrence** — `PUT /api/v1/calendar/events/:id?occurrence=<original start>` writes
  an override (a `VEVENT` with `RECURRENCE-ID`, cloned from the series without
  `RRULE`/`RDATE`/`EXDATE`); title, time, location, notes, show-as and visibility can change.
  `DELETE …?occurrence=` adds an `EXDATE` to the series (and drops an override of that
  occurrence). `GET …?occurrence=` returns the occurrence as it is now.
* **Whole series** — the plain routes change the master `VEVENT`; overrides and `EXDATE`s are kept.

`RECURRENCE-ID` and `EXDATE` are written in the form of the series' `DTSTART` (date for all-day
series, local time with the series `TZID`, else UTC), so CalDAV clients match them to their
occurrence (`@coremail/core/calendar-exceptions`). Attendees receive a `REQUEST` or `CANCEL` for
just that occurrence (`RECURRENCE-ID`); series invitations carry the `EXDATE`s. 12.8.0: show-as and visibility belong
to the owner of the calendar. Changing only them (an occurrence or the series) mails nobody, does not count against the
send rate and does not raise `SEQUENCE`.

Overrides written by a CalDAV client (Thunderbird, Apple Calendar, DAVx⁵) are shown by the
webmail the same way. ActiveSync has no calendar folder in CoreMail (mail only), so occurrences
are not synchronised over EAS.

### Show as and free/busy

`POST /api/v1/calendar/freebusy` returns, per requested address, the busy time the caller may
see (storage `free-busy.ts`, shared with the meeting-time suggestions and the availability
service of MAPI clients, [mapi.md](mapi.md#freebusy-availability)):

- **Same domain (10.12)**: every colleague of the caller's own domain shows busy time — the busy /
  tentative / out-of-office blocks of all the colleague's own calendars, **without subject**.
  A Shared Mailbox of the domain has no calendar and shows as free.
- **Details** come only from the caller's own calendars and calendars shared with the caller (as
  since 3.18.17): the subject of public events; private events of others show no subject.
- **Other domains**: only calendars the user shared with the caller.
- Confidential events of others are always left out; an occurrence counts with the stricter
  classification of its series and its own override (a private occurrence of a public series is
  masked — in the event list too). The series class is the stricter of the stored column and the
  stored `CLASS` (10.12.1): an event saved before 10.12.0 with an unknown `CLASS` value is private.

`FREE` events do not block; `TENTATIVE` (or `STATUS:TENTATIVE`) is reported as `tentative`, `OOF`
as `oof`; `CANCELLED` events are left out. Users without access are returned with
`visible: false` — their availability is unknown, not free. At most 50 addresses per request, an
address requested more than once (case-insensitive) is answered once, and at most 2000 busy blocks
are returned per user (earliest first, as the availability service; 10.12.1). Addresses are looked up only among the
caller, the address-list users and Shared Mailboxes of the caller's domain (not hidden from the
address list) and users who shared a calendar with the caller; anything else — unknown, another
domain, inactive — is `found: false` (no directory enumeration). Meeting-time suggestions use the
same lookup.

### Meeting-time suggestions

The webmail no longer has a scheduling assistant (removed after 10.1: the event form shows only
the details form). The REST endpoints below stay for other clients.

`POST /api/v1/calendar/schedule-suggestions`
`{ attendees, start, end, durationMinutes, workingHoursOnly? }` (window ≤ 31 days)
merges the busy time of the organizer and the attendees
(`@coremail/core/free-busy`) and returns up to eight slots inside the organizer's working days
and hours (time zone of Settings → Region): slots where everybody is free first, then slots with
the fewest conflicts (tentative counts less than busy); `unknown` lists attendees without
free/busy access.

### Organizer's copy and attendee copies

Only the organizer's copy of a meeting sends invitation updates / cancellations — saved by the
organizer or by a delegate with write access to the organizer's calendar (`isOrganizerCopy`,
`storage/src/calendar/organizer-copy.ts`; own addresses and active aliases count). An attendee who
moves their copy of someone else's meeting changes only that copy and notifies nobody.

A delete cancels the meeting for everyone only when it hits the copy in the organizer's own calendar, or a meeting the
acting user organized in the calendar of somebody it does not invite (there is no other copy; `deleteCancelsMeeting`,
12.7.1). A delegate who organizes a meeting and deletes the copy of an invitee removes only that copy.

An invitee who deletes the meeting in the webmail (`DELETE /calendar/events/:id`, 12.7.1) declines it: the organizer
gets an iTIP `REPLY` with `DECLINED` (storage `declineOnDelete`; the same builder, quota, rate and queue as the mail
buttons; over a limit nothing is deleted). Only from the own calendar, and only while the event, the chosen occurrence or
some occurrence of the series is not over, not cancelled by the organizer and not declined already. When the reply cannot
be queued the event is gone all the same; the answer then has `organizerInformed: false` and the webmail says so.
`GET /calendar/events/:id` says who would be told (`deleteInforms`: `attendees`, `organizer` or `null`), the
confirmation shows it. CalDAV, ActiveSync and MAPI clients send their own replies: a delete there sends nothing, and
neither does the deletion of a whole calendar.

### Categories (12.8)

`CATEGORIES` of the calendar object, set for the whole event (`PUT /calendar/events/:id { categories }`, at most 50 names).
They are private to the owner: grantees do not see them (REST, CalDAV, MAPI) and cannot set them: REST answers 403; what a
grantee saves from a CalDAV or MAPI client keeps the owner's, and a new event is stored without any. An update of the organizer keeps the categories and the private
mark the invitee gave the own copy. The column `categories` mirrors the object and is written with the next change of
an event; readers take the names from the object. The webmail does not draw them in the grid.

### Rooms and resources (removed in 10.0.0)

CoreMail 10.0.0 removed room and equipment mailboxes completely: no resource mailboxes, no
bookings, no room picker in the event form, no `GET /calendar/rooms`, no `/admin/resources`.
A former room address is an unknown recipient (550 5.1.1). An attendee with
`CUTYPE=ROOM` / `RESOURCE` written by another client (e.g. a room of another organisation) is an
ordinary attendee: it is stored and invited like any other. The room tables — and the rooms'
own mailbox rows with their folders and messages — are removed by schema-sync after its
pre-migration dump — see [releases/v10.0.0.md](releases/v10.0.0.md)
for the upgrade notes.

### Reminders

The reminder of an event is the owner's `VALARM` (minutes before the start). *Auch per E-Mail*
adds an `ACTION:EMAIL` alarm addressed to the owner; CalDAV clients that support e-mail alarms
see it too. The webmail shows the reminder popup (and sends the reminder mail) from the leading
tab, once per occurrence — the same engine as task reminders (`useTaskReminders`). Reminders are
only returned to the calendar owner.

## Invitations (12.7)

An open mail with an iTIP `REQUEST` (own mailbox, not in Junk, calendar module on) shows the invitation with Accept,
Maybe and Decline. `POST /api/v1/mail/messages/:id/invitation { answer: ACCEPTED | TENTATIVE | DECLINED }`:

1. The answer counts against the send quota and the hourly send rate.
2. The event is written into the default calendar (or updated where it is) with the own PARTSTAT; a decline removes it.
3. The iTIP `REPLY` goes to the organizer through `smtp-outbound`, in German or English by the user's language.

The rules live in storage `calendar/invitation-response.ts` and are shared with the ActiveSync MeetingResponse:

- Refused: the user is the organizer, the stored event has another organizer, or the calendar holds a newer version with
  other times, or the organizer cancelled this version of the meeting (see below).
- "Newer" is SEQUENCE, then the DTSTAMP of the request, kept in the stored copy as `X-COREMAIL-REQUEST-DTSTAMP`.
- An invitation to one occurrence changes only that occurrence; without its series in the calendar it can only be declined.
- A calendar part whose time zone rules and dates would take long to work out is not read (protection against crafted mails).
- The version already answered keeps reminders, notes and exceptions; only the answer changes.
- A decline is remembered as the message keyword `$MeetingDeclined`.
- 12.7.1: an accepted invitation moves from the inbox to the deleted items once the event is stored and the reply queued
  (response `moved`). A failed move does not fail the answer.

Not included: invitations in shared mailboxes cannot be answered in the webmail.

### Answering in the calendar (12.8)

`POST /calendar/events/:id/response[?occurrence=] { answer }` answers a meeting that is already in the user's **own**
calendar, with the same code as the mail buttons (quota, rate, version check, `REPLY` through `smtp-outbound`; storage
`storedInvitation`). Only the own answer changes; a decline removes the event or that date. The answer to one date of a
series is a `REPLY` with `RECURRENCE-ID` and leaves the answer to the series alone.

- 404: not in an own calendar (write access to someone else's is not enough), or no such date.
- 409 `NO_INVITATION`: own meeting, cancelled, or not invited; 409 `INVITATION_REFUSED`: changed in between, nothing is sent.
- `organizerInformed: false`: stored, but the reply could not be queued.

The mail of the invitation stays where it is.

### Cancellations (12.7.1)

An iTIP `CANCEL` removes the event, or the occurrences it names, from the recipient's own calendar on delivery (storage
`calendar/invitation-cancel.ts`). The mail stays in the inbox. Every rule must hold, otherwise nothing changes:

- The mail does not go to Junk, and no inbox rule of the user files it in Junk or Trash or discards it: an event never
  vanishes without a mail that says why. With an admin forward without a local copy that mail is at the forward address.
- `From` holds exactly one address, the organizer named in the cancellation and in the stored event, and that address is
  authenticated (see [mail-security.md](mail-security.md)). The envelope sender does not matter.
- The recipient is a user mailbox, is named as an attendee, and is not the organizer.
- SEQUENCE is not older than the stored event, DTSTAMP not older than the request the copy was made from.
- One UID, one organizer, at most 50 occurrences. `RANGE=THISANDFUTURE` is ambiguous and ignored.

While the event is still in the calendar, the opened mail says that it is cancelled according to this message, asks to
check the sender, and offers *Aus dem Kalender entfernen* (`DELETE /api/v1/mail/messages/:id/invitation/event`), with the same organizer and version
checks but without the sender authentication: the user decides.

SEQUENCE and DTSTAMP of a cancelled meeting (not of single occurrences) are remembered for 90 days, also when the event was
not in the calendar: Redis `calendar:cancelled:<user>:<sha256 of UID and organizer>`. An invitation that is not newer is
then outdated and cannot be accepted; a new one can. Only a cancellation that meets the rules above counts. When Redis
cannot be reached nothing is refused.

At most 10 calendar parts and 1 MB of them are read per mail.

### Formatted text (12.7.1)

`DESCRIPTION` is plain text. The formatted version lives beside it in the calendar object as
`X-ALT-DESC;FMTTYPE=text/html` (max. 256 KB, no database column; `@coremail/core/ical`):

| Way in | Source |
|---|---|
| Invitation answered (webmail, ActiveSync), update, single occurrence | HTML of the mail, else `X-ALT-DESC` of the request; none when the invitation has no `DESCRIPTION`; answering again adds it to an event that has none and whose text is unchanged |
| `.ics` import | `X-ALT-DESC` of the file; an invitation attached to a mail also takes the HTML of that mail when it has a `DESCRIPTION` |
| CalDAV `PUT` | `X-ALT-DESC` of the client; dropped when the client changed only `DESCRIPTION` |
| ActiveSync, desktop mail protocol (MAPI) | not stored, plain text only |

Changing the description drops the HTML, whichever client does it. `GET /calendar/events/:id` returns it as
`descriptionHtml`, only to the owner of the calendar: the text comes from the owner's mail and may hold personal answer links.
Grantees see the plain text (REST `null`, CalDAV without `X-ALT-DESC`); what they change keeps the owner's formatting unless
they change the description. It is stored as received: every
reader must sanitize it. The webmail shows it through `sanitizeMailHtml()` like a mail, without external pictures.

## Event menu (12.8)

Right-click, long press where the browser sends one (Android), or the context menu key / Shift+F10 on an event
(`web-client/src/lib/calendarEventMenu.ts` decides which entries, `hooks/useEventMenu.tsx` runs them):

| Entry | Offered | Notes |
|---|---|---|
| Open, Print | always | prints this date only; a masked event prints as "Beschäftigt" |
| Accept, Decline, Maybe | someone else's meeting in the own calendar, not cancelled, not over | the check mark is the current answer |
| Reply, Reply all | there is an organizer / somebody else | never to oneself |
| Forward, Save as .ics | not for private events of others | `GET /calendar/events/:id/ics`, see below |
| Show as, Private | write access | mails nobody; confidential counts as private |
| Categorize | own calendar, category module on | the whole series |
| Duplicate | a calendar to write to | opens the form with the content, without people and categories; the changed dates of a series and the formatted text are not copied |
| Delete | write access | as before |

For a series, open and delete have one entry for this date and one for the series; the others open a submenu with the two.

`GET /calendar/events/:id/ics[?occurrence=]` is a copy nobody can answer: without attendees, `METHOD:PUBLISH` (or no
method without an organizer), never `REQUEST`; no reminders, categories, formatted text or `X-` properties. One date
of a series becomes a single event with its own `UID`. A grantee gets 403 for a private event (or a series with a
private date) and 404 for a confidential one.

`GET /calendar/events` carries what the menu needs: `categories`, `answer` / `seriesAnswer` (own calendar, absent when there
is nothing to answer), `replyTo`, `series` (values of the series when this date was changed) and `protected` (grantees).

## Calendar views

Free space: a click marks the day or time, a right-click opens the menu with "New event". A touch opens the form directly.

Tag, Arbeitswoche (work days of Settings → Kalender), Woche and Monat; *Heute* jumps to today.
*Tagesagenda* opens a side panel with the events of the selected day. Several calendars (own and
shared) are shown on top of each other; the sidebar hides single calendars.

Events are drawn by their *Anzeigen als* value (`lib/calendarShowAs.ts` + the
`.cm-show-*` rules in `index.css`): **Beschäftigt** (and no value) is a solid block in the calendar
colour; **Mit Vorbehalt** has diagonal stripes of the calendar colour over a light tint of it and a
solid left edge; **Frei** is the page surface with a border and left edge in the calendar colour;
**Abwesend** is always purple (independent of the calendar colour) with a dashed border. The colour
bar of the Tagesagenda follows the same rule; tasks shown in the calendar are not affected. Printed,
these events come out black on white (Abwesend keeps the dashed border).

## API summary

| Route | Purpose |
|-------|---------|
| `GET /calendar/events?start&end` | occurrences in the window (`recurrenceId`, `instanceId`, `showAs`; `reminder` for owners); window at most one year + a day, longer → 400 `RANGE_TOO_LARGE` |
| `GET /calendar/events/:id[?occurrence=]` | one event / occurrence for the form (`reminderMinutes`, `reminderByMail`) |
| `POST /calendar/events` | create (`showAs`, `reminderMinutes`, `reminderByMail`, `rrule`, `attendees`) |
| `PUT /calendar/events/:id[?occurrence=]` | change the series / one occurrence |
| `DELETE /calendar/events/:id[?occurrence=]` | delete the series / one occurrence |
| `POST /calendar/events/:id/response[?occurrence=]` | answer a meeting in the own calendar |
| `GET /calendar/events/:id/ics[?occurrence=]` | a copy as .ics file |
| `POST /calendar/freebusy` | free/busy per address |
| `POST /calendar/schedule-suggestions` | meeting-time suggestions |

Tests: `core/src/calendar/exceptions.test.ts`, `event-copy.test.ts`, `free-busy.test.ts`,
`api-gateway/src/routes/calendar.test.ts`, storage `calendar/organizer-copy.test.ts`,
`web-client/src/lib/recurrence.test.ts`; e2e `scripts/e2e/steps/dav.mjs`
(series exception via CalDAV ⇄ REST), `calendar.mjs` (event menu, cancellation), `rest.mjs` (meeting-time suggestions; `/calendar/rooms` is gone)
and `smtp.mjs` (a room address is an unknown recipient).
