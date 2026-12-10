// The dependency-free QR decoder the e2e mfa step uses to read the TOTP setup QR code
// (10.8.2): round trip against the QR encoder the auth-service uses.
// Run: node --test scripts/e2e/qr-decode.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { decodeQrDataUrl } from './qr-decode.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const QRCode = createRequire(join(root, 'packages', 'auth-service', 'package.json'))('qrcode');

test('decodes otpauth:// URIs of different lengths, as the auth-service renders them', async () => {
  const secrets = ['JBSWY3DPEHPK3PXP', 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'];
  for (const secret of secrets) {
    for (const label of ['a@example.test', 'a.very.long.mailbox.name+tag@mail.subdomain.example.test']) {
      const uri = `otpauth://totp/CoreMail:${encodeURIComponent(label)}?issuer=CoreMail&secret=${secret}&algorithm=SHA1&digits=6&period=30`;
      const dataUrl = await QRCode.toDataURL(uri);
      assert.equal(decodeQrDataUrl(dataUrl), uri, `${secret} / ${label}`);
    }
  }
});

test('error correction levels, scales and byte / alphanumeric / numeric segments', async () => {
  for (const errorCorrectionLevel of ['L', 'M', 'Q', 'H']) {
    for (const text of ['HELLO WORLD 123', '0123456789012345', 'mixed Text with ümlauts and 12345']) {
      const dataUrl = await QRCode.toDataURL(text, { errorCorrectionLevel, scale: 3, margin: 2 });
      assert.equal(decodeQrDataUrl(dataUrl), text, `${errorCorrectionLevel} ${text}`);
    }
  }
});

test('rejects what is not a PNG data URL', () => {
  assert.throws(() => decodeQrDataUrl('data:text/plain;base64,aGVsbG8='));
});
