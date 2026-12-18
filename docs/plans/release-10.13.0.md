# Release 10.13.0 plan: audit forwarding and retention evidence

MINOR release (new, backwards-compatible features). Decided 2026-12-18.

## Decisions

- No legal hold, no cross-mailbox case search (the v3.18.5 removal stands).
- Retention conflict rule stays "most specific wins" (USER > DOMAIN > GLOBAL, then longest period); it gets documented. No behaviour change.

## Audit and security logging

1. Forwarder for audit, security and mail-flow events: syslog RFC 5424 over TLS and an HTTPS webhook, ECS-style JSON, bounded queue with retry, drop counter. Hooked where the rows are written (audit writers, security-event sink, MAIL_FLOW writers).
2. Persist pre-queue rejections and protocol refusals (unknown recipient, greylisting, DNSBL, sender refusal, connect-time blocks) as compact, sampled rows.
3. One mail-flow field schema (ECS-like): recipients as arrays, envelope sender and header From as separate fields, `messageId` with one meaning, numeric size, outbound TLS version and cipher. Old rows stay readable.
4. Audit owner mailbox actions: forward/redirect rule changes, hard deletes, app-password and MFA changes (auth-service).
5. Configurable retention for SystemLog / MAIL_FLOW, DnsblHit and the general AuditLog (reuse the mailbox-access purger pattern).
6. Successful sign-in events; summary of security events dropped by sampling.
7. Redaction options for forwarded and exported data: keyed HMAC of addresses, subject on/off.
8. One correlation id per message (SMTP -> filter -> store -> outbound) and `requestId` on AuditLog; JSON Lines export with a `since` cursor.

## Retention

1. Retention-run report: one audit row per deletion batch (mailbox, tag, action, count/ids), dry-run flag and "marked" count on the run, admin alert mail on a failed run.
2. Dry run / preview per policy from the admin panel, without the 500-per-folder cap.
3. Admin mailbox export with a SHA-256 manifest, an optional case reference and an always-logged audit action.
4. Optional S3 object lock for the backup bucket; schedule expiry respects the lock.
5. Retention that starts at mailbox deactivation; fix the GLOBAL vs DOMAIN/USER inconsistency for deactivated accounts (release note: behaviour change for deactivated accounts under a GLOBAL policy).
6. Document the conflict rule (docs + worker comment).

## Follow-up 10.13.1: branding page

Approved by the user 2026-12-18. Calmer branding page per the design canvas https://claude.ai/artifact/Fsc8KbDbxaQ6PUqA4J24rA:
four sections in a left sub-nav (Erkennung: name, logo, dark logo, favicon as compact rows;
Farben: primary colour, header colour and user accent under "Weitere Farboptionen";
Anmeldeseite: background, welcome text, footer links, powered-by; Webmail: default background
via a picker dialog), one-line hints, and a sticky preview that follows the active section.

## LDAP (from the 10.12.1 LDAP review)

1. Encrypt the stored LDAP bind password at rest (same scheme as other stored secrets; migrate existing plain values on first read/write).
2. LDAP users with MFA who sign in to a mail protocol with their directory password get the app-password hint (same status/message as local MFA users) instead of "invalid credentials".
