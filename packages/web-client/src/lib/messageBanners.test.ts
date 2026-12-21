import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { messageBanners, type BannerInput } from './messageBanners.ts';

const base: BannerInput = { spamScore: null, inJunkFolder: false, inDraftsFolder: false, foreign: false, receiptAction: 'none' };

test('banners: spam by score (≥ 3 signals, ≥ 6 high risk) or junk folder', () => {
  assert.equal(messageBanners(base).spam, null);
  assert.equal(messageBanners({ ...base, spamScore: 2.9 }).spam, null);
  assert.equal(messageBanners({ ...base, spamScore: 3 }).spam, 'signals');
  assert.equal(messageBanners({ ...base, spamScore: 6.5 }).spam, 'high');
  assert.equal(messageBanners({ ...base, inJunkFolder: true }).spam, 'junk');
  assert.equal(messageBanners({ ...base, inJunkFolder: true, spamScore: 7 }).spam, 'high');
});

test('banners: receipt request, own draft, scheduled send', () => {
  assert.equal(messageBanners({ ...base, receiptAction: 'ask' }).receipt, true);
  assert.equal(messageBanners({ ...base, receiptAction: 'sendAutomatically' }).receipt, false);
  assert.equal(messageBanners({ ...base, inDraftsFolder: true }).draft, true);
  assert.equal(messageBanners({ ...base, inDraftsFolder: true, foreign: true }).draft, false);
  assert.equal(messageBanners({ ...base, inDraftsFolder: true, scheduledStatus: 'PENDING' }).draft, false);
  assert.equal(messageBanners({ ...base, scheduledStatus: 'PENDING', scheduledAt: '2026-12-17T08:00:00Z' }).scheduled, true);
  assert.equal(messageBanners({ ...base, scheduledStatus: 'PENDING' }).scheduled, false);
  assert.equal(messageBanners({ ...base, scheduledStatus: 'FAILED', scheduledAt: '2026-12-17T08:00:00Z' }).scheduled, false);
  // undo-send hold: sent 11 s after the Date header → no banner; a chosen time hours later → banner
  assert.equal(messageBanners({ ...base, scheduledStatus: 'SENT', date: '2026-12-21T08:42:16Z', scheduledAt: '2026-12-21T08:42:26.731Z' }).scheduled, false);
  assert.equal(messageBanners({ ...base, scheduledStatus: 'PENDING', date: '2026-12-21T08:42:16Z', scheduledAt: '2026-12-22T07:00:00Z' }).scheduled, true);
});

test('banners: reading pane and conversation cards render the one shared component', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..');
  const read = (p: string) => readFileSync(join(src, p), 'utf8');
  assert.match(read('components/MessageBanners.tsx'), /messageBanners\(/);
  for (const f of ['components/MessageReader.tsx', 'components/ConversationReader.tsx']) {
    assert.match(read(f), /<MessageBanners msg=\{msg\}/, f);
    assert.doesNotMatch(read(f), /Spam-Signale|Lesebestätigung|cancel-scheduled|draft_banner/, f);
  }
});

test('spam banner headline: one text per kind (banner and the conversation spam mark)', async () => {
  const { spamBannerTitle } = await import('./messageBanners.ts');
  assert.match(spamBannerTitle('high'), /möglicherweise gefährlich/);
  assert.match(spamBannerTitle('junk'), /Junk-Ordner/);
  assert.match(spamBannerTitle('signals'), /Spam-Signale/);
});
