/**
 * 12.8: which S/MIME line an open message shows (components/MessageBanners.tsx).
 * One positive state, no alarm state, at most one action (docs/plans/smime-security.md 9.4).
 * Only type imports — unit-tested.
 */
import type { SmimeInfo } from '../api/types.js';

type Key<K extends string> = `mlx_smime_${K}`;

export interface SmimeLine {
  textKey: Key<'signed' | 'enc_signed' | 'enc_unsigned' | 'enc_no_key' | 'enc_failed' | 'enc_busy' | 'accepted' | 'changed'
    | 'untrusted' | 'not_valid' | 'not_accepted' | 'mismatch' | 'altered' | 'revoked' | 'unchecked' | 'format'>;
  /** "Encrypted." stands before the signature text */
  encrypted: boolean;
  tone: 'neutral' | 'success';
  /** certificate address for {address}; null = the text has none */
  address: string | null;
  action: 'accept' | 'review' | null;
  blocked: boolean;
}

// The value comes from outside: no control / format characters that could reorder or hide text, and
// long values are cut in the middle so that the end of an address (its domain) stays visible.
export function clean(value: string | null | undefined, max = 64): string | null {
  const s = (value ?? '').replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/ +/g, ' ').trim();
  const chars = [...s];
  if (chars.length <= max) return s || null;
  return `${chars.slice(0, max / 2).join('')}…${chars.slice(-max / 2).join('')}`;
}

const line = (textKey: SmimeLine['textKey'], extra: Partial<SmimeLine> = {}): SmimeLine => ({
  textKey, encrypted: false, address: null, action: null, blocked: false,
  tone: textKey === 'mlx_smime_signed' ? 'success' : 'neutral', ...extra,
});

// Every status / reason combination not named here (also from a newer server) reads "not checked".
function signatureLine(info: SmimeInfo): SmimeLine {
  const unchecked = line('mlx_smime_unchecked');
  const address = clean(info.signerEmail);
  switch (info.status) {
    case null:
      return info.reason === 'unsupported' ? line('mlx_smime_format') : unchecked;
    case 'invalid':
      return info.reason === 'altered' ? line('mlx_smime_altered') : unchecked;
    case 'trusted':
      return info.reason == null && info.fromMatches === true && address ? line('mlx_smime_signed', { address }) : unchecked;
    case 'valid-untrusted':
      switch (info.reason) {
        case 'expired':
        case 'not-yet-valid':
          return line('mlx_smime_not_valid');
        case 'weak':
        case 'not-for-email':
          return line('mlx_smime_not_accepted');
        case 'revoked':
          return line('mlx_smime_revoked');
        case 'untrusted-issuer':
          // a certificate without an address is not one for e-mail
          if (!address) return line('mlx_smime_not_accepted');
          switch (info.cert?.state) {
            case 'accepted': return line('mlx_smime_accepted', { address });
            case 'changed': return line('mlx_smime_changed', { address, action: 'review' });
            case 'new': return line('mlx_smime_untrusted', { address, action: 'accept' });
            default: return line('mlx_smime_untrusted', { address });
          }
        case 'address-mismatch':
          return address ? line('mlx_smime_mismatch', { address }) : line('mlx_smime_not_accepted');
        default:
          return unchecked;
      }
    default:
      return unchecked;
  }
}

export function smimeLine(info: SmimeInfo | null | undefined): SmimeLine | null {
  if (!info) return null;
  const blocked = info.attachmentsBlocked === true;
  if (!info.encrypted) return info.signed ? { ...signatureLine(info), blocked } : null;
  if (info.decrypted !== true) {
    return line(info.decryptError === 'no-key' ? 'mlx_smime_enc_no_key'
      : info.decryptError === 'busy' ? 'mlx_smime_enc_busy' : 'mlx_smime_enc_failed');
  }
  if (!info.signed) return line('mlx_smime_enc_unsigned', { blocked });
  const signed = signatureLine(info);
  return signed.textKey === 'mlx_smime_signed'
    ? { ...signed, textKey: 'mlx_smime_enc_signed', blocked }
    : { ...signed, encrypted: true, blocked };
}
