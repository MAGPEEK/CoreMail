/**
 * 10.12.1: the masked login of failed-login log lines, for code that must not
 * load @coremail/storage (the SMTP session). The same rule as storage
 * mail-auth-core.ts safeAccountLabel, which stays there because that module is
 * kept free of @coremail/core; storage account-label-parity.test.ts keeps the
 * two in step.
 */

/** A login is shown / stored only when it looks like a mail address (no URLs, quotes, markup …). */
const DISPLAYABLE_LOGIN = /^[\p{L}\p{N}._%+-]{1,64}@(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}\p{N}-]{2,63}$/u;

/**
 * The account text of lockout events, lock records, security events, admin
 * notices and failed-login log lines — attacker-supplied, so only a login that
 * looks like a mail address is passed on; anything else (a password typed into
 * the user name field, markup …) becomes a masked placeholder with its length
 * ("(ungültige Eingabe, 23 Zeichen)"). null for an empty value.
 */
export function safeAccountLabel(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw);
  if (!text) return null;
  if (text.length <= 254 && DISPLAYABLE_LOGIN.test(text)) return text;
  return `(ungültige Eingabe, ${[...text].length} Zeichen)`;
}
