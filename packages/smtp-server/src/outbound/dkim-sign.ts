/**
 * 12.8: the DKIM signature of signed and encrypted mail. Whoever receives one can send its
 * genuine copy on with fields added on top (a Reply-To, a request for a read receipt), and
 * S/MIME does not cover them. Here those fields are named once more than they occur, so that
 * an added one breaks the DKIM signature (RFC 6376 5.4.2). nodemailer, which signs all other
 * mail, names only fields that are present; there, a mailing list may still add its Reply-To.
 */
import { createHash, sign } from 'node:crypto';
import { domainToAsciiForm } from '../core/idn.js';

export interface DkimKey { domainName: string; keySelector: string; privateKey: string }

const NAMES = [
  'From', 'Sender', 'Reply-To', 'Subject', 'Date', 'Message-ID', 'To', 'Cc', 'MIME-Version', 'Content-Type', 'Content-Transfer-Encoding',
  'Content-Disposition', 'In-Reply-To', 'References', 'Disposition-Notification-To', 'Return-Receipt-To',
];

const collapse = (s: string): string => s.replace(/[ \t]+/g, ' ');
/** Relaxed form of one header field (RFC 6376 3.4.2). */
const relaxed = (field: string): string => {
  const at = field.indexOf(':');
  return `${field.slice(0, at).trim().toLowerCase()}:${collapse(field.slice(at + 1).replace(/\r\n/g, '')).replace(/^ | $/g, '')}`; // not trim(): 0xA0 is a byte of UTF-8 here
};

/** The message with its DKIM-Signature in front; null: not signed or encrypted mail, or an unusable key. */
export function signProtectedMail(raw: Buffer, key: DkimKey, now = new Date()): Buffer | null {
  const message = raw.toString('latin1').replace(/\r?\n/g, '\r\n');
  const end = message.indexOf('\r\n\r\n');
  if (end < 0) return null;
  const fields = message.slice(0, end).split(/\r\n(?![ \t])/);
  if (!fields.some((f) => /^content-type:\s*(multipart\/signed|application\/(x-)?pkcs7-mime)\b/i.test(f))) return null;

  let body = collapse(message.slice(end + 4)).replace(/ \r\n/g, '\r\n').replace(/ $/, '');
  let last = body.length;
  while (last >= 2 && body.startsWith('\r\n', last - 2)) last -= 2;
  body = last > 0 ? `${body.slice(0, last)}\r\n` : '';

  const names: string[] = [];
  const signed: string[] = [];
  for (const name of NAMES) {
    const present = fields.filter((f) => f.slice(0, f.indexOf(':')).trim().toLowerCase() === name.toLowerCase());
    signed.push(...present.reverse().map(relaxed)); // from the bottom up (5.4.2)
    names.push(...Array<string>(present.length + 1).fill(name));
  }
  const header = `DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=${domainToAsciiForm(key.domainName)}; s=${key.keySelector};\r\n`
    + ` t=${Math.floor(now.getTime() / 1000)}; bh=${createHash('sha256').update(body, 'latin1').digest('base64')};\r\n`
    + ` h=${names.join(':\r\n  ')};\r\n b=`;
  let value: string;
  try {
    value = sign('sha256', Buffer.from([...signed, relaxed(header)].join('\r\n'), 'latin1'), key.privateKey).toString('base64');
  } catch {
    return null; // the transport goes on without a signature, as for other mail
  }
  return Buffer.from(`${header}${value.replace(/.{72}(?=.)/g, '$&\r\n  ')}\r\n${message}`, 'latin1');
}
