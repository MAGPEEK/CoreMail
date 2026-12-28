/**
 * 10.25.0: password suggestion for the mailbox dialogs.
 *
 * Letters and digits without the look-alikes (0/O, 1/l/I), so it can be read
 * out; always at least one lower-case letter, one upper-case letter and one digit.
 */
export const PASSWORD_ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** User decision: 8 characters, longer only when the server asks for more. */
export const GENERATED_PASSWORD_LENGTH = 8;

/** Length of a suggestion for the server's minimum (undefined = not known). */
export function suggestedLength(serverMinimum: number | undefined): number {
  return Math.max(GENERATED_PASSWORD_LENGTH, serverMinimum ?? 0);
}

/** `randomBytes` fills the array with random bytes (the browser's `crypto.getRandomValues`). */
export function generatePassword(
  randomBytes: (a: Uint8Array) => unknown = (a) => crypto.getRandomValues(a),
  length = GENERATED_PASSWORD_LENGTH,
): string {
  const n = PASSWORD_ALPHABET.length;
  const limit = 256 - (256 % n); // bytes at or above it are dropped, so every character is equally likely
  const buf = new Uint8Array(length * 2); // room for the dropped bytes
  for (;;) {
    randomBytes(buf);
    let out = '';
    for (const b of buf) {
      if (b < limit && out.length < length) out += PASSWORD_ALPHABET[b % n];
    }
    if (out.length === length && /[a-z]/.test(out) && /[A-Z]/.test(out) && /[0-9]/.test(out)) return out;
  }
}
