/** splitIcsObjects: one stored object per UID, only referenced VTIMEZONEs, output cap. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitIcsObjects, type IcsObject } from './ics-import.js';

const cal = (...parts: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//T//EN', 'METHOD:PUBLISH', ...parts, 'END:VCALENDAR', ''].join('\r\n');
const zone = (tzid: string, pad = '') => `BEGIN:VTIMEZONE\r\nTZID:${tzid}\r\n${pad ? `X-PAD:${pad}\r\n` : ''}END:VTIMEZONE`;
const ev = (lines: string) => `BEGIN:VEVENT\r\n${lines}\r\nEND:VEVENT`;
let n = 0;
const uid = () => `gen-${++n}`;
const split = (text: string, max = 1e7) => splitIcsObjects(text, uid, max) as IcsObject[];

test('groups master and overrides by UID; METHOD dropped', () => {
  const out = split(cal(
    ev('UID:a\r\nDTSTART:20270101T090000Z\r\nRRULE:FREQ=DAILY;COUNT=3'),
    ev('UID:b\r\nDTSTART:20270102T090000Z'),
    ev('UID:a\r\nRECURRENCE-ID:20270102T090000Z\r\nDTSTART:20270102T100000Z'),
  ));
  assert.deepEqual(out.map((o) => o.uid), ['a', 'b']);
  assert.equal(out[0]!.icalData.match(/BEGIN:VEVENT/g)!.length, 2);
  assert.ok(out.every((o) => !/METHOD:/.test(o.icalData) && /^BEGIN:VCALENDAR\r\n/.test(o.icalData) && /END:VCALENDAR\r\n$/.test(o.icalData)));
  assert.match(out[0]!.icalData, /PRODID:-\/\/T\/\/EN/);
});

test('a file with only overrides is kept as one object per UID', () => {
  const out = split(cal(ev('UID:o\r\nRECURRENCE-ID:20270102T090000Z\r\nDTSTART:20270102T100000Z')));
  assert.equal(out.length, 1);
  assert.match(out[0]!.icalData, /RECURRENCE-ID/);
});

test('UID-less events get their own generated UID', () => {
  const out = split(cal(ev('DTSTART:20270101T090000Z'), ev('DTSTART:20270102T090000Z')));
  assert.equal(out.length, 2);
  assert.notEqual(out[0]!.uid, out[1]!.uid);
  assert.match(out[0]!.icalData, new RegExp(`UID:${out[0]!.uid}`));
});

test('only the VTIMEZONEs an event references are copied (DTSTART, EXDATE, …)', () => {
  const out = split(cal(
    zone('Europe/Berlin'), zone('America/New_York'), zone('Asia/Tokyo'),
    ev('UID:x\r\nDTSTART;TZID=Europe/Berlin:20270101T090000\r\nEXDATE;TZID=Asia/Tokyo:20270102T090000'),
    ev('UID:y\r\nDTSTART:20270101T090000Z'),
  ));
  const x = out.find((o) => o.uid === 'x')!.icalData;
  assert.match(x, /TZID:Europe\/Berlin/);
  assert.match(x, /TZID:Asia\/Tokyo/);
  assert.doesNotMatch(x, /America\/New_York/);
  assert.doesNotMatch(out.find((o) => o.uid === 'y')!.icalData, /VTIMEZONE/);
});

test('padding attack: one big VTIMEZONE used by 500 events is refused before the copies are built', () => {
  const events = Array.from({ length: 500 }, (_, i) => ev(`UID:p${i}\r\nDTSTART;TZID=Pad:20270101T090000`));
  const text = cal(zone('Pad', 'x'.repeat(1_900_000)), ...events);
  const heapBefore = process.memoryUsage().heapUsed;
  assert.equal(splitIcsObjects(text, uid, 4 * 2 * 1024 * 1024), 'too-large');
  assert.ok(process.memoryUsage().heapUsed - heapBefore < 100 * 1024 * 1024, 'no ~950 MB of copies');
  // unreferenced padding is not copied at all
  const unused = cal(zone('Pad', 'x'.repeat(1_900_000)), ...events.map((e) => e.replace(';TZID=Pad', '').replace('090000\r', '090000Z\r')));
  const out = splitIcsObjects(unused, uid, 4 * 2 * 1024 * 1024) as IcsObject[];
  assert.equal(out.length, 500);
  assert.ok(out.every((o) => o.icalData.length < 1000));
});

test('not a calendar → null', () => {
  assert.equal(splitIcsObjects('hello', uid, 1000), null);
});
