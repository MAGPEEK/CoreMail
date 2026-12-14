# 10.9.9 — Certificate switches per protocol, several domains per protocol

Status: approved by the owner on 2026-12-14. Type: fix (the switches must again say what a protocol serves).

## Problem

Since 10.9.5 every usable certificate is served by SNI on SMTP/IMAP/POP3, and the HTTPS proxy serves every
usable certificate as well. The protocol chips on the certificate page only show the *assigned* certificate
(the default). A certificate whose chip is grey is still served for its names — the switches no longer say
what a protocol serves.

## Model

Per certificate and protocol (SMTP, IMAP, POP3, HTTPS) three states:

| State    | Meaning                                                                    | Stored as                                              |
|----------|----------------------------------------------------------------------------|--------------------------------------------------------|
| Default  | served to clients without SNI / with a name no enabled certificate covers  | as today: `services` (mail, + `isActiveProtocol`), `isActiveHttps` |
| Enabled  | served for the names it covers (SNI)                                       | not in NEW `Certificate.sniDisabled String[] @default([])` |
| Off      | never served on that protocol                                              | in `sniDisabled` (and not the default)                 |

- Exactly one default per protocol (unchanged rules: `assignOrDiscard`, `planProtocolMove`, self-signed fallback).
- A default certificate is always also served for its names (it is the default plan of MailSni).
- Several certificates may be enabled per protocol (imap.a.de, imap.b.de, imap.c.de on IMAP).
- SNI candidates for protocol P = usable certificates (core `usableSniCerts`, readable key) with P not in `sniDisabled`.
  - Mail: `loadSniCandidates(service)` filters by service; each mail server loads its own.
  - HTTPS: the tls-proxy SNI plan = the HTTPS default + certificates with 'HTTPS' in `sniServices`.

## Upgrade (no behaviour change)

Stored inverted (`sniDisabled`, the switched-off protocols): the new column defaults to empty, so every
existing certificate stays served on all four protocols — what 10.9.5–10.9.8 do. No data migration, and an
older version simply ignores the column. Certificates created through the API get the pre-selection below;
internal ones (setup, self-signed fallback) keep the empty default.

## New certificates: pre-selection by name

Upload and Let's Encrypt request accept an optional `sniServices`; without it the API derives it from the
names (CN + SANs + domains[]): `imap.` → IMAP, `smtp.` → SMTP, `pop.`/`pop3.` → POP3, `mail.` → SMTP+IMAP+POP3,
`webmail.`/`autodiscover.`/`autoconfig.` and the public host name → HTTPS, a wildcard → all four. The dialogs
show the pre-selection as checkboxes the admin can change.

## API

- `PUT /api/v1/admin/certificates/:id` accepts `sniServices: string[]` (validated against SMTP/IMAP/POP3/HTTPS;
  staging certificates refused like today). Publishes the same TLS reload as a services change. Audited.
- Certificate list/detail return `sniServices`.
- `GET /served`: mail coverage per name from `loadProtocolTls` + `loadSniCandidates(service)` (already the
  10.9.8 shape); HTTPS judged per name (below).

## Served check per name (HTTPS too)

- Mail: unchanged from 10.9.8 but with the per-service candidates.
- HTTPS names: public host name, `autodiscover.<domain>` of every mail domain, and every name under a mail domain
  that an HTTPS-enabled certificate covers. Only names whose A record points to this server (same rule as
  `lib/client-mail-hosts.ts`, server resolver, cached) are handshaken (SNI = the name) in the background, like
  `public-https-check` (cached, never awaited by the request). Result per name: served certificate, trusted, valid.
- The UI chip of a certificate per protocol: Default / Enabled / Off, warning when the check finds a problem for
  one of its names; tooltip lists the names it is served for and the check result. Grey chip whose name fits the
  protocol (imap.→IMAP …): hint "Name passt zu IMAP – IMAP liefert dieses Zertifikat nicht aus. Einschalten?".

## Client settings per domain and login host

`GET /user/client-config` and the Apple profile:
1. `<protocol>.<mailbox domain>` (imap./smtp./pop.) when its A record points to this server and the protocol serves
   a trusted certificate for it (default or enabled candidate — same rule as the mail servers);
2. else the host the user is logged in at (request Host) when it is the mailbox's domain or a name under it, points
   to this server and the protocol serves a certificate naming it (a user of another domain never gets it);
3. else the configured host (imapHost/smtpHost/pop3Host, public host name).
DAV/ActiveSync/web base URL: the login host when HTTPS serves a trusted certificate for it and it is known (rule 2),
else the public host name. The Host header is never used unvalidated.

## Docs and tests

- docs: "Mehrere Domains" guide (DNS per domain, certificates, switches, ingress.extraHosts for HTTPS on Kubernetes).
- Unit tests for every rule above; e2e `tls-multi` extended: a certificate with a protocol off is NOT served for its
  name on that protocol; enabling it serves it; client-config for a user of the second domain shows imap.<D2>;
  migration keeps serving (schema-upgrade step or a unit test of the migration).
