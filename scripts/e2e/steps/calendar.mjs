// Step: calendar (12.8.0) — the menu of a calendar event at API level and the organizer's cancellation (12.7.1).
// A invites B and somebody outside (the SMTP sink). B answers in the calendar; categories go through CalDAV and
// back; the .ics copy names nobody; show-as, privacy and categories mail nobody; a cancellation removes B's event.
import { randomBytes } from 'node:crypto';
import { check, assert, basic, creds, http, session, sleep, waitFor, HOST, PORTS } from '../lib.mjs';
import { psql } from './smime.mjs';

const CAL = '/api/v1/calendar', MAIL = '/api/v1/mail', OUTSIDE = 'guest@external-e2e.test';

export async function run(state) {
  const c = creds();
  const A = state.users.a.email, B = state.users.b.email;
  const [tokA, tokB, helpdesk] = [await session(state, 'a', A, c.userA), await session(state, 'b', B, c.userB), await session(state, 'helpdesk', state.users.helpdesk.email, c.helpdesk)];
  const word = `ecal${randomBytes(4).toString('hex')}`;
  const start = new Date(Date.now() + 10 * 864e5);
  const ok = (r, status, what, code) => {
    assert(r.status === status && (code === undefined || r.json?.code === code), `${what}: ${r.status} ${r.text?.slice(0, 300)}, expected ${status} ${code ?? ''}`);
    return r.json;
  };
  let uid = '', idA = '', idB = '';
  const eventsOf = async (token) => {
    const window = `start=${new Date(+start - 864e5).toISOString()}&end=${new Date(+start + 2 * 864e5).toISOString()}`;
    return ok(await http('GET', `${CAL}/events?${window}`, { token }), 200, 'events').filter((e) => e.uid === uid);
  };
  const answerOfB = async () => (await http('GET', `${CAL}/events/${idA}`, { token: tokA })).json?.attendees?.find((a) => a.email.toLowerCase() === B)?.partstat;
  const mailsOf = async (token) => ok(await http('GET', `${MAIL}/search?q=${word}`, { token }), 200, 'search').messages;
  /** Every mail about the event: stored in any mailbox, and at the sink. */
  const mailCount = async () => Number(psql(`SELECT count(*) FROM messages WHERE subject LIKE '%${word}%'`))
    + (await http('GET', '/messages', { base: `http://${HOST}:${PORTS.sink}` })).json.filter((m) => m.raw.includes(word)).length;

  if (!await check('calendar: A invites B and a guest outside; B answers "Maybe" from the mail', async () => {
    const calendarId = ok(await http('GET', CAL, { token: tokA }), 200, 'calendars').find((x) => !x.shared)?.id;
    const ev = ok(await http('POST', `${CAL}/events`, { token: tokA, body: {
      calendarId, summary: `Meeting ${word}`, description: 'Agenda', dtStart: start.toISOString(), dtEnd: new Date(+start + 36e5).toISOString(),
      attendees: [{ email: B }, { email: OUTSIDE }],
    } }), 201, 'create');
    [uid, idA] = [ev.uid, ev.id];
    const [invitation] = await waitFor(async () => { const l = await mailsOf(tokB); return l.length ? l : null; }, { timeout: 30_000, what: 'the invitation' });
    ok(await http('POST', `${MAIL}/messages/${invitation.id}/invitation`, { token: tokB, body: { answer: 'TENTATIVE' } }), 200, 'Maybe');
    idB = (await eventsOf(tokB))[0]?.id;
    assert(idB, 'not in the calendar of B');
    await waitFor(async () => (await answerOfB()) === 'TENTATIVE', { timeout: 30_000, what: 'A sees TENTATIVE' });
    await waitFor(async () => (await http('GET', '/messages', { base: `http://${HOST}:${PORTS.sink}` })).json.some((m) => m.raw.includes(word)), { timeout: 60_000, what: 'the invitation at the sink' });
    return 'A sees TENTATIVE';
  })) return;

  await check('calendar: B answers in the calendar → A sees ACCEPTED; nobody answers for B or to the own meeting', async () => {
    const answer = (token, id, value = 'ACCEPTED') => http('POST', `${CAL}/events/${id}/response`, { token, body: { answer: value } });
    ok(await answer(tokA, idA), 409, 'the organizer', 'NO_INVITATION');
    ok(await answer(tokA, idB), 404, 'A for B');
    ok(await answer(helpdesk, idB), 404, 'another user for B');
    ok(await answer(tokB, idB, 'PERHAPS'), 400, 'no such answer');
    ok(await answer(tokB, idB), 200, 'B');
    await waitFor(async () => (await answerOfB()) === 'ACCEPTED', { timeout: 30_000, what: 'A sees ACCEPTED' });
    assert((await eventsOf(tokB))[0]?.answer === 'ACCEPTED', 'B’s own list has another answer');
    return 'ACCEPTED; 409, 404, 404, 400';
  });

  await check('calendar: show-as, privacy and categories mail nobody and stay out of the other calendar; a new place does mail (control)', async () => {
    await sleep(3000);
    const before = await mailCount();
    const put = (token, id, body) => http('PUT', `${CAL}/events/${id}`, { token, body });
    for (const [token, id] of [[tokA, idA], [tokB, idB]]) {
      for (const body of [{ showAs: 'OOF' }, { classification: 'PRIVATE' }, { categories: ['Projekt', 'Kunde'] }]) ok(await put(token, id, body), 200, JSON.stringify(body));
    }
    ok(await put(tokB, idB, { classification: 'PUBLIC' }), 200, 'public again');
    await sleep(6000);
    const after = await mailCount();
    assert(after === before, `${after - before} new mails`);
    const [b] = await eventsOf(tokB);
    assert(b.showAs === 'OOF' && b.classification === 'PUBLIC' && b.categories.join() === 'Projekt,Kunde', JSON.stringify([b.showAs, b.classification, b.categories]));
    ok(await put(tokA, idA, { location: 'Room 5' }), 200, 'place');
    await waitFor(async () => (await mailCount()) > after, { timeout: 30_000, what: 'control: the update mail' });
    return `${before} mails before and after`;
  });

  await check('calendar: categories reach CalDAV, and a change over CalDAV reaches the webmail', async () => {
    const headers = { Authorization: basic(B, c.userB) };
    const path = `/dav/calendars/${state.users.b.id}/${(await eventsOf(tokB))[0].calendarId}/${idB}.ics`;
    const got = await http('GET', path, { headers });
    assert(/^CATEGORIES:Projekt,Kunde\r?$/m.test(got.text), got.text);
    const put = await http('PUT', path, { headers: { ...headers, 'Content-Type': 'text/calendar; charset=utf-8', 'If-Match': got.headers.get('etag') }, body: got.text.replace('CATEGORIES:Projekt,Kunde', 'CATEGORIES:Privat') });
    assert([200, 201, 204].includes(put.status), `PUT ${put.status} ${put.text.slice(0, 200)}`);
    const [b] = await eventsOf(tokB);
    assert(b.categories.join() === 'Privat', JSON.stringify(b.categories));
    return 'Projekt,Kunde → CalDAV; Privat ← CalDAV';
  });

  await check('calendar: the .ics copy has the event but no attendee, category, reminder or REQUEST; another user gets 404', async () => {
    const r = await http('GET', `${CAL}/events/${idB}/ics`, { token: tokB });
    assert(r.status === 200 && /^text\/calendar/.test(r.headers.get('content-type')) && /attachment/.test(r.headers.get('content-disposition')), `${r.status} ${r.headers.get('content-disposition')}`);
    assert(r.text.includes(`SUMMARY:Meeting ${word}`) && /METHOD:PUBLISH/.test(r.text), r.text);
    const extra = ['ATTENDEE', 'CATEGORIES', 'VALARM', 'X-ALT-DESC', 'METHOD:REQUEST', OUTSIDE].filter((x) => r.text.includes(x));
    assert(extra.length === 0, `has ${extra}`);
    ok(await http('GET', `${CAL}/events/${idB}/ics`, { token: helpdesk }), 404, 'another user');
    return `${r.text.length} B`;
  });

  await check('calendar: A deletes the meeting → B’s event is gone, the mail about it stays and says so', async () => {
    const known = new Set((await mailsOf(tokB)).map((m) => m.id));
    assert((await eventsOf(tokB)).length === 1, 'control: B has the event');
    ok(await http('DELETE', `${CAL}/events/${idA}`, { token: tokA }), 200, 'delete');
    await waitFor(async () => (await eventsOf(tokB)).length === 0, { timeout: 30_000, what: 'B’s event to go' });
    const cancel = (await mailsOf(tokB)).find((m) => !known.has(m.id));
    assert(cancel, 'no mail about the cancellation');
    const { invitation } = ok(await http('GET', `${MAIL}/messages/${cancel.id}/invitation`, { token: tokB }), 200, 'invitation');
    assert(invitation?.cancelled === true && invitation.inCalendar === false, JSON.stringify(invitation));
    return `"${cancel.subject}"`;
  });
}
