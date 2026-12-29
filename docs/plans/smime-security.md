# S/MIME with keys on the server: security concept and implementation contract

Status: written 2026-12-29 for 12.8.0, branch `feat/12.8.0-smime-keys`. Concept only, no product code.
It replaces the earlier concept (browser key with a password package). **Decided by the user:** private
keys live on the server and are generated from the admin panel (BCP); encrypted mail with people outside
works in the first version by exchanging certificates. Stage 1 (show signature and "encrypted") is built;
its review is in the history of this file (commit 821db868).

Sources: **[R]** read, **[S]** search summary only, **[M]** from memory, **[O]** observed in a run of this
review. List at the end. Open user questions: section 11. Not verified: section 12.

## 0. The design in ten lines

1. One **organisation mail CA** per installation, created in the BCP, limited by name constraints to the
   hosted domains. It issues one RSA-3072 certificate per mailbox (primary address and aliases, signing
   and encryption in one), automatically for all and for new mailboxes, renewed 30 days before expiry.
2. Private keys are stored in the database, encrypted with a **sub-key of their own** derived from the
   master key and bound to their row. The server can read every encrypted mail; the product says so.
3. **Stored mail stays as received.** Decryption happens in the api-gateway when the webmail opens a
   message, with the keys of the mailbox the message lies in. Nothing decrypted is stored, indexed,
   cached, logged or pushed. Other protocols deliver the original; their programs use an exported `.p12`.
4. **Old keys are never dropped by renewal**: a replaced certificate stays for reading.
5. **Sending** is done in the api-gateway before the message is queued: sign, then encrypt, then queue
   the finished message; DKIM follows in the worker as today. Queue and Sent folder hold what was sent.
6. Three choices: none, signed, signed and encrypted. **Never a silent fallback**: a missing certificate
   stops the send with a choice.
7. **Exchange with people outside**: every signed mail carries our certificate and the CA certificate.
   A certificate from a received signed mail or a file is **accepted once by the user** (address,
   fingerprint, "accepted by you", never "trusted"); after that encryption to that contact works.
8. **Internal signed mail reads "trusted"** because the signer's certificate is one this server holds for
   that address and has not withdrawn. No public root list is needed for that.
9. Revocation acts at once inside; outside through a small CRL the server publishes.
10. Sensitive actions (create or delete the CA, export or delete a key) need Organization Management,
    a session verified with a second factor, and are always audited.

## 1. What server-side keys mean

### 1.1 Who can read

| Who | Encrypted mail readable? |
|---|---|
| Somebody on the way, another mail server, the recipient's provider | no |
| Somebody with a copy of the database, the object store or a backup, **without** the master key | no (mail and keys are both encrypted) |
| A program on IMAP, POP3, ActiveSync, JMAP or MAPI without the exported key | no (it gets the original) |
| Somebody with database **and** master key (`MFA_ENCRYPTION_KEY`, or `JWT_SECRET` + `PEPPER`) | **yes, everything**, and can sign as every user |
| Whoever controls the running server or its host (the secrets file lies next to the data) | **yes** |
| An admin through the product | not directly: only by an audited action (mailbox access grant, password reset, key export) |
| A user with read access to a mailbox (owner, full access, read only, delegate, folder grant) | yes, in the webmail, exactly the mail they may read anyway |

Consequences that follow and must not be hidden:

- This is **not end-to-end encryption**. It protects the mail on the way and at rest outside this
  server, and at rest here against a thief of data without the master key.
- A signature proves "sent through this organisation's server with this mailbox's key", not a personal
  act. It is no qualified signature.
- A compromise of the server compromises every key and the CA. Remedy: new CA, new certificates, old
  ones revoked; mail already captured stays readable to the attacker.
- A gateway that decrypts for its users is a known place for decryption and signing oracles [S, ePrint
  2026/1911]. The rules in 6.5 exist for that reason: no automatic reaction to decrypted content,
  uniform failures, only the outermost layer, nothing rewritten.

### 1.2 Wording rules

- Never: "end-to-end", "only you can read", "nobody else can read", "secure" without saying against whom.
- Always available one click from the S/MIME setting: "The key is kept on the mail server. The server
  can read encrypted mail." (DE: "Der Schlüssel liegt auf dem Mailserver. Der Server kann verschlüsselte
  Nachrichten lesen.")
- "trusted" (green, the one positive state) only for a signature confirmed by this server's own
  certificates or by a public e-mail trust anchor. A certificate the user accepted reads "accepted by
  you" in neutral colour.
- A failed or missing check never looks more dangerous than an unsigned mail (kept from stage 1).
- "The subject is not encrypted." appears where encryption is chosen for the first time (setting hint).

## 2. Certificates of the organisation

### 2.1 The mail CA

- **One per installation**, not per domain. Reason: one certificate per mailbox can then name the primary
  address and aliases in several hosted domains, and people outside import one CA certificate. A CA per
  domain is listed under "not needed".
- Key RSA-4096, self-signed, 10 years, SHA-256. Extensions: basicConstraints CA, pathLen 0 (critical);
  keyUsage keyCertSign + cRLSign (critical); extendedKeyUsage emailProtection; subjectKeyIdentifier;
  **nameConstraints (critical)**: permitted rfc822Name = every hosted domain name at creation; excluded
  dNSName "" and iPAddress 0.0.0.0/0 and ::/0, so the CA is useless for web servers [M: TLS baseline
  7.1.5 for the excluded forms; RFC 5280 4.2.1.10 for the rest].
- Subject `CN=<organisation> Mail CA, O=<organisation>`, name asked at creation (default: the
  organisation name of the installation).
- **A hosted domain added later** is not covered. The BCP shows "The CA certificate does not cover
  example.org" with **Renew CA certificate**: a new self-signed certificate over the **same key** with
  the current domains. Existing mailbox certificates stay valid under both; the earlier CA certificates
  are kept. People outside need the new CA certificate only for addresses of the new domain.
- The CA key is used in the api-gateway only, loaded per use, never cached longer than the operation.
- **Delete CA**: allowed only after confirmation by typing the name; revokes nothing outside (there is no
  CA left to sign a CRL), marks every issued certificate revoked, keeps all private keys for reading.

### 2.2 Mailbox certificates

- One certificate per mailbox (user or shared mailbox): **one key for signing and encryption**. Separate
  keys would double what a user has to import on a phone for no gain here, since the server keeps the
  key anyway.
- RSA-3072 [R: BSI TR-02102-1 asks for at least 3000 bits], 730 days. keyUsage digitalSignature +
  keyEncipherment (critical); extendedKeyUsage emailProtection; subjectAltName rfc822Name for the
  primary address and every active alias inside the CA's domains; basicConstraints CA false;
  authority and subject key identifier; cRLDistributionPoints `http://<public host>/pki/mail-ca.crl`.
  Subject `CN=<display name>, O=<organisation>`. Serial: 16 random bytes, positive, minimal
  (the rule of `randomCertSerialHex` in the api-gateway).
- Signed with SHA-256 and RSA PKCS #1 v1.5, also in mail signatures. TR-02102-1 recommends PSS; v1.5
  **signatures** are kept because certificates and messages signed with PSS are not read by many mail
  programs [M]. This is a deliberate, documented deviation. v1.5 **encryption** is a different matter (6.5, 7.3).
- **Renewal**: 30 days before expiry a new key and certificate are made; the old one becomes
  `SUPERSEDED` and stays for reading and for checking older signatures. Never the same key again: a
  program that holds the old `.p12` would look in vain for the new serial anyway.
- **Address set changed**: an alias added → renewal as above. An alias removed or the address changed →
  renewal **and the old certificate is revoked** (the address may go to somebody else).
- **Automatic**: with "Issue certificates automatically" (default on) the maintenance run (every 15
  minutes, also started by "Issue missing now") issues for every active mailbox without a valid active
  certificate, renews what is due, re-signs the CRL when it is older than one day and wipes the keys of
  deleted mailboxes. One Redis lock; RSA keys are generated asynchronously, one at a time.
- **Shared mailboxes** get a certificate like users. Who may read the mailbox gets its mail decrypted;
  who may send as it or on its behalf signs with its key (From is the shared address).
- A deactivated mailbox: its issued certificates are revoked (reason `mailbox-deactivated`, CRL at once) and none
  is issued for it. Old mail stays readable. After reactivation the maintenance issues a new one. An
  imported certificate is kept: signatures that arrive while the mailbox is inactive count as revoked
  (`SmimeKey.inactive` holds the times), after the reactivation it is used again. Creating, deleting, (de)activating a mailbox and
  changing its aliases start the maintenance; a change by the directory sync waits for the next run.

### 2.3 Revocation

- **Revoke** (admin, per certificate): status `REVOKED` with time and reason. Inside it acts at once:
  nothing is signed with it, nobody encrypts to it, a signature arriving after that time reads "The
  certificate was withdrawn". The private key stays for reading old mail.
- **An own CRL makes sense, a small one.** Reason: exported keys leave the server and people leave the
  organisation; without a CRL a lost phone's key stays valid outside for up to two years. Limits, stated
  honestly: only people who imported the CA certificate look at it, and many phone programs do not
  check CRLs at all [M]. Form: one full CRL (no delta, no OCSP), `nextUpdate` 7 days, re-signed daily
  and at every revocation, served without sign-in at `GET /pki/mail-ca.crl` over plain HTTP (a CRL address
  must not depend on the certificate it helps to check [M: RFC 5280 4.2.1.13]; `/pki/` is exempt from the
  HTTPS redirect).
- Imported certificates are revoked by their own CA; "Revoke" here only stops their use.

### 2.4 Import and export

- **Import of a `.p12` from a public CA**: by an admin for a mailbox (recipients write, in scope). The
  certificate must name at least one address of the mailbox and no address outside it, be valid, RSA
  2048 to 8192 bit or EC P-256/P-384, and allow e-mail. It becomes the active certificate; the issued one
  is superseded. Import by the user in the webmail: later (section 8).
- **Export of a `.p12`** (certificate, key, CA certificate) for desktop and phone programs:
  - by the **user** in the webmail for the own mailbox, after entering the current password, a second
    factor code or using a passkey (question 2; the passkey step is the existing re-authentication:
    single use, bound to the user and to the export of this certificate). An account with none of them gets it from an administrator;
  - by **Organization Management** for any mailbox and for shared mailboxes, with a session verified by
    a second factor; the mailbox gets a notice "Your mail certificate was exported by an administrator".
  - The password for the file is chosen at export (at least 12 characters), never stored or logged. File:
    PBES2 with AES-256-CBC, PBKDF2-HMAC-SHA-256 with 200,000 rounds, MAC SHA-256 [M: RFC 7292, RFC 8018].
    Old systems that read only the 1990s format are not served.
  - Every export is audited (`smime.key.export`: actor, mailbox, fingerprint) and sets `exportedAt`.
    From then on the server no longer assumes that only the webmail reads mail to this certificate (7.3).
    Mail that arrived before may use the modern form; both dialogs say that other programs may not open it.
- **Delete key** (Organization Management, second factor): wipes the private key of one certificate.
  Mail encrypted to it can then be read only with an exported file. The dialog says so.

### 2.5 What a self-made CA means outside

- Inside the organisation everything works at once: signatures read "trusted", encryption needs no
  step by anyone.
- **Outside, nobody knows this CA.** A recipient's program shows our signature as "unknown issuer"
  until the recipient imports the CA certificate or accepts the sender's certificate. Many programs
  also refuse to encrypt to a certificate they do not trust. This is the price of an own CA and the
  BCP says it at creation, together with the alternative (import certificates of a public CA).
- How the CA certificate is handed out: public download `GET /pki/mail-ca.crt`; its SHA-256 fingerprint
  shown in the BCP and in the webmail setting for comparison by phone; contained in every signed mail.
- Automatic signing is by default limited to mail inside the organisation (question 1), so that people
  outside do not see a warning on every mail.

## 3. Exchange of certificates with people outside (must)

### 3.1 We give ours

- Every signed mail carries the signer's certificate and the CA certificate, and three signed
  attributes: signing time, S/MIME capabilities (AES-256-GCM, AES-128-GCM, AES-256-CBC, AES-128-CBC and
  RSA-OAEP, in this order) and the encryption key preference pointing to the same certificate [R: RFC
  8551 2.5]. So "send a signed mail" is the whole hand-over; the compose window offers "Signed" also
  when the default is off.
- Webmail setting: **Download my certificate** (`.cer`, public part only) and **Download CA
  certificate**, for people who want a file.

### 3.2 We take theirs

Two ways, one dialog:

1. **From a received signed mail.** When the signature is correct and its certificate can be used, the
   reader shows under the signature line "Accept certificate…" (or stores it without asking when the
   signature is `trusted` through a public trust anchor).
2. **From a file**: a `.cer`/`.crt` (DER or PEM) or `.p7b` attached to a mail ("Use as certificate of…")
   or chosen in the setting "Certificates of contacts".

The one-time confirmation shows: the address, the name in the certificate ("as stated in the
certificate"), issuer, valid until, the SHA-256 fingerprint in groups of four, and the text "Nobody
confirmed that this certificate belongs to {address}. Accept it only when you are sure, for example by
comparing the fingerprint by phone." Button: **Accept for encryption**.

Rules of acceptance (server-side, the dialog only displays):

- From mail: the signature is correct over what the reader shows (stage 1 rule) and the certificate
  signed it. The fingerprint the user confirmed is sent back and must equal the one the server extracts.
- The certificate is valid now, its key is acceptable (RSA 2048 to 8192 bit, EC P-256 or P-384), and it
  is not limited to other purposes (extended key usage absent, or with emailProtection or any).
- Address: when the certificate names addresses (subjectAltName rfc822Name, or the old `emailAddress`
  in the subject), the contact's address must be one of them. When it names none, it can be accepted
  with the extra line "The certificate names no address." [M: RFC 8550 3 asks receiving programs to
  handle certificates without an address].
- **Which certificate is used for encryption** [R: RFC 8551 2.5.3]: the one the encryption key
  preference attribute points to (the standard attribute, or the older vendor attribute with the same
  meaning [M]) when it is in the message, fits the address rule and allows key encipherment or key
  agreement; else the signing certificate when it allows that; else the only other certificate in the
  message for the same address that allows it; else none: "This certificate can only sign."
- The announced capabilities are stored with the certificate (7.3).
- A self-signed certificate and one from an unknown CA are treated alike. No chain is built for accepted
  certificates: the user's confirmation is the whole basis, and the wording never says more.

Where they live: **per user**, in a table of their own (`SmimeContactCert`, one per user and address),
not in the address book (contacts go through vCard, CardDAV and ActiveSync; a certificate field there
is later). Only the user sees, replaces or removes them, in the webmail setting. Admins do not see them.
A user acting for a shared mailbox uses their own list. Addresses of this server never need an entry.

### 3.3 Changed and expired certificates

- **Changed**: a correct signature from an address with an accepted certificate, made with another
  certificate → the line reads "{address} uses a different certificate than the one you accepted." with
  "Review…": the same dialog with both fingerprints. Until accepted, encryption keeps using the old one.
  Nothing is replaced silently, with one exception: a certificate whose signature is `trusted` through a
  public trust anchor replaces an accepted one (upward only).
- **Expired** (or not yet valid) at send time counts as missing: "The certificate of {address} has
  expired. Ask for a signed mail." Never encrypt to an expired certificate.
- Reading is not affected by either: decryption uses our keys.

### 3.4 The complete exchange

They sign to us → we accept → we encrypt to them (their program decrypts) → they encrypt to us with the
certificate from our signed mail → the webmail shows the text → a reply to an encrypted mail is
encrypted (7.2). Our certificate is renewed → mail to the old one still opens (old key kept). Their
certificate changes → the user is asked. Section 10 has one e2e row for each step.

## 4. "trusted" for incoming signatures

Stage 1 kept: the verdict is about what the reader shows, only the root counts, judged at arrival.
New rules:

- **Own certificates.** A correct signature is `trusted` when the signer's certificate (SHA-256
  fingerprint) is one this server holds (`SmimeKey`, issued or imported, any status), the From address
  is one of its addresses, the certificate was valid at arrival and was not revoked before arrival.
  Revoked before arrival → `valid-untrusted`, reason `revoked`. **Arrival is the server's clock.** Mail
  that comes in with a date given by a client (IMAP APPEND, JMAP import, restore of a backup) is judged at
  the time of the import, signed and encrypted mail alike: an old mail whose certificate has expired or
  was revoked since then reads that way, never `trusted`. This is the own CA as trust anchor,
  limited more tightly than name constraints could: not "anything the CA key signed for these domains"
  but "exactly the certificates this server made or took in". No path building, and the verifier needs
  no name-constraint code. The signer name shown is the mailbox's display name, not the certificate's.
- **Public trust anchors** stay as built (`trust-anchors.ts`, empty until a list is decided): later.
- **Accepted certificates** never change `status`. The message detail adds `cert.state` (9.3) per
  reading user; the stored verdict stays the same for everybody.
- **Opaque signed mail** (signed-data, root or directly inside the encryption) is unwrapped and checked
  like the detached form; its content is what the reader shows. Stage 1 answered `unsupported`; with
  encrypted mail from other programs this form is common [M] and its text would stay invisible.

## 5. Key storage

- **Encryption at rest**: AES-256-GCM with a sub-key `HKDF-SHA256(master, salt "coremail-smime",
  info "smime-key-v1")`; a second info `"smime-ca-v1"` for the CA key. The master key is the existing one
  (`secret-keys.ts`). New file, the certificate helper `private-key-crypto.ts` is not touched.
- **Bound to the row**: the additional authenticated data is `<owner kind>:<owner id>:<certificate
  fingerprint>` (`ca:<fingerprint>` for the CA). Somebody who can write to the database but has no master
  key cannot attach a victim's key to an own mailbox.
- **Format and key identifier**: `smk:v1:<kid>:<iv>:<tag>:<ciphertext>`, base64url, plaintext = PKCS #8
  DER. `kid` = first 8 hex characters of SHA-256 of the sub-key: it tells "wrong master key" from
  "damaged value" and lets a later rotation work row by row.
- **Rotation**: the product has one master key and one transition (derived → explicit
  `MFA_ENCRYPTION_KEY`). S/MIME keys follow it exactly like certificate keys: read tries the primary key,
  then the derived one; the api-gateway re-encrypts at start. A general rotation command is later.
  Changing the master key without that makes every key unreadable.
- **Loss of the master key**: all private keys and the CA key are lost. Encrypted mail opens only with
  exported files. The BCP page shows a health line ("Keys readable" / "Keys cannot be read with the
  configured master key") from a test decryption, and the documentation says: back up
  `secrets/coremail.env` separately from the data.
- **Backups**: the system backup (database dump) contains the encrypted keys; with the master key it
  restores everything, without it the mail stays unreadable. The mailbox backup and the incremental
  store contain the stored originals (still encrypted) and **no key material**: the new tables are not
  part of any mailbox export. Restoring a mailbox on the same server needs nothing. A mailbox deleted
  with its keys: see question 3.
- **Who can read a key**: the api-gateway process, for the time of one operation. No other service
  loads private keys (smtp-server verifies only). No endpoint returns a key except the export.
- **Logs**: no key, password, export password, decrypted text, content key or CMS bytes in any log or
  error. Errors of the crypto functions carry a code only. Test: a log capture of the e2e run is
  searched for the PEM marker and a known plaintext.
- **Audit** (always written, also with the audit switch off): `smime.ca.create`, `smime.ca.renew`,
  `smime.ca.delete`, `smime.settings.update`, `smime.key.issue`, `smime.key.renew`, `smime.key.import`,
  `smime.key.revoke`, `smime.key.export`, `smime.key.delete`, `smime.issue-all`. Target = mailbox,
  changes = fingerprint and addresses, never key material. Opening mail in a foreign mailbox is audited
  by the existing `recordMailboxAccess`; a decryption is not an event of its own.
- **RBAC**: CA and settings are server-wide (area `servers`, organisation-wide admins only; writes on
  the CA by Organization Management). Mailbox certificates belong to `recipients` with the domain scope
  (object outside the scope → 404; certificates of admin accounts → Organization Management). Export and
  key deletion: Organization Management only. Table in 9.3.
- **Step-up**: create, renew and delete the CA, import, export and delete a key need
  `mfaVerified === true` on the acting session (`403 MFA_NOT_VERIFIED`, the passkey routes' rule).

## 6. Reading

### 6.1 Where and when

- The stored message is never changed. IMAP, POP3, ActiveSync, JMAP and MAPI deliver the original.
- Decryption runs in the api-gateway inside the message detail routes (own mailbox, shared and
  delegated mailboxes), after the route's own access decision. The thread route and the lists never
  decrypt; an encrypted message in a thread is loaded through the message detail.
- Function `openForReader` (`lib/smime-open.ts`): load the original, open the root layer, build "outer
  header + decrypted content" as one message, parse it with the display parser, check a signature
  inside with the stage 1 verifier, answer the usual detail fields from it.

### 6.2 Which key, who may

- **The keys of the mailbox the message lies in** (its owner: user or shared mailbox), any status. Never
  the acting user's keys for a foreign mailbox. Whoever passed the route's access check for the message
  gets it decrypted: that is the same right as reading an unencrypted mail there.
- The key is chosen by the recipient identifier in the message (issuer and serial, or key identifier).
  No trying of several keys. No match → "This mailbox has no key for this message."
- An encrypted message moved or copied to another mailbox is not readable there. That is intended: keys
  do not follow messages.

### 6.3 Nothing decrypted stays

- Not written to `Message` columns, the search index, thread snippets, the conversation preview,
  realtime events, push (push shows sender and subject, both outside the encryption), logs or traces.
- No cache: every open and every attachment download decrypts again. Response `Cache-Control: no-store`.
- Search and server-side rules do not see the content of encrypted mail. The setting hint says so.
- Exception by the user's own act: a reply or forward puts quoted text and attachments into a draft,
  and drafts are stored unencrypted (7.4).

### 6.4 Attachments and virus scan

- Attachments of a decrypted message are served by `GET /mail/messages/:id/smime-parts/:index`
  (decrypt again, same access check, same attachment policy as other downloads).
- **Use the scanner, now that it is possible**: when the decrypted message has attachments and the
  scanner is available, the message is sent once per open to the existing malware check of the
  security-filter (`POST /check/malware`, same container). Infected → the text is shown, attachments
  are withheld ("An attachment was blocked: malware found"). Scanner absent or not answering → as for
  unscanned mail today. The security-filter must not store or log the body (to be checked, section 12).

### 6.5 Rules against EFAIL, oracles and cost

- **Only the root layer.** A message is opened only when its root is the encrypted object. Encrypted
  parts inside other parts stay attachments. So decrypted and foreign text are never shown together
  [R: EFAIL direct exfiltration needs exactly that].
- **No remote content in decrypted mail**: no external images, no image proxy, no "show images" button,
  whatever the policy or the trusted-sender list says. HTML goes through the same sanitiser as all mail.
  CBC content can be altered by an attacker; without remote loading the altered text has no channel
  except a link the user clicks.
- **No automatic reaction that depends on decryption**: no automatic reply, receipt, rule, forward or
  preview fetch is triggered by decrypted content. For encrypted mail no read receipt goes out by
  itself, for signed mail only one to the signer (`RECEIPT_NOT_AUTOMATIC`); the user can still send one.
- **Encrypted but not signed** is said: "Encrypted. Not signed: the sender is not confirmed." Reason: a
  captured message can be sent again by anybody; only the signature inside ties content to a sender.
  A signature inside whose address is not the From address reads as mismatch (stage 1 rule).
- **Uniform failure**: wrong padding, wrong tag, damaged structure, unsupported algorithm → one answer
  (`decryptError: 'failed'`), one log code, no partial text.
- **RSA PKCS #1 v1.5 key transport** must be read (most mail still uses it [M]). It is safe to offer
  only with **implicit rejection**: on wrong padding the runtime returns a pseudo-random value derived
  from key and ciphertext instead of an error, so nobody learns whether the padding was right
  (Bleichenbacher, Marvin). Observed in this review on Node 26.13.1 / OpenSSL 3.5.9: 200 of 200 wrongly
  padded inputs returned a value, the same on repetition, of varying length [O]. Requirements:
  `crypto.privateDecrypt` only (the trial's own big-integer RSA must not reach the server: not constant
  time); a **self-test at start** that a wrongly padded input does not throw, else v1.5 reading is
  switched off and the health line says so; a returned key of the wrong length is not an error of its
  own: the content step runs with a key derived from it and fails like any other. This matters twice
  here because the same key signs: a padding oracle would also forge signatures.
- **Cost limits**: originals above the server's maximum message size are not opened (`too-large`); at
  most 2 decryptions per user and 4 per process at a time, one of them above 10 MB (`busy`, the client retries;
  building protected mail shares these places, 429 `SMIME_BUSY`), 120 per user
  and minute, together at most 600 MB per user and minute (counted per process, like the cost); requests
  for the same mail by the same reader at the same moment (its inline images) share one decryption; at most 500 recipient entries read; ASN.1 size, node and depth limits set for the maximum
  message size (the library's defaults are too small, see trial); one private-key operation per open.
- Algorithms read: RSA v1.5 and RSA-OAEP (SHA-1/SHA-256), ECDH P-256/P-384; AES-128/192/256 CBC and GCM;
  3DES for old mail. Nothing else.

## 7. Sending

### 7.1 Where

`performSend` in the api-gateway (webmail send, send from draft, undo hold, scheduled send) builds the
message as today, then signs and encrypts it and queues the **finished message** as `rawMessage` (the
path SMTP submission uses). A message over 96 KB waits in the object store
(`outbound-queue/<jobId>/`, job field `rawKey`), not in Redis; the same for SMTP submission, ActiveSync,
JMAP, MAPI and released quarantine mail. The worker reads it, adds DKIM and delivers as today; it never
sees a key. The Sent copy is the same finished message, in both places that store one (direct send, and
send from a draft or after a hold). So the queue (Redis) and the Sent folder hold only what left the
server; a scheduled send waits as ciphertext. The message is built in memory with its attachments, as
the Sent copy is today; the maximum message size bounds it.

Local recipients get the same message through the normal local delivery: stored encrypted, verified at
delivery.

### 7.2 The three choices and the defaults

- `none`, `sign`, `encrypt` (= signed and encrypted; no encryption without signature).
- Signed: `multipart/signed` (detached, readable everywhere). Encrypted: the signed entity inside the
  encryption (sign, then encrypt) [R: RFC 9787].
- Default when the client sends no choice: `encrypt` when the user set "Encrypt when every recipient has
  a certificate" and that is true; else `sign` according to the signing default (user setting, else the
  installation's: off / inside the organisation / always; "inside" = every recipient is an address of a
  hosted domain); else `none`. A default that cannot be met (no own certificate) quietly gives `none`.
- **An explicit choice is never lowered.** Not possible → `409` with a code, the client asks:
  - `SMIME_NO_OWN_CERT`: "Your mailbox has no certificate."
  - `SMIME_RECIPIENT_CERT_MISSING` with the addresses: "No certificate for: … Send signed only /
    Remove these recipients / Cancel." The list says the same as `/smime/recipients` (9.3); every send with
    `encrypt` counts its recipients against the same limit (`429 SMIME_LOOKUP_LIMIT`).
  - `SMIME_BCC`: "Bcc is not possible in an encrypted mail."
- **Reply and forward to an encrypted message** require `encrypt`. The server checks it itself (the
  answered message is found by `inReplyTo` in the acting mailbox): another choice → `409
  SMIME_REPLY_PLAIN`, and only an explicit confirmation by the user ("The quoted text was encrypted.
  Send it unencrypted?") sends it. The quote is made from what the reader showed, the root layer only.

### 7.3 Certificates and algorithms

- **Own**: the active, valid certificate of the From mailbox that names the From address. Sending as or
  on behalf of a shared mailbox signs with the shared mailbox's key; the right to do so is the existing
  send right.
- **Recipients**, in this order: an address of this server (mailbox or alias) → its active valid
  certificate; else the acting user's accepted or verified contact certificate; else missing.
- **Always also encrypted for the sender**: the From mailbox's certificate, and the acting user's own
  when sending for a shared mailbox, so that both Sent copies open.
- **Bcc**: refused together with encryption in the first version (a recipient entry would reveal the
  hidden recipient; separate copies per Bcc recipient are later). Signed-only mail with Bcc is fine.
- **Content encryption**: AES-256-GCM (authenticated-enveloped data) when every recipient is known to
  read it, else AES-256-CBC. **Key transport per recipient**: RSA-OAEP (SHA-256) when known, else RSA
  v1.5; EC recipients: ECDH with AES key wrap. "Known" = a certificate of this server that was never
  exported (the webmail reads it), or a contact whose signed mail announced it. Unknown (file import,
  exported key) → the compatible form. Reason for not forcing the modern form: a mail the recipient
  cannot open fails the purpose; reason for preferring it: CBC has no integrity. [M: RFC 8551 2.7 prefers
  AES-256-GCM for unknown recipients; we deviate for the reason given, see section 12.]
- **The subject and all header fields stay outside the encryption** (no header protection in the first
  version). The server needs them for lists, threads and rules; the hint says "The subject is not
  encrypted."

### 7.4 What may lie unencrypted on the server

| Thing | State | Why |
|---|---|---|
| Stored received mail | as received (encrypted) | never touched |
| Sent copy, queue job, scheduled and held mail | encrypted, as sent | built before queueing |
| **Drafts**, their attachments, autosaves | **unencrypted**, as today | The server holds the key anyway; an encrypted draft would add protection only against a data thief without master key. Encrypted drafts: later. Stated in the documentation. |
| A deleted draft | unencrypted for the recoverable-items time | follows from the line above |
| Search index, previews of encrypted mail | empty | nothing decrypted is stored |

### 7.5 Rules, forwards, other clients

- Inbox rules, admin forwards and redirects move the stored original. Nothing is decrypted or
  re-encrypted for them; a forwarded encrypted mail is unreadable for a target without the key.
- Disclaimers and other content changes skip signed and encrypted mail (exists).
- Automatic replies are sent as today (they quote nothing).
- **Mail submitted by SMTP, ActiveSync, MAPI or JMAP is not touched**: no signing, no encryption by the
  server. Those programs hold an exported `.p12` and do it themselves. Automatic signing of everything
  that leaves the server is later; it would have to rewrite messages other programs built.

## 8. What falls away, what stays

Falls away with server keys: the password-encrypted key package and its recovery, Argon2id and the CSP
question for WebAssembly, the key worker and the key service for the compose pop-out, proof of
possession at import, building the finished message in the browser, client-side attachment checks,
the browser part of the library trial.

Stays: only the root layer; verdict about what is shown; one positive state; judged at arrival; no
remote content in decrypted mail; sign inside encryption; three choices; never a silent fallback;
reply to encrypted stays encrypted; old keys kept; uniform failures; strict limits on foreign input.

| Needed in 12.8.0 | Later | Not needed |
|---|---|---|
| Mail CA with name constraints, renewal of its certificate | Public e-mail trust anchor list | A CA per domain |
| Certificates per mailbox and shared mailbox, automatic issue and renewal | Import of a `.p12` by the user | Intermediate CAs |
| Revocation, small CRL, public CA certificate | Encrypted drafts | OCSP, delta CRLs |
| Import (admin), export (user and Organization Management), delete key | Bcc with encryption (separate copies) | Key escrow beyond what the server already is |
| Key storage with own sub-key, row binding, health line | Header protection (hidden subject), reading protected subjects | Search inside encrypted mail |
| Decrypt on read, attachments, malware check | Automatic signing of mail from other protocols | Signing or encrypting on behalf of IMAP/ActiveSync programs |
| Opaque signed mail | Certificates in the address book (vCard), lookup for phones and MAPI | Separate signing and encryption keys of our own |
| Sign, encrypt, defaults, stops with a choice | A master key rotation command | PSS signatures, EC keys of our own |
| Contact certificates with one-time acceptance, changed and expired handling | Keeping keys of deleted mailboxes (question 3) | A view of users' contact certificates for admins |
| Capabilities and encryption key preference, in and out | X25519/Ed25519 recipients | |

**Changes to the stage 1 code**

1. `storage/src/smime/cms-verify.ts`: return the signer's certificate (DER, fingerprint), the encryption
   certificate chosen by 3.2, the announced capabilities; accept a missing extended key usage as "not
   limited" in a separate flag (the `not-for-email` verdict for `trusted` stays); verify opaque
   signed-data (embedded content) with the same checks; recognise `emailAddress` in the subject as an
   address for acceptance only.
2. `storage/src/smime/verify.ts`: own-certificate rule and reason `revoked` (lookup injected, default
   database); unwrap opaque signed mail for the "what is shown" comparison; store `certFp` in the
   verdict; `SMIME_VERDICT_VERSION` 3.
3. `storage/src/smime-content.ts` and the display parser's caller: for opaque signed mail the detail is
   built from the unwrapped content (through `openForReader`, 6.1), not from the `smime.p7m` attachment.
4. `api-gateway/src/lib/smime-info.ts`: `SmimeInfo` as in 9.3; `cert.state` per reading user.
5. `api-gateway/src/routes/smime.ts`: the metadata-only certificate routes. `GET /certificates` answers
   the own certificates; `POST`, `PUT`, `DELETE /certificates` answer `409 SMIME_MANAGED_BY_SERVER` and
   are deprecated until the next major version (they never stored a usable certificate; removing them
   now would formally be a breaking change). `PUT /settings` no longer answers 409 for sign and encrypt.
6. `UserCertificate` stays in the schema unused (dropping a table is data loss for schema-sync); retire
   it with the next major version.
7. Web client: `smimeLine.ts`, `MessageBanners.tsx`, texts (9.4).

Release class: new features, nothing removed → MINOR (12.8.0).

## 9. Implementation contract

Conventions: `.js` import endings, `exactOptionalPropertyTypes`, addresses lower-case through
`canonicalAddress`, fingerprints = SHA-256 of the DER certificate as 64 lower-case hex characters.
Errors of crypto functions are classes with a `code` and no payload.

### 9.1 Prisma models (additive)

```prisma
/// Settings and the organisation mail CA. One row, id "singleton", created on first read.
model SmimeOrg {
  id             String    @id @default("singleton")
  autoIssue      Boolean   @default(true)
  signDefault    String    @default("internal") // off | internal | all
  caCertPem      String?                        // current CA certificate; null = no CA
  caPreviousPem  String[]                       // earlier certificates of the same CA key
  caKeyEnc       String?                        // smk:v1, info smime-ca-v1
  caName         String?                        // organisation name in the subject
  caDomains      String[]                       // domains in the current name constraints
  caNotAfter     DateTime?
  crlNumber      Int       @default(0)
  crlDer         Bytes?
  crlThisUpdate  DateTime?
  updatedAt      DateTime  @updatedAt
  @@map("smime_org")
}

enum SmimeKeySource { ISSUED IMPORTED }
enum SmimeKeyStatus { ACTIVE SUPERSEDED REVOKED }

/// A certificate of a mailbox with its private key. At most one ACTIVE row per owner.
model SmimeKey {
  id              String         @id @default(cuid())
  user            User?          @relation(fields: [userId], references: [id], onDelete: SetNull)
  userId          String?
  shared          SharedMailbox? @relation(fields: [sharedMailboxId], references: [id], onDelete: SetNull)
  sharedMailboxId String?
  addresses       String[]       // rfc822Names of the certificate
  certDer         Bytes
  chainDer        Bytes[]        // issuer certificates (imported ones; issued ones use SmimeOrg)
  fingerprint     String         @unique
  issuerSerial    String         // base64(issuer name DER) + ":" + serial hex, for recipient matching
  subjectKeyId    String?        // hex
  keyEnc          String?        // smk:v1; null = wiped
  source          SmimeKeySource
  status          SmimeKeyStatus @default(ACTIVE)
  notBefore       DateTime
  notAfter        DateTime
  revokedAt       DateTime?
  revokeReason    String?
  exportedAt      DateTime?
  createdAt       DateTime       @default(now())
  @@index([userId])
  @@index([sharedMailboxId])
  @@index([issuerSerial])
  @@map("smime_keys")
}

enum SmimeContactTrust { VERIFIED ACCEPTED }

/// Certificate of somebody outside, per user. One per user and address.
model SmimeContactCert {
  id              String            @id @default(cuid())
  user            User              @relation(fields: [userId], references: [id], onDelete: Cascade)
  userId          String
  address         String
  certDer         Bytes             // the certificate used for encryption
  fingerprint     String
  signFingerprint String            // certificate that signs (= fingerprint when the same, "" for a file)
  trust           SmimeContactTrust
  capabilities    String[]          // announced algorithm OIDs; empty = unknown
  notAfter        DateTime
  acceptedAt      DateTime          @default(now())
  @@unique([userId, address])
  @@map("smime_contact_certs")
}
```

`SmimeSettings` gains `sign String?` (null = installation default, else `off | internal | all`);
`autoEncrypt` and `verifyIncoming` keep their meaning; `autoSign` and `decryptIncoming` are no longer
read. `User` and `SharedMailbox` gain the back relations. A row of `SmimeKey` with both owners null is a
deleted mailbox's: the maintenance run sets `REVOKED` and wipes `keyEnc` (question 3); the row stays for
the CRL.

### 9.2 Storage functions (`packages/storage/src/smime/`)

```ts
// key-crypto.ts
export class SmimeKeyUnreadableError extends Error { readonly code: 'wrong-key' | 'malformed' }
export function sealSmimeKey(pkcs8: Buffer, aad: string, purpose?: 'key' | 'ca'): string;
export function openSmimeKey(stored: string, aad: string, purpose?: 'key' | 'ca'): { key: KeyObject; needsReseal: boolean };

// keys.ts
export type SmimeOwner = { kind: 'user' | 'shared'; id: string };
export interface OwnCertificate {
  id: string; owner: SmimeOwner | null; addresses: string[]; certDer: Buffer; chainDer: Buffer[];
  fingerprint: string; source: 'ISSUED' | 'IMPORTED'; status: 'ACTIVE' | 'SUPERSEDED' | 'REVOKED';
  notBefore: Date; notAfter: Date; revokedAt: Date | null; exportedAt: Date | null; hasKey: boolean;
}
export interface OwnKey extends OwnCertificate { privateKey: KeyObject }
export type RecipientId = { issuerSerial: string } | { subjectKeyId: string };

export function ownerAddresses(owner: SmimeOwner): Promise<string[]>;            // primary + active aliases
export function ownerOfMailbox(mailboxId: string): Promise<SmimeOwner | null>;
export function listOwnCertificates(owner: SmimeOwner): Promise<OwnCertificate[]>;  // newest first
export function signingKey(owner: SmimeOwner, from: string, at?: Date): Promise<OwnKey | null>;
export function decryptionKey(owner: SmimeOwner, ids: readonly RecipientId[]): Promise<{ key: OwnKey; id: RecipientId } | null>;
export function certificateForAddress(address: string, at?: Date): Promise<OwnCertificate | null>; // resolves aliases; active mailbox, ACTIVE, valid
export function findOwnCertificate(fingerprint: string): Promise<{ addresses: string[]; revokedAt: Date | null; ownerName: string } | null>;
export function activateCertificate(owner: SmimeOwner, c: { certDer: Buffer; chainDer: Buffer[]; privateKey: KeyObject; source: 'ISSUED' | 'IMPORTED' }, previous: 'supersede' | 'revoke'): Promise<OwnCertificate>; // one transaction
export function revokeCertificate(id: string, reason: string): Promise<void>;
export function wipeKey(id: string): Promise<void>;
export function markExported(id: string): Promise<void>;
export function loadKey(id: string): Promise<OwnKey>;                             // for export
export function smimeKeysReadable(): Promise<'ok' | 'unreadable' | 'none'>;

// ca.ts (pure except where noted)
export interface MailCa { certDer: Buffer; privateKey: KeyObject; previous: Buffer[] }
export function generateCaCertificate(o: { name: string; domains: string[]; years?: number; key?: KeyObject }): Promise<{ certDer: Buffer; privateKey: KeyObject }>;
export function issueCertificate(ca: MailCa, o: { addresses: string[]; displayName: string; organisation: string; days?: number; crlUrl: string }): Promise<{ certDer: Buffer; privateKey: KeyObject }>;
export function buildCrl(ca: MailCa, revoked: { serialHex: string; revokedAt: Date }[], number: number, nextUpdate: Date): Buffer;
export function loadMailCa(): Promise<MailCa | null>;                             // database
export function addressesCovered(addresses: string[], caDomains: string[]): { covered: string[]; left: string[] };

// p12.ts
export class P12Error extends Error { readonly code: 'wrong-password' | 'unreadable' | 'no-key' | 'too-large' }
export function readP12(file: Buffer, password: string): { privateKey: KeyObject; certDer: Buffer; chainDer: Buffer[] }; // ≤ 64 KB, ≤ 3 M KDF rounds
export function writeP12(key: OwnKey, caCerts: Buffer[], password: string): Buffer;

// cms-build.ts
export interface RecipientCert { certDer: Buffer; gcm: boolean; oaep: boolean }
export function signEntity(entity: Buffer, key: OwnKey, extraCerts: Buffer[], at: Date): Buffer;   // → multipart/signed entity
export function encryptEntity(entity: Buffer, recipients: readonly RecipientCert[]): Buffer;       // → application/pkcs7-mime entity
export function replaceEntity(rawMessage: Buffer, entity: Buffer): Buffer;   // header section without Content-* / MIME-Version + entity
export function messageEntity(rawMessage: Buffer): Buffer;                   // Content-* fields + body, canonical CRLF

// cms-open.ts
export class SmimeOpenError extends Error { readonly code: 'failed' }
export function recipientIds(cms: Buffer): RecipientId[];                    // bounded, throws SmimeOpenError
export function openEnveloped(cms: Buffer, key: OwnKey, id: RecipientId): Buffer;  // the decrypted entity
export function unwrapSigned(cms: Buffer): Buffer;                           // embedded content of signed-data
export function rsaV15SelfTest(): boolean;

// contact-candidate.ts
export interface ContactCandidate {
  fingerprint: string; signFingerprint: string; certDer: Buffer; addresses: string[]; subjectName: string;
  issuerName: string; selfSigned: boolean; notBefore: Date; notAfter: Date; capabilities: string[];
  problem: 'expired' | 'not-yet-valid' | 'weak' | 'unsupported-key' | 'sign-only' | 'not-for-email' | null;
}
export function candidateFromSignedMessage(raw: Buffer): Promise<ContactCandidate | null>; // null: no correct signature over what is shown
export function candidatesFromFile(file: Buffer): ContactCandidate[];       // .cer/.crt (DER, PEM), .p7b; ≤ 64 KB, ≤ 10 certificates

// contacts.ts
export function listContactCertificates(userId: string): Promise<{ id: string; address: string; fingerprint: string; signFingerprint: string; trust: 'VERIFIED' | 'ACCEPTED'; notAfter: Date; acceptedAt: Date }[]>;
export function deleteContactCertificate(userId: string, id: string): Promise<boolean>;
export function contactCertificate(userId: string, address: string, at?: Date): Promise<(RecipientCert & { trust: 'VERIFIED' | 'ACCEPTED'; fingerprint: string }) | null>;
export function saveContactCertificate(userId: string, address: string, c: ContactCandidate, trust: 'VERIFIED' | 'ACCEPTED'): Promise<void>;

// verify.ts (changed)
export interface SmimeCheckOptions { /* as before */ ownCertificate?: typeof findOwnCertificate }
```

api-gateway functions other packages of work rely on:

```ts
// lib/smime-open.ts
export type OpenResult =
  | { ok: true; message: Buffer; parsed: ParsedMessage; verdict: SmimeVerdict; scan: 'clean' | 'infected' | 'not-scanned' }
  | { ok: false; reason: 'no-key' | 'failed' | 'too-large' | 'busy' };
export function openForReader(msg: { id: string; folderId: string; storagePath: string | null; rawSize: number; createdAt: Date }, userId: string): Promise<OpenResult | null>; // null: root is neither encrypted nor opaque signed

// lib/smime-send.ts
export type SmimeMode = 'none' | 'sign' | 'encrypt';
export interface SmimeSendInput {
  requested: SmimeMode | undefined; confirmPlain: boolean; userId: string; from: string; fromOwner: SmimeOwner;
  to: string[]; cc: string[]; bcc: string[]; inReplyTo: string | undefined;
}
export type SmimePlan = { mode: 'none' } | { mode: 'sign' | 'encrypt'; signer: OwnKey; recipients: RecipientCert[] };
export function planSmimeSend(i: SmimeSendInput): Promise<{ ok: true; plan: SmimePlan } | { ok: false; status: 409; body: { error: string; code: string; missing?: string[] } }>;
export function applySmimePlan(rawMessage: Buffer, plan: SmimePlan, at: Date): Buffer;   // unchanged for 'none'
export function recipientStates(userId: string, addresses: string[]): Promise<{ address: string; state: 'organisation' | 'verified' | 'accepted' | 'expired' | 'missing' }[]>;
```

### 9.3 REST

All bodies JSON unless noted. Errors: `{ error, code }`. Every write is audited (section 5).

**Message detail** (`GET /api/v1/mail/messages/:id`, the same in shared and delegated mailboxes):
for an opened message `bodyText`, `bodyHtml` and `attachments` are the decrypted ones (attachment `id` =
`smime:<index>`, served by the parts route), `externalImages` is `"never"`, and:

```ts
interface SmimeInfo {
  encrypted: boolean;
  decrypted: boolean | null;                 // null: not encrypted
  decryptError: 'no-key' | 'failed' | 'too-large' | 'busy' | null;
  signed: boolean;                           // root, or directly inside the encryption after opening
  status: 'trusted' | 'valid-untrusted' | 'invalid' | null;
  reason: 'untrusted-issuer' | 'expired' | 'not-yet-valid' | 'not-for-email' | 'weak' | 'revoked'
        | 'address-mismatch' | 'altered' | 'unsupported' | null;
  signerEmail: string | null; signerName: string | null; fromMatches: boolean | null; checkedAt: string | null;
  /** certificate of a correct signature and what this user did with it; null: none usable for a contact */
  cert: { fingerprint: string; state: 'organisation' | 'verified' | 'accepted' | 'new' | 'changed' } | null;
  attachmentsBlocked: boolean;               // malware found in a decrypted attachment
}
```

**User** (`/api/v1/smime`, `requireAuth`)

| Method, path | Body → answer | Errors |
|---|---|---|
| `GET /settings` | → `{ sign: 'default'\|'off'\|'internal'\|'all', signDefault: 'off'\|'internal'\|'all', autoEncrypt, verifyIncoming }` | |
| `PUT /settings` | any of `sign`, `autoEncrypt`, `verifyIncoming` → as GET | 400 |
| `GET /certificate` | → `{ active: Cert \| null, earlier: Cert[], ca: { fingerprint, notAfter } \| null }`, `Cert = { id, fingerprint, addresses, notBefore, notAfter, source, status, exportedAt }` | |
| `GET /certificate.cer` | → DER, `application/pkix-cert` (public part) | 404 `SMIME_NO_OWN_CERT` |
| `POST /certificate/export` | `{ password, currentPassword? , mfaCode?, webauthnFlowId?, webauthnResponse? }` → `.p12`, `application/x-pkcs12`, `no-store` | 400 `WEAK_PASSWORD` (< 12), 403 `STEP_UP_REQUIRED`, 404 `SMIME_NO_OWN_CERT`, 409 `STEP_UP_UNAVAILABLE` (account without password, second factor and passkey), 429 |
| `POST /recipients` | `{ addresses: string[] }` (≤ 100) → `{ own: boolean, recipients: [{ address, state }] }`. A mailbox hidden from the address list reads like an unknown address, except to its own user and to whoever has a right on it | 400, 429 (also `SMIME_LOOKUP_LIMIT`, `retryAfter`: at most as many different addresses an hour as the send limit has recipients) |
| `GET /contacts` | → `[{ id, address, fingerprint, trust, notAfter, acceptedAt }]` | |
| `POST /contacts/inspect` | `{ messageId }` or `{ attachmentId }` or multipart `file` → `{ candidates: [{ fingerprint, addresses, subjectName, issuerName, selfSigned, notBefore, notAfter, problem, current: { fingerprint, trust } \| null }] }` | 404, 422 `NO_CERTIFICATE` |
| `POST /contacts` | the same source + `{ fingerprint, address }` → the stored contact | 409 `FINGERPRINT_MISMATCH`, 422 `CERT_NOT_USABLE` (+ `problem`), 422 `ADDRESS_MISMATCH` |
| `DELETE /contacts/:id` | → 204 | 404 |
| `GET /certificates`, `GET /public-key/:email` | kept; the latter answers the certificate of an address of this server | 404 |
| `POST/PUT/DELETE /certificates` | deprecated | 409 `SMIME_MANAGED_BY_SERVER` |

`/mail/send`, draft save and send-from-draft accept `smime?: 'none' | 'sign' | 'encrypt'` and
`confirmPlain?: boolean`; the answer carries the applied `smime`. A draft keeps the choice like its
importance, in an internal header `X-CoreMail-Smime` that is listed in `INTERNAL_MAIL_HEADERS` and never
leaves the server. Errors `409`: `SMIME_NO_OWN_CERT`, `SMIME_RECIPIENT_CERT_MISSING` (`missing`),
`SMIME_BCC`, `SMIME_REPLY_PLAIN`, `SMIME_KEYS_UNREADABLE`.

`GET /api/v1/mail/messages/:id/smime-parts/:index` (and under the foreign-mailbox prefix): the
attachment bytes; 404 unknown, 409 `SMIME_NOT_OPEN` (the message's `decryptError`), 403
`ATTACHMENT_BLOCKED`.

**Public** (no sign-in, HTTP and HTTPS, `Cache-Control: max-age=3600`)

| Method, path | Answer | Errors |
|---|---|---|
| `GET /pki/mail-ca.crt` | current CA certificate, DER, `application/pkix-cert` | 404 without CA |
| `GET /pki/mail-ca.crl` | current CRL, DER, `application/pkix-crl` | 404 without CA |

**Admin** (`/api/v1/admin/smime`)

| Method, path | Body → answer | Role and scope | Errors |
|---|---|---|---|
| `GET /` | → `{ ca: { name, fingerprint, notAfter, domains, uncoveredDomains } \| null, autoIssue, signDefault, keys: 'ok'\|'unreadable'\|'none', rsaV15: boolean, mailboxes: { total, withCertificate }, running: boolean }` | `servers` read; org | |
| `PUT /settings` | `{ autoIssue?, signDefault? }` → as GET | `servers` write; org | 400 |
| `POST /ca` | `{ name }` → as GET | Organization Management; MFA | 409 `CA_EXISTS`, 409 `NO_DOMAINS`, 403 `MFA_NOT_VERIFIED` |
| `POST /ca/renew` | → as GET (same key, current domains) | Organization Management; MFA | 404 `NO_CA` |
| `DELETE /ca` | `{ confirmName }` → 204 | Organization Management; MFA | 400 `NAME_MISMATCH` |
| `POST /issue-all` | `{ domainId? }` → 202 `{ started: true }` | `recipients` write; scoped admins: only with a `domainId` of their scope | 403 `OUT_OF_SCOPE`, 409 `NO_CA` |
| `GET /mailboxes/:id`, `GET /shared-mailboxes/:id` | → `{ active: Cert \| null, earlier: Cert[], uncoveredAddresses: string[] }` | `recipients` read; 404 out of scope | |
| `POST /mailboxes/:id/issue`, `/shared-mailboxes/:id/issue` | → Cert (issue or renew now) | `recipients` write; 404; admin accounts: Organization Management | 409 `NO_CA`, 409 `ADDRESS_NOT_COVERED`, 409 `MAILBOX_INACTIVE` |
| `POST /mailboxes/:id/import`, `/shared-mailboxes/:id/import` | multipart `file` (.p12), `password` → Cert | as issue; MFA | 422 `P12_*` (the `P12Error` code), 422 `ADDRESS_MISMATCH`, 422 `CERT_NOT_USABLE` |
| `POST /keys/:keyId/revoke` | `{ reason }` → Cert | `recipients` write; 404 by the key's mailbox | 409 `ALREADY_REVOKED` |
| `POST /keys/:keyId/export` | `{ password }` → `.p12` | Organization Management; MFA; notice to the mailbox | 400 `WEAK_PASSWORD`, 409 `KEY_WIPED` |
| `DELETE /keys/:keyId/key` | → Cert (`hasKey` false) | Organization Management; MFA | 409 `KEY_ACTIVE` (revoke or replace first) |

Scope rule for `:keyId`: resolved to its mailbox first; outside the scope or ownerless → 404. These rows
go into `docs/rbac.md` (recipients and server-wide tables).

### 9.4 User interface

Few words, one place each. German texts follow the English ones in the i18n files.

**BCP, new page "Mail certificates (S/MIME)"** (navigation next to "Certificates"):

- Without CA: one card. "Create a certificate authority for your organisation. Every mailbox then gets
  a certificate for signing and encrypting mail. Inside the organisation this works at once. People
  outside must import the CA certificate or accept a sender's certificate first." Field "Organisation
  name", button **Create**.
- With CA: name, valid until, fingerprint (copy), **Download CA certificate**; a warning line with
  **Renew CA certificate** when a hosted domain is not covered; health line when keys are unreadable.
  Two settings: "Issue certificates automatically" (switch), "Sign webmail mail" (Off / Inside the
  organisation / Always). One line "37 of 40 mailboxes have a certificate" with **Issue missing now**.
  At the bottom, set apart: **Delete certificate authority**.
- The sentence from 1.2 about the server holding the keys, once, under the title.

**BCP, mailbox and shared-mailbox side panel, new section "Mail certificate"** (component like
`MailboxAliasesSection`): one status line ("Valid until 12.03.2028 · issued by the organisation" /
"None" / "Withdrawn"), buttons **Issue** or **Renew**, **Import…**, **Revoke…**, and under "More":
**Export…**, **Delete key…**, "Earlier certificates" (list, collapsed). Buttons a role may not use are
not shown (`Can`).

**Webmail, Settings → Security → "Mail certificate (S/MIME)"** (replaces the present panel):

- "Your certificate: valid until … " with **Download certificate**, **Download CA certificate**,
  **Export for other mail programs…** (dialog: password twice, current password). Without certificate:
  "Your mailbox has no certificate. Ask your administrator."
- "Sign my mail": Default / Never / Inside the organisation / Always. "Encrypt when every recipient has
  a certificate" (switch, hint: "Encrypted mail is not found by the search. The subject is not
  encrypted.").
- "Certificates of contacts": address, valid until, "accepted by you" or "confirmed", **Remove**;
  **Import certificate file…**.
- The sentence from 1.2.

**Webmail, compose**: one button with a lock that opens three entries: "Not protected", "Signed",
"Signed and encrypted". Preset from the defaults; for a reply to an encrypted mail "Signed and
encrypted". With encryption chosen, each recipient chip shows a small lock or a small warning sign
("No certificate"). The stops of 7.2 are one dialog with the choices named there.

**Webmail, reader** (one line as today, at most one action):

| State | Text (EN) | Tone |
|---|---|---|
| decrypted, signature trusted | "Encrypted. Signed by {address}." | success |
| decrypted, no signature | "Encrypted. Not signed: the sender is not confirmed." | neutral |
| decrypted, other signature states | "Encrypted." + the signature text below | neutral |
| `no-key` | "Encrypted. This mailbox has no key for this message." | neutral |
| `failed`, `too-large` | "Encrypted. This message cannot be opened here." | neutral |
| `cert.state` `accepted` | "Signed by {address}. Certificate accepted by you." | neutral |
| `cert.state` `new` | stage 1 text for an unknown issuer + **Accept certificate…** | neutral |
| `cert.state` `changed` | "{address} uses a different certificate than the one you accepted." + **Review…** | neutral |
| reason `revoked` | "Signed, but the certificate was withdrawn." | neutral |
| `attachmentsBlocked` | "An attachment was blocked: malware found." | neutral |

A `.cer`, `.crt` or `.p7b` attachment gets the menu entry "Use as certificate of a contact…".

### 9.5 Work packages

Files are disjoint. W1 first; it also creates the files of W2 to W4 as stubs with the signatures of 9.2
(bodies throw), the export lines in `smime/index.ts` and the dependencies, so that everything after it
compiles and can be built in parallel.

| # | Package | Files | After |
|---|---|---|---|
| W1 | Data and key store | `storage/prisma/schema.prisma`, `storage/package.json`, lock file, `storage/src/smime/index.ts`, `key-crypto.ts`, `keys.ts`, `contacts.ts`, tests; the storage index line | first |
| W2 | CA, certificates, CRL, `.p12` | `storage/src/smime/ca.ts`, `p12.ts`, tests | W1 |
| W3 | CMS build and open | `storage/src/smime/cms-build.ts`, `cms-open.ts`, tests with the trial's files as fixtures | W1 |
| W4 | Verifier | `storage/src/smime/verify.ts`, `cms-verify.ts`, `trust-anchors.ts`, `storage/src/smime-content.ts`, `storage/src/smime/contact-candidate.ts`, tests | W1 |
| W5 | Admin API, public routes, maintenance | `api-gateway/src/routes/admin/smime.ts`, `routes/pki.ts`, `lib/smime-admin.ts`, `lib/smime-jobs.ts`, `server.ts`, `lib/https-redirect.ts`, `lib/audit.ts` (always-audit list), `lib/rbac.ts`, `docs/rbac.md`, tests | W1, W2 |
| W6 | Open and send logic | `api-gateway/src/lib/smime-open.ts`, `lib/smime-send.ts`, tests | W1, W3, W4 |
| W7 | User API and wiring | `api-gateway/src/routes/smime.ts`, `lib/smime-info.ts`, `routes/mail.ts`, `routes/foreign-mailbox.ts`, `routes/drafts.ts`, `routes/user.ts`, the attachment download handler, `storage/src/internal-headers.ts`, tests | W6 (its routes for settings, certificate and contacts can start after W1, W4) |
| W8 | Webmail | `web-client/src/api/types.ts`, `lib/smimeLine.ts`, `components/MessageBanners.tsx`, compose components and runtime, `components/settings/SecurityPanels.tsx` (S/MIME panel moved to a new `SmimePanel.tsx`), new `components/smime/*`, i18n | contract only; final check after W7 |
| W9 | BCP | new `admin-panel/src/pages/SmimePage.tsx`, new `components/MailboxSmimeSection.tsx`, the two lines that mount it in the mailbox and shared-mailbox panels, navigation, i18n | contract only; final check after W5 |
| W10 | e2e and documentation | `scripts/e2e/steps/smime.mjs`, its registration, `docs/smime.md`, `docs/certificates.md` (master key note), `CHANGELOG.md` | all |

Order: W1 → W2, W3, W4 (parallel; W8 and W9 start here too) → W5, W6 (parallel) → W7 → W10. Review
focus: W1 and W3 (key handling, oracles), W4 (verdict), W7 (authorisation of opening).

## 10. Test plan

**Unit (each package, `node --test`)**

- Key store: seal and open; wrong additional data (row moved) fails; wrong master key gives
  `wrong-key`; derived → explicit key re-seal; exactly one ACTIVE per owner under concurrent activation;
  `decryptionKey` finds superseded and revoked rows; ownerless rows are wiped by the maintenance run.
- CA: the certificate passes the runtime's parser with the extensions of 2.1; a certificate for an
  address outside the constraints is refused before signing and, forced, is rejected by `openssl
  verify`; renewal keeps the key and the subject; CRL number rises, lists exactly the revoked,
  unexpired, issued certificates.
- `.p12`: every file of the trial opens; written files open with `openssl pkcs12`; wrong password;
  file above the size limit; absurd round count refused before work is done.
- CMS open: all "decrypt" cases of the trial (RSA v1.5, OAEP SHA-1/SHA-256, ECDH, CBC, GCM, 3DES,
  streamed, several recipients, key identifier); every damaged case gives the one error; 40 bit flips
  in the key block give the one error (trial case); a message for another key gives `no-key`; the
  self-test detects a runtime without implicit rejection (simulated).
- CMS build: output opens with `openssl cms -decrypt` and verifies with `openssl cms -verify` against
  the CA; GCM/CBC and OAEP/v1.5 chosen per recipient as in 7.3; signed attributes present.
- Verifier: stage 1 suite unchanged; own certificate → trusted with the directory name; unknown
  certificate from the same CA key → untrusted; revoked before arrival → `revoked`, after → trusted;
  opaque signed mail verified and shown; the seven forgeries of the stage 1 review stay refused.
- Contacts: preference attribute picks the encryption certificate; sign-only certificate → `sign-only`;
  certificate with another address → mismatch; without address → acceptable; changed detection.
- Send plan: every row of 7.2 including "default cannot be met → none" and "explicit → 409"; reply to
  encrypted without confirmation → 409; Bcc with encryption → 409; sender copy recipients.
- Open for reader: rights (owner, full access, read only, delegate, folder grant, none); keys of the
  mailbox only; nothing written to the message row; limits and `busy`.
- Web client: `smimeLine` table of 9.4; compose preset for replies.

**e2e** (`scripts/e2e/steps/smime.mjs`, API level, `openssl` inside the app container as in the other
steps; "Eve" is somebody outside, simulated with openssl and a self-signed certificate)

| # | Row | Check |
|---|---|---|
| 1 | Generation | Create the CA as Organization Management with a verified session; `GET /pki/mail-ca.crt` verifies as CA with the name constraints; the maintenance run gives every mailbox a certificate; `openssl verify` accepts one against the CA |
| 2 | Wrong role, wrong session | Recipient admin, read-only admin and a session without second factor cannot create the CA (403); a user cannot call the admin routes |
| 3 | Wrong domain | A scoped admin gets 404 for a mailbox of another domain on issue, revoke and list, and 403 for `issue-all` without its domain |
| 4 | Trusted internal mail | A sends signed to B → B's detail: `status trusted`, `signerEmail` A; the raw message carries certificate and CA certificate; `openssl cms -verify` passes |
| 5 | Encrypted internal mail | A sends encrypted to B → B's detail shows the text, `decrypted true`, signature trusted; IMAP FETCH of the same message contains no plaintext; the database row has empty body columns; A's Sent copy opens for A; the search does not find a word of the body |
| 6 | Outside recipient without certificate | A sends `encrypt` to Eve → 409 `SMIME_RECIPIENT_CERT_MISSING` with Eve's address; nothing queued; without a choice and with "encrypt when every recipient has a certificate" on, the same mail is sent not encrypted at all (the default is not met), never encrypted for only some recipients |
| 7 | They sign to us | Eve sends a mail signed with her self-signed certificate → `valid-untrusted`, `cert.state new` |
| 8 | We accept | `inspect` shows her fingerprint; `POST /contacts` with a wrong fingerprint → 409; with the right one → stored; the same message now `cert.state accepted`, `status` unchanged |
| 9 | We encrypt to them | A sends `encrypt` to Eve → the message caught at the test SMTP sink decrypts with `openssl cms -decrypt` and Eve's key, and the signature inside verifies against our CA |
| 10 | They encrypt to us | Eve takes A's certificate out of the signed mail of row 4 or 9 (`openssl cms -verify -signer`), sends an encrypted and signed mail → A's detail shows the text; the same with RSA v1.5 + AES-CBC and with OAEP + AES-GCM |
| 11 | Reply stays encrypted | A replies to row 10 without a choice → sent encrypted; with `smime: none` → 409 `SMIME_REPLY_PLAIN` |
| 12 | Renewal | Renew A's certificate → the mail of rows 5 and 10 still opens; a new mail from B is encrypted to the new certificate; the old one is `SUPERSEDED` and not on the CRL |
| 13 | Their certificate changes | Eve signs with a new certificate → `cert.state changed`; encryption still uses the old one until accepted; an expired contact certificate → 409 missing |
| 14 | Revocation | Revoke B's certificate → on the CRL (`openssl crl`), a mail signed with it arriving afterwards reads `revoked`, an earlier one stays trusted, nobody encrypts to it, B's old encrypted mail still opens |
| 15 | Export | A exports with the current password → `openssl pkcs12` opens the file with the chosen password and decrypts the mail of row 5; wrong current password → 403; audit row exists; admin export sends the notice |
| 16 | Shared mailbox | Encrypted mail to a shared mailbox opens for a member with read access and not for a user without; a member's own keys are not tried |
| 17 | Hostile input | Encrypted part inside a multipart → not opened; altered ciphertext, altered key block, 5,000 recipient entries → the one error within the limits; decrypted HTML with a remote image → `externalImages never` |
| 18 | Backup and restore | System backup, wipe, restore with the same master key → rows 5 and 10 still open; with another master key → `keys: unreadable`, messages answer `no-key`; a mailbox backup archive contains no key material and the encrypted original |
| 19 | Logs | The collected service logs of the step contain no PEM marker and not the known plaintext |

## 11. Open questions for the user

1. **Automatic signing.** Recommended: "inside the organisation" as installation default (internal mail
   is signed and reads trusted without any step; people outside see no warning). Alternatives: off, or
   always (then every recipient outside sees "unknown issuer" until they import the CA certificate).
2. **Who may export a key.** Recommended: the user for the own mailbox (password or second factor,
   audited) and Organization Management for any mailbox. Alternative: administrators only; then every
   phone and desktop setup needs an administrator.
3. **Deleting a mailbox.** Recommended: its private keys are deleted with it; the dialog warns and
   offers the export first. Encrypted mail in that mailbox's backups then opens only with the exported
   file. Alternative: keep the keys of deleted mailboxes for a fixed time so that a restored mailbox
   opens again; that needs an "attach key to mailbox" action for admins.

Decided here without asking: one CA per installation; RSA-3072, two years, one key for both uses; a
small CRL; import by admins only; no Bcc with encryption; drafts unencrypted; subject not encrypted;
compatible algorithms for recipients whose abilities are unknown; contact certificates per user.

## 12. Not verified

- **No mail program outside was tested**, in any direction: desktop programs, phone programs and other
  webmail services. Unknown in particular: whether they accept a CA with **critical name constraints**;
  whether they offer to encrypt to our certificate before the CA is trusted; which of them announce the
  encryption certificate by the preference attribute and which send two certificates without it; which
  read AES-GCM and RSA-OAEP; which check the CRL; which import a `.p12` with AES-256 and 200,000 rounds;
  how they show a `multipart/signed` mail with an unknown issuer. A field test with the programs the
  user's contacts use is needed before release.
- Implicit rejection was observed on the local runtime (Node 26.13.1), not on the image's Node 22. The
  self-test at start decides in production.
- The APIs for certificate and CRL generation with name constraints in the installed libraries
  (`@peculiar/x509` is in the lock file as a transitive dependency) were not tried. Fallback: build the
  structures with the `@peculiar/asn1-*` schemas and sign with `node:crypto`.
- The library trial covers reading `.p12` and all CMS cases in Node; **writing** a `.p12`, the two
  signed attributes we add and the curve P-384 were not part of it.
- Not read in full: the worker's handling of a webmail job that carries `rawMessage` (shared-mailbox
  Sent copy, scheduled cancel, Bcc), the draft storage, the contract of `POST /check/malware` and what
  the security-filter logs. W7 and W6 must read them first.
- The seven forgeries of the stage 1 review were re-read against the new verifier (closed by
  construction), not re-run.
- ePrint 2026/1911 was not readable (abstract level only).

## Sources

Read **[R]**

- RFC 8551, S/MIME 4.0 message specification: https://www.rfc-editor.org/rfc/rfc8551.html
- RFC 8550, S/MIME 4.0 certificate handling: https://www.rfc-editor.org/rfc/rfc8550.html
- RFC 5652, Cryptographic Message Syntax: https://www.rfc-editor.org/rfc/rfc5652.html
- RFC 9787, Guidance on end-to-end e-mail security: https://www.rfc-editor.org/rfc/rfc9787.html
- RFC 9788, Header protection: https://www.rfc-editor.org/rfc/rfc9788.html
- CA/Browser Forum, S/MIME Baseline Requirements 1.0.17: https://github.com/cabforum/smime/blob/main/SBR.md
- BSI TR-02102-1, version 2026-01: https://www.bsi.bund.de/dok/TR-02102-en
- Poddebniak et al., "Efail", USENIX Security 2018: https://efail.de/
- Müller et al., "Johnny, you are fired!", USENIX Security 2019: https://www.usenix.org/conference/usenixsecurity19/presentation/muller
- Code of this branch: `storage/src/smime/*`, `private-key-crypto.ts`, `secret-keys.ts`, `api-gateway`
  `lib/smime-info.ts`, `lib/protocol-cert-assign.ts`, `routes/admin/certificates.ts`, `routes/mail.ts`
  (send and detail), `middleware/admin-scope.ts`, `smtp-server` `outbound/queue.ts`, `docs/rbac.md`;
  the library trial in `coremail-backups/smime-trial` (results and candidate code).

Observed **[O]**: RSA v1.5 implicit rejection, 200 wrongly padded inputs, Node 26.13.1 / OpenSSL 3.5.9.

Search summary only **[S]**

- Suter-Dörig, Scarlata, Paterson, "Why Johnny Should Not Delegate Email Encryption to Gateways", IACR
  ePrint 2026/1911: https://eprint.iacr.org/2026/1911
- Müller et al., "Re: What's Up Johnny? Covert Content Attacks on Email End-to-End Encryption":
  https://arxiv.org/abs/1904.07550

From memory **[M]**, to be confirmed by whoever builds the point

- RFC 5280 (name constraints 4.2.1.10, CRL distribution points 4.2.1.13, CRLs), RFC 5083/5084
  (authenticated-enveloped data, AES-GCM), RFC 3560 (RSA-OAEP in CMS and its capability), RFC 5753
  (elliptic curves in CMS), RFC 7292 and RFC 8018 (`.p12`, PBES2), RFC 3218 and the "Marvin" work
  (attacks on RSA v1.5 decryption), the runtime's change that made implicit rejection the rule.
- Object identifiers: encryption key preference 1.2.840.113549.1.9.16.2.11, the older vendor attribute
  1.3.6.1.4.1.311.16.4, S/MIME capabilities 1.2.840.113549.1.9.15, AES-GCM 2.16.840.1.101.3.4.1.6 and
  .46, AES-CBC .2 and .42.
- The excluded-name forms for a CA that must not issue for web servers (TLS baseline requirements 7.1.5).
- That many mail programs do not read PSS signatures, that most encrypted mail uses RSA v1.5 key
  transport, that some programs send opaque signed mail, that phone programs rarely check CRLs.
