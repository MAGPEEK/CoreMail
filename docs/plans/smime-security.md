# S/MIME in the webmail: security concept and requirements

Status: review of `docs/plans/smime.md` for 12.8.0, written 2026-12-29. Concept only, no product code.
Decisions marked **(user)** are open; everything else is a requirement or a recommendation with its reason.

How to read the sources: **[R]** read in this review, **[S]** only a search summary of the abstract was
available, **[M]** from memory, not re-read. The list with links is at the end. Code findings marked
**reproduced** were run against the working copy of the branch on 2026-12-29 (inputs in section 7.2).

## 0. Result in short

1. Stage 1 as specified is **not safe to ship**: the signature verdict and the displayed message come
   from two different MIME parsers. Arbitrary unsigned text is shown under "Signed by …, trusted"
   (reproduced, two ways), and a sender with any CA certificate of their own gets "trusted, From
   matches" for a foreign From address (reproduced, two ways). Section 7.3 lists the corrections.
2. Key storage: recommended is the browser key with a passphrase-encrypted package on the server
   (variant A). It removes the stored data, backups and a reading admin from the attack surface. It does
   **not** protect against a server that delivers altered webmail code, nor against XSS. The product
   must not say "end to end".
3. The trust decision uses the wrong root list today (TLS server roots) and a home-made path check
   without name constraints, key usage and algorithm limits. "trusted" needs e-mail trust anchors and
   a real RFC 5280 validation.
4. Small first version: sign, verify, encrypt, decrypt for personal mailboxes with imported `.p12`
   files. Left out on purpose: key generation, escrow, shared mailboxes, client-side search, OCSP,
   directory lookups, key distribution to other devices (section 6).

## 1. Threat model

### 1.1 Attackers and the three designs

A = private key only in the browser, server stores a package encrypted with a passphrase it never sees.
B = private key on the server (encrypted with the server's master key, `storage/src/secret-keys.ts`),
server decrypts and signs. C = A plus a copy of the package for an organisation recovery key whose
private half is kept offline.

| Attacker | A browser key | B server key | C hybrid |
|---|---|---|---|
| Outside sender (crafted mail: forged status, exfiltration, oracles) | Depends only on the reading rules (sections 5, 7). No server-side reaction depends on a decryption. | Server decrypts on arrival: every reaction of the server (bounce, rule, auto-reply, scan verdict, timing) is a possible oracle; the published analysis of decrypting gateways found this class in every product examined [S]. | as A |
| Network between servers | Content protected | Content protected up to the server | as A |
| Another user of the server | No access | Access control only | as A |
| Stolen database or backup | Gets the package (it is a table row, so it is in every system backup, `backup-service/src/scheduler/system-backup.ts`) and can guess the passphrase offline. Encrypted mail stays closed while the passphrase holds. | Database plus environment (`MFA_ENCRYPTION_KEY` or `JWT_SECRET` + `PEPPER`) opens every key and every mail. Database alone: closed. | as A; the recovery key is not on the server |
| Admin who only reads (database, object store, logs) | Cannot read encrypted mail. A password reset and a login as the user still give no key. | Reads everything | as A, if the admin does not hold the recovery key |
| Admin or intruder who changes the delivered webmail code | **No protection.** The altered code takes the passphrase or the key at the next unlock. | No protection | No protection |
| XSS in the webmail origin | **No protection while the script runs**: it can use the unlocked key, read decrypted text and show a false unlock dialog. Non-extractable keys only prevent copying of the signing key [R WebCrypto 6.2]. | Reads decrypted mail through the API | as A |
| Shared or unattended computer | Key in memory only; gone at lock, timeout, logout, tab close. Downloads and printouts stay. | Session is enough | as A |
| Forgotten passphrase (no attacker) | Mail unreadable unless the user kept the `.p12` | No problem | Recoverable |

Consequences that no design changes: sender, recipients, date, size and (see 9, question 4) the subject
are readable for the server; signature verdicts of stage 1 are made by the server and are only as
trustworthy as the server; a mail the server never saw in plain text was never scanned.

### 1.2 Recommendation **(user decides, question 1)**

Variant A. Reasons: it is the only one where a copy of the database, an old backup or a curious admin
does not yield mail content; it matches every other client of this server (IMAP, ActiveSync, MAPI and
JMAP clients keep their keys themselves), so the server stays a store of opaque messages; variant B
turns the server into a decrypting gateway, the construction that re-opens exfiltration and oracle
attacks [S] and that needs padding-oracle-safe server code for RSA PKCS #1 v1.5, which the German
guideline no longer recommends at all [R TR-02102-1 2.3.2]. Search and virus scanning of encrypted mail
are the price. Design the package so that C can be added later (a second wrapping of the same content
key) without changing A.

### 1.3 What the product may say

- Allowed: "Encrypted with the recipient's certificate. CoreMail stores this message encrypted and has
  no key for it." / "Signed by <address>."
- Not allowed: "end to end", "only you can read it", "secure", "tamper-proof", any lock symbol on
  signed-only mail.
- Must be said where the user switches encryption on: subject, sender, recipients and date are not
  encrypted; the server cannot search, scan or filter the content; without passphrase and without the
  certificate file old mail cannot be opened; an administrator who changes the webmail could obtain the key.

## 2. Key package (variant A)

| Topic | Requirement |
|---|---|
| Content | All private keys (current and expired) as PKCS #8, their certificates and chains, creation time, format version. The browser takes its own certificates from the opened package, never from server rows: `UserCertificate` becomes a public index only. |
| Passphrase | Separate from the login password (the login password reaches the server at every login). At least 14 characters or five random words; checked in the browser only. The server never receives it, not in a "check" call either. |
| KDF | Argon2id [R TR-02102-1 B.1.2: recommended for password-based key derivation; R OWASP: preferred]. Start values 64 MiB, 3 passes, 1 lane, 16 random salt bytes, 32-byte key [M RFC 9106, second recommended set uses 64 MiB / 3 passes]. Needs WebAssembly, so CSP `script-src` gains `'wasm-unsafe-eval'` [M]; if that is not wanted: PBKDF2-HMAC-SHA-256 with at least 600 000 rounds [R OWASP], native in the browser, weaker against graphics hardware. Parameters are stored in the package so they can be raised; the browser refuses packages below the floor (a server must not be able to talk it down). |
| Encryption | AES-256-GCM, 96-bit random nonce, 128-bit tag [R TR-02102-1 3.1: tag at least 96 bits, nonce 96 bits]; user id, format version and KDF parameters as associated data. One JSON envelope, not a second `.p12`. |
| Storage on the server | One current package per user plus a version counter; upload only with the expected previous version (two devices must not overwrite each other). Read and write are audited. No older versions are kept. |
| Passphrase change | Browser opens the package, encrypts it with a new salt and key, replaces it. Text for the user: old backups still contain the package under the old passphrase; after a suspected disclosure the certificate has to be revoked at its issuer and replaced. |
| Unlock and lock | The opened keys live only in memory of a dedicated worker, never in IndexedDB, localStorage, sessionStorage, the query cache or a cookie. Lock after 15 minutes without input (not longer than the session's inactivity limit), at logout, at tab close; decrypted message data is dropped from memory at the same moment. No "stay unlocked on this device" in the first version. |
| Windows | Compose and message pop-outs ask the opening window's key worker over the existing same-origin channel (`compose/popoutChannel.ts`: check `origin` and `source`); key material never crosses a window. A window opened directly asks for the passphrase itself. |
| Several devices | Every browser loads the same package and asks for the passphrase. Other mail programs get the `.p12` from the user, not from the server. |
| Backup copy and loss | The imported `.p12` file is the backup; the import dialog says so and names the consequence. A lost passphrase is not resettable: delete the package, import the `.p12` again. Lost both: old encrypted mail stays closed. |
| Rollover | A new certificate is added to the package; older keys stay for reading. Sending uses only certificates valid now. Deleting a key needs a typed confirmation that names the number of years of mail it may close. |
| Admin password reset | Must not delete, change or unlock the package and cannot set its passphrase. It revokes sessions as today. The user is told at the next login that a reset happened. |
| Publishing the own certificate | Only with a proof of possession: the browser signs a server nonce with the matching key. A session without the unlocked key cannot publish or replace a certificate for the user. |

Signing keys are imported into the browser's crypto interface as non-extractable. Decryption keys cannot
all be: the interface has RSA-OAEP but no RSA PKCS #1 v1.5 decryption [R WebCrypto, algorithm table],
which most received mail uses. That key is therefore held by library code in the worker. This is the
honest limit of "the key cannot be copied" and belongs in the documentation.

## 3. Certificates

**Import (browser parses, server re-checks the public part).** Refuse unless: the private key belongs to
the certificate; one `rfc822Name` of the subject alternative name equals an address of the user (primary
or alias; domain case-insensitive [R RFC 8550 3]); the certificate is within its validity; key usage
allows the role (signing: digitalSignature or nonRepudiation; encryption: keyEncipherment for RSA,
keyAgreement for EC) [R RFC 8550 4.4.2; R S/MIME BR 7.1.2.3]; extended key usage contains e-mail
protection (public certificates always carry it [R S/MIME BR 7.1.2.3 f]); RSA at least 2048 bits
[R RFC 8551 4.1, R S/MIME BR 6.1.5] with a warning below 3000 [R TR-02102-1 2.3.2], EC P-256 or larger.
Warn, do not refuse: chain not known here (own or private CA), one key for signing and encryption
[R RFC 9787 8.2.1.1; nearly all issued certificates are of this kind]. The `.p12` password stays in the
browser; legacy `.p12` encryption must be readable.

**Roles.** Derived from the key usage bits, not from two user switches. One dual-use pair and separate
pairs are both supported; `signingDefault` / `encryptDefault` only choose among valid candidates.

**Trust anchors.** Today: the runtime's bundled list, which is built for TLS server authentication only
[R `mk-ca-bundle.pl` default `SERVER_AUTH`]. So roots trusted only for e-mail are missing and roots
never audited for e-mail count as trusted. Required: (1) a bundled list of roots that a public root
programme trusts for e-mail, fixed per release, with their "distrust after" dates [M]; (2) organisation
CAs added by an administrator, each limited to named domains (a certificate for an address outside
them is not trusted through that CA); (3) nothing else. A user may accept one certificate for one
address ("accepted by you"), which never shows as trusted.

**Path validation.** RFC 5280 as required by [R RFC 8550 4.2]: basic constraints, path length, key
usage keyCertSign, name constraints (public S/MIME sub-CAs are restricted to addresses this way
[R S/MIME BR 3.2.2]; ignoring them accepts a restricted CA for every address), unknown critical
extensions, extended key usage along the chain, validity of every certificate at the checked time,
SHA-256 or better and the key sizes above for every certificate below the anchor.

**Revocation.** [R RFC 8550 4.1] demands a CRL check; [R S/MIME BR 7.1.2.3 b, 4.9.7] makes an HTTP CRL
mandatory for public certificates (reissued at least every 7 days) and OCSP optional. Requirement: CRLs
only, fetched by the server, cached until `nextUpdate`, never by a browser and never OCSP. That leaks
nothing about a single message or reader: the issuer sees one server fetching one list. Fetch rules:
only for certificates that already chain to an anchor, `http`/`https` only, no private or loopback
targets, size and time limit. No fresh list: a recipient certificate is not used without the user's
explicit choice; a signature keeps its verdict and records "revocation not checked". Needed from stage
3 on; stage 1 may ship without, see 7.1.

**Recipient certificates** come from three places only: published certificates of users of the same
server (same visibility rule as the address list), certificates from signed mail this user received
with status trusted, and a `.cer` the user imports for a contact. No LDAP, DNS or key-server lookups.

**Swapped certificates.** Per user and address the fingerprint used last is remembered. A different
certificate is used silently only if it is trusted and the old one is expired or within 30 days of
expiry; otherwise the send dialog names the change and asks. The memory is server data in the first
version, so it detects a swap by a third party, not by the server itself; putting it into the key
package is a later step.

## 4. Sending

| Topic | Requirement |
|---|---|
| Where the message is built | Completely in the browser: MIME, signature, encryption. A new submit path takes the finished message plus the envelope. The server checks the From identity as today, size and recipient limits, and that a send declared "encrypted" has an enveloped or authenticated-enveloped CMS object as its root; it changes nothing but trace fields. The structured path (`routes/mail.ts` `/send`, server builds MIME) stays for ordinary mail only. |
| Choices | Exactly three: none, signed, signed and encrypted [R RFC 9787 5.3]. No encrypt-only. The signature is inside the encryption [R RFC 9787 5.2]. |
| Algorithms | Signature RSA PKCS #1 v1.5 or PSS with SHA-256, or ECDSA P-256. Content: AES-256-GCM in authenticated-enveloped data [R RFC 8551 2.7: must be supported; 6: move to GCM]. Key transport RSA-OAEP where the recipient is known to read it, else RSA PKCS #1 v1.5. Whether AES-CBC may be sent to recipients whose abilities are unknown is question 3. |
| Never downgrade | A missing, expired, revoked or unusable recipient certificate stops the send with the choice: remove the recipient, or go back. "Send unencrypted" is offered only when the message quotes no decrypted content and needs a second confirmation. Any error in the browser's crypto code stops the send. |
| Bcc | One copy for To/Cc (recipient entries for them and the sender), one separate copy per Bcc recipient (that recipient and the sender), no Bcc field inside, Bcc never changes which certificates are attached [R RFC 9787 9.4.1]. |
| Sender copy | Always also encrypted for the sender's own current certificate; the Sent folder stores exactly the octets sent. No own encryption certificate: no encrypted send. |
| Drafts | From the moment encryption is on, or the draft contains quoted decrypted content, autosave stores one object encrypted for the user only, **not** signed [R RFC 9787 9.5]. Earlier plain versions of that draft are removed without the 30-day recovery. Attachments are inside or stored as separately encrypted blobs whose keys are inside. The server sees neither text nor file names. |
| Scheduled send, undo | The queue holds the finished encrypted message; nothing is decrypted or re-signed at send time. Undo returns the stored encrypted draft. |
| Reply and forward | Replying to or forwarding an encrypted message switches encryption on; it can be switched off only after the quoted text and original attachments are removed [R RFC 9787 5.4]. The quote of an encrypted or signed message is built as plain text from the whole decrypted text part, so hidden content becomes visible to the writer before it is sent or signed (covert-content oracles [S]). Recipients of a reply come from protected fields when the original has them [R RFC 9788 6.2]. No external resource is fetched to build a reply [R RFC 9787 9.9]. |
| Header protection | Signed mail carries the protected header fields inside the signed part (`hp="clear"`), which older readers ignore [R RFC 9788 1.2, 5.2.1]. For encrypted mail see question 4. |
| Server processing | Disclaimers and other body changes never touch signed or encrypted mail (already so for inbound, `storage/src/transport-rules.ts`; outbound needs a test). DKIM signs after S/MIME, as today. Rules with body conditions do not match encrypted mail; forwards pass it on unchanged and the target may be unable to read it; the texts say so. |
| Automatic answers | Out-of-office, read receipts and rule replies never depend on, or contain, decrypted content. A read receipt for an encrypted message is sent only by an explicit click. |
| Retention | Works on encrypted mail as on any mail. Keys must outlive the mail they open: warn before deleting a key. |
| Shared mailboxes, delegates | Not in the first version. A shared address has no certificate; mail encrypted for a person is unreadable for delegates, and nobody signs as another person. The reader says why. |
| Other clients | The server hands the stored octets to IMAP, POP3, JMAP, ActiveSync and MAPI unchanged and never a decrypted variant. Certificate lookup for such clients (stage 4) answers public certificates only. |

## 5. Reading

1. **One parse.** The verdict and the display use the same MIME tree. A cryptographic layer counts only
   at the root of the message [R RFC 9787 4.5, 6.2; R Johnny 6.3: all-or-nothing]. Anything else is an
   ordinary part: no status, no automatic decryption, never quoted.
2. **Order.** Encrypted root: check the tag (GCM) or decrypt (CBC), then parse the inner entity; a
   signed entity inside is verified next; only then anything is rendered. No plain text leaves the
   crypto code before the tag check passed [R RFC 8551 6].
3. **What is shown.** Encrypted and correctly signed inside: both. Encrypted without a signature:
   "Encrypted. The sender is not verified." Unauthenticated content (CBC without a valid signature
   inside) is shown as plain text first, formatted view on request, links only with the full address
   shown [R EFAIL: CBC gadgets; signatures do not prevent display].
4. **Isolation.** Decrypted HTML is rendered in a sandboxed frame without script and without the
   webmail's origin, one frame per decrypted message, never mixed with undecrypted parts in one
   document [R RFC 8551 6: different origins, complete HTML document; R EFAIL direct exfiltration]. The
   status line stays outside any message markup [R Johnny 6.5]. Today mail HTML is inserted into the
   application document after sanitising (`components/MailBody.tsx`) and CSP has `frame-src 'none'`;
   both need a change for this.
5. **No remote content at all** for decrypted mail: no "show images", no image proxy
   (`/mail/image-proxy` would hand addresses derived from plain text to the server and to a third
   party), no remote fonts or styles [R RFC 9787 9.9]. Inline images only from parts of the same
   decrypted message, raster formats only.
6. **Nested and forwarded messages** open as their own message with their own status; statuses are
   never merged [R RFC 9787 6.3].
7. **From.** The signer address is compared with the address the reader displays, taken from the same
   parse; exactly one From mailbox is required. With header protection the protected From is the one
   compared and shown [R RFC 9788 4].
8. **Search and lists.** The server indexes nothing of encrypted content; the list shows the readable
   subject. No client-side index in the first version.
9. **Notifications.** Push and desktop notifications carry sender and subject as today
   (`api-gateway/src/lib/push.ts`), never decrypted text.
10. **Caches.** Decrypted text and attachments exist in memory only. The service worker keeps no
    responses (`public/sw.js` has no fetch handler; a hygiene test must keep it so), the query cache is
    not persisted (also a test), object addresses of decrypted attachments are released after use.
11. **Attachments.** Never scanned by the server. The download dialog says so and applies the server's
    blocked-file-type list in the browser. No inline display of documents, SVG or HTML attachments. No
    upload of decrypted files to the server for scanning in the first version.
12. **Oracles.** Opening a message triggers no network request and no message that depends on whether
    decryption worked; every decryption failure looks the same to the outside.

## 6. Needed, later, not needed

| Item | Class | Reason |
|---|---|---|
| Corrections of 7.3 | MUST (stage 1) | Otherwise the status line can be forged |
| E-mail trust anchors, RFC 5280 validation with name constraints, algorithm floor | MUST (stage 1) | Meaning of "trusted" |
| Passphrase package, Argon2id, lock rules, `.p12` import | MUST (stage 2) | Variant A |
| Verification and decryption in the browser with the reading rules of section 5 | MUST (stage 2) | EFAIL class |
| Sandboxed rendering, no remote content, no proxy for decrypted mail | MUST (stage 2) | Exfiltration |
| Signing with protected headers (`hp="clear"`) | MUST (stage 2) | Binds From and Subject for capable readers at no cost |
| Finished-message submit path, server check "declared encrypted is encrypted" | MUST (stage 3) | No silent downgrade |
| Encrypted drafts, forced encryption on reply/forward, plain-text quote | MUST (stage 3) | Plain text on the server, oracles |
| Bcc copies, sender copy | MUST (stage 3) | Leak of Bcc, unreadable Sent folder |
| CRL check on the server | MUST (stage 3), stage 1 may precede it | Encrypting for a revoked key |
| Remembered recipient fingerprints | MUST (stage 3) | Swapped certificate |
| Proof of possession when publishing | MUST (stage 3) | Foreign certificate published under a user's name |
| e2e step `smime` | MUST (each stage) | Asked for by the user |
| Reading messages with protected or hidden headers from others (RFC 9788 reader) | LATER | Few senders yet; stage texts already say "content only" |
| ECDH recipients, EdDSA | LATER | Refuse with a clear text until then |
| Opaque signed messages shown from the verified content | LATER, text now (7.3 no. 9) | |
| Organisation recovery key (variant C) | LATER, question 2 | |
| Fingerprint memory inside the key package | LATER | Protects against the server itself |
| Re-evaluation job after a root is distrusted | LATER | Verdicts carry time and version |
| Shared mailboxes, sign as another person | LATER | Needs a shared key concept |
| Certificate lookup for phones and desktop clients (stage 4) | LATER | Public data only |
| Compressed-data, triple wrapping, signed receipts, several signers | NOT NEEDED | Unused in practice; several signers are refused [R Johnny 6.1] |
| Key generation and certificate requests in the webmail, automated issuance (RFC 8823 [M]) | NOT NEEDED | Users bring a `.p12`; a large feature of its own |
| OCSP | NOT NEEDED | Optional for issuers, leaks the serial per query |
| LDAP, DNS or key-server lookups for recipient certificates | NOT NEEDED | Small installations; privacy |
| Client-side full-text index of decrypted mail | NOT NEEDED | Plain text at rest on the device |
| "Stay unlocked on this device" | NOT NEEDED | Shared computers |
| Server-side signing, encryption or decryption (settings `autoSign`, `autoEncrypt`, `decryptIncoming`) | NOT NEEDED, remove | Variant B by the back door; the columns stay unused until the next major version |
| Sending keys to other devices through the server | NOT NEEDED | The user has the `.p12` |
| Scanning decrypted attachments by upload | NOT NEEDED | Gives the server the plain text |
| Post-quantum algorithms | NOT NEEDED now | No issued certificates in use; note: classic key transport is recommended only until the end of 2031 [R TR-02102-1 2.1] |

## 7. Stages

### 7.1 Which stages may ship alone

- **Stage 1 (show status)**: yes, after 7.3. Without a CRL check the positive state means "issued by a
  recognised authority and valid on arrival"; the help text must say that revocation is not checked.
  This departs from [R RFC 8550 4.1] and must be closed with stage 3 at the latest.
- **Stage 2 (import, read, sign)**: yes. Reading and signing give no false promise as long as the rules
  of sections 2 and 5 hold. Do not split reading from the sandbox and no-remote-content rules.
- **Stage 3 (send encrypted)**: only complete. Sending encrypted without encrypted drafts, the reply
  rule and the Bcc and sender copies would leave plain text on the server or leak it, while the user
  sees a lock.
- **Stage 4**: independent.

### 7.2 Findings in the stage 1 code (working copy of 2026-12-29)

Reproduced with a test root as trust anchor; "shown" is what the display parser (`parseRawMessage`)
yields for the same octets, which is what the message detail returns as sender and text.

| No. | Input | Verdict | Shown |
|---|---|---|---|
| A | `From: "<attacker@evil.example>" <ceo@victim.example>`, signed with the attacker's own certificate | trusted, From matches | sender `ceo@victim.example` |
| C | `From: ceo@victim.example, <attacker@evil.example>`, same certificate | trusted, From matches | first sender `ceo@victim.example` |
| D | A genuine signed mail of the victim with a third body part added to `multipart/signed` | trusted | signed text followed by the added unsigned text |
| E | Same, with `xboundary="A1"; boundary="B1"` in the content type; the signed pair delimited by `A1`, other content by `B1` | trusted | only the unsigned text |
| F | Certificate without e-mail address but with a URI name `email:ceo@victim.example` | trusted, signer `ceo@victim.example` | |
| G | Certificate with common name `x emailAddress=ceo@victim.example` | trusted, signer `ceo@victim.example` | |

A and C need only any certificate the attacker can obtain for an own address. D and E need one signed
mail of the victim, no certificate. F and G need an issuer that signs such names, which public rules
forbid [R S/MIME BR 7.1.4.2] but an organisation CA may do.

Causes: `verify.ts` takes the From address and the boundary with its own regular expressions
(`bareAddress`, the `boundary` pattern also matches inside `xboundary`), accepts more than two parts,
and `cms-verify.ts` `certEmail` searches the printed name strings. The display uses the mail parser in
`storage/src/mime/index.ts`. These are the attack classes "MIME" and "ID" of [R Johnny 4.3, 4.4].

Further findings by reading (not run):

- Trust: TLS root list; no name constraints, path length, keyCertSign or critical-extension check; the
  leaf's key usage bits are not read (`x.keyUsage` is the extended key usage list); a missing extended
  key usage counts as e-mail protection; SHA-1 and RSA below 2048 bits can reach "trusted".
- CMS: only the first signer is looked at, several signers are not refused; signed attributes are
  accepted without the content-type attribute and their absence is accepted, although
  [R RFC 5652 5.3] requires both attributes when the field is present; the digest named by the
  signature algorithm and the digest field may differ.
- `api-gateway/src/lib/smime-info.ts`: `signed` becomes true for any mail that merely has an attachment
  of type `pkcs7-signature` or named `smime.p7s`; verdicts stored before 12.8.0 are shown as trusted
  although they were made by the verifier with the faults above.
- `smtp-server/src/handlers/message.ts`: the verdict is made on the received octets, the stored message
  may have been changed by a transport rule afterwards. Today no rule changes a signed body; nothing
  tests that.
- `routes/smime.ts` `POST /certificates`: stores a fingerprint the client claims, globally unique. One
  user can block another user's later import by registering the fingerprint first.
- Web half (`web-client/src/lib/smimeLine.ts`, `uxMailTexts.ts`): the line for an unconfirmed
  certificate prints the certificate's name ("Signed by {signer}, certificate not confirmed"). A
  self-made certificate carries any name and any address, so this line is a free forgery aid. The
  trusted line prefers the name over the address. "Invalid signature. The content may have been
  altered." is shown with a warning colour also for an expired certificate and for a method the server
  does not support.

### 7.3 Corrections needed now

1. **Bind verdict and display** (`smtp-server/src/smime/verify.ts`, `storage/src/mime/index.ts`):
   `multipart/signed` needs exactly two body parts and nothing else; the boundary comes from one
   parameter parser, a second or continued `boundary` parameter makes the message unverifiable; after a
   correct signature the first part alone is parsed with the display parser, and text, HTML and
   attachment hashes must equal those of the whole message without the signature part. Any difference:
   status `invalid`, reason `unsupported`.
2. **From** (`verify.ts`): compare with `ParsedMessage.fromAddr` (the value the API returns); more than
   one From field or mailbox is a mismatch; use the existing address normalisation for IDN domains.
3. **Signer address** (`cms-verify.ts` `certEmail`): read every `rfc822Name` from the encoded
   extension, match any of them; no search in printed strings; no fallback to the subject for "trusted".
4. **Trust** (`cms-verify.ts` `evaluateTrust`, `trustRoots`): e-mail trust anchors (section 3); until a
   full RFC 5280 validation is in place, fail closed: a chain certificate with name constraints or an
   unknown critical extension, a leaf whose key usage lacks digitalSignature and nonRepudiation, a
   missing e-mail-protection purpose, SHA-1, RSA below 2048 bits or a path-length violation are all
   "not confirmed". If e-mail anchors cannot be delivered in 12.8.0, the server must not answer
   `trusted` at all.
5. **CMS strictness** (`cms-verify.ts` `verifyCmsSignedData`): exactly one signer; signed attributes
   required, with content type `data` and the message digest; digest named twice must agree.
6. **Contract** (`docs/plans/smime.md`, `api-gateway/src/lib/smime-info.ts`,
   `web-client/src/api/types.ts`): add `reason` and `checkedAt`, fill `signerName` only for `trusted`:

   ```ts
   interface SmimeInfo {
     encrypted: boolean;   // the root of the message is enveloped or authenticated-enveloped data
     signed: boolean;      // the root is an S/MIME multipart/signed or signed-data
     status: 'trusted' | 'valid-untrusted' | 'invalid' | null;  // null: not signed, or not checked
     reason: 'untrusted-issuer' | 'expired' | 'not-yet-valid' | 'not-for-email' | 'weak'
           | 'address-mismatch' | 'altered' | 'unsupported' | null;  // null with 'trusted'
     signerEmail: string | null;  // only when the signature itself is correct
     signerName: string | null;   // only with 'trusted'
     fromMatches: boolean | null;
     checkedAt: string | null;    // arrival time the verdict refers to
   }
   ```

   `invalid` means only: the signature does not fit the content (`altered`) or cannot be evaluated
   (`unsupported`). Everything with a correct signature and an unconfirmed identity is
   `valid-untrusted` with its reason. When several apply, the first of this order is answered:
   `altered`, `unsupported` (status `invalid`); `expired`, `not-yet-valid`, `weak`, `not-for-email`,
   `untrusted-issuer`, `address-mismatch` (status `valid-untrusted`). So `address-mismatch` appears
   only for a certificate of a recognised issuer, and a self-made certificate always reads "not confirmed".
7. **Expiry** (`verify.ts`, `smime-info.ts`): the certificate is judged at the time the server received
   the message, never at the signer's claimed signing time and never again later. Expired or not yet
   valid at arrival with a correct signature: `valid-untrusted`, reason `expired` / `not-yet-valid`,
   not `invalid`. A certificate that expires after arrival changes nothing: the server saw the
   signature while the certificate was valid; `checkedAt` records when, and the line stays "Signed by
   {address}". The details may add "The certificate has expired since. It was valid when the message
   arrived." (RFC 9787 A.7 leaves this open [R]; this is the decision for CoreMail.) A later revocation
   is not followed up in stage 1.
8. **Stored verdicts** (`message.ts`, `smime-info.ts`): store a verifier version with the verdict. A
   row without the current version is verified again from the stored original on first read, with the
   message's arrival time, or answered as not checked. Old `trusted` rows are never answered as trusted
   unchecked. `signed` is true only for a signed root, not for a stray `smime.p7s` attachment.
9. **Opaque signed mail** (`smime-info.ts`, texts): the verified content is not what the reader
   displays (checked: the display parser yields no text and one attachment `smime.p7m`). Until the
   verified content is displayed, answer
   status `null` and the text "Signed message in a format the webmail cannot display yet."
10. **Texts and line** (`web-client/src/lib/smimeLine.ts`, `web-client/src/i18n/uxMailTexts.ts`,
    `components/MessageBanners.tsx`): one positive state, no alarm state. A failed signature must not
    look more dangerous than no signature [R RFC 9787 6.4], and an attacker simply omits it.

    | Case | Tone | English | German |
    |---|---|---|---|
    | trusted | success | Signed by {address} | Signiert von {address} |
    | untrusted-issuer | neutral | Signature not confirmed: the certificate for {address} is not from a certification authority known here. | Signatur nicht bestätigt: Das Zertifikat für {address} stammt von keiner hier bekannten Zertifizierungsstelle. |
    | expired / not-yet-valid | neutral | Signature not confirmed: the signer's certificate was not valid when the message arrived. | Signatur nicht bestätigt: Das Zertifikat des Unterzeichners war beim Eingang der Nachricht nicht gültig. |
    | weak / not-for-email | neutral | Signature not confirmed: the certificate or its method is not accepted for e-mail. | Signatur nicht bestätigt: Das Zertifikat oder sein Verfahren wird für E-Mail nicht anerkannt. |
    | address-mismatch | neutral | Signed by {address}. That is not the sender shown. | Signiert von {address}. Das ist nicht der angezeigte Absender. |
    | altered | neutral | The signature does not fit the content. Treat this message as unsigned. | Die Signatur passt nicht zum Inhalt. Behandeln Sie die Nachricht wie eine unsignierte. |
    | unsupported, null | neutral | The signature was not checked. | Die Signatur wurde nicht geprüft. |

    `{address}` is always the certificate's address; a name is never printed outside `trusted`, and in
    `trusted` only after the address. Details (title or second line) of the trusted state: "Covers text
    and attachments. Subject, date and recipients are not signed." `clean()` also removes format
    characters (`\p{Cf}`) and collapses white space. Whenever the line is shown, the header shows the
    full sender address (it does today in both views).
11. **Regression test** (`smtp-server/src/smime/delivery.test.ts`): no transport-rule action changes the
    body of a signed or encrypted message; otherwise verify the stored octets.
12. **Certificate route** (`api-gateway/src/routes/smime.ts`): remove `POST /certificates` and the
    default flags until stage 2 parses real certificates, or make the fingerprint unique per user.
13. **Plan** (`docs/plans/smime.md`): contract as in 6; add the root-only rule, the three choices,
    unsigned drafts for the user alone, the reply rule, "no image proxy for decrypted mail"; mark "AES-GCM
    for sending" and "the subject stays readable" as open decisions (questions 3 and 4); replace "Bcc
    recipients get separate copies" by the rule of section 4.

## 8. Test plan

**Requirements for the crypto library** (the trial of libraries runs separately): CMS signed,
enveloped and authenticated-enveloped data with AES-GCM; RSA-OAEP and RSA PKCS #1 v1.5 key transport
with blinding and one indistinguishable failure result; all hashing and symmetric work through the
browser's crypto interface; exact access to the signed octets, tolerant BER input, DER output; no plain
text returned before the tag check; `.p12` reading including legacy encryption; RFC 5280 path
validation with caller-supplied anchors, time and name constraints, and CRL parsing; no `eval`, no
network access of its own, runs in a worker and in Node (for the tests below); handles a 50 MB message
without blocking the page; one copy of shared ASN.1 packages in the workspace (see the 10.6.1 override
and `acme-csr-coexist.test.ts`).

**Unit**

- Verifier: the six inputs of 7.2; two From fields; signed attributes missing, without content type,
  two signers, no signer, embedded content next to a detached part [R Johnny C1 to C3]; SHA-1; RSA
  1024; key usage without digitalSignature; TLS-only purpose; chain with name constraints outside and
  inside the address; expired at arrival, expired after arrival, not yet valid; line-end variants.
- Contract mapping: every reason; rows of older verifier versions; stray `smime.p7s`; OpenPGP signature.
- Line and texts: name never printed outside trusted; control, bidi and format characters; long values.
- Key package: round trip; wrong passphrase; changed associated data; parameters below the floor
  refused; version conflict on upload.
- Hygiene: service worker has no fetch handler; no persistence of the query cache; no key or plain text
  written to browser storage (static search for the storage interfaces in the crypto and reader modules).

**Interoperability with openssl** (both directions, RSA 2048 and 3072, P-256 for signatures): detached
and opaque signatures made by `openssl cms -sign` verify here; messages signed here verify with
`openssl cms -verify`; enveloped AES-256-CBC and authenticated-enveloped AES-256-GCM made by
`openssl cms -encrypt` (with and without `-keyopt rsa_padding_mode:oaep`) open here; messages
encrypted here open with `openssl cms -decrypt`; a `.p12` made with legacy and with current openssl
defaults imports.

**Attack tests**

- Exfiltration [R EFAIL]: encrypted part between two HTML parts with an open image tag; CBC cipher text
  with flipped blocks, with and without a signature inside; GCM with a changed tag (nothing is rendered).
  Expected: no network request of any kind while opening, checked with a request recorder.
- Covert content [S]: a mail with further cipher texts as hidden parts; reply and forward. Expected:
  parts below the root are not decrypted; the quote is plain text and contains nothing the writer cannot see.
- Downgrade: recipient without certificate; crypto worker throws; declared-encrypted submit with a
  plain body (server answers 400).
- Draft leak: write an encrypted draft with an attachment, read the draft row, the object store and
  the recoverable items as administrator: no text, no file name.
- Oracle: open 100 malformed cipher texts; no outgoing request, no receipt, identical error state.
- Forged line: mail HTML that imitates the status line and tries to cover it (fixed position, large
  z-index); the real line stays visible and outside the mail frame.
- Passphrase: the passphrase and the opened key never appear in a request body, URL or log (recorder).

**End to end** (`scripts/e2e/steps/smime.mjs`, harness style of `tls.mjs`: openssl inside the app
container, API level; the browser part is exercised through the webmail's crypto module, which
therefore has to run in Node without a DOM, like `soft-authenticator.mjs` for passkeys). The step
creates a test CA, registers it as organisation CA for the e2e domain, and issues certificates for
users A and B.

| No. | Step | Expected |
|---|---|---|
| 1 | Port 25: mail to A, detached signature by B's certificate, From B | Detail of A: `signed`, `status trusted`, `signerEmail` B, `reason null`; IMAP returns the octets as sent after the Return-Path field |
| 2 | Same with one changed body byte | `invalid`, `altered` |
| 3 | Signed with a self-made certificate carrying B's address and a foreign name | `valid-untrusted`, `untrusted-issuer`, `signerName null` |
| 4 | Signed with an expired certificate of the test CA | `valid-untrusted`, `expired` |
| 5 | From `"<b@…>" <a@…>` signed by B; and two From mailboxes | `valid-untrusted`, `address-mismatch` |
| 6 | Third body part; second boundary parameter | not trusted, reason `unsupported` |
| 7 | CA certificate limited to another domain | `valid-untrusted`, `untrusted-issuer` |
| 8 | Ordinary mail with an attachment named `smime.p7s` | `smime` is null |
| 9 | Mail encrypted for A with openssl | `encrypted true`, empty text, a search for a word of the content finds nothing, the push payload has sender and subject only |
| 10 | Same messages read through a shared mailbox and a delegation | Same `smime` field |
| 11 | `PUT /smime/settings` with `autoSign: true` | 409 |
| 12 (stage 2) | A imports the `.p12`, stores the package, a second session loads and opens it; wrong passphrase | Works; fails without a server-side difference; the database row contains no key (administrator read) |
| 13 (stage 2) | A opens message 9 with the module; A sends a signed mail to an outside sink | Plain text equals the original; `openssl cms -verify` accepts it; DKIM signature of the sent message verifies |
| 14 (stage 3) | A sends encrypted to B with Bcc to a third user | B's copy opens with B's key and has no entry for the third user; Sent copy of A opens with A's key; queue job, Sent folder and draft rows hold cipher text only |
| 15 (stage 3) | A sends encrypted to a user without certificate | Refused, nothing queued |
| 16 (stage 3) | A replies to message 14 and switches encryption off | Refused while the quote is present |
| 17 (stage 3) | Administrator resets A's password, logs in as A | Package unchanged and still not openable with the new login password |
| 18 (stage 3) | B's published certificate is replaced by another valid one | Send dialog result "certificate changed", nothing sent without confirmation |

## 9. Open questions for the user

1. **Where does the private key live?** Recommendation: in the browser with a passphrase-encrypted
   package on the server (variant A), without the words "end to end".
2. **Recovery beyond the user's own `.p12`?** Recommendation: none in the first version, said plainly
   at import. If business mail must stay readable for a retention period regardless of the user, plan
   the organisation recovery key (variant C) as its own stage before encryption is offered widely.
3. **May encrypted mail be sent with AES-CBC when a recipient's abilities are unknown?** GCM-only is
   what the standard prefers [R RFC 8551 2.7.1.2] but some recipients' programs may not open it [M];
   CBC is what the known attacks alter. Recommendation: GCM for users of this server and for recipients
   whose signed mail announces it; AES-256-CBC with the signature inside for the rest, with an
   administrator switch "GCM only".
4. **Subject of encrypted mail: readable or hidden?** Hidden follows the current standard
   [R RFC 9788 3.3] but the server can then neither list, search, thread nor notify by subject, and
   older programs show "[...]". Recommendation: readable in the first version with the hint next to the
   subject field; protected copies of the header fields inside the message either way.
5. **Who may add trust?** Recommendation: public e-mail roots bundled; organisation CAs only by an
   administrator and only for named domains; a user may accept a single certificate for one contact,
   shown as "accepted by you", never as trusted.

## Sources

Read in this review **[R]**

- RFC 8551, S/MIME 4.0 message specification (sections 2, 3, 4, 6, appendix B): https://www.rfc-editor.org/rfc/rfc8551.html
- RFC 8550, S/MIME 4.0 certificate handling (sections 3, 4): https://www.rfc-editor.org/rfc/rfc8550.html
- RFC 5652, Cryptographic Message Syntax (sections 5.1, 5.3, 5.4, 5.6): https://www.rfc-editor.org/rfc/rfc5652.html
- RFC 9788, Header protection for cryptographically protected e-mail, August 2025 (sections 1 to 10): https://www.rfc-editor.org/rfc/rfc9788.html
- RFC 9787, Guidance on end-to-end e-mail security, August 2025, informational (sections 2 to 9, appendix A): https://www.rfc-editor.org/rfc/rfc9787.html
- CA/Browser Forum, S/MIME Baseline Requirements 1.0.17 of 2026-11-20 (1.2, 3.2.2, 4.9, 6.1, 6.3.2, 7.1): https://github.com/cabforum/smime/blob/main/SBR.md
- BSI TR-02102-1, version 2026-01 (2.3.2, 3.1, 5.3, B.1.2): https://www.bsi.bund.de/dok/TR-02102-en
- Poddebniak et al., "Efail", USENIX Security 2018, project page: https://efail.de/
- Müller et al., "'Johnny, you are fired!' Spoofing OpenPGP and S/MIME Signatures in Emails", USENIX Security 2019 (sections 4, 6): https://www.usenix.org/conference/usenixsecurity19/presentation/muller
- W3C Web Cryptography API, editor's draft (security considerations, algorithm overview): https://w3c.github.io/webcrypto/
- Default trust purpose of the runtime's root list: https://github.com/nodejs/node/blob/main/tools/mk-ca-bundle.pl
- OWASP Password Storage Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html

Search summary only **[S]** (full text not reachable or not read)

- Suter-Dörig, Scarlata, Paterson, "Why Johnny Should Not Delegate Email Encryption to Gateways", IACR ePrint 2026/1911, ACM CCS 2026 (page and PDF answered 403): https://eprint.iacr.org/2026/1911
- Müller et al., "Re: What's Up Johnny? Covert Content Attacks on Email End-to-End Encryption", ACNS 2019: https://arxiv.org/abs/1904.07550
- BSI TR-03108, secure e-mail transport: concerns transport between servers and to clients, not message encryption; not used here: https://www.bsi.bund.de/dok/TR-03108-en

From memory **[M]**, to be confirmed by whoever implements the point

- RFC 5083 and RFC 5084 (authenticated-enveloped data, AES-GCM in CMS), RFC 5280 (path validation, CRLs),
  RFC 8398 and RFC 9598 (internationalised addresses in certificates), RFC 8823 (automated issuance),
  RFC 9106 (Argon2 parameter sets), RFC 3218 (attack on RSA PKCS #1 v1.5 in CMS). RFC 7817 concerns server
  names in TLS for mail and has no rule for S/MIME addresses.
- That a public root programme publishes its e-mail trust list with distrust dates in a form that can be bundled.
- That some widely used mail programs cannot open authenticated-enveloped (GCM) messages.
- CSP details: `'wasm-unsafe-eval'` for WebAssembly, behaviour of `frame-src` for sandboxed inline frames.
