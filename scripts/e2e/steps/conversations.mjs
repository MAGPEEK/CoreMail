// Step: conversations (10.10.15) — conversation view at API level: A writes B, B answers
// through the gateway send API (inReplyTo = the INBOX row, references = its Message-ID),
// A answers that. B's INBOX ?view=conversations shows the thread as ONE row (count 2 in the
// folder, totalCount 3 with B's Sent copy), GET /threads/:id has all 3 (one in Sent), the
// thread action `read` in INBOX affects 2; A sees the same thread (1 row in INBOX, 2 in Sent).
import { check, assert, creds, http, session, waitFor } from '../lib.mjs';

const M = '/api/v1/mail';
const DELIVERY = { timeout: 30000, interval: 500 };

export async function run(state) {
  const c = creds();
  assert(state.users?.a?.email && state.users?.b?.email, 'needs the users step (users A + B)');
  const A = await session(state, 'a', state.users.a.email, c.userA);
  const B = await session(state, 'b', state.users.b.email, c.userB);
  const subject = `E2E thread ${Date.now()}`;

  const inboxOf = async (tok) => ((await http('GET', `${M}/folders`, { token: tok })).json ?? []).find((f) => f.name === 'INBOX' && !f.parentId)?.id;
  /** The newest row of the flat folder list whose subject is `subj` (waits for the delivery). */
  const arrived = (tok, folderId, subj, who) => waitFor(async () => {
    const l = await http('GET', `${M}/folders/${folderId}/messages?limit=50`, { token: tok });
    return (l.json?.messages ?? []).find((m) => m.subject === subj);
  }, { ...DELIVERY, what: `"${subj}" in the INBOX of ${who}` });
  /** Gateway reply to a row of the own mailbox: In-Reply-To by row id, References by its Message-ID. */
  const reply = async (tok, row, to, subj) => {
    const full = await http('GET', `${M}/messages/${row.id}?markRead=false`, { token: tok });
    assert(full.status === 200, `open ${row.id}: ${full.status}`);
    const r = await http('POST', `${M}/send`, {
      token: tok,
      body: { to: [to], subject: subj, bodyText: 'e2e thread reply', inReplyTo: row.id, ...(/^<[^<>]+>$/.test(full.json?.messageId ?? '') ? { references: [full.json.messageId] } : {}) },
    });
    assert(r.status === 200, `send ${r.status} ${r.text.slice(0, 200)}`);
  };

  let inboxA, inboxB;
  await check('conversations: A → B, B replies (gateway, inReplyTo / references), A replies', async () => {
    inboxA = await inboxOf(A);
    inboxB = await inboxOf(B);
    assert(inboxA && inboxB, 'INBOX of A or B missing');
    const sent = await http('POST', `${M}/send`, { token: A, body: { to: [state.users.b.email], subject, bodyText: 'e2e thread start' } });
    assert(sent.status === 200, `send ${sent.status} ${sent.text.slice(0, 200)}`);
    const first = await arrived(B, inboxB, subject, 'B');
    await reply(B, first, state.users.a.email, `Re: ${subject}`);
    const answer = await arrived(A, inboxA, `Re: ${subject}`, 'A');
    await reply(A, answer, state.users.b.email, `Re: ${subject}`);
    await waitFor(async () => {
      const l = await http('GET', `${M}/folders/${inboxB}/messages?limit=50`, { token: B });
      return (l.json?.messages ?? []).filter((m) => m.subject.endsWith(subject)).length === 2;
    }, { ...DELIVERY, what: 'the second mail of A in the INBOX of B' });
    return subject;
  });

  /** The conversation rows of the thread in a user's INBOX (latest subject ends with the test subject). */
  const rowsOf = async (tok, folderId) => {
    const r = await http('GET', `${M}/folders/${folderId}/messages?view=conversations&limit=50`, { token: tok });
    assert(r.status === 200 && Array.isArray(r.json?.conversations), `conversations ${r.status} ${r.text.slice(0, 200)}`);
    return r.json.conversations.filter((x) => String(x.latest?.subject ?? '').endsWith(subject));
  };
  const views = {};
  for (const [who, tok, folderOf, want] of [
    // B: both mails of A in INBOX, the own reply in Sent; A: the reply of B in INBOX, the own two in Sent
    ['B', B, () => inboxB, { count: 2, totalCount: 3, inSent: 1 }],
    ['A', A, () => inboxA, { count: 1, totalCount: 3, inSent: 2 }],
  ]) {
    await check(`conversations: ${who}'s INBOX shows the thread as one row (count ${want.count}, totalCount ${want.totalCount})`, async () => {
      assert(folderOf(), 'needs the first check');
      let rows = [];
      try {
        await waitFor(async () => { rows = await rowsOf(tok, folderOf()); return rows.length === 1 && rows[0].count === want.count && rows[0].totalCount === want.totalCount; },
          { timeout: 10000, what: 'the thread row' });
      } catch {
        assert(false, `rows ${JSON.stringify(rows.map((x) => ({ threadId: x.threadId, count: x.count, totalCount: x.totalCount, participants: x.participants })))}`);
      }
      const p = rows[0].participants.map((x) => x.toLowerCase());
      assert(p.includes(state.users.a.email.toLowerCase()) && p.includes(state.users.b.email.toLowerCase()), `participants ${p.join(', ')}`);
      views[who] = rows[0];
      return `thread ${rows[0].threadId}: count ${rows[0].count}, totalCount ${rows[0].totalCount}, unread ${rows[0].unread}`;
    });

    await check(`conversations: GET /threads/:id as ${who} returns all 3 mails, ${want.inSent} in Sent`, async () => {
      assert(views[who], 'needs the thread row');
      const t = await http('GET', `${M}/threads/${encodeURIComponent(views[who].threadId)}`, { token: tok });
      assert(t.status === 200 && Array.isArray(t.json?.messages), `thread ${t.status} ${t.text.slice(0, 200)}`);
      const msgs = t.json.messages;
      const sentCount = msgs.filter((m) => m.folderRole === 'sent').length;
      assert(msgs.length === 3 && sentCount === want.inSent, `messages ${JSON.stringify(msgs.map((m) => [m.subject, m.folderRole]))}`);
      assert(msgs.every((m) => m.threadId === views[who].threadId), 'every message carries the thread id');
      const dates = msgs.map((m) => new Date(m.date).getTime());
      assert(dates.every((d, i) => i === 0 || d >= dates[i - 1]), 'oldest first');
      return msgs.map((m) => m.folderRole ?? m.folderName).join(' → ');
    });

    await check(`conversations: thread action "read" in ${who}'s INBOX affects ${want.count}`, async () => {
      assert(views[who], 'needs the thread row');
      const r = await http('POST', `${M}/threads/${encodeURIComponent(views[who].threadId)}/actions`, { token: tok, body: { folderId: folderOf(), action: 'read' } });
      assert(r.status === 200 && r.json?.affected === want.count, `action ${r.status} ${r.text.slice(0, 200)}`);
      const [row] = await rowsOf(tok, folderOf());
      assert(row && row.unread === 0, `unread after the action: ${row?.unread}`);
      return `affected ${r.json.affected}`;
    });
  }
}
