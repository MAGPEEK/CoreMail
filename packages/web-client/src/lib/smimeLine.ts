/**
 * 12.8: which S/MIME line an open message shows (components/MessageBanners.tsx).
 * One positive state, no alarm state (docs/plans/smime-security.md 7.3 no. 10).
 * Only type imports — unit-tested.
 */
import type { SmimeInfo } from '../api/types.js';

export interface SmimeLine {
  textKey: `mlx_smime_${'encrypted' | 'signed' | 'untrusted' | 'not_valid' | 'not_accepted' | 'mismatch' | 'altered' | 'unchecked' | 'format'}`;
  tone: 'neutral' | 'success';
  /** certificate address for {address}; null = the text has none */
  address: string | null;
}

const MAX_ADDRESS = 64;

// The value comes from the mail: no control / format characters that could reorder or hide text, and
// long values are cut in the middle so that the end of an address (its domain) stays visible.
function clean(value: string | null): string | null {
  const s = (value ?? '').replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/ +/g, ' ').trim();
  const chars = [...s];
  if (chars.length <= MAX_ADDRESS) return s || null;
  return `${chars.slice(0, MAX_ADDRESS / 2).join('')}…${chars.slice(-MAX_ADDRESS / 2).join('')}`;
}

const line = (textKey: SmimeLine['textKey'], address: string | null = null): SmimeLine =>
  ({ textKey, tone: textKey === 'mlx_smime_signed' ? 'success' : 'neutral', address });

// Every status / reason combination not named here (also from a newer server) reads "not checked".
export function smimeLine(info: SmimeInfo | null | undefined): SmimeLine | null {
  if (!info) return null;
  if (info.encrypted) return line('mlx_smime_encrypted');
  if (!info.signed) return null;
  const unchecked = line('mlx_smime_unchecked');
  const address = clean(info.signerEmail);
  switch (info.status) {
    case null:
      return info.reason === 'unsupported' ? line('mlx_smime_format') : unchecked;
    case 'invalid':
      return info.reason === 'altered' ? line('mlx_smime_altered') : unchecked;
    case 'trusted':
      return info.reason == null && info.fromMatches === true && address ? line('mlx_smime_signed', address) : unchecked;
    case 'valid-untrusted':
      switch (info.reason) {
        case 'expired':
        case 'not-yet-valid':
          return line('mlx_smime_not_valid');
        case 'weak':
        case 'not-for-email':
          return line('mlx_smime_not_accepted');
        // a certificate without an address is not one for e-mail
        case 'untrusted-issuer':
          return address ? line('mlx_smime_untrusted', address) : line('mlx_smime_not_accepted');
        case 'address-mismatch':
          return address ? line('mlx_smime_mismatch', address) : line('mlx_smime_not_accepted');
        default:
          return unchecked;
      }
    default:
      return unchecked;
  }
}
