// Step: MAPI over HTTP (desktop mail clients, docs/mapi.md). The MAPI switch is off by
// default (Autodiscover announces no mapiHttp block); the admin turns it on for
// A and Autodiscover announces the mailbox and address book URLs. B sends A a
// mail (SMTP submission); A connects over MAPI (Connect → Execute Logon → Inbox
// → contents table) and sees it, opens it and reads the body through a stream,
// then composes a message in the Outbox and submits it to B (checked over IMAP).
// Cached mode (ICS): an initial contents synchronization of the Inbox carries the
// mail and ends with an ICS state; after a new mail and a read change the
// incremental synchronization with that state sends exactly those (a message
// change + IncrSyncRead), a third one nothing; a hierarchy synchronization lists
// the default folders under their MAPI names below Top of Information Store.
// The address book (Bind, GetSpecialTable, QueryRows, ResolveNames) lists and
// resolves B; a NotificationWait wakes within 3 s of a new mail and the next
// Execute carries RopNotify NewMail. With the switch off again, a running MAPI
// session is refused (403), a new Connect as well, and Autodiscover drops the
// mapiHttp block. (The e2e stack sets MAPI_HTTPS_TRUSTED: its test runner talks
// plain HTTP, so no CA certificate is served.)
import {
  check, assert, basic, creds, http, session, waitFor, BASE, PORTS, buildMime, smtpOpen, smtpStartTls, smtpAuthPlain, smtpSend,
  imapCmd, imapQuote,
} from '../lib.mjs';
import { imapLogin } from './imap.mjs';
import {
  MapiHttpClient, rop, decodeLogon, decodeQueryRows, decodeOpenMessage, responseHead, TAG, HANDLE_UNUSED,
  nspiBody, nspiDecode, parseExecuteResponse, readNotifications, ropOutput,
  ICS, decodeHierarchyStream, globcntOfId, icsDownload, offlineDraftRoundTrip,
} from '../../../packages/mapi-server/src/testing/mapi-client.ts';

const SMTP_ADDRESS = 0x39fe001f;
/** Below Top of Information Store: the default folders under their MAPI names, the Outbox and (10.10.18) the desktop client special folders. */
const OUTLOOK_DEFAULT_FOLDERS = ['Inbox', 'Drafts', 'Sent Items', 'Deleted Items', 'Junk Email', 'Archive', 'Outbox', 'Calendar', 'Contacts', 'Journal', 'Notes', 'Tasks'];

/** Autodiscover v1 (mail account schema) as a MAPI desktop client asks for it (X-MapiHttpCapability). */
async function autodiscover(email, password) {
  const body = `<?xml version="1.0" encoding="utf-8"?><Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006"><Request><EMailAddress>${email}</EMailAddress><AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema></Request></Autodiscover>`;
  const r = await http('POST', '/autodiscover/autodiscover.xml', {
    body, headers: { 'Content-Type': 'text/xml', 'X-MapiHttpCapability': '1', 'X-AnchorMailbox': email, Authorization: basic(email, password) },
  });
  assert(r.status === 200, `Autodiscover ${r.status}`);
  return r.text;
}

/** Sends B → A over SMTP submission; resolves when the server accepted it. */
async function sendBtoA(B, passB, A, subject, text) {
  const s = await smtpOpen(PORTS.submission);
  try {
    await smtpStartTls(s);
    const auth = await smtpAuthPlain(s, B, passB);
    assert(auth.code === 235, `AUTH ${auth.text}`);
    const r = await smtpSend(s, B, [A], buildMime({ from: `Bob E2E <${B}>`, to: A, subject, text }));
    assert(r.code === 250, `${r.stage}: ${r.text}`);
    return r.text.split('\n').at(-1);
  } finally { s.close(); }
}

const LEGACY_DN = '/o=CoreMail/ou=Exchange Administrative Group (FYDIBOHF23SPDLT)/cn=Recipients/cn=';
const U = HANDLE_UNUSED;

async function setMapi(token, userId, value) {
  const r = await http('PUT', `/api/v1/admin/protocol-access/users/${userId}`, { token, body: { mapi: value } });
  assert(r.status === 200, `protocol-access ${r.status} ${r.text.slice(0, 200)}`);
  return r.json.effective.mapi;
}

/** Logon + Inbox contents with Mid/Subject columns; returns { folderIds, handles, rows }. */
async function inboxRows(client) {
  const logon = await client.execute([rop.logon(0)], [U]);
  assert(logon.responseCode === 0 && logon.errorCode === 0, `Logon: X-ResponseCode ${logon.responseCode}, ErrorCode ${logon.errorCode}`);
  const l = decodeLogon(logon.rop.responses);
  assert(l.returnValue === 0, `RopLogon 0x${l.returnValue.toString(16)}`);
  const cols = [TAG.Mid, TAG.Subject];
  const r = await client.execute([
    rop.openFolder(0, 1, l.folderIds[4]), rop.getContentsTable(1, 2), rop.setColumns(2, cols), rop.queryRows(2, 200),
  ], [logon.rop.handles[0], U, U]);
  const resp = r.rop.responses;
  for (const [what, skip] of [['OpenFolder', 2], ['GetContentsTable', 4], ['SetColumns', 1]]) {
    const head = responseHead(resp);
    assert(head.returnValue === 0, `${what} 0x${head.returnValue.toString(16)}`);
    resp.bytes(skip);
  }
  return { folderIds: l.folderIds, handles: r.rop.handles, rows: decodeQueryRows(resp, cols).rows };
}

export async function run(state) {
  const c = creds();
  const A = state.users.a.email;
  const B = state.users.b.email;
  const passA = state.mfaA ? state.appPwA : c.userA;
  const admin = await session(state, 'admin', state.adminEmail, c.admin);
  const subject = `E2E mapi inbound ${Date.now()}`;

  await check('mapi: MAPI is off by default — Connect with the correct password → 403, no password prompt', async () => {
    const r = await new MapiHttpClient(BASE, A, passA).connect(LEGACY_DN + state.users.a.id);
    assert(r.status === 403 && !r.headers.get('www-authenticate'), `${r.status} ${r.text.slice(0, 120)}`);
    return `403 ${r.text.slice(0, 60)}`;
  });

  await check('mapi: envelope — GET answers X-ResponseCode 2, no credentials → 401 Basic challenge', async () => {
    const get = await http('GET', '/mapi/emsmdb/', { raw: true });
    const anon = new MapiHttpClient(BASE, A, passA);
    anon.authorization = '';
    const r = await anon.connect('');
    assert(get.headers.get('x-responsecode') === '2', `GET → ${get.status} code ${get.headers.get('x-responsecode')}`);
    assert(r.status === 401 && /^Basic /.test(r.headers.get('www-authenticate') ?? ''), `anonymous → ${r.status}`);
    return 'GET code 2, anonymous 401';
  });

  await check('mapi: auth — a Negotiate / NTLM header gets the Basic challenge only (no NTLM offered)', async () => {
    const nego = new MapiHttpClient(BASE, A, passA);
    nego.authorization = 'NTLM TlRMTVNTUAABAAAAB4IIog==';
    const r = await nego.request('nspi', 'PING', Buffer.alloc(0));
    const challenge = r.headers.get('www-authenticate') ?? '';
    assert(r.status === 401 && /^Basic /.test(challenge) && !/NTLM|Negotiate/i.test(challenge), `${r.status} ${challenge}`);
    return challenge;
  });

  await check('mapi: Autodiscover while the switch is off → no mapiHttp block', async () => {
    const xml = await autodiscover(A, passA);
    assert(!/mapiHttp/.test(xml), 'mapiHttp announced although MAPI is off');
    return 'IMAP/SMTP only';
  });

  try {
    await check('mapi: switch on for A (user level)', async () => {
      assert(await setMapi(admin, state.users.a.id, 'on') === true, 'mapi not effective');
      return 'effective on';
    });

    await check('mapi: Autodiscover announces mapiHttp (MailStore + AddressBook), never EXCH/EXPR', async () => {
      const xml = await waitFor(async () => {
        const x = await autodiscover(A, passA);
        return /<Protocol Type="mapiHttp" Version="1">/.test(x) ? x : null;
      }, { timeout: 45_000, interval: 2000, what: 'the mapiHttp block (protocol switch caches)' });
      assert(/<MailStore>\s*<InternalUrl>https:\/\/[^<]+\/mapi\/emsmdb\/<\/InternalUrl>/.test(xml), 'MailStore URL');
      assert(/<AddressBook>\s*<InternalUrl>https:\/\/[^<]+\/mapi\/nspi\/<\/InternalUrl>/.test(xml), 'AddressBook URL');
      assert(xml.includes(`<LegacyDN>${LEGACY_DN}${state.users.a.id}</LegacyDN>`), 'LegacyDN of the account');
      assert(!/<Type>(EXCH|EXPR)<\/Type>/.test(xml), 'no RPC blocks');
      return 'mapiHttp version 1';
    });

    await check('mapi: B → A mail over SMTP submission', () => sendBtoA(B, c.userB, A, subject, 'Body read over MAPI.'));

    const client = new MapiHttpClient(BASE, A, passA);
    let found;
    await check('mapi: Connect → session cookies, PROCESSING/DONE framing, Connect body', async () => {
      const r = await client.connect(LEGACY_DN + state.users.a.id);
      assert(r.status === 200 && r.responseCode === 0, `${r.status} code ${r.responseCode} ${r.text.slice(0, 120)}`);
      assert(r.mapi.metaTags.at(-1) === 'DONE' && client.cookies.has('MapiContext') && client.cookies.has('MapiSequence'), 'framing / cookies');
      assert(r.mapi.body.readUInt32LE(4) === 0, `Connect ErrorCode 0x${r.mapi.body.readUInt32LE(4).toString(16)}`);
      return `meta ${r.mapi.metaTags.join(',')}; X-ServerApplication ${r.headers.get('x-serverapplication')}`;
    });

    await check('mapi: Logon → Inbox → GetContentsTable/QueryRows sees the e2e mail', async () => {
      found = await waitFor(async () => {
        const t = await inboxRows(client);
        const row = t.rows.find((x) => x[1] === subject);
        return row ? { ...t, mid: row[0] } : null;
      }, { timeout: 30_000, interval: 1000, what: 'the B → A mail in the MAPI contents table' });
      return `mid 0x${found.mid.toString(16)} among ${found.rows.length} rows`;
    });

    await check('mapi: OpenMessage + OpenStream/ReadStream returns the body', async () => {
      const r = await client.execute([
        rop.openFolder(0, 1, found.folderIds[4]), rop.openMessage(1, 3, found.folderIds[4], found.mid),
        rop.openStream(3, 4, TAG.Body), rop.readStream(4, 4096),
      ], [found.handles[0], U, U, U, U]);
      const resp = r.rop.responses;
      assert(responseHead(resp).returnValue === 0, 'OpenFolder');
      resp.bytes(2);
      const opened = decodeOpenMessage(resp);
      assert(opened.returnValue === 0 && opened.subject === subject, `OpenMessage 0x${opened.returnValue.toString(16)} ${opened.subject}`);
      assert(responseHead(resp).returnValue === 0, 'OpenStream');
      const size = resp.u32();
      assert(responseHead(resp).returnValue === 0, 'ReadStream');
      const body = resp.bytes(resp.u16()).toString('utf16le');
      assert(body.includes('Body read over MAPI.'), `body ${JSON.stringify(body.slice(0, 80))}`);
      return `stream ${size} bytes`;
    });

    let icsState;
    await check('mapi: cached mode — ICS initial sync of the Inbox carries the e2e mail and ends with an ICS state', async () => {
      const first = await icsDownload(client, 4, ICS.SyncContents);
      assert(first.ended, 'IncrSyncEnd');
      const hit = first.messages.find((m) => m.props.get(TAG.Subject) === subject);
      assert(hit, `the e2e mail among ${first.messages.length} message changes`);
      assert(hit.header.get(TAG.Mid) === found.mid, 'PidTagMid in the change header = the MID of the contents table');
      assert(first.state.has(ICS.IdsetGiven) && first.state.has(ICS.CnsetSeen), 'final state');
      icsState = first.state;
      return `${first.messages.length} messages in ${first.calls} buffer(s), state ${[...first.state.values()].reduce((n, b) => n + b.length, 0)} bytes`;
    });

    await check('mapi: cached mode — incremental sync after a new mail and a read change sends just those', async () => {
      const nextSubject = `E2E mapi ics ${Date.now()}`;
      await sendBtoA(B, c.userB, A, nextSubject, 'Arrives through ICS.');
      const fresh = await waitFor(async () => {
        const t = await inboxRows(client);
        return t.rows.some((x) => x[1] === nextSubject) ? t : null;
      }, { timeout: 30_000, interval: 1000, what: 'the new mail' });
      // mark the first mail read online (RopSetMessageReadFlag) — the delta carries it as IncrSyncRead
      const marked = await client.execute([
        rop.openFolder(0, 1, fresh.folderIds[4]), rop.openMessage(1, 3, fresh.folderIds[4], found.mid), rop.setMessageReadFlag(3, 3, true),
      ], [fresh.handles[0], U, U, U]);
      const resp = marked.rop.responses;
      assert(responseHead(resp).returnValue === 0, 'OpenFolder');
      resp.bytes(2);
      assert(decodeOpenMessage(resp).returnValue === 0, 'OpenMessage');
      assert(responseHead(resp).returnValue === 0, 'SetMessageReadFlag');
      const delta = await icsDownload(client, 4, ICS.SyncContents, icsState);
      assert(delta.ended, 'IncrSyncEnd');
      const subjects = delta.messages.map((m) => m.props.get(TAG.Subject));
      assert(subjects.length === 1 && subjects[0] === nextSubject, `only the new mail as a change: ${JSON.stringify(subjects)}`);
      assert(delta.read.includes(globcntOfId(found.mid)), `IncrSyncRead names the read mail: ${delta.read.join(',')}`);
      const again = await icsDownload(client, 4, ICS.SyncContents, delta.state);
      assert(again.messages.length === 0 && again.read.length === 0 && again.deleted.length === 0, 'nothing left after the delta');
      return `delta: ${subjects.length} change(s), ${delta.read.length} read change(s)`;
    });

    await check('mapi: cached mode — a malformed ICS state upload is refused with RpcFormat (no session failure)', async () => {
      const logon = await client.execute([rop.logon(0)], [U]);
      const l = decodeLogon(logon.rop.responses);
      assert(l.returnValue === 0, `RopLogon 0x${l.returnValue.toString(16)}`);
      const bad = Buffer.concat([Buffer.alloc(16, 1), Buffer.from([0x99])]); // REPLGUID + an unknown GLOBSET command
      const r = await client.execute([
        rop.openFolder(0, 1, l.folderIds[4]), rop.syncConfigure(1, 2, ICS.SyncContents, ICS.FlagUnicode | ICS.FlagNormal, 0),
        rop.uploadStateBegin(2, ICS.CnsetSeen, bad.length), rop.uploadStateContinue(2, bad), rop.uploadStateEnd(2),
      ], [logon.rop.handles[0], U, U]);
      const resp = r.rop.responses;
      assert(responseHead(resp).returnValue === 0, 'OpenFolder');
      resp.bytes(2);
      for (const what of ['SynchronizationConfigure', 'UploadStateStreamBegin', 'UploadStateStreamContinue']) {
        assert(responseHead(resp).returnValue === 0, what);
      }
      const end = responseHead(resp).returnValue;
      assert(end === 0x4b6, `UploadStateStreamEnd → 0x${end.toString(16)} (expected RpcFormat 0x4b6)`);
      return 'RpcFormat';
    });

    await check('mapi: cached mode — a draft created offline keeps its client ID (opened by it at once), an edit updates it, neither comes back',
      () => offlineDraftRoundTrip(client));

    await check('mapi: cached mode — hierarchy sync lists the folder tree below Top of Information Store', async () => {
      const tree = decodeHierarchyStream((await icsDownload(client, 3, ICS.SyncHierarchy)).stream);
      // the default folders carry their MAPI names whatever the folder rows hold (mailbox-view.ts);
      // other steps may add folders, also below the root (e.g. a backup restored into A)
      const top = tree.filter((f) => f.get(ICS.ParentSourceKey)?.length === 0).map((f) => f.get(TAG.DisplayName));
      const missing = OUTLOOK_DEFAULT_FOLDERS.filter((n) => !top.includes(n));
      assert(missing.length === 0, `missing ${JSON.stringify(missing)} among the top folders ${JSON.stringify(top)}`);
      return `${tree.length} folders`;
    });

    const outSubject = `E2E mapi submit ${Date.now()}`;
    await check('mapi: CreateMessage (Outbox) + SetProperties + ModifyRecipients + SubmitMessage', async () => {
      // own logon: the synchronizations above logged on again, earlier handles are gone
      const logon = await client.execute([rop.logon(0)], [U]);
      const l = decodeLogon(logon.rop.responses);
      assert(l.returnValue === 0, `RopLogon 0x${l.returnValue.toString(16)}`);
      const outbox = l.folderIds[5];
      const r = await client.execute([
        rop.openFolder(0, 1, outbox), rop.createMessage(1, 2, outbox),
        rop.setProperties(2, [{ tag: TAG.Subject, value: outSubject }, { tag: TAG.Body, value: 'Sent over MAPI.' }]),
        rop.modifyRecipients(2, [{ rowId: 0, type: 1, email: B, name: 'Bob E2E' }]),
        rop.submitMessage(2),
      ], [logon.rop.handles[0], U, U]);
      const resp = r.rop.responses;
      for (const [what, skip] of [['OpenFolder', 2], ['CreateMessage', 1], ['SetProperties', 2], ['ModifyRecipients', 0], ['SubmitMessage', 0]]) {
        const code = responseHead(resp).returnValue;
        assert(code === 0, `${what} 0x${code.toString(16)}`); // a failed ROP has no payload to skip
        resp.bytes(skip);
      }
      return 'submitted';
    });

    await check('mapi: the submitted message reaches B (IMAP)', async () => {
      const imap = await imapLogin(B, c.userB);
      try {
        assert(imap.loginResult.status === 'OK', imap.loginResult.text);
        const hit = await waitFor(async () => {
          await imapCmd(imap, 'SELECT INBOX');
          const s = await imapCmd(imap, `UID SEARCH SUBJECT ${imapQuote(outSubject)}`);
          return s.lines.find((l) => /^\* SEARCH \d/.test(l));
        }, { timeout: 30_000, interval: 1000, what: 'the MAPI message in B\'s Inbox' });
        return hit;
      } finally { imap.close(); }
    });

    const book = new MapiHttpClient(BASE, A, passA);
    await check('mapi: address book — Bind, GetSpecialTable, QueryRows lists A and B', async () => {
      const bind = await book.request('nspi', 'Bind', nspiBody.bind());
      assert(bind.status === 200 && bind.responseCode === 0, `Bind ${bind.status} code ${bind.responseCode}`);
      assert(nspiDecode.bind(bind.mapi.body).errorCode === 0 && book.cookies.has('NspiContext'), 'Bind ErrorCode / cookie');
      const special = await book.request('nspi', 'GetSpecialTable', nspiBody.getSpecialTable());
      assert(special.responseCode === 0 && special.mapi.body.readUInt32LE(4) === 0, 'GetSpecialTable');
      const rows = [];
      let stat = {};
      for (let page = 0; page < 20; page++) {
        const r = nspiDecode.table((await book.request('nspi', 'QueryRows', nspiBody.queryRows(stat, 200, [TAG.DisplayName, SMTP_ADDRESS]))).mapi.body);
        assert(r.errorCode === 0, `QueryRows 0x${r.errorCode.toString(16)}`);
        rows.push(...(r.rowSet?.rows ?? []));
        stat = r.stat;
        if (stat.currentRec === 2 || (r.rowSet?.rows.length ?? 0) === 0) break;
      }
      const emails = rows.map((row) => row[1]);
      assert(emails.includes(A.toLowerCase()) && emails.includes(B.toLowerCase()), `A/B missing among ${emails.length} rows`);
      return `${rows.length} entries, TotalRecs ${stat.totalRecs}`;
    });

    await check('mapi: address book — ResolveNames finds B by address, an unknown name stays unresolved', async () => {
      const r = nspiDecode.resolveNames((await book.request('nspi', 'ResolveNames', nspiBody.resolveNames([B, `nobody-${Date.now()}@nowhere.invalid`], [SMTP_ADDRESS]))).mapi.body);
      assert(r.errorCode === 0, `ResolveNames 0x${r.errorCode.toString(16)}`);
      assert(r.mids[0] >= 0x10 && r.mids[1] === 0, `MIDs ${r.mids.join(',')}`);
      assert(r.rowSet.rows[0][0] === B.toLowerCase(), `row ${JSON.stringify(r.rowSet.rows[0])}`);
      const dn = nspiDecode.dnToMId((await book.request('nspi', 'DNToMId', nspiBody.dnToMId([LEGACY_DN + state.users.a.id]))).mapi.body);
      assert(dn.mids[0] >= 0x10, 'own legacy DN → MID');
      // Result bound: more than 1000 names in one ResolveNames → TableTooBig (0x80040403), no work done.
      const flood = nspiDecode.resolveNames((await book.request('nspi', 'ResolveNames', nspiBody.resolveNames(Array.from({ length: 1001 }, () => 'x'), [SMTP_ADDRESS]))).mapi.body);
      assert(flood.errorCode === 0x80040403, `ResolveNames with 1001 names 0x${flood.errorCode.toString(16)}`);
      const unbind = await book.request('nspi', 'Unbind', nspiBody.unbind());
      assert(unbind.responseCode === 0 && !book.cookies.has('NspiContext'), 'Unbind');
      return `B → MID 0x${r.mids[0].toString(16)}`;
    });

    await check('mapi: NotificationWait wakes within 3 s of a new mail; the next Execute carries RopNotify NewMail', async () => {
      const logon = await client.execute([rop.logon(0)], [U]);
      const reg = await client.execute([rop.registerNotification(0, 1, 0x0002)], [logon.rop.handles[0], U]);
      assert(reg.responseCode === 0 && responseHead(reg.rop.responses).returnValue === 0, 'RegisterNotification');
      const waiting = client.request('emsmdb', 'NotificationWait', Buffer.alloc(8));
      await new Promise((r) => setTimeout(r, 500));
      await sendBtoA(B, c.userB, A, `E2E mapi notify ${Date.now()}`, 'Wakes the NotificationWait.');
      const accepted = Date.now();
      const woke = await waiting;
      const elapsed = Date.now() - accepted;
      assert(woke.responseCode === 0 && woke.mapi.body.readUInt32LE(8) === 1, `EventPending ${woke.mapi?.body.readUInt32LE(8)}`);
      assert(elapsed < 3000, `woken after ${elapsed} ms`);
      const events = await client.request('emsmdb', 'Execute', Buffer.alloc(0));
      const exec = parseExecuteResponse(events.mapi.body);
      const { notifications } = readNotifications(ropOutput(exec.ropBuffer).responses);
      assert(notifications.some((x) => (x.flags & 0x0fff) === 0x0002 && x.handle === reg.rop.handles[1]), 'RopNotify NewMail on the subscription');
      return `woken after ${elapsed} ms, ${notifications.length} notification(s)`;
    });

    await check('mapi: switch off → the running session is refused (403) and a new Connect too', async () => {
      assert(await setMapi(admin, state.users.a.id, 'off') === false, 'mapi still effective');
      const r = await client.execute([rop.logon(0)], [U]);
      assert(r.status === 403, `Execute after switch-off → ${r.status} code ${r.responseCode}`);
      const again = await new MapiHttpClient(BASE, A, passA).connect(LEGACY_DN + state.users.a.id);
      assert(again.status === 403, `Connect → ${again.status}`);
      return 'Execute 403, Connect 403';
    });

    await check('mapi: switch off → Autodiscover drops the mapiHttp block', async () => {
      await waitFor(async () => !/mapiHttp/.test(await autodiscover(A, passA)), { timeout: 45_000, interval: 2000, what: 'mapiHttp gone' });
      return 'IMAP/SMTP only';
    });
  } finally {
    await setMapi(admin, state.users.a.id, 'inherit').catch(() => undefined);
  }

  await availability(state, admin, A, B, passA);
  // after availability(): it expects that B has not shared a calendar with A
  await calendarSharesAndTrash(state, admin, A, B, passA);
}

// ── 10.12: availability (colleagues' free/busy) for MAPI clients — POST /EWS/Exchange.asmx ──
// MS-OXWAVLS GetUserAvailability only, Basic + the mapi switch like /mapi: switch off → 403
// after the password; on → own mailbox Success, a same-domain colleague Success (busy time;
// without a share at the free/busy level), an unknown address ErrorMailRecipientNotFound; another operation
// is a SOAP fault. Autodiscover names the URL (ASUrl) only next to the mapiHttp block.

function availabilityRequest(addresses) {
  const T = 'http://schemas.microsoft.com/exchange/services/2006/types';
  const zone = '<StandardTime><Bias>0</Bias><Time>00:00:00</Time><DayOrder>0</DayOrder><Month>0</Month><DayOfWeek>Sunday</DayOfWeek></StandardTime>'
    + '<DaylightTime><Bias>0</Bias><Time>00:00:00</Time><DayOrder>0</DayOrder><Month>0</Month><DayOfWeek>Sunday</DayOfWeek></DaylightTime>';
  const day = new Date().toISOString().slice(0, 10);
  return `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>`
    + `<GetUserAvailabilityRequest xmlns="http://schemas.microsoft.com/exchange/services/2006/messages">`
    + `<TimeZone xmlns="${T}"><Bias>0</Bias>${zone}</TimeZone><MailboxDataArray>`
    + addresses.map((a) => `<MailboxData xmlns="${T}"><Email><Address>${a}</Address></Email><AttendeeType>Required</AttendeeType></MailboxData>`).join('')
    + `</MailboxDataArray><FreeBusyViewOptions xmlns="${T}"><TimeWindow><StartTime>${day}T00:00:00</StartTime><EndTime>${day}T23:59:59</EndTime></TimeWindow>`
    + '<MergedFreeBusyIntervalInMinutes>30</MergedFreeBusyIntervalInMinutes><RequestedView>FreeBusyMerged</RequestedView></FreeBusyViewOptions>'
    + '</GetUserAvailabilityRequest></soap:Body></soap:Envelope>';
}

async function availability(state, admin, A, B, passA) {
  const ask = (body) => http('POST', '/EWS/Exchange.asmx', { body, headers: { 'Content-Type': 'text/xml; charset=utf-8', Authorization: basic(A, passA) } });
  const unknown = `nobody-${Date.now()}@example.invalid`;

  await check('mapi availability: switch off → 403 after the password', async () => {
    const off = await ask(availabilityRequest([B]));
    assert(off.status === 403, `switch off → ${off.status}`);
    return 'off 403';
  });

  try {
    await check('mapi availability: switch on → own Success, same-domain colleague busy time, unknown not found', async () => {
      assert(await setMapi(admin, state.users.a.id, 'on') === true, 'mapi not effective');
      const r = await waitFor(async () => {
        const x = await ask(availabilityRequest([A, B, unknown]));
        return x.status === 200 ? x : null;
      }, { timeout: 45_000, interval: 2000, what: 'availability allowed (protocol switch caches)' });
      const codes = [...r.text.matchAll(/<ResponseCode>(\w+)<\/ResponseCode>/g)].map((m) => m[1]);
      // 10.12: B is in A's domain → busy time (free/busy level unless B shared a calendar with A)
      assert(codes.join() === 'NoError,NoError,ErrorMailRecipientNotFound', `codes ${codes.join()}`);
      assert((r.text.match(/<MergedFreeBusy[^>]*>[0-3]{48}<\/MergedFreeBusy>/g) ?? []).length === 2, 'merged free/busy of A and B');
      const other = await ask('<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>'
        + '<FindItem xmlns="http://schemas.microsoft.com/exchange/services/2006/messages"/></soap:Body></soap:Envelope>');
      assert(other.status === 500 && /ErrorInvalidRequest/.test(other.text), `another operation → ${other.status}`);
      return codes.join(', ');
    });

    await check('mapi availability: Autodiscover names the availability URL (ASUrl) next to mapiHttp', async () => {
      const xml = await waitFor(async () => {
        const x = await autodiscover(A, passA);
        return /<ASUrl>/.test(x) ? x : null;
      }, { timeout: 45_000, interval: 2000, what: 'the availability URL (protocol switch caches)' });
      assert(/<Protocol Type="WEB">\s*<ASUrl>https:\/\/[^<]+\/EWS\/Exchange\.asmx<\/ASUrl>/.test(xml), 'ASUrl');
      assert(!/<Type>(EXCH|EXPR)<\/Type>|EwsUrl/.test(xml), 'no RPC blocks, no EWS URL');
      return 'ASUrl announced';
    });
  } finally {
    await setMapi(admin, state.users.a.id, 'inherit').catch(() => undefined);
  }
}

// ── 10.12: shared calendars and deleted appointments over MAPI (docs/mapi.md) ──
// B shares a new calendar READ with A (REST) and puts an event in it: A's logon lists it below
// Calendar as `[Geteilt] <name>`, its contents table shows B's event, CreateMessage in it →
// ecAccessDenied. A's own appointment (created over REST) moved to Deleted Items
// (RopMoveCopyMessages — how a desktop client deletes) leaves the calendar and REST and is an
// IPM.Appointment in Deleted Items; moved back it is the event again; RopDeleteMessages is a
// hard delete (neither in the calendar nor in Deleted Items nor over REST).

const EC_ACCESS_DENIED = 0x80070005;
const DELETED_ITEMS = 7; // logon folder ID index: Root … IPM subtree 3, Inbox 4, Outbox 5, Sent 6, Deleted Items 7
/** JSON for failure messages: table rows carry bigint IDs, which JSON.stringify refuses. */
const show = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `0x${x.toString(16)}` : x));

/** Rows of a folder's hierarchy (`hierarchy`) or contents table with the given columns. */
async function folderRows(client, logonHandle, fid, kind, cols) {
  const r = await client.execute([
    rop.openFolder(0, 1, fid), kind === 'hierarchy' ? rop.getHierarchyTable(1, 2) : rop.getContentsTable(1, 2), rop.setColumns(2, cols), rop.queryRows(2, 500),
  ], [logonHandle, U, U]);
  const resp = r.rop.responses;
  for (const [what, skip] of [['OpenFolder', 2], [kind, 4], ['SetColumns', 1]]) {
    const head = responseHead(resp);
    assert(head.returnValue === 0, `${what} 0x${head.returnValue.toString(16)}`);
    resp.bytes(skip);
  }
  const q = decodeQueryRows(resp, cols);
  assert(q.returnValue === 0, `QueryRows 0x${q.returnValue.toString(16)}`);
  return q.rows;
}

/** Logon; the Calendar folder's ID from the IPM subtree hierarchy. */
async function mapiLogon(client) {
  const logon = await client.execute([rop.logon(0)], [U]);
  assert(logon.responseCode === 0, `Logon: X-ResponseCode ${logon.responseCode}`);
  const l = decodeLogon(logon.rop.responses);
  assert(l.returnValue === 0, `RopLogon 0x${l.returnValue.toString(16)}`);
  const handle = logon.rop.handles[0];
  const top = await folderRows(client, handle, l.folderIds[3], 'hierarchy', [TAG.DisplayName, TAG.FolderId]);
  const calendar = top.find((row) => row[0] === 'Calendar')?.[1];
  assert(calendar, `no Calendar folder among ${show(top.map((row) => row[0]))}`);
  return { handle, folderIds: l.folderIds, calendar };
}

/** Contents rows [Mid, Subject, MessageClass]. */
const contentsOf = (client, handle, fid) => folderRows(client, handle, fid, 'contents', [TAG.Mid, TAG.Subject, TAG.MessageClass]);

async function calendarSharesAndTrash(state, admin, A, B, passA) {
  const c = creds();
  const tokB = await session(state, 'b', B, c.userB);
  const tokA = await session(state, 'a', A, c.userA);
  const stamp = Date.now();
  const sharedName = `E2E MAPI shared ${stamp}`;
  const sharedSubject = `E2E MAPI shared event ${stamp}`;
  const ownSubject = `E2E MAPI trash ${stamp}`;
  const start = new Date(stamp + 2 * 864e5);
  const end = new Date(start.getTime() + 36e5);
  const window = `start=${new Date(stamp).toISOString()}&end=${new Date(stamp + 7 * 864e5).toISOString()}`;
  const client = new MapiHttpClient(BASE, A, passA);
  let sharedCalendarId;
  let shareId;
  let ownEventId;

  try {
    await check('mapi shared calendar: B creates a calendar with an event and shares it READ with A (REST)', async () => {
      const cal = await http('POST', '/api/v1/calendar', { token: tokB, body: { name: sharedName } });
      assert(cal.status === 201, `create calendar ${cal.status} ${cal.text.slice(0, 200)}`);
      sharedCalendarId = cal.json.id;
      const ev = await http('POST', '/api/v1/calendar/events', { token: tokB, body: {
        calendarId: sharedCalendarId, summary: sharedSubject, dtStart: start.toISOString(), dtEnd: end.toISOString(),
      } });
      assert(ev.status === 201, `create event ${ev.status} ${ev.text.slice(0, 200)}`);
      const share = await http('POST', `/api/v1/calendar/${sharedCalendarId}/shares`, { token: tokB, body: { granteeId: state.users.a.id, permission: 'READ' } });
      assert(share.status === 201 && share.json.permission === 'READ', `share ${share.status} ${share.text.slice(0, 200)}`);
      shareId = share.json.id;
      return `calendar ${sharedCalendarId}, share ${share.json.id}`;
    });

    await check('mapi shared calendar: switch on for A, Connect', async () => {
      assert(await setMapi(admin, state.users.a.id, 'on') === true, 'mapi not effective');
      const r = await waitFor(async () => {
        const x = await client.connect(LEGACY_DN + state.users.a.id);
        return x.status === 200 ? x : null;
      }, { timeout: 45_000, interval: 2000, what: 'MAPI Connect allowed (protocol switch caches)' });
      assert(r.responseCode === 0, `Connect code ${r.responseCode}`);
      return 'connected';
    });

    let shared;
    await check('mapi shared calendar: the hierarchy below Calendar lists "[Geteilt] <name>"', async () => {
      const l = await mapiLogon(client);
      const subs = await folderRows(client, l.handle, l.calendar, 'hierarchy', [TAG.DisplayName, TAG.FolderId]);
      const row = subs.find((x) => x[0] === `[Geteilt] ${sharedName}`);
      assert(row, `not among ${show(subs.map((x) => x[0]))}`);
      shared = { ...l, fid: row[1] };
      return `fid 0x${row[1].toString(16)} among ${subs.length} subfolder(s)`;
    });

    await check('mapi shared calendar: its contents table shows B\'s event as an appointment', async () => {
      const rows = await contentsOf(client, shared.handle, shared.fid);
      const row = rows.find((x) => x[1] === sharedSubject);
      assert(row && row[2] === 'IPM.Appointment', `B's event among ${show(rows.map((x) => [x[1], x[2]]))}`);
      return `${rows.length} row(s)`;
    });

    await check('mapi shared calendar: CreateMessage in a READ share → ecAccessDenied', async () => {
      const r = await client.execute([rop.openFolder(0, 1, shared.fid), rop.createMessage(1, 2, shared.fid)], [shared.handle, U, U]);
      const resp = r.rop.responses;
      assert(responseHead(resp).returnValue === 0, 'OpenFolder');
      resp.bytes(2);
      const code = responseHead(resp).returnValue;
      assert(code === EC_ACCESS_DENIED, `CreateMessage → 0x${code.toString(16)} (expected ecAccessDenied 0x80070005)`);
      return 'ecAccessDenied';
    });

    let l;
    let mid;
    let trashMid;
    let restored = false;
    const restEvents = async () => {
      const r = await http('GET', `/api/v1/calendar/events?${window}`, { token: tokA });
      assert(r.status === 200, `events ${r.status}`);
      return r.json.filter((e) => e.summary === ownSubject);
    };
    const has = async (fid) => (await contentsOf(client, l.handle, fid)).find((x) => x[1] === ownSubject);
    const move = async (fromFid, toFid, m) => {
      const r = await client.execute([rop.openFolder(0, 1, fromFid), rop.openFolder(0, 2, toFid), rop.moveCopyMessages(1, 2, [m], false)], [l.handle, U, U]);
      const resp = r.rop.responses;
      for (const what of ['OpenFolder source', 'OpenFolder target']) { assert(responseHead(resp).returnValue === 0, what); resp.bytes(2); }
      const code = responseHead(resp).returnValue;
      assert(code === 0, `MoveCopyMessages 0x${code.toString(16)}`);
      assert(resp.u8() === 0, 'MoveCopyMessages PartialCompletion');
    };

    await check('mapi deleted appointment: A\'s own appointment (REST) is in the MAPI Calendar', async () => {
      const cals = await http('GET', '/api/v1/calendar', { token: tokA });
      assert(cals.status === 200, `calendars ${cals.status}`);
      const own = cals.json.find((x) => x.isDefault && !x.shared) ?? cals.json.find((x) => !x.shared);
      assert(own, `no own calendar among ${cals.json.length}`);
      const ev = await http('POST', '/api/v1/calendar/events', { token: tokA, body: {
        calendarId: own.id, summary: ownSubject, dtStart: start.toISOString(), dtEnd: end.toISOString(),
      } });
      assert(ev.status === 201, `create event ${ev.status} ${ev.text.slice(0, 200)}`);
      ownEventId = ev.json.id;
      assert((await restEvents()).length === 1, 'REST lists the new event'); // so the "gone from REST" checks below mean something
      l = await mapiLogon(client);
      const row = await has(l.calendar);
      assert(row, 'the appointment in the Calendar contents table');
      mid = row[0];
      return `mid 0x${mid.toString(16)}`;
    });

    await check('mapi deleted appointment: a move to Deleted Items takes it out of the calendar and REST; Deleted Items has it as IPM.Appointment', async () => {
      await move(l.calendar, l.folderIds[DELETED_ITEMS], mid);
      assert(!(await has(l.calendar)), 'still in the Calendar contents table');
      const trashRows = await contentsOf(client, l.handle, l.folderIds[DELETED_ITEMS]);
      const trash = trashRows.filter((x) => x[1] === ownSubject);
      assert(trash.length === 1 && trash[0][2] === 'IPM.Appointment', `in Deleted Items (${trashRows.length} row(s)): ${show(trash)}`);
      trashMid = trash[0][0];
      const rest = await restEvents();
      assert(rest.length === 0, `REST still lists it: ${rest.map((e) => e.id).join(',')}`);
      ownEventId = undefined;
      return `Deleted Items mid 0x${trashMid.toString(16)}`;
    });

    await check('mapi deleted appointment: moved back into Calendar it is the event again (MAPI + REST), Deleted Items no longer has it', async () => {
      assert(trashMid !== undefined, 'no Deleted Items row from the previous check');
      await move(l.folderIds[DELETED_ITEMS], l.calendar, trashMid);
      const row = await has(l.calendar);
      assert(row, 'not back in the Calendar contents table');
      mid = row[0];
      assert(!(await has(l.folderIds[DELETED_ITEMS])), 'still in Deleted Items');
      const rest = await restEvents();
      assert(rest.length === 1, `REST lists ${rest.length} event(s)`);
      ownEventId = rest[0].id;
      restored = true;
      return `event ${ownEventId}`;
    });

    await check('mapi deleted appointment: RopDeleteMessages is a hard delete (not in Calendar, Deleted Items or REST)', async () => {
      assert(restored, 'the appointment is not back in the Calendar (previous check)');
      const r = await client.execute([rop.openFolder(0, 1, l.calendar), rop.deleteMessages(1, [mid])], [l.handle, U]);
      const resp = r.rop.responses;
      assert(responseHead(resp).returnValue === 0, 'OpenFolder');
      resp.bytes(2);
      const code = responseHead(resp).returnValue;
      assert(code === 0, `DeleteMessages 0x${code.toString(16)}`);
      assert(resp.u8() === 0, 'DeleteMessages PartialCompletion');
      assert(!(await has(l.calendar)), 'still in the Calendar');
      assert(!(await has(l.folderIds[DELETED_ITEMS])), 'kept in Deleted Items');
      assert((await restEvents()).length === 0, 'REST still lists it');
      ownEventId = undefined;
      return 'gone';
    });
  } finally {
    await setMapi(admin, state.users.a.id, 'inherit').catch(() => undefined);
    // later steps (and a re-run of this step: availability() expects no share B → A) must see no share
    await check('mapi shared calendar: cleanup — share, B\'s calendar and A\'s event removed', async () => {
      const done = [];
      if (ownEventId) done.push(`event ${(await http('DELETE', `/api/v1/calendar/events/${ownEventId}`, { token: tokA })).status}`);
      if (shareId) {
        const r = await http('DELETE', `/api/v1/calendar/${sharedCalendarId}/shares/${shareId}`, { token: tokB });
        assert(r.status < 300, `delete share ${r.status} ${r.text.slice(0, 200)}`);
        done.push(`share ${r.status}`);
      }
      if (sharedCalendarId) {
        const r = await http('DELETE', `/api/v1/calendar/${sharedCalendarId}`, { token: tokB });
        assert(r.status < 300, `delete calendar ${r.status} ${r.text.slice(0, 200)}`);
        done.push(`calendar ${r.status}`);
      }
      return done.join(', ') || 'nothing to remove';
    });
  }
}
