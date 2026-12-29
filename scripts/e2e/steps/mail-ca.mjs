// Optional step: mail-ca (12.8.0) — a mail CA with a certificate for every mailbox, so that the steps
// after it send with the organisation's default (inside: signed). See docs/e2e.md.
import { randomBytes } from 'node:crypto';
import { check, assert, creds, http, session, waitFor } from '../lib.mjs';

export async function run(state) {
  const url = '/api/v1/admin/smime';
  const token = await session(state, 'admin', state.adminEmail, creds().admin);
  await check('mail-ca: mail CA created, every mailbox has a certificate, internal mail is signed by default', async () => {
    const before = await http('GET', url, { token });
    if (!before.json?.ca) {
      const r = await http('POST', `${url}/ca`, { token, body: { name: `E2E default CA ${randomBytes(3).toString('hex')}` } });
      assert(r.status === 200, `create ${r.status} ${r.text.slice(0, 200)}`);
    }
    const s = await http('PUT', `${url}/settings`, { token, body: { autoIssue: true, signDefault: 'internal' } });
    assert(s.status === 200, `settings ${s.status} ${s.text.slice(0, 200)}`);
    const o = await waitFor(async () => {
      const x = (await http('GET', url, { token })).json;
      return !x.running && x.mailboxes.withCertificate === x.mailboxes.total ? x : null;
    }, { timeout: 300_000, interval: 2000, what: 'a certificate for every mailbox' });
    return `${o.mailboxes.withCertificate} mailboxes`;
  });
}
