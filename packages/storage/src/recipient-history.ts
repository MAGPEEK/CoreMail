/**
 * 10.22.0: compose recipient suggestions from the user's own Sent folder.
 *
 * Reads the newest SENT_SCAN_LIMIT live messages of the mailbox's Sent folder, counts
 * every To/Cc/Bcc address and ranks them. Score of an address = sum over the messages
 * it appears in of 0.5^(ageDays / HALF_LIFE_DAYS) — each mail counts 1 when sent now,
 * 1/2 after 30 days, 1/4 after 60 days; ties are broken by the latest use.
 */
import { prisma } from './prisma/index.js';

export const SENT_SCAN_LIMIT = 2000;
export const HALF_LIFE_DAYS = 30;
export const MIN_QUERY_LENGTH = 2;
const DAY_MS = 86_400_000;

export interface SentRecipient { email: string; name?: string; count: number; lastUsedAt: Date }

export interface SentMessageAddresses { date: Date; toAddrs: string[]; ccAddrs: string[]; bccAddrs: string[] }

const NAME_ADDR = /^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/;

/** `Name <a@b>`, `"Name" <a@b>` or a bare address → lower-cased email + optional name; null when no address. */
export function parseStoredAddress(raw: string): { email: string; name?: string } | null {
  const m = NAME_ADDR.exec(raw);
  const email = (m ? m[2]! : raw).trim().toLowerCase();
  // Same shape as the hide route accepts (api-gateway EMAIL_ISH), so every suggestion can be removed.
  if (!/^[^\s@<>,;]{1,128}@[^\s@<>,;]{1,128}$/.test(email)) return null;
  const name = m?.[1]?.trim();
  return name ? { email, name } : { email };
}

/** Pure ranking over already loaded messages (any order); see the file header for the score. */
export function rankSentRecipients(
  messages: readonly SentMessageAddresses[],
  opts: { query: string; hidden?: readonly string[]; own?: readonly string[]; limit?: number; now?: Date },
): Array<SentRecipient & { score: number }> {
  const q = opts.query.trim().toLowerCase();
  if (q.length < MIN_QUERY_LENGTH) return [];
  const skip = new Set([...(opts.hidden ?? []), ...(opts.own ?? [])].map((e) => e.toLowerCase()));
  const now = (opts.now ?? new Date()).getTime();
  const acc = new Map<string, { email: string; name?: string; nameAt: number; count: number; score: number; last: number }>();
  for (const msg of messages) {
    const at = msg.date.getTime();
    const weight = 0.5 ** (Math.max(0, now - at) / DAY_MS / HALF_LIFE_DAYS);
    const seen = new Set<string>(); // one mail counts once per address even if listed in To and Cc
    for (const raw of [...msg.toAddrs, ...msg.ccAddrs, ...msg.bccAddrs]) {
      const a = parseStoredAddress(raw);
      if (!a || skip.has(a.email)) continue;
      let e = acc.get(a.email);
      if (!e) { e = { email: a.email, nameAt: -1, count: 0, score: 0, last: 0 }; acc.set(a.email, e); }
      if (a.name && at >= e.nameAt) { e.name = a.name; e.nameAt = at; } // latest non-empty name wins
      if (seen.has(a.email)) continue;
      seen.add(a.email);
      e.count += 1;
      e.score += weight;
      e.last = Math.max(e.last, at);
    }
  }
  return [...acc.values()]
    .filter((e) => e.email.includes(q) || (e.name?.toLowerCase().includes(q) ?? false))
    .sort((a, b) => b.score - a.score || b.last - a.last || a.email.localeCompare(b.email))
    .slice(0, opts.limit ?? 8)
    .map((e) => ({ email: e.email, ...(e.name ? { name: e.name } : {}), count: e.count, lastUsedAt: new Date(e.last), score: e.score }));
}

/** Suggestions from the Sent folder of `mailboxId`; `hidden` = emails the user removed, `own` = the user's own addresses. */
export async function suggestSentRecipients(args: {
  mailboxId: string; query: string; hidden?: readonly string[]; own?: readonly string[]; limit?: number;
}): Promise<SentRecipient[]> {
  if (args.query.trim().length < MIN_QUERY_LENGTH) return [];
  const sent = await prisma.folder.findFirst({ where: { mailboxId: args.mailboxId, name: 'Sent' }, select: { id: true } });
  if (!sent) return [];
  const rows = await prisma.message.findMany({
    where: { folderId: sent.id, deletedAt: null },
    select: { date: true, toAddrs: true, ccAddrs: true, bccAddrs: true },
    orderBy: { date: 'desc' },
    take: SENT_SCAN_LIMIT,
  });
  return rankSentRecipients(rows, { query: args.query, ...(args.hidden ? { hidden: args.hidden } : {}), ...(args.own ? { own: args.own } : {}), ...(args.limit ? { limit: args.limit } : {}) })
    .map(({ score: _score, ...r }) => r);
}
