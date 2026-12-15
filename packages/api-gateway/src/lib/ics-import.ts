/**
 * .ics import (webmail calendar drop, "In Kalender übernehmen" on a mail attachment):
 * splits an iCalendar file into one calendar object per UID — the master VEVENT with
 * its overrides (RECURRENCE-ID) plus only the VTIMEZONEs those VEVENTs reference — the
 * shape CalDAV stores (RFC 4791 §4.1: one UID per resource, no METHOD).
 * Pure; tests in ics-import.test.ts.
 */
import { getProperty, parseIcal, serializeComponent, serializeProperty, type IcalComponent } from '@coremail/core/calendar';

export interface IcsObject { uid: string; icalData: string }

/** TZIDs referenced by a component (any property's TZID parameter: DTSTART, DTEND, EXDATE, RDATE, RECURRENCE-ID, …). */
function referencedTzids(c: IcalComponent, out: Set<string>): Set<string> {
  for (const p of c.properties) if (p.params['TZID']) out.add(p.params['TZID']);
  for (const sub of c.components) referencedTzids(sub, out);
  return out;
}

/**
 * null: not an iCalendar file (no VCALENDAR). 'too-large': the stored objects would
 * exceed `maxOutputBytes` in total (checked before any object string is built —
 * one big VTIMEZONE referenced by many events must not multiply memory).
 * VEVENTs without UID get `newUid()`.
 */
export function splitIcsObjects(text: string, newUid: () => string, maxOutputBytes: number): IcsObject[] | 'too-large' | null {
  const root = parseIcal(text);
  if (!root || root.name !== 'VCALENDAR') return null;
  const zones = new Map<string, string>();
  for (const z of root.components.filter((c) => c.name === 'VTIMEZONE')) {
    const tzid = getProperty(z, 'TZID')?.value.trim();
    if (tzid && !zones.has(tzid)) zones.set(tzid, serializeComponent(z));
  }
  const groups = new Map<string, IcalComponent[]>();
  for (const ev of root.components.filter((c) => c.name === 'VEVENT')) {
    let uid = getProperty(ev, 'UID')?.value.trim();
    if (!uid) {
      uid = newUid();
      ev.properties.push({ name: 'UID', params: {}, value: uid });
    }
    groups.set(uid, [...(groups.get(uid) ?? []), ev]);
  }
  const head = ['BEGIN:VCALENDAR', ...root.properties.filter((p) => p.name !== 'METHOD').map(serializeProperty)];

  // sizes first, strings only when the total fits
  const plans: Array<{ uid: string; parts: string[] }> = [];
  let total = 0;
  for (const [uid, events] of groups) {
    const tzids = new Set<string>();
    for (const ev of events) referencedTzids(ev, tzids);
    const parts = [...head, ...[...tzids].flatMap((t) => zones.get(t) ?? []), ...events.map(serializeComponent), 'END:VCALENDAR'];
    total += parts.reduce((n, s) => n + s.length + 2, 0);
    if (total > maxOutputBytes) return 'too-large';
    plans.push({ uid, parts });
  }
  return plans.map(({ uid, parts }) => ({ uid, icalData: `${parts.join('\r\n')}\r\n` }));
}
