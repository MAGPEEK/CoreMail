/**
 * 10.10.7: spam-verdict headers on mail accepted on port 25 (security-filter
 * `spamReport`, only when SecuritySettings.rspamdAddSpamHeader is on):
 *
 *   X-Spam-Status: Yes, score=7.25 required=6.00
 *   X-Spam-Score: 7.25
 *   X-Rspamd-Action: add header                      (rspamdExtendedHeaders)
 *   X-Rspamd-Symbols: BAYES_SPAM, R_SPF_ALLOW, …     (rspamdExtendedHeaders)
 *   X-Spam-Status: Unscanned                         (rspamd failed)
 *
 * Copies supplied by the sender (`X-Spam-*`, `X-Rspamd-*`) are always stripped
 * before filtering (SPAM_HEADER_PATTERNS), so a mail rule or client that trusts
 * them only ever sees CoreMail's own verdict.
 */

/** Sender-supplied spam headers stripped on port-25 inbound (storage stripHeaders prefix syntax). */
export const SPAM_HEADER_PATTERNS: readonly string[] = ['X-Spam-*', 'X-Rspamd-*'];

export interface SpamReport {
  status: 'yes' | 'no' | 'unscanned';
  score?: number;
  required?: number;
  action?: string;
  symbols?: string[];
}

const ACTIONS = new Set(['no action', 'greylist', 'add header', 'rewrite subject', 'soft reject', 'reject']);
const SYMBOL = /^[A-Za-z0-9_]{1,64}$/;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Pure: validate the untrusted JSON field of the filter answer. */
export function parseSpamReport(v: unknown): SpamReport | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const status = o['status'];
  if (status !== 'yes' && status !== 'no' && status !== 'unscanned') return undefined;
  if (status === 'unscanned') return { status };
  if (!finite(o['score']) || !finite(o['required'])) return undefined;
  const report: SpamReport = { status, score: o['score'], required: o['required'] };
  if (typeof o['action'] === 'string' && ACTIONS.has(o['action'])) report.action = o['action'];
  if (Array.isArray(o['symbols'])) report.symbols = o['symbols'].filter((s): s is string => typeof s === 'string' && SYMBOL.test(s)).slice(0, 50);
  return report;
}

/** Pure: the header lines (CRLF-terminated) for a validated report. */
export function spamHeaderLines(r: SpamReport): string {
  if (r.status === 'unscanned') return 'X-Spam-Status: Unscanned\r\n';
  const score = (r.score ?? 0).toFixed(2);
  let out = `X-Spam-Status: ${r.status === 'yes' ? 'Yes' : 'No'}, score=${score} required=${(r.required ?? 0).toFixed(2)}\r\n`
    + `X-Spam-Score: ${score}\r\n`;
  if (r.action) out += `X-Rspamd-Action: ${r.action}\r\n`;
  // one symbol per folded line: never longer than 78 characters (RFC 5322 §2.1.1)
  if (r.symbols?.length) out += `X-Rspamd-Symbols: ${r.symbols.join(',\r\n ')}\r\n`;
  return out;
}
