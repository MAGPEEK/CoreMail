/**
 * S/MIME Decryption
 *
 * Decrypts incoming S/MIME EnvelopedData messages (RFC 5652).
 * Requires the recipient's private key (PKCS#12 from MinIO).
 *
 * Called during inbound delivery when:
 *   Content-Type: application/pkcs7-mime; smime-type=enveloped-data
 */

import forge from 'node-forge';
import { createLogger } from '@coremail/core';
import { prisma } from '@coremail/storage/prisma';
import { loadP12FromMinio } from './loader.js';

const log = createLogger('smime:decrypt');

export interface SmimeDecryptResult {
  encrypted: boolean;
  decrypted: boolean;
  plaintext?: Buffer;
  error?: string;
}

/**
 * Attempt to decrypt an S/MIME encrypted message for the given recipient userId.
 * Returns the decrypted message buffer, or the original if decryption is not possible.
 */
export async function decryptIncomingSmime(
  rawMessage: Buffer,
  recipientUserId: string,
): Promise<SmimeDecryptResult> {
  const msgStr = rawMessage.toString('utf8');
  const contentType = extractHeader(msgStr, 'content-type') ?? '';

  if (
    !contentType.toLowerCase().includes('application/pkcs7-mime') ||
    !contentType.toLowerCase().includes('enveloped-data')
  ) {
    return { encrypted: false, decrypted: false };
  }

  try {
    const cert = await prisma.userCertificate.findFirst({
      where: { userId: recipientUserId, encryptDefault: true },
    });

    if (!cert) {
      log.debug({ recipientUserId }, 'No encryption cert for decryption');
      return { encrypted: true, decrypted: false, error: 'No decryption certificate available' };
    }

    const p12Password = process.env['SMIME_P12_PASSWORD'] ?? '';
    const { privateKey, certificate } = await loadP12FromMinio(cert.storagePath, p12Password);

    // Extract the base64-encoded CMS body
    const bodyStart = msgStr.indexOf('\r\n\r\n');
    const b64 = bodyStart >= 0
      ? msgStr.slice(bodyStart + 4).replace(/[\r\n]/g, '')
      : msgStr.replace(/[\r\n]/g, '');

    const envelopedDer = forge.util.decode64(b64);
    const asn1 = forge.asn1.fromDer(envelopedDer);
    // 10.10.7: forge's decrypt() takes the RECIPIENT entry (findRecipient), not the certificate —
    // passing the certificate threw "reading 'algorithm'" on every message.
    const p7 = forge.pkcs7.messageFromAsn1(asn1) as unknown as {
      findRecipient(cert: forge.pki.Certificate): unknown;
      decrypt(recipient: unknown, key: forge.pki.rsa.PrivateKey): void;
      content: forge.util.ByteStringBuffer | undefined;
    };
    const recipient = p7.findRecipient(certificate);
    if (!recipient) return { encrypted: true, decrypted: false, error: 'Message is not encrypted for this certificate' };
    p7.decrypt(recipient, privateKey);

    // p7.content is a ByteStringBuffer after decryption
    const contentBytes = p7.content instanceof Object && 'bytes' in p7.content
      ? (p7.content as forge.util.ByteStringBuffer).bytes()
      : '';
    // The decrypted entity carries only its own Content-* fields: From, Subject, Date... come from the outer header.
    const plaintext = withOuterHeader(rawMessage, Buffer.from(contentBytes, 'binary'));
    log.debug({ recipientUserId, size: plaintext.length }, 'S/MIME message decrypted');

    return { encrypted: true, decrypted: true, plaintext };
  } catch (err) {
    // Expected while no key is stored (certificate upload keeps metadata only) — not worth a warning per mail.
    log.debug({ err, recipientUserId }, 'S/MIME decryption failed — stored encrypted');
    return {
      encrypted: true,
      decrypted: false,
      error: err instanceof Error ? err.message : 'Decryption failed',
    };
  }
}

/**
 * Pure: the message stored after decryption — the outer header without its
 * Content-* fields (and without MIME-Version when the inner entity has one),
 * followed by the decrypted MIME entity.
 */
export function withOuterHeader(raw: Buffer, inner: Buffer): Buffer {
  const end = raw.indexOf('\r\n\r\n');
  if (end < 0) return inner; // 10.9.7: no header/body boundary — never treat the whole message as header
  const fields = raw.subarray(0, end).toString('binary').split(/\r\n(?![ \t])/);
  const innerHead = inner.toString('binary').split(/\r?\n\r?\n/, 1)[0] ?? '';
  const drop = /^mime-version[ \t]*:/im.test(innerHead) ? /^(content-|mime-version[ \t]*:)/i : /^content-/i;
  const kept = fields.filter((f) => f !== '' && !drop.test(f));
  return Buffer.concat([Buffer.from(kept.map((f) => `${f}\r\n`).join(''), 'binary'), inner]);
}

function extractHeader(msgStr: string, headerName: string): string | undefined {
  const lines = msgStr.split(/\r?\n/);
  const prefix = headerName.toLowerCase() + ':';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.toLowerCase().startsWith(prefix)) {
      let value = line.slice(prefix.length).trim();
      let j = i + 1;
      while (j < lines.length && (lines[j]!.startsWith(' ') || lines[j]!.startsWith('\t'))) {
        value += ' ' + lines[j]!.trim();
        j++;
      }
      return value;
    }
    if (line === '' || line === '\r') break;
  }
  return undefined;
}
