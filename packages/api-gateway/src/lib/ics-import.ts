/**
 * .ics import (webmail calendar drop, "In Kalender übernehmen" on a mail attachment):
 * splits an iCalendar file into one calendar object per UID — the master VEVENT with
 * its overrides (RECURRENCE-ID) plus the file's VTIMEZONEs — the shape CalDAV stores
 * (RFC 4791 §4.1: one UID per resource, no METHOD). Pure, unit-tested.
 */
import { getProperty, parseIcal, serializeComponent, type IcalComponent } from '@coremail/core/calendar';

export interface IcsObject { uid: string; icalData: string }

/** null: not an iCalendar file (no VCALENDAR). VEVENTs without UID get `newUid()`. */
export function splitIcsObjects(text: string, newUid: () => string): IcsObject[] | null {
  const root = parseIcal(text);
  if (!root || root.name !== 'VCALENDAR') return null;
  const zones = root.components.filter((c) => c.name === 'VTIMEZONE');
  const groups = new Map<string, IcalComponent[]>();
  for (const ev of root.components.filter((c) => c.name === 'VEVENT')) {
    let uid = getProperty(ev, 'UID')?.value.trim();
    if (!uid) {
      uid = newUid();
      ev.properties.push({ name: 'UID', params: {}, value: uid });
    }
    groups.set(uid, [...(groups.get(uid) ?? []), ev]);
  }
  const properties = root.properties.filter((p) => p.name !== 'METHOD');
  return [...groups].map(([uid, events]) => ({
    uid,
    icalData: `${serializeComponent({ name: 'VCALENDAR', properties, components: [...zones, ...events] })}\r\n`,
  }));
}
