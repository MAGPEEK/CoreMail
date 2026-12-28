import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  intervalLabel, intervalOptions, invalidFields, ldapForm, ldapPayload, passwordNeeded, syncState, withEncryption, type LdapConfig, type LdapForm,
} from './ldap.ts';

const STORED: LdapConfig = {
  domainId: 'd1', domainName: 'example.test', host: 'dc.example.test', port: 636, ssl: true, startTls: false, tlsVerify: true, tlsCaCert: null,
  baseDN: 'DC=example,DC=test', bindDN: 'CN=svc', hasBindPassword: true, userDN: 'OU=Users', userFilter: '(sAMAccountName={{username}})', groupFilter: null,
  attributeMap: {}, enabled: true, syncEnabled: true, syncIntervalMinutes: 1440, allowLocalTakeover: false, lastSyncAt: null, lastSyncResult: null,
};
const roundTrip = (c: Partial<LdapConfig>) => { const s = { ...STORED, ...c }; return ldapPayload(s, ldapForm(s)); };

test('open + save keeps every stored value byte for byte', () => {
  const odd = {
    userFilter: ' (&(objectClass=user)(|(mail={{email}})(uid={{username}}))) ', groupFilter: ' (memberOf=CN=Ü) ', syncIntervalMinutes: 137,
    attributeMap: { mail: 'proxyAddresses', other: 'x' }, tlsCaCert: 'PEM\r\n', tlsVerify: false, port: 3269, baseDN: 'DC=other', enabled: false, syncEnabled: false,
    allowLocalTakeover: true,
  };
  const out = roundTrip(odd) as Record<string, unknown>;
  for (const [k, v] of Object.entries(odd)) assert.deepEqual(out[k], v, k);
  assert.equal(ldapForm({ ...STORED, ...odd }).loginName, 'custom');
  // almost a preset is still an own filter
  assert.equal(roundTrip({ userFilter: '(samaccountname={{username}})' }).userFilter, '(samaccountname={{username}})');
  assert.deepEqual(['(mail={{email}})', '(uid={{username}})'].map((userFilter) => ldapForm({ ...STORED, userFilter }).loginName), ['mail', 'uid']);
});

test('mapping: only changed fields are written, an emptied one falls back to the default', () => {
  const s = { ...STORED, attributeMap: { mail: 'old', displayName: 'cn', other: 'x' } };
  assert.equal(ldapForm(s).attrEmail, 'old');
  assert.deepEqual(ldapPayload(s, { ...ldapForm(s), attrEmail: 'mail2', attrDisplayName: '' }).attributeMap, { email: 'mail2', other: 'x' });
});

test('base DN follows the user folder only when it is empty', () => {
  assert.equal(ldapPayload(null, { ...ldapForm(null, 'd1'), userDN: 'OU=A' }).baseDN, 'OU=A');
  assert.equal(ldapPayload(STORED, { ...ldapForm(STORED), userDN: 'OU=A' }).baseDN, 'DC=example,DC=test');
});

test('password is asked again for a changed server, port, encryption, certificate check or CA', () => {
  const form = ldapForm(STORED);
  assert.equal(passwordNeeded(STORED, form), false);
  const changes: Partial<LdapForm>[] = [{ host: 'other' }, { port: 637 }, { encryption: 'starttls' }, { tlsVerify: false }, { tlsCaCert: 'PEM' }];
  for (const c of changes) {
    assert.equal(passwordNeeded(STORED, { ...form, ...c }), true, JSON.stringify(c));
    assert.ok(invalidFields(STORED, { ...form, ...c }).has('bindPassword'));
    assert.equal(invalidFields(STORED, { ...form, ...c, bindPassword: 'x' }).size, 0);
  }
  for (const c of [{ host: ' DC.example.test ' }, { userDN: 'x' }, { bindDN: 'y' }]) assert.equal(passwordNeeded(STORED, { ...form, ...c }), false);
  assert.equal(passwordNeeded(null, form), true);
  assert.equal(passwordNeeded({ ...STORED, hasBindPassword: false }, form), true);
});

test('required fields', () => {
  assert.deepEqual([...invalidFields(null, ldapForm(null))].sort(), ['bindDN', 'bindPassword', 'domainId', 'host', 'userDN']);
  const form = ldapForm(STORED);
  assert.ok(invalidFields(STORED, { ...form, port: 0, bindPassword: 'x' }).has('port'));
  assert.ok(invalidFields(STORED, { ...form, loginName: 'custom', customFilter: '(uid=fix)' }).has('customFilter'));
  assert.equal(invalidFields(STORED, { ...form, customFilter: '' }).size, 0, 'not used with a preset');
});

test('encryption brings its usual port, an own port stays', () => {
  const form = ldapForm(STORED);
  assert.equal(withEncryption(form, 'starttls').port, 389);
  assert.equal(withEncryption({ ...form, port: 3269 }, 'starttls').port, 3269);
  assert.equal(ldapForm({ ...STORED, ssl: false }).encryption, 'none', 'a stored unencrypted connection is shown as it is');
});

test('intervals: a stored value outside the list is offered', () => {
  assert.deepEqual(intervalOptions(1440), [60, 360, 1440, 10080]);
  assert.deepEqual(intervalOptions(720), [60, 360, 720, 1440, 10080]);
  assert.deepEqual([60, 720, 1440, 2880, 10080, 137].map((m) => intervalLabel(m)), [
    { key: 'ldp_int_hourly', n: 1 }, { key: 'ldp_int_hours', n: 12 }, { key: 'ldp_int_daily', n: 1 },
    { key: 'ldp_int_days', n: 2 }, { key: 'ldp_int_weekly', n: 1 }, { key: 'ldp_int_minutes', n: 137 },
  ]);
});

test('the sync does not run while the sign-in is off', () => {
  assert.equal(syncState({ enabled: true, syncEnabled: true }), 'on');
  assert.equal(syncState({ enabled: false, syncEnabled: true }), 'waiting');
  assert.equal(syncState({ enabled: false, syncEnabled: false }), 'off');
});
