# S/MIME: signed and encrypted mail

Since 12.8.0 the webmail signs, encrypts and opens S/MIME mail. Every mailbox gets a certificate from a
certificate authority (CA) of your own organisation; nobody has to install anything for mail inside the
organisation. This page is for users and administrators. Threat model, rules and data model:
[plans/smime-security.md](plans/smime-security.md).

**The keys are on the mail server. The server can read encrypted mail.** Encryption protects mail on the
way, at the recipient's provider, and in a stolen copy of the database or a backup without the master
key. It does not protect against whoever runs this server.

## For users

Settings → Security → "Mail certificate (S/MIME)".

| Setting | Meaning |
|---|---|
| Sign my mail | Default of the organisation, never, inside the organisation, always |
| Encrypt when every recipient has a certificate | Off by default. When one certificate is missing, the mail goes out unencrypted to everybody |
| Verify signatures of incoming messages | On by default |
| Certificates of contacts | People outside whose certificate you accepted |

In the compose window "Protection" selects "Not protected", "Signed" or "Signed and encrypted" for one mail.
Encrypted mail is always signed too.

A mail is **not sent**, and the draft stays, when:

- a recipient has no valid certificate and you chose encryption (the addresses are listed);
- there is a Bcc recipient: the encrypted mail would reveal the address;
- you answer or forward an encrypted mail without encryption. You can confirm this; the quoted text then
  leaves unencrypted;
- your mailbox has no certificate;
- you encrypt to many new addresses in a short time (see [Server limits](#server-limits)). Try again later.

The signature (`smime.p7s`) of a signed mail is not listed as an attachment in the webmail and does not count for the
paperclip, for rules or for forwarding; the result stands above the text instead. Other mail programs show it as they
always did. Signed mail that arrived before 12.8.0 keeps the paperclip in the list until it is opened once.

Read receipts: an encrypted mail never causes an automatic receipt, a signed one only to the address of the signer.
You can still send one yourself.

### Exchange certificates with somebody outside

1. **They get yours.** Send a signed mail, or send the file from "Download certificate" (`.cer`).
2. **You get theirs.** Ask for a signed mail and choose "Accept certificate…" above the text. Or ask for a
   `.cer`, `.crt` or `.p7b` file and use "Use as certificate of a contact…" on the attachment, or
   "Import certificate file…" in the settings.
3. **Compare the fingerprint** with the person, for example by phone, before you accept. Nobody else
   confirmed that the certificate belongs to this address.
4. Now you can encrypt to each other. An answer to an encrypted mail is encrypted by itself.

When a contact signs with another certificate, the webmail says so and keeps using the old one until you
accept the new one. An expired certificate counts as missing. Accepted certificates are yours alone; other
users and administrators do not see them.

People outside do not know your organisation's CA. Their mail program shows a **warning** on your signature
until they import the CA certificate ("Download CA certificate") or accept your certificate; some programs
also refuse to encrypt before that. For this reason mail to the outside is not signed by default.

### Limits

- **The subject stays readable**, and so do sender, recipients and date.
- The search finds an encrypted mail by its subject and addresses, not by its text.
- **Drafts are not encrypted** on the server, nor are their attachments.
- Rules and forwarding move the original. The new recipient cannot open it without your key.
- Only the outer layer of a mail is opened. An encrypted mail attached to another mail stays a file.
- Remote images in encrypted mail are never loaded.
- Attachments of encrypted mail are checked for malware when the mail is opened, not when it arrives.
- Only certificates of your organisation read as confirmed. No public CA is trusted for signatures yet; accept such
  certificates like any other.
- **Phones and desktop programs** get the original and need your key: "Export for other mail programs…"
  gives a `.p12` file with certificate and key. Whoever has the file and its password can read your
  encrypted mail and sign as you. Mail these programs send is not signed or encrypted by the server.
  Export again after a renewal, and keep the old key in the program for old mail.
  The export asks for your password, a code of the second factor or a passkey; an account with none of them (sign-in
  only at your organisation's own login) asks an administrator. Mail that arrived before the export may not open in every
  other program: until then the server encrypts in a newer form that some programs do not read. The webmail opens both.

## For administrators

Admin panel → Infrastructure → "Mail certificates (S/MIME)", and the tab "Mail certificate" of a mailbox or shared
mailbox. Roles: [rbac.md](rbac.md). Creating, renewing and deleting the CA and exporting keys need the role
Organization Management and a sign-in with a second factor.

- **Create the CA** with the name of the organisation. Every active mailbox and shared mailbox then gets a
  certificate (RSA-3072, two years), new ones within minutes. The CA is valid ten years and only for
  mail addresses of your domains.
- **A domain added later** is not covered. The page lists it; "Renew CA certificate" adds it. The key stays the
  same and existing certificates stay valid.
- **Renewal** is automatic 30 days before the end. The old key stays for old mail.
- **Import** a `.p12` when you have a certificate of a public CA for a mailbox. People outside then see no
  warning. It replaces the issued certificate; its renewal is yours.
- **Revoke** when a device with an exported key is lost. The server stops using the certificate at once and
  puts it on the revocation list. Old mail stays readable. With automatic issue on, the mailbox gets a new certificate.
- **A deactivated mailbox** loses the certificates issued by the server: they are revoked, listed at once (reason
  `mailbox-deactivated`) and no new one is issued. After the reactivation the mailbox gets a new certificate. An imported
  certificate only rests: nobody signs with it or encrypts to it, and it works again after the reactivation. Mail that
  arrives meanwhile with its signature (made with an exported key) is shown as signed with a revoked certificate; mail
  from before keeps its result. Old mail stays readable. Changes in the admin panel (create, delete, deactivate,
  aliases) take effect right away, changes of the directory synchronisation within 15 minutes.
- **Export** of a mailbox key notifies its owner and is in the audit log, like every other step (`smime.*`).
- **Delete the CA**: every issued certificate ends, the revocation list disappears, old mail stays readable.
- A certificate of a **shared mailbox** works for everybody who may read it or send as it.

The CA certificate and the revocation list are public, without sign-in and over plain HTTP:

```
http://<public host name>/pki/mail-ca.crt
http://<public host name>/pki/mail-ca.crl
```

The revocation list is valid for seven days and is signed again every day. Certificates contain the second address.
Keep port 80 reachable from outside when partners check revocation; only people who imported the CA certificate do.

### Server limits

| What | Limit |
|---|---|
| Opening encrypted mail | 120 a minute per user; 2 at a time per user, 4 per process; 600 MB per user and minute |
| Large mail (above 10 MB) | One at a time per process, for opening encrypted mail and for building signed or encrypted mail together. Whatever finds no place for 3 seconds is answered as busy: the webmail tries to open the mail again by itself, sending answers 429 `SMIME_BUSY` and the draft stays |
| Certificate lookup and encrypted sending | As many different addresses per hour as the hourly send limit has recipients, the mailbox's own limit first; also while the send limit is off. Then 429 `SMIME_LOOKUP_LIMIT` |
| Mailboxes hidden from the address list | The lookup, and the list of missing addresses when a mail is refused, treat them like an unknown address for everybody who has no right on them. Whoever sends an encrypted mail to the address itself still reaches it |

The counters are per process and start again with a restart.

Mail from an import, a restore or an IMAP upload is judged by the clock of the server, not by the date in the mail:
its signature is checked when the mail is opened. So old signed mail from a mailbox backup is judged at the time of the
restore: when the certificate has expired or was revoked since, the mail is shown as not confirmed, although it was before.

A finished signed or encrypted message over about 96 KB waits in the object store (`outbound-queue/<job>/`) until it is
sent, not in Redis ([storage.md](storage.md)).

**Before going back to 12.7** let the outbound queue run empty: 12.7 cannot read these messages. This includes scheduled
mail and failed messages (admin panel → queue): wait for them, send them again or delete them first.

### Keys, backup and restore

- Private keys are in the database, encrypted with the master key: `MFA_ENCRYPTION_KEY`, or `JWT_SECRET` +
  `PEPPER` without it. Database **and** master key together open every encrypted mail.
- The database backup contains the keys in this form; a mailbox backup contains the encrypted originals and
  no key. **To read old mail after a restore you need the database backup and the master key.** Keep the
  master key off the server ([backup.md](backup.md)).
- With another master key the page says that the keys cannot be read, encrypted mail stays closed, signing and
  encrypting are refused and nothing is issued. Start with the right key again; do not delete the CA.
- Setting `MFA_ENCRYPTION_KEY` later is safe: the keys are encrypted again with it at the next start.

## API

Webmail: `/api/v1/smime` (`settings`, `certificate`, `certificate.cer`, `certificate/export`, `recipients`, `contacts`,
`contacts/inspect`). `POST /api/v1/mail/send` takes `smime: none | sign | encrypt` and answers 409 with
`SMIME_NO_OWN_CERT`, `SMIME_RECIPIENT_CERT_MISSING` (`missing`: addresses), `SMIME_BCC`, `SMIME_REPLY_PLAIN`
(repeat with `confirmPlain: true`) or `SMIME_KEYS_UNREADABLE`, and 429 with `SMIME_LOOKUP_LIMIT` or `SMIME_BUSY` (`retryAfter`). A message detail has the result in `smime`.
Administration: `/api/v1/admin/smime`. Fields: [plans/smime-security.md](plans/smime-security.md) section 9.3.

Deprecated since 12.8.0: `POST`, `PUT` and `DELETE /api/v1/smime/certificates` answer 409 `SMIME_MANAGED_BY_SERVER`; the
table `user_certificates` gets no new rows.

E2E steps: `smime` and `smime-keys` ([e2e.md](e2e.md)).
