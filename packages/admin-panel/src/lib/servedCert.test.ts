import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bothNamesPrefill, certServiceChips, chipLabel, fixActionText, fixBody, fixButtonText, fixSuggestionLine, fixToast, mailBannerFix,
  partialCoverageNotes, partialCoverageText, httpsNameRow, httpsNamesSummary, httpsSwitchName, protocolBadges, protocolFixes, rowFix, warningMailProtocols,
  portLabel, problemPorts, problemText, warningSummary, type ServedReport, type ServedPort,
} from './servedCert.ts';

const cert = (cn: string, over: Partial<NonNullable<ServedPort['cert']>> = {}) => ({
  subject: `CN=${cn}`, issuer: `CN=${cn}`, commonName: cn, altNames: [cn], validFrom: '', validTo: '',
  fingerprint256: 'AA', selfSigned: true, hostnameMatch: false, trusted: false, trustError: null, expired: false, ...over,
});
const port = (protocol: ServedPort['protocol'], p: number, tls: boolean, over: Partial<ServedPort> = {}): ServedPort => ({
  protocol, port: p, implicitTls: tls, mode: tls ? 'tls' : 'starttls', ok: true, problem: null, certId: null, certName: null, ...over,
});

test('portLabel', () => {
  assert.equal(portLabel(port('imap', 993, true)), 'IMAP 993 (TLS)');
  assert.equal(portLabel(port('smtp', 587, false)), 'SMTP 587 (STARTTLS)');
});

test('problemText names the host for a mismatch', () => {
  assert.match(problemText('self-signed', 'mail.example.com'), /selbstsigniert/);
  assert.equal(problemText('hostname-mismatch', 'mail.example.com'), 'passt nicht zu mail.example.com');
  assert.equal(problemText(null, 'x'), 'OK');
});

test('warningSummary groups ports with the same problem and CN', () => {
  const report: ServedReport = {
    hostname: 'mail.example.com',
    problem: true,
    suggestedCert: null,
    ports: [
      port('imap', 993, true, { problem: 'self-signed', cert: cert('mail.localhost') }),
      port('smtp', 465, true, { problem: 'self-signed', cert: cert('mail.localhost') }),
      port('pop3', 995, true, { cert: cert('mail.example.com', { selfSigned: false, hostnameMatch: true }) }),
      port('smtp', 25, false, { ok: false, error: 'STARTTLS not offered' }),
    ],
  };
  assert.equal(problemPorts(report).length, 2);
  assert.equal(warningSummary(report), 'IMAP 993 (TLS), SMTP 465 (TLS): selbstsigniert — Desktop-Mailprogramme und iPhone vertrauen diesem Zertifikat nicht (CN=mail.localhost)');
  assert.deepEqual(problemPorts(null), []);
});

test('unreadable private key: names the certificate, what the protocols do now and what to do', async () => {
  const { unreadableKeyText } = await import('./servedCert.ts');
  assert.equal(
    unreadableKeyText({ id: 'c1', name: 'Firmenzertifikat', services: ['SMTP', 'IMAP', 'POP3'], https: false }),
    'Privater Schlüssel von Firmenzertifikat nicht lesbar — Mail-Protokolle nutzen das selbstsignierte Ersatzzertifikat; Zertifikat neu ausstellen oder hochladen',
  );
  assert.match(unreadableKeyText({ id: 'c2', name: 'Web', services: [], https: true }), /^Privater Schlüssel von Web nicht lesbar — HTTPS liefert es nicht aus; /);
  assert.match(unreadableKeyText({ id: 'c3', name: 'Beides', services: ['SMTP'], https: true }), /Ersatzzertifikat, HTTPS liefert es nicht aus/);
});

test('the served-certificate warning (SSL/TLS page + dashboard) renders unreadable keys', async () => {
  const { readFileSync } = await import('node:fs');
  const component = readFileSync(new URL('../components/ServedCert.tsx', import.meta.url), 'utf8');
  assert.match(component, /data\?\.unreadableKeys \?\? \[\]/, 'older servers send no field');
  assert.match(component, /<UnreadableKeyWarning certs=\{unreadable\}/);
  assert.match(component, /unreadableKeyText\(c\)/);
  for (const page of ['../pages/CertificatesPage.tsx', '../pages/DashboardPage.tsx']) {
    assert.match(readFileSync(new URL(page, import.meta.url), 'utf8'), /<ServedCertWarning\b/, page);
  }
});

// ── w2b: status chips in the certificate overview ────────────────────────────

const report = (over: Partial<ServedReport> = {}): ServedReport => ({
  hostname: 'mail.example.com', problem: false, suggestedCert: null, ports: [], ...over,
});
const trusted = cert('mail.example.com', { selfSigned: false, hostnameMatch: true, trusted: true });
const mine = (protocol: ServedPort['protocol'], p: number, tls: boolean) =>
  port(protocol, p, tls, { cert: trusted, certId: 'le', certName: 'LE' });
const holder = { id: 'le', services: ['SMTP', 'IMAP', 'POP3'], isActiveHttps: true };

test('chips: one per held service (mail protocols in order, HTTPS last); none for an unused certificate', () => {
  assert.deepEqual(certServiceChips(holder, report()).map((c) => c.service), ['SMTP', 'IMAP', 'POP3', 'HTTPS']);
  assert.deepEqual(certServiceChips({ id: 'x', services: ['IMAP'], isActiveHttps: false }, report()).map((c) => c.service), ['IMAP'], 'legacy partial set');
  assert.deepEqual(certServiceChips({ id: 'x', services: [], isActiveHttps: false }, report()), []);
});

test('chips: OK when every reachable port of the service serves this certificate', () => {
  const r = report({
    ports: [mine('imap', 993, true), mine('imap', 143, false), mine('smtp', 465, true),
      port('smtp', 25, false, { ok: false, error: 'STARTTLS not offered' }), mine('pop3', 995, true)],
    https: mine('https', 443, true),
  });
  const chips = certServiceChips(holder, r);
  assert.deepEqual(chips.map((c) => c.state), ['ok', 'ok', 'ok', 'ok']);
  const smtp = chips.find((c) => c.service === 'SMTP')!;
  assert.deepEqual(smtp.details, ['SMTP 465 (TLS): liefert dieses Zertifikat', 'SMTP 25 (STARTTLS): nicht erreichbar (STARTTLS not offered)']);
  assert.equal(chipLabel(smtp), 'SMTP: OK, dieses Zertifikat wird ausgeliefert');
});

test('chips: warning lists the ports that serve another / self-signed / mismatched / expired certificate', () => {
  const r = report({
    problem: true,
    ports: [
      mine('imap', 993, true),
      port('imap', 143, false, { cert: cert('mail.localhost'), problem: 'self-signed', certId: 'self', certName: 'Standard' }),
      port('smtp', 465, true, { cert: cert('other.example.org', { selfSigned: false }), problem: 'hostname-mismatch' }),
      port('pop3', 995, true, { cert: cert('mail.example.com', { selfSigned: false, hostnameMatch: true, expired: true }), problem: 'expired', certId: 'le', certName: 'LE' }),
    ],
    https: port('https', 443, true, { cert: trusted, certId: 'web', certName: 'Web' }),
  });
  const [smtp, imap, pop3, https] = certServiceChips(holder, r);
  assert.equal(imap!.state, 'warning');
  assert.deepEqual(imap!.details, [
    'IMAP 993 (TLS): liefert dieses Zertifikat',
    'IMAP 143 (STARTTLS): selbstsigniert — Desktop-Mailprogramme und iPhone vertrauen diesem Zertifikat nicht („Standard“)',
  ]);
  assert.deepEqual(smtp!.details, ['SMTP 465 (TLS): passt nicht zu mail.example.com (CN=other.example.org)']);
  assert.equal(pop3!.state, 'warning');
  assert.deepEqual(pop3!.details, ['POP3 995 (TLS): abgelaufen („LE“)']);
  assert.equal(https!.state, 'warning');
  assert.deepEqual(https!.details, ['HTTPS 443 (TLS): liefert ein anderes Zertifikat („Web“)']);
  assert.equal(chipLabel(https!), 'HTTPS: Warnung');
});

test('chips: unknown while loading, without ports or when every port is unreachable; HTTPS server not running = warning', () => {
  assert.deepEqual(certServiceChips(holder, undefined).map((c) => c.state), ['unknown', 'unknown', 'unknown', 'unknown']);
  const r = report({ ports: [port('smtp', 25, false, { ok: false, error: 'refused' })] });
  const [smtp, imap, , httpsOld] = certServiceChips(holder, r);
  assert.equal(smtp!.state, 'unknown');
  assert.equal(imap!.state, 'unknown');
  assert.deepEqual(imap!.details, ['Kein aktiver Port gefunden']);
  assert.equal(httpsOld!.state, 'unknown', 'older server without the https field');
  assert.equal(chipLabel(httpsOld!), 'HTTPS: nicht geprüft');
  const notRunning = certServiceChips(holder, report({ https: null }))[3]!;
  assert.equal(notRunning.state, 'warning');
  assert.match(notRunning.details[0]!, /HTTPS-Server läuft nicht/);
});

test('protocolFixes: only the warning mail protocols move to the suggested certificate', () => {
  const suggestedCert = { id: 'le', name: 'LE' };
  const warn = report({ problem: true, suggestedCert, ports: [port('imap', 993, true, { cert: cert('mail.localhost'), problem: 'self-signed' })], https: null });
  assert.deepEqual(warningMailProtocols(warn), ['IMAP']);
  assert.deepEqual(protocolFixes(warn), [{ id: 'le', name: 'LE', protocols: ['IMAP'] }]);
  assert.deepEqual(mailBannerFix(warn), { id: 'le', name: 'LE', protocols: ['IMAP'] });
  assert.deepEqual(protocolFixes({ ...warn, suggestedCert: null }), [], 'nothing to assign');
  assert.deepEqual(protocolFixes(undefined), []);
  assert.equal(mailBannerFix(undefined), null);
});

test('SSL/TLS page: services in the overview instead of a separate served-certificate table', async () => {
  const { readFileSync } = await import('node:fs');
  const page = readFileSync(new URL('../pages/CertificatesPage.tsx', import.meta.url), 'utf8');
  const component = readFileSync(new URL('../components/ServedCert.tsx', import.meta.url), 'utf8');
  assert.match(page, /<CertServiceLine cert=\{cert\} allCerts=\{certs\}/);
  assert.doesNotMatch(page + component, /ServedCertTable|Tatsächlich ausgeliefert/);
});

test('httpsNamesSummary: "all valid" only when every name was checked and is valid', () => {
  const name = (outcome: 'valid' | 'invalid' | 'unverifiable') => ({ outcome }) as never;
  assert.equal(httpsNamesSummary(undefined), null);
  assert.equal(httpsNamesSummary({ httpsNames: [] }), null);
  assert.deepEqual(httpsNamesSummary({ httpsNames: [name('valid')], httpsTrust: 'ok' }), { kind: 'ok', count: 1 });
  assert.deepEqual(httpsNamesSummary({ httpsNames: [name('valid'), name('unverifiable')] }), { kind: 'partial', valid: 1, total: 2 });
  assert.deepEqual(httpsNamesSummary({ httpsNames: [name('valid')], httpsNamesTotal: 3 }), { kind: 'partial', valid: 1, total: 3 });
  assert.equal(httpsNamesSummary({ httpsNames: [name('valid')], httpsTrust: 'unknown' }), null);
});

test('httpsSwitchName', () => {
  assert.equal(httpsSwitchName(8443), 'HTTPS (Port 8443)');
});

// ── 10.9: protocol badges = the switches of a certificate row ────────────────

const NOW = Date.parse('2026-12-12T00:00:00Z');
const FUTURE = '2027-03-01T00:00:00Z';
const PAST = '2026-11-01T00:00:00Z';
type BadgeCert = Parameters<typeof protocolBadges>[0];
const row = (over: Partial<BadgeCert>): BadgeCert => ({
  id: 'x', name: 'x', services: [], isActiveHttps: false, isActiveProtocol: false,
  type: 'CUSTOM', status: 'ACTIVE', expiresAt: FUTURE, ...over,
});

test('protocolBadges: always four, fixed order, plain names; assigned/not assigned and who holds it now', () => {
  const self = row({ id: 'self', name: 'mail.localhost', type: 'SELF_SIGNED', services: ['SMTP', 'POP3'], isActiveProtocol: true });
  const le = row({ id: 'le', name: 'mail.example.com', type: 'LETSENCRYPT', services: ['IMAP'], isActiveProtocol: true, isActiveHttps: true });
  const all = [self, le];
  const badges = protocolBadges(le, all, [], NOW);
  assert.deepEqual(badges.map((b) => b.protocol), ['SMTP', 'IMAP', 'POP3', 'HTTPS']);
  assert.deepEqual(badges.map((b) => b.assigned), [false, true, false, true]);
  assert.deepEqual(badges.map((b) => b.look), ['off', 'ok', 'off', 'ok']);
  assert.deepEqual(badges.map((b) => b.state), ['off', 'default', 'off', 'default']);
  assert.ok(badges[1]!.lines.includes('Standard für IMAP – zum Ändern IMAP bei einem anderen Zertifikat als Standard einschalten.'));
  assert.ok(badges[0]!.lines.includes('Zurzeit: „mail.localhost“'), 'names the current holder');
  assert.ok(badges[1]!.lines.includes('Zurzeit: „mail.example.com“'));
  assert.ok(badges.every((b) => b.lockReason === null), 'a valid certificate can switch everything');
  // nobody holds HTTPS besides the self-signed default (not listed): fallback wording
  assert.ok(protocolBadges(self, all, [], NOW)[3]!.lines.includes('Zurzeit: „mail.example.com“'));
  assert.ok(protocolBadges(self, [self], [], NOW)[3]!.lines.includes('Zurzeit: selbstsigniertes Standard-Zertifikat'));
});

test('protocolBadges: an assigned protocol keeps the warning colour and details of its served-state chip', () => {
  const c = row({ id: 'c', services: ['SMTP'], isActiveProtocol: true, isActiveHttps: true });
  const chips = [
    { service: 'SMTP' as const, state: 'warning' as const, details: ['SMTP 25 (STARTTLS): liefert ein anderes Zertifikat'] },
    { service: 'HTTPS' as const, state: 'unknown' as const, details: ['Nicht geprüft'] },
  ];
  const [smtp, , , https] = protocolBadges(c, [c], chips, NOW);
  assert.equal(smtp!.look, 'warning');
  assert.equal(smtp!.lines[0], 'SMTP: Warnung');
  assert.ok(smtp!.lines.includes('SMTP 25 (STARTTLS): liefert ein anderes Zertifikat'));
  assert.equal(https!.look, 'ok', 'not checked is still assigned (green)');
});

test('protocolBadges: a pending Let\'s Encrypt claim is "pending", still switchable', () => {
  const pending = row({ id: 'p', name: 'neu', type: 'LETSENCRYPT', status: 'PENDING', expiresAt: null, services: ['IMAP', 'HTTPS'] });
  const holder = row({ id: 'h', name: 'alt', services: ['IMAP'], isActiveProtocol: true });
  const badges = protocolBadges(pending, [pending, holder], [], NOW);
  assert.deepEqual(badges.map((b) => b.look), ['off', 'pending', 'off', 'pending']);
  assert.equal(badges[1]!.assigned, true);
  assert.equal(badges[1]!.lines[0], 'IMAP wird nach der Ausstellung zugewiesen');
  assert.ok(badges[1]!.lines.includes('Zurzeit: „alt“'), 'the old certificate serves until issued');
  assert.ok(badges.every((b) => b.lockReason === null), 'a pending order can take protocols');
});

test('protocolBadges: locked where the dialog switch is locked, with the reason in the tooltip', () => {
  const self = row({ id: 'self', type: 'SELF_SIGNED', services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  assert.ok(protocolBadges(self, [self], [], NOW).every((b) => b.lockReason !== null && b.lines.includes(b.lockReason)),
    'the self-signed default cannot switch off what it holds');
  const staging = row({ type: 'LETSENCRYPT', acmeStaging: true });
  assert.deepEqual(protocolBadges(staging, [], [], NOW).map((b) => b.lockReason !== null), [true, true, true, false],
    'staging: never mail protocols, HTTPS is allowed');
  const expired = row({ status: 'EXPIRED', expiresAt: PAST, services: ['SMTP'] });
  assert.deepEqual(protocolBadges(expired, [], [], NOW).map((b) => b.lockReason !== null), [false, true, true, true],
    'not usable: cannot take protocols, can give back the one it holds');
});

test('w2b: a wrong HTTPS certificate raises its own warning line; a matching one or a silent server does not', async () => {
  const { httpsServedProblem, httpsWarningText } = await import('./servedCert.ts');
  const base: ServedReport = { hostname: 'mail.example.com', problem: false, suggestedCert: null, ports: [] };
  const wrong = port('https', 443, true, { problem: 'hostname-mismatch', cert: cert('mail.localhost') });
  assert.equal(httpsServedProblem({ ...base, https: wrong }), wrong);
  assert.equal(httpsWarningText(base, wrong), 'HTTPS (Port 443): passt nicht zu mail.example.com (CN=mail.localhost)');
  assert.equal(httpsServedProblem({ ...base, https: port('https', 443, true) }), null);
  assert.equal(httpsServedProblem({ ...base, https: null }), null, 'not listening is the chip\'s job, not a wrong certificate');
  assert.equal(httpsServedProblem(base), null, 'older servers without the HTTPS probe');
  assert.equal(httpsServedProblem(undefined), null);
});

test('10.9: a proxy terminates HTTPS — every HTTPS badge names it; the row holding HTTPS warns, still clickable', () => {
  const holder = row({ id: 'le', name: 'mail.example.com', isActiveHttps: true });
  const other = row({ id: 'o', name: 'other' });
  const byProxy = 'HTTPS wird von Traefik bereitgestellt';
  const warn = 'HTTPS ist „mail.example.com“ zugewiesen, aber Clients erhalten das Zertifikat von Traefik, weil Traefik HTTPS beantwortet';
  const held = protocolBadges(holder, [holder, other], [], NOW, { byProxy, assignedWarning: warn })[3]!;
  assert.equal(held.look, 'warning');
  assert.ok(held.lines.includes(byProxy) && held.lines.includes(warn));
  assert.equal(held.lockReason, null, 'assigning / removing HTTPS stays allowed');
  const free = protocolBadges(other, [holder, other], [], NOW, { byProxy })[3]!;
  assert.equal(free.look, 'off');
  assert.ok(free.lines.includes(byProxy));
  // the warning only applies to the row that holds HTTPS; the mail badges are untouched
  const off = protocolBadges(other, [holder, other], [], NOW, { byProxy, assignedWarning: warn });
  assert.ok(!off[3]!.lines.includes(warn));
  assert.ok(off.slice(0, 3).every((b) => !b.lines.includes(byProxy)));
  // the proxy line replaces the older chip detail ("TLS wird vor CoreMail beendet …")
  const chips = [{ service: 'HTTPS' as const, state: 'unknown' as const, details: ['TLS wird vor CoreMail beendet'] }];
  assert.ok(!protocolBadges(holder, [holder], chips, NOW, { byProxy })[3]!.lines.includes('TLS wird vor CoreMail beendet'));
  assert.ok(protocolBadges(holder, [holder], chips, NOW)[3]!.lines.includes('TLS wird vor CoreMail beendet'));
});

// ── 10.9.2: a protocol certificate for imap.<domain> only (not the public host name) ──

const HB = 'mail.heybuddy.fit';
const imapOnly = cert('imap.heybuddy.fit', { selfSigned: false, hostnameMatch: false, trusted: true });
const noteReport = (): ServedReport => ({
  hostname: HB, problem: false, suggestedCert: null,
  ports: [
    port('imap', 993, true, {
      cert: imapOnly, certId: 'imap', certName: 'imap.heybuddy.fit', note: 'public-hostname-not-covered',
      names: [HB, 'imap.heybuddy.fit'], coveredNames: ['imap.heybuddy.fit'], uncoveredNames: [HB],
    }),
    port('imap', 143, false, {
      cert: imapOnly, certId: 'imap', certName: 'imap.heybuddy.fit', note: 'public-hostname-not-covered',
      names: [HB, 'imap.heybuddy.fit'], coveredNames: ['imap.heybuddy.fit'], uncoveredNames: [HB],
    }),
    port('smtp', 465, true, {
      cert: cert(HB, { selfSigned: false, hostnameMatch: true, trusted: true }), certId: 'mail', certName: HB, note: null,
      names: [HB, 'smtp.heybuddy.fit'], coveredNames: [HB], uncoveredNames: ['smtp.heybuddy.fit'],
    }),
  ],
});
const NOTE_TEXT = 'IMAP liefert imap.heybuddy.fit. Mailprogramme, die mail.heybuddy.fit als IMAP-Server eingetragen haben, '
  + 'erhalten einen Zertifikatsfehler — für beide Namen ein gemeinsames Zertifikat anfordern '
  + '(Let\'s Encrypt mit mail.heybuddy.fit und imap.heybuddy.fit).';

test('partialCoverageText: built from the data; several names are listed', () => {
  assert.equal(partialCoverageText('IMAP', ['imap.heybuddy.fit'], HB), NOTE_TEXT);
  assert.match(partialCoverageText('SMTP', ['smtp.a.example', 'smtp.b.example'], 'mail.a.example'),
    /^SMTP liefert smtp\.a\.example und smtp\.b\.example\. .* als SMTP-Server .*\(Let's Encrypt mit mail\.a\.example, smtp\.a\.example und smtp\.b\.example\)\.$/);
});

test('note case: the IMAP badge stays green (assigned, OK) with the info line in its tooltip; no warning, no "Jetzt zuweisen"', () => {
  const r = noteReport();
  const imapCert = row({ id: 'imap', name: 'imap.heybuddy.fit', type: 'LETSENCRYPT', services: ['IMAP'], isActiveProtocol: true });
  const mailCert = row({ id: 'mail', name: HB, type: 'LETSENCRYPT', services: ['SMTP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  const chips = certServiceChips(imapCert, r);
  assert.deepEqual(chips.map((c) => [c.service, c.state]), [['IMAP', 'ok']]);
  assert.deepEqual(chips[0]!.notes, [NOTE_TEXT], 'one info line for both IMAP ports');
  const imapBadge = protocolBadges(imapCert, [imapCert, mailCert], chips, NOW)[1]!;
  assert.equal(imapBadge.look, 'ok');
  assert.equal(imapBadge.lines.filter((l) => l === NOTE_TEXT).length, 1);
  assert.deepEqual(protocolFixes({ ...r, suggestedCert: { id: 'mail', name: HB } }, [imapCert, mailCert]), [], 'nothing to fix');
  // the other certificate's badges carry no note
  const mailBadges = protocolBadges(mailCert, [imapCert, mailCert], certServiceChips(mailCert, r), NOW);
  assert.ok(mailBadges.every((b) => !b.lines.includes(NOTE_TEXT)));
  assert.equal(problemPorts(r).length, 0, 'no amber banner');
});

test('partialCoverageNotes + bothNamesPrefill: info line content and Let\'s Encrypt prefill', () => {
  const r = noteReport();
  assert.deepEqual(partialCoverageNotes(r), [{ protocol: 'IMAP', names: ['imap.heybuddy.fit'], certIds: ['imap'], text: NOTE_TEXT }]);
  const imapCert = row({ id: 'imap', name: 'imap.heybuddy.fit', services: ['IMAP'], isActiveProtocol: true });
  const mailCert = row({ id: 'mail', name: HB, services: ['SMTP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
  assert.deepEqual(bothNamesPrefill(r, [imapCert, mailCert]), { name: HB, domains: [HB, 'imap.heybuddy.fit'], protocols: ['IMAP'] });
  // the partial certificate also holds POP3: preselected as well
  const imapPop = { ...imapCert, services: ['IMAP', 'POP3'] };
  assert.deepEqual(bothNamesPrefill(r, [imapPop, mailCert])!.protocols, ['IMAP', 'POP3']);
  // unknown certificate row: at least the protocol in the note case
  assert.deepEqual(bothNamesPrefill(r, [])!.protocols, ['IMAP']);
  // nothing without a note (and on servers before 10.9.2)
  const plain = report({ ports: [port('imap', 993, true, { cert: trusted, certId: 'le' })] });
  assert.deepEqual(partialCoverageNotes(plain), []);
  assert.equal(bothNamesPrefill(plain, []), null);
  assert.deepEqual(partialCoverageNotes(undefined), []);
});

test('SSL/TLS page: the partial-coverage info line opens the Let\'s Encrypt dialog prefilled', async () => {
  const { readFileSync } = await import('node:fs');
  const page = readFileSync(new URL('../pages/CertificatesPage.tsx', import.meta.url), 'utf8');
  const component = readFileSync(new URL('../components/ServedCert.tsx', import.meta.url), 'utf8');
  assert.match(page, /<PartialCoverageInfo allCerts=\{certs\} onRequestBoth=/);
  assert.match(page, /<LetsEncryptModal .*prefill=\{lePrefill\}/);
  assert.match(component, /Zertifikat für beide Namen anfordern/);
});

// ── 10.9.2: the fix button sits only in the row of the certificate the protocols move to ──

const imapRow = () => row({ id: 'imap', name: 'imap.heybuddy.fit', type: 'LETSENCRYPT', services: ['IMAP'], isActiveProtocol: true });
const mailRow = () => row({ id: 'mail', name: HB, type: 'LETSENCRYPT', services: ['SMTP', 'POP3'], isActiveProtocol: true, isActiveHttps: true });
/** IMAP serves the self-signed default (e.g. a reload failed); the server suggests mail.heybuddy.fit. */
const imapAmber = (): ServedReport => ({
  hostname: HB, problem: true, suggestedCert: { id: 'mail', name: HB },
  ports: [
    port('imap', 993, true, { cert: cert('mail.localhost'), problem: 'self-signed', certId: 'self', certName: 'mail.localhost' }),
    port('smtp', 465, true, { cert: cert(HB, { selfSigned: false, hostnameMatch: true, trusted: true }), certId: 'mail', certName: HB }),
  ],
});

test('IMAP amber, suggestion = another certificate: no button in the IMAP row, "Für IMAP verwenden" in the suggested row', () => {
  const r = imapAmber();
  const all = [imapRow(), mailRow()];
  const fixes = protocolFixes(r, all);
  assert.deepEqual(fixes, [{ id: 'mail', name: HB, protocols: ['IMAP'] }], 'SMTP/POP3 sit there already, only IMAP moves');
  assert.equal(rowFix('imap', fixes), null, 'the warning row never moves its protocol elsewhere');
  const fix = rowFix('mail', fixes)!;
  assert.equal(fixButtonText(fix), 'Für IMAP verwenden');
  assert.equal(fixActionText(fix), '„mail.heybuddy.fit“ für IMAP verwenden');
  assert.equal(fixToast(fix), 'IMAP: jetzt „mail.heybuddy.fit“');
  // the amber IMAP badge names the suggestion instead
  const imapBadge = protocolBadges(all[0]!, all, certServiceChips(all[0]!, r), NOW, { fixes })[1]!;
  assert.equal(imapBadge.look, 'warning');
  assert.ok(imapBadge.lines.includes('Vorschlag: „mail.heybuddy.fit“ für IMAP verwenden (Knopf in dessen Zeile oder oben im Hinweis)'));
  // the suggested row's badges carry no suggestion line
  const mailBadges = protocolBadges(all[1]!, all, certServiceChips(all[1]!, r), NOW, { fixes });
  assert.ok(mailBadges.every((b) => !b.lines.some((l) => l.startsWith('Vorschlag:'))));
  // the banner moves the same protocols
  assert.deepEqual(mailBannerFix(r, all), fix);
});

test('protocols already on the suggested certificate are not listed; several are joined', () => {
  const r: ServedReport = {
    ...imapAmber(),
    ports: [
      port('imap', 993, true, { cert: cert('mail.localhost'), problem: 'self-signed' }),
      port('pop3', 995, true, { cert: cert('mail.localhost'), problem: 'self-signed' }),
      port('smtp', 465, true, { cert: cert('mail.localhost'), problem: 'expired' }),
    ],
  };
  assert.deepEqual(warningMailProtocols(r), ['SMTP', 'IMAP', 'POP3']);
  // mail.heybuddy.fit holds SMTP and POP3 (still served self-signed, e.g. before the reload): only IMAP moves
  assert.deepEqual(protocolFixes(r, [imapRow(), mailRow()])[0]!.protocols, ['IMAP']);
  const bare = row({ id: 'mail', name: HB, type: 'LETSENCRYPT' });
  const fix = protocolFixes(r, [bare])[0]!;
  assert.deepEqual(fix.protocols, ['SMTP', 'IMAP', 'POP3']);
  assert.equal(fixButtonText(fix), 'Für SMTP, IMAP und POP3 verwenden');
  assert.equal(fixToast(fix, true), 'SMTP, IMAP und POP3: wird nach der Ausstellung „mail.heybuddy.fit“ zugewiesen');
  // everything already there: no fix at all (no banner button either)
  const full = row({ id: 'mail', name: HB, type: 'LETSENCRYPT', services: ['SMTP', 'IMAP', 'POP3'] });
  assert.deepEqual(protocolFixes(r, [full]), []);
  assert.equal(mailBannerFix(r, [full]), null);
});

test('no warning: no button anywhere, no suggestion line', () => {
  const r = noteReport();
  const all = [imapRow(), mailRow()];
  const fixes = protocolFixes({ ...r, suggestedCert: { id: 'mail', name: HB } }, all);
  assert.deepEqual(fixes, []);
  for (const c of all) {
    assert.equal(rowFix(c.id, fixes), null);
    assert.ok(protocolBadges(c, all, certServiceChips(c, r), NOW, { fixes }).every((b) => !b.lines.some((l) => l.startsWith('Vorschlag:'))));
  }
});

test('SMTP on smtp.<domain> and POP3 on pop.<domain> (note case): green, no button moving them away', () => {
  const smtpOnly = cert('smtp.heybuddy.fit', { selfSigned: false, hostnameMatch: false, trusted: true });
  const popOnly = cert('pop.heybuddy.fit', { selfSigned: false, hostnameMatch: false, trusted: true });
  const r: ServedReport = {
    hostname: HB, problem: false, suggestedCert: { id: 'mail', name: HB },
    ports: [
      port('smtp', 465, true, { cert: smtpOnly, certId: 'smtp', certName: 'smtp.heybuddy.fit', note: 'public-hostname-not-covered',
        names: [HB, 'smtp.heybuddy.fit'], coveredNames: ['smtp.heybuddy.fit'], uncoveredNames: [HB] }),
      port('pop3', 995, true, { cert: popOnly, certId: 'pop', certName: 'pop.heybuddy.fit', note: 'public-hostname-not-covered',
        names: [HB, 'pop.heybuddy.fit', 'pop3.heybuddy.fit'], coveredNames: ['pop.heybuddy.fit'], uncoveredNames: [HB, 'pop3.heybuddy.fit'] }),
    ],
  };
  const smtpRow = row({ id: 'smtp', name: 'smtp.heybuddy.fit', type: 'LETSENCRYPT', services: ['SMTP'], isActiveProtocol: true });
  const popRow = row({ id: 'pop', name: 'pop.heybuddy.fit', type: 'LETSENCRYPT', services: ['POP3'], isActiveProtocol: true });
  const all = [smtpRow, popRow, mailRow()];
  const fixes = protocolFixes(r, all);
  assert.deepEqual(fixes, []);
  assert.equal(protocolBadges(smtpRow, all, certServiceChips(smtpRow, r), NOW, { fixes })[0]!.look, 'ok');
  assert.equal(protocolBadges(popRow, all, certServiceChips(popRow, r), NOW, { fixes })[2]!.look, 'ok');
});

test('HTTPS: the fix moves HTTPS only, from the suggested row (hint switch-on); none otherwise', () => {
  const base = { ...report({ hostname: HB }), httpsTrust: 'problem' as const, httpsHint: 'switch-on',
    httpsSuggestedCert: { id: 'mail', name: HB, isActiveHttps: false } };
  const web = row({ id: 'web', name: 'web', type: 'CUSTOM', isActiveHttps: true });
  const mail = row({ id: 'mail', name: HB, type: 'LETSENCRYPT', services: ['SMTP', 'IMAP', 'POP3'], isActiveProtocol: true });
  const fixes = protocolFixes(base, [web, mail]);
  assert.deepEqual(fixes, [{ id: 'mail', name: HB, protocols: ['HTTPS'] }]);
  assert.equal(fixButtonText(rowFix('mail', fixes)!), 'Für HTTPS verwenden');
  assert.equal(rowFix('web', fixes), null);
  assert.equal(mailBannerFix(base, [web, mail]), null, 'the mail banner never moves HTTPS');
  assert.equal(fixSuggestionLine(fixes[0]!, 'HTTPS'), 'Vorschlag: „mail.heybuddy.fit“ für HTTPS verwenden (Knopf in dessen Zeile)');
  // mail and HTTPS to the same certificate: one button
  const both = { ...base, problem: true, suggestedCert: { id: 'mail', name: HB },
    ports: [port('imap', 993, true, { cert: cert('mail.localhost'), problem: 'self-signed' })] };
  const bare = row({ id: 'mail', name: HB, type: 'LETSENCRYPT' });
  assert.equal(fixButtonText(protocolFixes(both, [bare])[0]!), 'Für IMAP und HTTPS verwenden');
  // nothing to switch: proxy in front, already switched on, valid, no certificate
  for (const over of [{ httpsHint: 'upstream' }, { httpsHint: 'not-served-yet' }, { httpsTrust: 'ok' as const }, { httpsHint: 'order', httpsSuggestedCert: null }]) {
    assert.deepEqual(protocolFixes({ ...base, ...over }, [web, mail]), [], JSON.stringify(over));
  }
});

test('fixBody: HTTPS-only fix sends only https (mail protocols untouched)', () => {
  const target = { services: ['SMTP'], isActiveHttps: false };
  assert.deepEqual(fixBody({ protocols: ['HTTPS'] }, target), { https: true });
});

test('fixBody: mail-only fix sends no https — a stale https:false can never drop HTTPS', () => {
  const target = { services: ['SMTP'], isActiveHttps: true };
  assert.deepEqual(fixBody({ protocols: ['IMAP', 'POP3'] }, target), { services: ['SMTP', 'IMAP', 'POP3'] });
  assert.deepEqual(fixBody({ protocols: ['IMAP'] }, { services: [], protocols: ['HTTPS'] }), { services: ['IMAP'] });
});

test('fixBody: mixed fix sends fresh mail set plus moving, and https:true', () => {
  const target = { services: ['POP3'], isActiveHttps: false };
  assert.deepEqual(fixBody({ protocols: ['IMAP', 'HTTPS'] }, target), { services: ['IMAP', 'POP3'], https: true });
});

test('fixBody: unknown target — only the moving protocols', () => {
  assert.deepEqual(fixBody({ protocols: ['SMTP'] }, undefined), { services: ['SMTP'] });
});

test('10.9.9 protocolBadges: three states — default, served by name, off (with name hint)', () => {
  const c = row({
    id: 'c', name: 'mail.example.com', services: ['IMAP'], isActiveProtocol: true,
    sniProtocols: ['IMAP', 'SMTP'], domains: ['imap.example.com', 'mail.example.com'],
  });
  const [smtp, imap, pop3, https] = protocolBadges(c, [c], [], NOW);
  assert.deepEqual([smtp, imap, pop3, https].map((b) => b.state), ['sni', 'default', 'off', 'off']);
  assert.deepEqual([smtp, imap, pop3, https].map((b) => b.look), ['sni', 'ok', 'off', 'off']);
  assert.equal(smtp!.lockReason, null, 'a served-by-name badge can always be switched off');
  assert.ok(smtp!.lines.includes('Ausgeliefert für: imap.example.com, mail.example.com'));
  assert.ok(imap!.lines.includes('Ausgeliefert für: imap.example.com, mail.example.com'));
  // off + a name that fits → hint; off without a fitting name → none
  assert.equal(pop3!.nameHint, 'mail.example.com');
  assert.ok(pop3!.lines.includes('Der Name mail.example.com passt zu POP3 – POP3 liefert dieses Zertifikat aber nicht aus. Einschalten unter „Ausliefern per Name“.'));
  assert.equal(smtp!.nameHint, null, 'only the off state carries the hint');
  assert.equal(https!.nameHint, 'mail.example.com');
  const imapOnly = row({ id: 'i', domains: ['imap.example.com'] });
  assert.deepEqual(protocolBadges(imapOnly, [imapOnly], [], NOW).map((b) => b.nameHint), [null, 'imap.example.com', null, null]);
});

test('10.9.9 HTTPS tooltip lists the checked names of this certificate, warns for invalid ones', () => {
  const chk = (hostname: string, outcome: 'valid' | 'invalid' | 'unverifiable', certId: string | null, reason: string | null = null) =>
    ({ hostname, outcome, reason, detail: null, certId, certName: certId, servedBy: 'coremail', checkedAt: '', port: 443, peer: null }) as never;
  const c = row({ id: 'c', isActiveHttps: true, services: [], protocols: ['HTTPS'], sniProtocols: ['HTTPS'], domains: ['mail.example.com'] });
  const names = [chk('mail.example.com', 'valid', 'c'), chk('webmail.example.com', 'invalid', 'c', 'Name passt nicht'), chk('other.example.com', 'valid', 'x')];
  const lines = protocolBadges(c, [c], [], NOW, { httpsNames: names })[3]!.lines;
  assert.ok(lines.includes('Ausgeliefert für: mail.example.com, webmail.example.com'));
  assert.ok(lines.includes('Warnung: webmail.example.com – Name passt nicht'));
  assert.ok(!lines.some((l) => l.includes('other.example.com')));
  assert.deepEqual(httpsNameRow(names[1]), { hostname: 'webmail.example.com', mark: '⚠', text: 'ungültig (Name passt nicht)', certName: 'c', invalid: true });
  assert.equal(httpsNameRow(chk('a.example.com', 'unverifiable', null)).mark, '–');
  assert.equal(httpsNameRow(chk('a.example.com', 'valid', 'c')).mark, '✓');
});
