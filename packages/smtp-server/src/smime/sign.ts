/**
 * S/MIME Inline Signing
 *
 * Signs a raw email message using CMS SignedData (RFC 5652).
 * The result is a `multipart/signed` MIME message (detached signature)
 * which is compatible with common desktop and mobile mail clients.
 *
 * RFC 3851 / RFC 8551 (S/MIME 4.0)
 */

import forge from 'node-forge';
import { createLogger } from '@coremail/core';
import { prisma } from '@coremail/storage/prisma';
import { loadP12FromMinio } from './loader.js';

const log = createLogger('smime:sign');

/**
 * Sign a raw RFC 2822 message for a given sender userId.
 * Returns the signed message bytes, or the original if no signing cert is available.
 */
export async function signMessageForUser(
  rawMessage: Buffer,
  userId: string,
): Promise<Buffer> {
  try {
    const cert = await prisma.userCertificate.findFirst({
      where: { userId, signingDefault: true },
    });

    if (!cert) {
      log.debug({ userId }, 'No default signing certificate — skipping S/MIME sign');
      return rawMessage;
    }

    const p12Password = process.env['SMIME_P12_PASSWORD'] ?? '';
    const { privateKey, certificate, chain } = await loadP12FromMinio(
      cert.storagePath,
      p12Password,
    );

    return signRaw(rawMessage, privateKey, certificate, chain);
  } catch (err) {
    log.warn({ err, userId }, 'S/MIME signing failed — sending unsigned');
    return rawMessage;
  }
}

/**
 * Core signing logic — creates multipart/signed with detached CMS signature.
 */
export function signRaw(
  rawMessage: Buffer,
  privateKey: forge.pki.rsa.PrivateKey,
  certificate: forge.pki.Certificate,
  chain: forge.pki.Certificate[] = [],
): Buffer {
  // Separate headers from body
  const msgStr = rawMessage.toString('binary');
  const headerEnd = msgStr.indexOf('\r\n\r\n');
  const originalHeaders = headerEnd >= 0 ? msgStr.slice(0, headerEnd) : '';
  const body = headerEnd >= 0 ? msgStr.slice(headerEnd + 4) : msgStr;

  // 10.10.7: the signed first part is the original MIME entity — its Content-* fields
  // (type, transfer encoding, …) move from the outer header into the part (RFC 8551
  // §3.5); the outer header keeps everything else. Before, the Content-Type was dropped.
  const fields = originalHeaders ? originalHeaders.split(/\r\n(?![ \t])/) : [];
  const isContentField = (f: string) => /^content-/i.test(f);
  const contentFields = fields.filter(isContentField);
  const outerFields = fields.filter((f) => !isContentField(f));
  // Canonical CRLF line ends only — trailing whitespace is content (it was trimmed before).
  const canonBody = `${contentFields.length ? contentFields.join('\r\n') : 'Content-Type: text/plain; charset=us-ascii'}\r\n\r\n${toCrlf(body)}`;

  // forge.pki.oids has an index signature → cast to plain Record to satisfy TS4111
  const oids = forge.pki.oids as Record<string, string>;

  // Build CMS SignedData using node-forge
  const p7 = forge.pkcs7.createSignedData();
  // 'raw' = binary-safe buffer (node-forge encoding; 'binary' is not a valid Encoding type)
  p7.content = forge.util.createBuffer(canonBody, 'raw');

  p7.addCertificate(certificate);
  for (const c of chain) {
    p7.addCertificate(c);
  }

  p7.addSigner({
    key: privateKey,
    certificate,
    digestAlgorithm: oids['sha256']!,
    // Cast to any[] — forge internals handle Date→UTCTime conversion for signingTime;
    // the @types/node-forge definition is narrower than the actual runtime API.
    authenticatedAttributes: [
      { type: oids['contentType']!, value: oids['data']! },
      { type: oids['signingTime']!, value: new Date() },
      { type: oids['messageDigest']! },
    ] as unknown as { type: string; value?: string }[],
  });

  p7.sign({ detached: true });

  // DER-encode the signature
  const sigDer = forge.asn1.toDer(p7.toAsn1()).getBytes();
  const sigBase64 = forge.util.encode64(sigDer, 76);

  // Build the multipart/signed message
  const boundary = `smime-boundary-${Date.now()}`;
  const lines: string[] = [];

  if (outerFields.length) lines.push(outerFields.join('\r\n'));
  lines.push(
    `Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256; boundary="${boundary}"`,
  );
  lines.push('');
  lines.push(`--${boundary}`);
  lines.push(canonBody);
  lines.push(`--${boundary}`);
  lines.push('Content-Type: application/pkcs7-signature; name="smime.p7s"');
  lines.push('Content-Transfer-Encoding: base64');
  lines.push('Content-Disposition: attachment; filename="smime.p7s"');
  lines.push('');
  lines.push(sigBase64);
  lines.push(`--${boundary}--`);

  const signedMsg = lines.join('\r\n');
  log.debug({ boundary }, 'Message signed with S/MIME (detached)');
  return Buffer.from(signedMsg, 'binary');
}

/** Canonical CRLF line endings (RFC 8551 §3.1.1). */
function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}
