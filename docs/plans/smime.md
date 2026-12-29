# S/MIME in the webmail

Status: in preparation for 12.8.0 (MINOR). Branch `feat/12.8.0-smime-keys`. Stage 1 is built (not
released). Concept, contract, work packages and test plan: [smime-security.md](smime-security.md).

## Decided (user, 2026-12-29)

- **Private keys live on the server.** They are generated from the admin panel: an organisation mail CA
  issues a certificate for every mailbox. The server can read encrypted mail; the product says so and
  never calls it end-to-end.
- **Encrypted mail with people outside works in the first version**, by exchanging certificates in both
  directions. A certificate from an unknown or self-made CA is accepted once by the user ("accepted by
  you", never "trusted"); no administrator is needed for that.
- Replacing a certificate never makes older mail unreadable: old keys stay for reading.

## Where it stood in 12.7.0

- Incoming signatures were verified at delivery and stored in `Message.smimeMeta`; the webmail never
  showed the result. Encrypted mail got no hint.
- `POST /api/v1/smime/certificates` stored metadata only: no certificate, no key, no page for it.
- The old server code for signing and encrypting was unsafe (silent fallback to unencrypted, one local
  recipient, lost header fields, AES-CBC only) and is removed.

## Stages (all in 12.8.0 except the last)

1. **Show it** (built): signature status and "encrypted" in the reader, strict verifier bound to what is
   shown, unsafe server code removed.
2. **Keys and certificates**: mail CA, certificates per mailbox and shared mailbox, automatic issue and
   renewal, revocation with a small CRL, import and export of `.p12`, key storage (W1, W2, W5, W9).
3. **Read**: decrypt on read in the api-gateway, signature inside, attachments, internal mail reads
   "trusted", certificates of contacts with one-time acceptance (W3, W4, W6, W7, W8).
4. **Send**: signed, signed and encrypted, defaults, stop with a choice when a certificate is missing
   (W6, W7, W8).
5. **Later**: public trust anchor list, encrypted drafts, Bcc with encryption, hidden subject, import by
   the user, certificates in the address book, lookup for phones and MAPI, automatic signing of mail
   from other protocols.

## Contract

- Message detail: `smime` as in smime-security.md 9.3 (stage 1 fields plus `decrypted`, `decryptError`,
  `cert`, `attachmentsBlocked`, reason `revoked`). Stage 1 rules stay: only the root of the message
  counts, the verdict is about what the reader shows, the certificate is judged at arrival, the verdict
  is stored with a version (`SMIME_VERDICT_VERSION`).
- A signature is `trusted` when its certificate is one this server holds for the From address and had
  not withdrawn at arrival, or (later) when it leads to a public e-mail trust anchor. Never through the
  TLS roots of the runtime.
- Models, storage functions, REST endpoints with roles and scope, pages: smime-security.md 9.1 to 9.4.

## Rules

- Exactly three choices: none, signed, signed and encrypted. No encryption without a signature. Sign
  first, then encrypt.
- A re-check of a stored verdict answers `unsupported` when the stored columns and attachment rows do not
  show what the original says. Mail that arrived while the check was off is marked (`skippedAt`) and
  checked on the first read after it is on again.
- Invitations are read only between the delimiters of a multipart (`storage/src/mime/calendar-parts.ts`).
  A signature is `unsupported` when the whole message gives other calendar parts than its signed part. A
  new reader of originals needs the same comparison.
- Never fall back to sending unencrypted. A missing recipient certificate stops the send with a choice.
- Signing and encryption happen in the api-gateway before the message is queued; the queue and the Sent
  folder hold the finished message; DKIM follows in the worker.
- Stored mail is never changed. Decryption happens on read, with the keys of the mailbox the message
  lies in. Nothing decrypted is stored, indexed, cached, logged or pushed. Other protocols deliver the
  original.
- Only the root layer is opened. No remote content in decrypted mail and no image proxy for it.
- No automatic reaction depends on decrypted content. Every failure to open looks the same.
- Encrypt for the sender too. No Bcc together with encryption in the first version.
- Reply and forward of an encrypted mail are encrypted; anything else needs the user's explicit
  confirmation, checked by the server.
- Drafts stay unencrypted on the server and the subject stays outside the encryption; the
  documentation says both.
- Mail submitted by SMTP, ActiveSync, MAPI or JMAP is not signed or encrypted by the server.
- Keys are encrypted at rest with a sub-key of their own and bound to their row. Create or delete the
  CA, import, export and delete a key need a session verified with a second factor and are always
  audited.

## Open (user)

Questions 1 to 3 in smime-security.md, section 11: default for automatic signing, who may export a key,
what happens to the keys of a deleted mailbox.

## Library trial (2026-12-29)

45 checks against openssl 4.1 in Node and a headless browser, both directions:

- `@peculiar/asn1-cms` (already in the workspace) with the runtime's crypto: 45 of 45, also in Node.
  **Chosen.** With keys on the server the browser part is no longer needed.
- pkijs: 44 of 45 (wrong EC key without `ukm`, 16-byte GCM nonces). node-forge alone: 12 of 45.
- For the server: RSA PKCS #1 v1.5 decryption only through `node:crypto` (`privateDecrypt`), which
  answers wrong padding with a pseudo-random value in place of an error (implicit rejection); the trial's
  own RSA arithmetic must not be used. A self-test at start checks the behaviour.
- The asn1js limits (16 MB, 10,000 nodes) must be raised to fit the maximum message size.
- Covered: reading `.p12` (old and modern form, RSA and EC), all encryption forms in 6.5 of the concept,
  damaged input giving one uniform error. Not covered: writing a `.p12`, generating certificates and
  CRLs, desktop and phone mail programs, X25519, P-384, `.p12` files exported by operating systems.
- Files and candidate code: `coremail-backups/smime-trial` (outside the repository).
