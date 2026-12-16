/**
 * 10.10: sender column of a conversation sub-row (list) and a collapsed card
 * (reading pane): name with the address in muted text, "Ich" for own mail
 * (lib/conversationView threadSender), and a spam mark when the open message
 * would show the spam banner (lib/messageBanners).
 */
import { ShieldAlert } from 'lucide-react';
import type { ThreadMessage } from '../api/types.js';
import { useT } from '../i18n/useT.js';
import { threadSender } from '../lib/conversationView.js';
import { messageBanners, spamBannerTitle } from '../lib/messageBanners.js';

export function ThreadSender({ m, own, className }: { m: ThreadMessage; own: readonly string[]; className: string }) {
  const t = useT();
  const { name, addr } = threadSender(m, own, t('conv_me'));
  const spam = messageBanners({
    spamScore: m.spamScore, inJunkFolder: m.folderRole === 'junk', inDraftsFolder: false, foreign: false, receiptAction: '',
  }).spam;
  return (
    <span className={`${className} flex items-center gap-1 min-w-0`} title={addr ? `${name} <${addr}>` : name}>
      {spam && (
        <span role="img" aria-label={spamBannerTitle(spam)} title={spamBannerTitle(spam)} className="shrink-0">
          <ShieldAlert size={12} aria-hidden="true" className={spam === 'high' ? 'text-danger-fg' : 'text-warning-fg'} />
        </span>
      )}
      <span className="truncate">
        {name}
        {addr && <span className="font-normal text-fg-subtle"> &lt;{addr}&gt;</span>}
      </span>
    </span>
  );
}
