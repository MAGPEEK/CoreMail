# Certificates (SSL/TLS)

BCP → **Server → SSL/TLS** manages every certificate of the server: Let's Encrypt (ACME
HTTP-01), uploaded (PEM + chain) and self-signed ones.

## One certificate per protocol (10.9)

Every certificate has four switches: **SMTP**, **IMAP**, **POP3** and **HTTPS**. One certificate
can hold all four, or each protocol can use a different certificate.

| Protocol | Ports | Stored as |
|---|---|---|
| **SMTP** | 25 / 465 / 587 | `SMTP` in the certificate's `services` |
| **IMAP** | 993 / 143 | `IMAP` in `services` |
| **POP3** | 995 / 110 | `POP3` in `services` |
| **HTTPS** | 443 (web client, BCP, ActiveSync, DAV, JMAP, autodiscover) | `isActiveHttps` |

These switches choose the **default** (Standard) of a protocol. Which other certificates a protocol
serves for their own names is a second set of switches per certificate, see
[Several mail domains](#several-mail-domains-1099).

Rules:

- **Exactly one certificate per protocol.** Switching a protocol on for a certificate takes it
  away from the certificate that had it.
- **A protocol always keeps a certificate.** Switching a protocol off (or deleting its
  certificate) gives it to the **self-signed default** for the public host name (an existing
  self-signed certificate for that name is reused, otherwise one is generated). The self-signed
  default cannot switch off a protocol it serves (`409 PROTOCOL_CERT_REQUIRED`, `protocols` names
  them): switch the protocol on for another certificate instead.
- **Applied at once, no restart.** SMTP, IMAP and POP3 reload their TLS context on Redis
  `settings:reload`; each server loads the certificate of its own service. HTTPS rebuilds its SNI
  map on `coremail:tls:reload` and swaps it into the running server — port 443 is not closed
  for a reload (new handshakes get the new certificate, open connections keep theirs).
- **Mail ports pick the certificate by requested name (10.9.5).** The protocol's certificate is
  the default; when a client asks (SNI) for a name it does not cover, SMTP/IMAP/POP3 (implicit
  TLS and STARTTLS/STLS) serve another usable certificate that covers it (not pending, not
  Let's Encrypt staging, not expired; CA-issued before self-signed). So `imap.` / `smtp.`
  certificates and the `mail.` certificate can be used side by side. 10.9.9: only certificates
  switched on for that protocol (below).
- **Audit:** every protocol that moves is written as `certificate.protocol.switch` with
  `changes.protocol` (`SMTP`, `IMAP`, `POP3` or `HTTPS`), from, to and reason.
- `isActiveProtocol` marks every certificate that serves at least one mail protocol.
  `server_settings.tlsCert` keeps a copy of the SMTP certificate (legacy fallback).
- HTTP → HTTPS redirect: none only while HTTPS is held by the self-signed default that CoreMail
  assigned automatically (HTTPS switched off, or its certificate deleted, with no trusted
  certificate to take over). Any certificate an admin assigns for HTTPS — that same self-signed
  one included — and every install from before 10.9 keep the redirect.

The BCP shows the state per certificate: the **Dienste** column of the certificate list has one
badge per protocol — **SMTP**, **IMAP**, **POP3**, **HTTPS**, always in this order — and the badges
are the switches:

- **green** = the protocol is assigned to this certificate (amber when a port serves something
  else, see [What the ports really serve](#what-the-ports-really-serve)); **grey** = not assigned;
  a protocol claimed by a Let's Encrypt order that is not issued yet is shown as pending.
- **Click** a grey badge: the protocol moves to this certificate. Click a green badge: the protocol
  goes back to the self-signed default. A toast names the move (for example
  `IMAP: jetzt „Let's Encrypt 2027“ (vorher „Upload 2026“)`; switched off:
`IMAP: zurück auf das selbstsignierte Zertifikat`).
- The tooltip names the state, the certificate that holds the protocol now and the served ports. A
  badge that cannot be switched (a protocol of the self-signed default, mail protocols of a staging
  certificate, a certificate that is neither valid nor pending) is disabled and the tooltip says
  why — the same rules as the switches. Roles without write access to `servers` see the badges
  without the switch function.

The expanded row and the edit dialog keep the four switches (the switches in the expanded row apply
at once).

API: `PUT /api/v1/admin/certificates/:id` with `services` (the mail protocols the certificate
should hold — omitted = unchanged) and `https` (`true` / `false`, omitted = unchanged). Create
requests (`upload`, `self-signed`, `letsencrypt`) take `services` and `https` the same way (an
entry `HTTPS` in `services` counts as `https: true`). Responses and `GET /certificates` carry
`protocols` (the protocols the certificate serves or waits for).
`POST …/:id/activate-protocol` (all three mail protocols) and `POST` / `DELETE …/:id/activate-https`
still work and are the same switches.

- A certificate that is not usable yet (Let's Encrypt still pending) keeps the switched-on
  protocols as a pending claim (HTTPS as the marker `HTTPS` in `services`); they are applied when
  the issuance succeeds (the ports keep their current certificate until then).
- Switching a protocol on for an issued certificate whose PEM is expired or not yet valid is
  refused (`400 CERT_NOT_VALID`).
- A Let's Encrypt certificate stays issued (ACTIVE) even when applying it fails afterwards (logged
  as error; switch it again or restart — the startup reconciliation repairs it).
- **Let's Encrypt staging** certificates (test, untrusted) never serve SMTP/IMAP/POP3
  (`409 STAGING_NO_MAIL_SERVICES`, `400` when ordering a staging certificate with mail
  protocols). HTTPS may use one.

**Upgrade from 10.8 and older:** nothing changes. The certificate that served SMTP/IMAP/POP3 keeps
all three, the HTTPS certificate keeps HTTPS (before 10.9 the three mail protocols always shared one
certificate — 9.3 — and HTTPS was a separate switch).

Before 9.3 the edit dialog only moved the `services` label: the BCP showed SMTP/IMAP/POP3 on a
Let's Encrypt certificate while 993/465/587 kept serving the self-signed `CN=mail.localhost`
certificate, and desktop and iOS mail clients refused to connect ("certificate unknown").

### Startup reconciliation

At every api-gateway start the protocol TLS state is checked and repaired (idempotent, logged
as `Protocol TLS cert state reconciled at startup`). It runs under the Redis lock
`cert:protocol:reconcile:lock` (TTL 2 min): with several api-gateway instances only one repairs,
the others skip silently — no duplicate self-signed rows. Each mail protocol is checked on its own:

1. Let's Encrypt staging certificates lose any mail protocols / protocol flag.
2. The usable certificate that holds the protocol wins ("services win" — that is what the BCP
   shows). When another usable certificate holds it too, or `isActiveProtocol` disagrees, it is
   applied. `server_settings.tlsCert` follows the SMTP certificate.
3. Nobody usable holds a protocol: a usable protocol certificate activated before 9.3 (no
   services) keeps serving and gets it; otherwise the self-signed default takes it.
4. When a certificate serving mail protocols is the self-signed default for `mail.localhost` and a
   real public host name is configured, it is regenerated for that host name. A trusted
   certificate is never replaced.

HTTPS is not touched by the reconciliation (`isActiveHttps` is always exclusive).

### Self-signed default

Setup and the fallback generate the self-signed certificate for the **public host name**
(`mail.<domain>`) instead of `mail.localhost`, so clients at least see the right name. It is only
meant until a trusted certificate exists.

## Let's Encrypt for the public host name

The order form is prefilled with the public host name and all four protocols as their default
certificate; for other names no protocol is preselected (they are served by name). It offers
`autodiscover.<domain>` and `autoconfig.<domain>` as additional names (Autodiscover / autoconfig clients fetch
them over HTTPS); they are checked by default when their DNS points to this server
(`GET /api/v1/admin/certificates/acme-suggestions`). **Check prerequisites** runs the DNS / CAA /
port-80 checks for every selected name.

When a Let's Encrypt certificate whose domains include the public host name is issued while mail
protocols still use the self-signed default, it takes those protocols automatically — and HTTPS
when no trusted HTTPS certificate is active and no proxy terminates HTTPS in front of CoreMail
([Operating modes](#operating-modes-betriebsarten); there the order form does not preselect HTTPS
either).

## Setup wizard (10.5 → 10.6)

10.6: for a **public** host name the setup wizard's step "Zertifikat" orders the Let's Encrypt
certificate itself — the same flow as the dashboard card below (host name + `autodiscover.` /
`autoconfig.` only when their DNS points here, pre-flight incl. the staging test, order with
SMTP/IMAP/POP3, then HTTPS), plus the **ACME contact e-mail** (prefilled with
`ServerSettings.adminEmail`, else the admin address; stored as `Certificate.acmeEmail`, the
account contact for the registration and every renewal) and the required acceptance of the CA's
terms of service (link from the ACME directory's `meta.termsOfService`). Because fresh
installations require admin MFA, the wizard does not use `/api/v1/admin/certificates/*` (which
answers `MFA_REQUIRED` to its session) but the setup-window routes
`/api/v1/setup/certificate/{status,preflight,issue}` — admin session from the wizard, only until the
wizard is finished and at most 24 h, rate limited, audited as `setup.certificate.*`. Both call the
shared functions in `packages/api-gateway/src/lib/acme-order.ts` (also used by the admin routes
`/acme-suggestions`, `/preflight`, `/letsencrypt`, `/:id/activate-https`). Details:
[setup-wizard.md](setup-wizard.md#certificate-step-106).

"Später" in the wizard, a failed order or a local host name leave the dashboard card in place.

10.9: while a proxy terminates HTTPS in front of CoreMail, the wizard says so ("HTTPS wird von
&lt;proxy&gt; bereitgestellt"), orders the certificate for SMTP/IMAP/POP3 only and does not switch
it to HTTPS; the step is done once the certificate is issued.

**Testing without the real CA**: the repository has no local ACME server (no pebble); the tests use
the seams `globalThis.__acmeClientFactory` (fake CA, `src/test-support/fake-acme.ts`),
`__acmeChallengeServing`, `__acmeResolver` and in-memory Redis/Prisma. An issuance from the real
Let's Encrypt (production or staging) needs a public host name whose A record points at the server
and port 80 forwarded to it — not verifiable on a development machine.

## Dashboard card „Zertifikat einrichten“

10.4.2 (replaced the 10.4 wizard's certificate step and its "later" hint; 10.6 brings a
certificate step back to the wizard for public host names, see above). The BCP dashboard
shows the card while **no trusted certificate covers the public host name** — "trusted" is the
certificate the integrated HTTPS server serves for that name (`servedProxyCert`, SNI exact →
wildcard → default) and `isTrustedHttpsCert` (CA-issued, not staging, currently valid, covers
the name); shared helper `packages/api-gateway/src/lib/served-https-cert.ts`. It is shown only to
roles that may manage certificates (area `servers`, write) and only for a configured host name
(not the schema defaults `mail.local` / `mail.localhost` / `localhost`). 10.9: the card is hidden
while a proxy terminates HTTPS in front of CoreMail (`GET /admin/setup-state` → `httpsProvidedBy`).

10.5: for a **local / private host name** (`mail.example.local` from the setup wizard, `.lan`,
`.internal`, `.home.arpa`, `.test`, `.localdomain`, `.localhost`, single labels, bare IPs —
`lib/local-hostname.ts`) the card has no Let's Encrypt button: it is **„Eigene Domain
hinzufügen“** with three steps (Domain anlegen → als primär festlegen → Zertifikat anfordern) and a
link to **Domains**. `GET /admin/setup-state` then answers `publicHostname: null` (nothing a public
CA issues for) and `hostname: "<local name>"`. Making a public domain primary replaces the local
host name and clears "Später" ([setup-wizard.md](setup-wizard.md#local-domain-first-105)).

- One button, **„Let's-Encrypt-Zertifikat für &lt;host&gt; anfordern“**, runs the order form's
  flow (`packages/admin-panel/src/lib/certificateCard.ts`): `acme-suggestions` (the public host
  name plus `autodiscover.` / `autoconfig.` of the primary domain only when their DNS points
  here) → `preflight` → `letsencrypt` with the mail services (the issuance assigns
  SMTP/IMAP/POP3 as above) → polls the certificate → on success
  `POST /admin/certificates/:id/activate-https` (the same as the lock action on the SSL/TLS
  page), so HTTPS serves it as well. Progress is shown per phase.
- Problems of the preflight, a failed issuance (the CA's message) or a timeout are shown in the
  card with a link to **Zertifikate**; nothing is assigned to HTTPS unless the certificate was
  issued.
- **„Später“** hides the card for every admin (`POST /api/v1/admin/setup-state/certificate-hint/dismiss`,
  stored in `ServerSettings.setupCertificateHintDismissedAt`). Without dismissal it disappears by
  itself once a trusted certificate covers the host name.
- API: `GET /api/v1/admin/setup-state` → `{ certificateCard, publicHostname, acmeEmail }`
  (`acmeEmail` = `ServerSettings.adminEmail`, else the viewer's own address — the ACME account
  contact). Area `servers`; read-only roles always get `certificateCard: false`.

## Several mail domains (10.9.9)

One CoreMail can carry many mail domains, each with its own host names and certificates, for
example `imap.heybuddy.example`, `imap.second.example` and `imap.third.example` all on port 993.
The certificate is chosen per connection from the name the client asks for (SNI).

Every certificate has, per protocol, one of three states. The chips in the services column of the
SSL/TLS page show them:

| Chip | State | What the protocol serves |
|---|---|---|
| `✓ IMAP · Standard` (filled) | **Default** — `services` / `isActiveHttps` (above) | this certificate to clients without a name or with a name no switched-on certificate covers, and for its own names |
| `✓ IMAP` (outline) | **Served by name** — not in `sniDisabled` | this certificate when a client asks for one of its names |
| `IMAP` (grey) | **Off** — in `sniDisabled` | never this certificate |

- **Exactly one default per protocol**; any number of certificates per protocol can be served by
  name. A click on a grey chip switches it on, a click on an outline chip switches it off;
  "Als Standard setzen" in the chip's tooltip makes it the default.
- **New certificates** are pre-selected from their names: `imap.<…>` → IMAP, `smtp.<…>` → SMTP,
  `pop.<…>` / `pop3.<…>` → POP3; a certificate with any other name (`mail.`, `webmail.`,
  `autodiscover.`, a wildcard, the bare domain) is served on all four. The dialogs show the
  pre-selection; it can be changed before saving. A grey chip whose certificate name fits the
  protocol carries a hint.
- **Upgrade:** certificates from before 10.9.9 are served by name on all four protocols, which is
  what 10.9.5 – 10.9.8 did — nothing changes until a switch is turned off.
- **API:** every certificate row carries `sniProtocols` (the protocols that serve it by name).
  `PUT /api/v1/admin/certificates/:id` with `{ "sniProtocols": ["IMAP", "HTTPS"] }` changes it
  (TLS reload, audit `certificate.sni.switch` with `changes.on` / `changes.off`); upload,
  self-signed and Let's Encrypt requests accept the same field (default: the pre-selection).

### Setting up another domain

1. **Mail domain:** add the domain (Domains) and its mailboxes.
2. **DNS:** point `imap.`, `smtp.` (and, for POP3, `pop.`) of the domain to the server with an A
   record; for the web client and Outlook `autodiscover.<domain>` and the name users log in at
   (for example `webmail.<domain>`).
3. **Certificate:** request one Let's Encrypt certificate per domain with all its names (one
   certificate with several names is easiest), or upload one. Check the pre-selected protocols.
4. **Kubernetes / reverse proxy:** HTTPS passthrough must route every HTTPS name to CoreMail — in
   the Helm chart list them in `ingress.extraHosts` (Traefik `HostSNI` rules). The mail ports
   need nothing: they reach CoreMail directly.

**What users see:** Webmail → Einstellungen → Externe Clients and the Apple profile show, per
protocol, `imap.` / `smtp.` / `pop.<mailbox domain>` when that name points to the server and the
protocol serves a certificate naming it (default or by name). Otherwise the host name the user is
logged in at is used when it is the mailbox's domain or a name under it and passes the same DNS and
certificate check — also for the CalDAV, CardDAV and ActiveSync URLs. Otherwise the configured
server names stay. The request's Host header is never shown unchecked.

**Limits:** clients that send no name (very old mail programs, some printers and scanners) always
get the protocol's default certificate. The served-certificate check (below) judges every mail
domain's names on the certificate the server picks for them, and HTTPS per name.

## What the ports really serve

`GET /api/v1/admin/certificates/served` connects to every active SMTP/IMAP/POP3 listener on the
server itself (implicit TLS, or STARTTLS / STLS on the plain ports) with SNI = public host name
and reports subject, issuer, expiry, SHA-256 fingerprint, the matching certificate row, whether it
is self-signed, matches the host name and is trusted by the CA bundle. Each probe is bounded
(`SERVED_CERT_PROBE_TIMEOUT_MS`, default 4 s, at most 16 listeners). Only wildcard, loopback and
the server's own interface addresses are connected to — a listener row with any other address
(or a host name) is reported as not probed. The integrated HTTPS server is probed the same way
(implicit TLS on `HTTPS_PORT`, handshake only) and reported as `https` — `null` while it does not
listen; the top-level `problem` flag keeps covering the mail ports only.

10.9.9: `httpsNames` lists one public HTTPS check per host name of the mail domains —
`autodiscover.<domain>` of every mail domain and every concrete name under a mail domain of a
certificate served on HTTPS (at most 100). Only names whose A record shares an address with the
public host name are checked (a name pointing elsewhere is not this server's), four at a time, in
the background together with the public check (every 6 h, and on **Jetzt prüfen**); the request
never waits for them.

In the certificate list of the SSL/TLS page the assigned protocol badges of a row show this
state: **green** when every reachable port of the service serves this certificate, **amber** when
a port serves another, self-signed, name-mismatched or expired certificate (or the HTTPS server
does not run) — the badge's tooltip lists the ports. Unreachable
ports are listed but do not turn a chip into a warning. The SSL/TLS page and the dashboard show a
warning banner only when a mail port serves a self-signed, name-mismatched or expired certificate,
with **Jetzt zuweisen** (assigns the newest trusted certificate covering the public host name);
the same action appears next to a warning chip.

## Operating modes (Betriebsarten)

10.9. How HTTPS reaches clients decides which certificates CoreMail has to manage. SMTP, IMAP and
POP3 always connect to CoreMail directly — **in every mode they need a CoreMail certificate**
(Let's Encrypt over HTTP-01 on port 80, or uploaded).

| Mode | Who answers 80 / 443 | HTTPS certificate | Use it when |
|---|---|---|---|
| **Standalone** | CoreMail itself | CoreMail (BCP → SSL/TLS) | CoreMail has its own public IP, or the router forwards 80/443 to it. The normal setup. |
| **Proxy terminates HTTPS** | a reverse proxy (Traefik, ingress-nginx, nginx, Caddy, HAProxy, Cloudflare, DSM …) terminates TLS and forwards HTTP to CoreMail's port 3000 | the proxy's | the proxy already manages certificates for other sites on the same IP and should handle web TLS |
| **TLS passthrough + PROXY protocol** | a proxy owns 80/443 but passes TLS for the mail names through to CoreMail's port 443 | CoreMail | the proxy shares 443 with other sites, but CoreMail should obtain and serve every certificate itself (one certificate store, ACME from the BCP) |

What CoreMail does in each mode:

- **Standalone** — CoreMail orders and serves every certificate, HTTPS included. The order form
  preselects all four protocols for the public host name; a Let's Encrypt certificate for the public host name takes HTTPS
  automatically; the setup wizard switches it to HTTPS. When port 80 cannot be reached from the
  internet, the pre-flight names the fix for the deployment (router / NAT / firewall, published
  container port, Kubernetes Service), see [Reverse proxy detection](#reverse-proxy-detection).
- **Proxy terminates HTTPS** — recognised from the public HTTPS check (the certificate on port 443
  of the public host name is none of CoreMail's). The BCP shows **„HTTPS wird von &lt;proxy&gt;
  bereitgestellt“** with the issuer and expiry of the proxy's certificate. CoreMail does not
  preselect HTTPS in the order form, does not assign HTTPS automatically after an issuance, hides
  the dashboard card „Zertifikat einrichten“, and the setup wizard orders for SMTP/IMAP/POP3 only.
  An admin can still assign HTTPS to a CoreMail certificate; the HTTPS badge then turns amber with
  „HTTPS ist „…“ zugewiesen, aber Clients erhalten das Zertifikat von &lt;proxy&gt;“. The proxy must
  still forward port 80 of every mail name to CoreMail (`/.well-known/acme-challenge/`), so the
  mail certificate can be issued. Set `TRUST_PROXY` for port 3000
  ([deployment-security.md](deployment-security.md)).
- **TLS passthrough + PROXY protocol** — clients see CoreMail's own certificate, so CoreMail
  manages all certificates as in standalone. `HTTPS_PROXY_PROTOCOL_FROM` lists the proxy; the BCP
  shows „&lt;proxy&gt; reicht TLS an CoreMail durch — CoreMail bedient HTTPS mit eigenem
  Zertifikat“. Set-up: [TLS passthrough with PROXY protocol](#tls-passthrough-with-proxy-protocol).

The mode is not configured; it is re-evaluated on every check (the scheduled public HTTPS check,
**Prüfen** on the SSL/TLS page, every pre-flight). Per deployment:
[deploy.md](deploy.md#operating-modes-betriebsarten),
[deployment-docker.md](deployment-docker.md#operating-modes-betriebsarten),
Kubernetes: [infra/k8s/README.md](../infra/k8s/README.md#ingress-modes) (`ingress.mode`).

## Reverse proxy detection

10.9 (`packages/api-gateway/src/lib/proxy-detect.ts`). When a check reaches something other than
CoreMail, CoreMail names it and says what to change — for the proxy and for where CoreMail runs.
The server sends a hint key with parameters; the BCP and the setup wizard render it in German or
English.

**Deployment** (in this order): `COREMAIL_DEPLOYMENT` (`kubernetes`, `docker`, `synology`,
`bare`) when set — `infra/docker/docker-compose.synology.yml` sets `synology`; else
`KUBERNETES_SERVICE_HOST` → `kubernetes`; else `/.dockerenv` → `docker`; else `bare`.

**Evidence** — only from the checks CoreMail already runs:

- the pre-flight's request for `http://<name>/.well-known/acme-challenge/<token>` on port 80: status,
  `Server`, `Via`, `cf-ray`, `Content-Type` and the start of the body. An answer with CoreMail's own
  security headers is CoreMail (no proxy);
- when port 80 shows a foreign server or does not answer: the certificate that `<name>:443`
  presents (subject and issuer CN);
- the public HTTPS check (TLS handshake to the public host name on 443): when the certificate is
  none of CoreMail's, one `GET /` over the same connection records the same headers.

**Fingerprints:**

| Proxy | Recognised by |
|---|---|
| Cloudflare | a `cf-ray` header or `Server: cloudflare` |
| Traefik | the certificate `TRAEFIK DEFAULT CERT`; the plain-text answer `404 page not found` without `Server` header; `traefik` in `Server` or `Via` |
| ingress-nginx | the certificate `Kubernetes Ingress Controller Fake Certificate`; the body `default backend - 404` |
| Caddy | `Server: Caddy`, or `caddy` in `Via` |
| HAProxy | `haproxy` in `Server`; HAProxy's own 502 / 503 / 504 error pages |
| nginx | `Server: nginx` or `openresty`; nginx's own error page |
| unknown | any other `Server` / `Via` header, or another answer that is not CoreMail's |

**Hints** — a proxy that does not forward a name to CoreMail (`proxy.not_forwarding`); names with
the same proxy are grouped into one hint:

| Proxy | Deployment | Fix shown |
|---|---|---|
| Traefik, ingress-nginx | kubernetes | add the host(s) to `ingress.extraHosts` |
| Traefik | docker, synology, bare | add the router rule `Host(…) \|\| Host(…)` for the CoreMail container (label `traefik.http.routers.<name>.rule`) |
| nginx, ingress-nginx outside Kubernetes | any | add `server_name …` and `proxy_pass` to CoreMail |
| Caddy | any | add a site block for the names with `reverse_proxy` to CoreMail |
| HAProxy | any | add an `acl` (`hdr(host) -i …`) and `use_backend` to the CoreMail backend in the frontend |
| Cloudflare | any | set the DNS record(s) to “DNS only” (grey cloud) — mail protocols do not pass through Cloudflare |
| unknown | any | configure the web server with the `Server` header “…” (or the web server in front) to forward the names to CoreMail |

Nothing answers on port 80 (`standalone.port80_unreachable`, not while a proxy terminates HTTPS):

| Deployment | Fix shown |
|---|---|
| bare | forward port 80 (TCP) to CoreMail in the router or firewall (NAT) |
| docker, synology | publish port 80 of the CoreMail container (`ports "80:80"` — `80:3000` in the shipped Compose files) and forward it to this server in the router |
| kubernetes | expose port 80 through the mailService (`ports.http` in the Helm chart, service type LoadBalancer) |

Examples (English BCP):

- `Traefik (Docker) does not forward mail.example.com and autodiscover.example.com to CoreMail —
  add the router rule Host(`mail.example.com`) || Host(`autodiscover.example.com`) for the CoreMail
  container (label traefik.http.routers.<name>.rule)`
- `ingress-nginx (Kubernetes ingress) does not forward autodiscover.example.org to CoreMail — add
  the host to ingress.extraHosts`
- `Cloudflare does not forward mail.example.com to CoreMail — set the DNS record mail.example.com to
  “DNS only” (grey cloud) — mail protocols do not pass through Cloudflare`
- `Port 80 of mail.example.com cannot be reached from the internet — forward port 80 (TCP) to
  CoreMail in the router or firewall (NAT)`
- `HTTPS is provided by Traefik (certificate from R11, valid until 01.03.2027)`

The evidence is shown under the hint (`HTTP 404 · Server: nginx · Certificate: TRAEFIK DEFAULT CERT`).

**What is contacted:** nothing beyond the existing checks — the public HTTPS check connects only to
the configured public host name, the pre-flight only to the names requested for the certificate.
Names that resolve to private or internal addresses are not fetched. Recorded values are reduced
to printable ASCII (at most 120 characters); a redirect target (`Location`) and the body of a
redirect are never recorded.

## TLS passthrough with PROXY protocol

10.9. A proxy that owns ports 80/443 can pass TLS for the mail names through to CoreMail's port 443
unchanged. CoreMail then serves its own certificates, and the proxy puts a **PROXY protocol**
header (v1 or v2) in front of the connection that carries the real client address.

```env
# .env next to the Compose file (deploy/docker-compose.yml passes it to the container)
HTTPS_PROXY_PROTOCOL_FROM=172.30.0.10        # the proxy's address(es), comma separated; IPv4/IPv6, CIDR allowed
```

- **Off by default** (empty). Only peers whose socket address is in the list may send a header;
  a header from any other peer (or while the list is empty) closes the connection. Plain TLS without
  a header keeps working from every peer.
- The header's source address becomes the client address for rate limits, the login wait time,
  the IP block list and the audit log. A loopback or unspecified source in a header is ignored (the
  proxy's address is used).
- A connection must send its first bytes (the header or the TLS ClientHello) within 5 seconds.
- Invalid entries are logged (`HTTPS_PROXY_PROTOCOL_FROM: invalid entries ignored`) and never widen
  the list. A refused header is logged with the peer's `ip` (`HTTPS: PROXY protocol header refused`)
  — useful to find the address the proxy really connects from.
- Only the integrated HTTPS server (port 443) reads PROXY headers. Port 80 and the mail ports never
  accept them.
- Every peer in the list can claim any client address: list the proxy only — a fixed address, or a
  subnet that only the proxy shares with CoreMail — never `0.0.0.0/0`.

For every proxy below: **route port 80 of every mail name to CoreMail's HTTP port (container port
3000)** — the Let's Encrypt HTTP-01 challenge and the HTTPS redirect are answered there. Do not
redirect these names from HTTP to HTTPS in the proxy. Do not publish CoreMail's own 80/443 on the
host; the mail ports stay published as before.

### Traefik (Docker labels)

Labels on the `coremail` service (a Compose override file), Traefik on the same Docker network:

```yaml
services:
  coremail:
    labels:
      - traefik.enable=true
      # HTTPS: TLS passthrough to CoreMail's port 443, PROXY protocol v2
      - traefik.tcp.routers.coremail-tls.rule=HostSNI(`mail.example.com`) || HostSNI(`autodiscover.example.com`)
      - traefik.tcp.routers.coremail-tls.entrypoints=websecure
      - traefik.tcp.routers.coremail-tls.tls.passthrough=true
      - traefik.tcp.routers.coremail-tls.service=coremail-tls
      - traefik.tcp.services.coremail-tls.loadbalancer.server.port=443
      - traefik.tcp.services.coremail-tls.loadbalancer.proxyProtocol.version=2
      # HTTP: ACME HTTP-01 and redirect, answered by CoreMail
      - traefik.http.routers.coremail-http.rule=Host(`mail.example.com`) || Host(`autodiscover.example.com`)
      - traefik.http.routers.coremail-http.entrypoints=web
      - traefik.http.routers.coremail-http.service=coremail-http
      - traefik.http.services.coremail-http.loadbalancer.server.port=3000
```

- The labels work with Traefik v2 and v3. From **Traefik v3.5.2** `loadbalancer.proxyProtocol` is
  deprecated; set PROXY protocol on a TCP servers transport instead and reference it:

  ```yaml
  # Traefik dynamic configuration (file provider)
  tcp:
    serversTransports:
      proxy-v2:
        proxyProtocol:
          version: 2
  ```

  ```yaml
      - traefik.tcp.services.coremail-tls.loadbalancer.serversTransport=proxy-v2@file
  ```

- `HTTPS_PROXY_PROTOCOL_FROM` = Traefik's address on the shared network: give Traefik a fixed
  `ipv4_address` on a network with a fixed subnet.
- A global `web` → `websecure` redirect in Traefik must leave the mail names out (HTTP-01).
- Kubernetes with Traefik: `ingress.mode: passthrough` in the Helm chart renders the same
  ([infra/k8s/README.md](../infra/k8s/README.md#mode-passthrough-traefik-passes-tls-through)).

### nginx (`stream`)

nginx only in front of CoreMail:

```nginx
stream {
    server {
        listen 443;
        ssl_preread on;
        proxy_pass coremail:443;
        proxy_protocol on;
    }
}
```

nginx also serves other sites on 443: route by SNI with `ssl_preread` and a `map`. `proxy_protocol
on` applies to every upstream of that `server`, so the other sites must accept the PROXY protocol
as well:

```nginx
stream {
    map $ssl_preread_server_name $tls_backend {
        mail.example.com          coremail;
        autodiscover.example.com  coremail;
        default                   websites;
    }
    upstream coremail { server coremail:443; }
    upstream websites { server 127.0.0.1:8443; }

    server {
        listen 443;
        ssl_preread on;
        proxy_pass $tls_backend;
        proxy_protocol on;
    }
}

http {
    server {
        listen 127.0.0.1:8443 ssl proxy_protocol;    # the other sites
        set_real_ip_from 127.0.0.1;
        real_ip_header proxy_protocol;
        server_name www.example.com;
        # ssl_certificate … as before
    }
    server {
        listen 80;                                    # HTTP-01 + redirect for the mail names
        server_name mail.example.com autodiscover.example.com;
        location / { proxy_pass http://coremail:3000; proxy_set_header Host $host; }
    }
}
```

`coremail:443` / `coremail:3000` resolve when nginx runs in a container on CoreMail's network. nginx
on the host: publish CoreMail's ports on loopback only (`127.0.0.1:4443:443`,
`127.0.0.1:8080:3000`) and use `127.0.0.1:4443` / `127.0.0.1:8080`; CoreMail then sees the gateway
of the Compose network as peer (`docker network inspect <project>_coremail`) — that address goes
into `HTTPS_PROXY_PROTOCOL_FROM`.

### HAProxy

```haproxy
frontend https-in
    bind :443
    mode tcp
    tcp-request inspect-delay 5s
    tcp-request content accept if { req_ssl_hello_type 1 }
    use_backend coremail-tls if { req_ssl_sni -i mail.example.com autodiscover.example.com }
    default_backend websites-tls        # your other sites (omit when HAProxy serves only CoreMail)

backend coremail-tls
    mode tcp
    server coremail coremail:443 send-proxy-v2

frontend http-in
    bind :80
    mode http
    use_backend coremail-http if { hdr(host) -i mail.example.com autodiscover.example.com }

backend coremail-http
    mode http
    server coremail coremail:3000
```

`send-proxy` (v1) works as well; a v2 `LOCAL` header (sent by the proxy itself) is accepted and
the connection keeps the proxy's address. `HTTPS_PROXY_PROTOCOL_FROM` = HAProxy's address. The
optional e2e step `proxy-protocol` tests this set-up (`mode tcp`, `send-proxy-v2`;
[e2e.md](e2e.md)).

Caddy (standard build) and Cloudflare terminate TLS — use them in the mode *Proxy terminates
HTTPS*; with Cloudflare the mail names must be **DNS only** (grey cloud).

## Private keys at rest

The private key of every certificate (`Certificate.keyPem`), the copy the mail servers read
(`ServerSettings.tlsKey`) and the Let's Encrypt account key (`Certificate.acmeAccount`) are stored
encrypted with AES-256-GCM (`enc:v1:…`). The key is derived
from **`MFA_ENCRYPTION_KEY`** — the same master key that protects the 2FA (TOTP) secrets — or,
when that variable is not set, from `JWT_SECRET` + `PEPPER`.

- Private keys are never returned by the API (no `keyPem` in any response) and never logged.
- Upgrades need no action: keys stored as plain PEM by an earlier version are still read, and the
  api-gateway encrypts them once at startup (Redis lock `cert:private-key-encryption:lock`,
  idempotent; log line `Stored certificate private keys encrypted at rest`). Every new or renewed
  certificate is written encrypted.
- Introducing `MFA_ENCRYPTION_KEY` later is safe: keys encrypted with the `JWT_SECRET` + `PEPPER`
  fallback stay readable and are re-encrypted with the new key at the next start.

**Key loss.** If `MFA_ENCRYPTION_KEY` changes or is lost — or, without it, `JWT_SECRET` or
`PEPPER` change — the stored private keys can no longer be decrypted (just like the 2FA secrets).
The consequences:

- the HTTPS proxy leaves the affected certificates out (log `Private key of certificate "<name>"
  is unreadable — certificate not served on HTTPS …`); when no readable certificate is left it
  serves the self-signed replacement (below), so port 443 keeps TLS (no HTTP → HTTPS redirect to it);
- SMTP, IMAP and POP3 log `Private key of certificate "<name>" is unreadable — … serves the
  self-signed replacement certificate …` and keep TLS on with the **self-signed replacement** for
  the public host name: the self-signed default row of the certificates table when its key is
  readable, else a certificate generated in memory (nothing is written to the database). The
  implicit-TLS ports 465/993/995 never fall back to plaintext;
- BCP → SSL/TLS and the dashboard show „Privater Schlüssel von <Name> nicht lesbar — Mail-Protokolle
  nutzen das selbstsignierte Ersatzzertifikat; Zertifikat neu ausstellen oder hochladen"
  (`GET /api/v1/admin/certificates/served` → `unreadableKeys: [{ id, name, services, https }]`);
- a Let's Encrypt account key that cannot be decrypted is replaced by a new one at the next
  issuance or renewal (a new account at Let's Encrypt; the certificates are not affected);
- the startup migration reports them (`… cannot be decrypted with the configured key`) and leaves
  them unchanged.

Recovery: restore the previous key, or re-issue the Let's Encrypt certificates / upload the
certificates again (BCP → SSL/TLS) and create a new self-signed default. Keep
`MFA_ENCRYPTION_KEY` in the same place as your database backups — a database backup restored
without it contains unusable private keys. Set `MFA_ENCRYPTION_KEY` explicitly before rotating
`JWT_SECRET` or `PEPPER` (see `docs/deployment-security.md`).

## Logs

IMAP, POP3 and SMTP log the client IP on login success / failure and on TLS errors. A client that
aborts the handshake because it does not trust the certificate (TLS alert `certificate unknown`,
`bad certificate`, `unknown CA`) is logged as **warn** with the hint
`client does not trust the served certificate …` instead of an error.

## DNS

The domain DNS check (BCP → Domains → Check DNS setup) reports an MX record that is an IP address
or a CNAME as an error with the suggestion `mail.<domain>` (an MX must name a host with an A
record; mail clients and senders validate the certificate against that name).
