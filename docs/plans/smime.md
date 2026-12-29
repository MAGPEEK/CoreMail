# S/MIME in the webmail

Status: in preparation for 12.8.0 (MINOR). Branch `feat/12.8.0-smime`.

## Where it stood in 12.7.0

- Incoming signatures are verified at delivery (now `storage/src/smime/verify.ts`) and stored in
  `Message.smimeMeta`; the webmail never shows the result. Encrypted mail gets no hint.
- `POST /api/v1/smime/certificates` stores metadata only: no certificate, no key, no page for it.
- `encrypt.ts`, `sign.ts`, `decrypt.ts`, `loader.ts` cannot run without keys and must not simply be
  switched on: a failed encryption sends the mail unencrypted, only one local recipient is handled,
  header fields are lost, the content cipher is AES-CBC.

## Stages

1. **Show it** (no keys needed): signature status and "encrypted" in the reader, correct texts,
   the unsafe server code removed.
2. **Certificates**: import a `.p12`, decrypt and sign. Needs the decision below.
3. **Send encrypted**: recipient certificates, clear stop when one is missing.
4. **Other clients**: MAPI, certificate lookup for phones.

## Open decision (user): where the private key lives

Recommended: in the browser; the server stores only a key package encrypted with a password it never
sees. Consequence: a forgotten password without a backup copy makes old encrypted mail unreadable.
Alternative: on the server (search and virus scan work, but the server can read everything).

## Contract of stage 1

The message detail of the REST API (own, shared and delegated mailboxes, and threads where they
return whole messages) carries `smime`, null for ordinary mail:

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

- `invalid`: the signature does not fit the content (`altered`) or cannot be evaluated (`unsupported`).
  A correct signature whose signer is not confirmed is `valid-untrusted`. Several reasons: the first of
  `altered`, `unsupported`, `expired`, `not-yet-valid`, `weak`, `not-for-email`, `untrusted-issuer`,
  `address-mismatch`.
- Opaque signed mail (signed-data): `signed` true, `status` null, `reason` `unsupported`.
- **Only the root of the message counts.** A signed or encrypted part further inside, or a file named
  `smime.p7s`, gives no status.
- The certificate is judged at the arrival of the message and not again later.
- Trust anchors come from one list (`storage/src/smime/trust-anchors.ts`), never from the TLS roots of the
  runtime. The list is empty until its content is decided: until then nothing is `trusted`.
- The verdict is stored with a version (`SMIME_VERDICT_VERSION`). Rows without the current version, also
  from before 12.8.0, are checked again from the stored original on the first read; when that is not
  possible, `status` and `reason` are null. The stored columns and attachment rows must then show what the
  original says, otherwise `unsupported`.
- Mail that arrives while the check is switched off is marked (`skippedAt`) and checked on the first read
  after it is on again.
- Invitations are read from the original, only between the delimiters of a multipart
  (`storage/src/mime/calendar-parts.ts`). A signature is `unsupported` when the whole message gives other
  calendar parts than its signed part. A new reader of originals needs the same comparison.

Reasons and test plan: [smime-security.md](smime-security.md), sections 7 and 8.

## Rules for the later stages

- Exactly three choices: none, signed, signed and encrypted. No encryption without a signature.
- Never fall back to sending unencrypted. A missing recipient certificate stops the send with a choice.
- Drafts, attachment uploads and scheduled sends of an encrypted mail must not leave plain text on the
  server. Such a draft is encrypted for the user alone and not signed.
- Encrypt for the sender too. Bcc: one copy for To and Cc, one separate copy for every Bcc recipient (for
  that recipient and the sender), no Bcc field inside; Bcc never changes which certificates are attached.
- Reply and forward of an encrypted mail switch encryption on. It can be switched off only after the quoted
  text and the original attachments are removed. The quote is plain text made from the whole decrypted text.
- Keep expired keys: old mail needs them.
- No remote content in decrypted mail and no image proxy for it; decrypted parts are rendered separately
  (CBC content can be altered).

Open decisions (questions 3 and 4 in [smime-security.md](smime-security.md), section 9):

- AES-GCM for sending, also to recipients whose programs may not open it? CBC is needed for reading.
- Does the subject stay readable? The server cannot search or scan encrypted content; the texts say so.

## Library trial (2026-12-29)

45 checks against openssl 4.1 in Node and a headless browser, both directions:

- `@peculiar/asn1-cms` (already in the workspace) + the browser's crypto interface + a small RSA
  PKCS #1 v1.5 step: 45 of 45, 35 KB gzip. **Chosen for stages 2 and 3.** node-forge (55 KB, loaded
  only when needed) reads `.p12` files and 3DES.
- pkijs: 44 of 45; wrong EC key without `ukm`, 16-byte GCM nonces. node-forge alone: 12 of 45.
- The RSA v1.5 key cannot stay non-extractable. asn1js limits (16 MB, 10,000 nodes) must be raised.
- Open: Argon2id needs WebAssembly, which the CSP (`script-src 'self'`) blocks; PBKDF2-SHA-256 is
  built in. To be decided with the key package, without loosening the CSP lightly.
- Not tested: desktop and phone mail programs, other browsers, X25519, P-384, `.p12` files exported
  by operating systems.
