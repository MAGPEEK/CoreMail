# Log forwarding to a SIEM (10.13)

CoreMail forwards audit, security, sign-in and mail-flow events of every service to a
SIEM: over **syslog** (RFC 5424, TLS by default) and/or an **HTTPS webhook**. Every event is
one JSON document in ECS style. The audit log can additionally be pulled as **JSON Lines**
with a cursor (see the end of this page).

BCP: **Organisation & Compliance → Log-Weiterleitung** (`/bcp/log-forwarding`).
Admin API: `/api/v1/admin/compliance/log-forwarding`.

## Event categories

| Category | Source |
|---|---|
| `audit` | AuditLog rows of the admin API (explicit and automatic rows), the mailbox access audit, folder permission changes, sign-in audit rows, automatic blocks, send-limit hits and owner actions (the audit rows of the backup-service retention worker are not forwarded yet) |
| `security` | security events (attack protection, connection guard, …) |
| `authentication` | sign-in successes and failures of every protocol |
| `mailflow` | delivery and send events of the mail flow |

Each target has its own category list. A service emits events through
`emitLogEvent({category, action, outcome?, at?, fields})` from `@coremail/storage`; the call
never blocks and never throws. Callers pass addresses and subjects in clear — the forwarder
redacts.

## Settings

Stored in the singleton `log_forwarding_settings` (model `LogForwardingSettings`).

**Syslog**: `enabled`, `host` (IP or host name), `port` (default 6514), `tls` (default on),
`allowInsecure` (required to save `tls: false` — plain TCP sends addresses and sign-in data in
clear text), `caPem` (optional own CA bundle; the server certificate is always verified, the
host name is checked unless the host is an IP), `facility` (0–23, default 13 = log audit),
`appName` (APP-NAME, 1–48 printable ASCII), `categories`.

**Webhook**: `enabled`, `url` (`https://` only; `http://` only for `localhost` / loopback, no
user info), `authHeader` (header name, default `Authorization`; hop-by-hop and framing headers
are refused), `secret` (the header value; write-only, see below), `categories`.

**Redaction**: `addresses` `clear` | `hmac`, `subject` (forward subject lines, default off).

### The webhook secret

`PUT` accepts `webhook.secret`: a string sets it, `null` removes it, leaving the key out keeps
it. It is stored encrypted with the key for secrets at rest (`enc:v1:`, AES-256-GCM, the same
helper as certificate keys) and never returned — `GET` only says `hasSecret` and
`secretUnreadable` (the master key changed; enter it again). The audit entry of a change says
`secretChanged: true`, never the value.

The secret belongs to the receiver it was entered for: a change of the URL origin (scheme, host
or port) or of the auth header name removes the stored secret unless a new one is sent in the
same `PUT` (the webhook may stay enabled; the BCP then shows "no secret stored"). While the stored
secret is unreadable, the webhook sends nothing: every batch fails with `secret_unreadable`
(visible in the status), the same as the test send.

### Applying changes

`PUT` saves and publishes `CHANNEL_SETTINGS_RELOAD` with `{type: 'log-forwarding'}`. Every
service process reloads at once (and every 5 minutes as a fallback; a failed load is retried
after 30 s). The forwarder starts in each service via `startLogForwarding('<service>')`:
api-gateway, auth-service, smtp-server, imap-server, pop3-server, activesync, jmap-server,
mapi-server, caldav-server, backup-service, security-filter, autodiscover.

## Document format

```json
{
  "@timestamp": "2026-12-18T10:00:00.000Z",
  "event": { "category": "audit", "action": "settings.log-forwarding.update", "outcome": "success", "dataset": "coremail.audit" },
  "service": { "name": "api-gateway" },
  "host": { "name": "mail-1" },
  "observer": { "vendor": "CoreMail", "product": "CoreMail", "version": "10.13.0" },
  "user": { "id": "…", "email": "admin@example.org" },
  "source": { "ip": "203.0.113.7" },
  "http": { "request": { "id": "…" } },
  "coremail": { "target": { "type": "settings", "id": "log_forwarding" }, "changes": { } }
}
```

The emitter's `fields` are merged first; `@timestamp`, `event.category/action/outcome/dataset`,
`service.name`, `host.name` and `observer` always come from the forwarder. `outcome` is
`success`, `failure` or `unknown`. Audit rows map to `user` (actor), `source.ip`,
`user_agent.original`, `http.request.id` (the gateway `X-Request-Id`), `error.message` and
`coremail.target` / `coremail.changes`.

## Syslog transport

RFC 5424 over TCP (RFC 5425 TLS unless explicitly insecure), **octet-counting framing**
(RFC 6587: `<length> <message>`, the length in bytes of the UTF-8 message):

```
<PRI>1 TIMESTAMP HOSTNAME APP-NAME PROCID MSGID - MSG
```

PRI = facility × 8 + severity (4 = warning for `failure`, 6 = informational otherwise),
PROCID = the process id, MSGID = the category, no structured data (`-`), MSG = the JSON
document. Header fields are printable ASCII and cut to their RFC limits. One persistent
connection per process; it reconnects on the next send after an error. TCP syslog has no
application acknowledgement: an event written to a connection that breaks right afterwards can
be lost.

## Webhook transport

`POST <url>` with `Content-Type: application/json`, the body is a JSON array of up to 100
documents, the configured auth header carries the secret. Redirects are refused, timeout 10 s;
any 2xx answer counts as delivered, everything else is retried.

## Queue, retries, drop counter

Per process and target: a bounded in-memory queue of **10 000** events. When it is full the
**oldest** event is dropped and counted (`dropped`). Batches of up to 100; a failed batch stays
at the head of the queue and is retried with exponential backoff (1 s doubling up to 5 min,
±50 % jitter); each failed attempt counts in `failed`, `lastError` holds a coarse class
(`timeout`, `dns`, `refused`, `reset`, `tls`, `redirect`, `network`, `http_<status>`, …).
Events are not persisted: a process restart loses its queue.

## Status

Each process publishes its counters every 15 s while forwarding is active to the Redis hash
`logfwd:status` (field `<service>@<host>:<pid>`): `queued`, `sent`, `dropped`, `failed`,
`lastError`, `lastErrorAt`, `lastSuccessAt` per target. `GET` returns them as `processes`;
entries older than 2 minutes are removed. The BCP shows one row per process and target.

## Test event

`POST /api/v1/admin/compliance/log-forwarding/test` sends one event (category `audit`, action
`log-forwarding.test`) with the **saved** settings directly from the api-gateway to every
enabled target and answers `{results: {syslog?: {ok} | {ok: false, error}, webhook?: …}}`
(`409 NO_TARGET` when no target is enabled). It bypasses the queue and the category lists.

## Redaction

Redaction works on values, so it covers every field, including `changes`, target names and
error texts:

- `addresses: hmac` — every e-mail address becomes `hmac:<32 hex>` = the first 128 bits of
  HMAC-SHA256(key, lower-cased trimmed address). The same address always gives the same value,
  so correlations in the SIEM keep working, but the address is not readable. Fields named
  `message_id` are left alone. Without a usable key addresses become `[redacted]`, never clear.
- `subject: false` — every field named `subject` is removed.

**HMAC key**: HKDF-SHA256 over the master key for secrets at rest (`MFA_ENCRYPTION_KEY`, else
derived from `JWT_SECRET` + `PEPPER`), salt `coremail-log-forwarding`, info
`address-hmac-v1`, 32 bytes. Setting or rotating any of these secrets changes every hash —
pseudonyms before and after the change no longer match.

## Audit log: request id and JSON Lines export

AuditLog rows written by the api-gateway audit helper (the explicit rows of the admin routes and
the automatic row of every admin write or sensitive read) carry `requestId` — the `X-Request-Id`
of the request (the gateway accepts a client value of 8–64 word characters, otherwise
generates one). Rows written by storage helpers (sign-in, mailbox access, folder permissions,
automatic blocks, send limits, owner actions) have none. The column is in every export
(CSV column, JSON, PDF, JSON Lines) and in the forwarded document as `http.request.id`.

`GET /api/v1/admin/audit-log/export.jsonl` — one JSON object per line, **oldest first** in
(timestamp, id) order. Same filters, scope rules and signature header as the other exports.

| Parameter | Meaning |
|---|---|
| `since` | an ISO time (entries at or after it) or the id of the last entry received (entries strictly after it); an unknown id → `400 INVALID_CURSOR` |
| `limit` | 1–10 000, default 1 000 |
| `addresses` | `clear` (default) or `hmac` (same key as above) |

Response headers: `X-CoreMail-Export-Next-Cursor` (id of the last entry of the page — pass it as
`since`), `X-CoreMail-Export-Has-More` (`true` when the page was full), `X-CoreMail-Export-Entries`,
`X-CoreMail-Signature`, `X-CoreMail-Export-Generated-At`. Each pull is itself audited.

Pull loop: start with an ISO `since`, then pass the cursor until `Has-More` is `false`. A row
committed late with an earlier timestamp can fall behind a cursor; collectors that need every
row overlap their pulls (e.g. `since` = last pull time − 1 minute) and de-duplicate by `id`.

## Access

Area **compliance** (COMPLIANCE_MANAGEMENT and Organization Management; VIEW_ONLY_ORG has no
access), organisation-wide admins only (`requireUnscoped` — the targets receive the events of
every domain). `PUT` is audited as `settings.log-forwarding.update` with a from/to diff and is
always logged, even with the audit toggle off. See docs/rbac.md.
