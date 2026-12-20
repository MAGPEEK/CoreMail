import type { ShareMember } from '../../api/types.js';
import { Avatar } from '../Avatar.js';
import { memberAvatars, personName } from '../../lib/sharing.js';
import { fmt, useT } from '../../i18n/useT.js';

/** 10.23: overlapping avatars of the members of a list or notebook (at most `max`, then "+N"). */
export function MemberAvatars({ members, max = 3 }: { members: readonly ShareMember[] | undefined; max?: number }) {
  const t = useT();
  const { shown, more } = memberAvatars(members, max);
  if (shown.length === 0) return null;
  const names = (members ?? []).map(personName).join(', ');
  return (
    <span role="img" aria-label={fmt(t('share_members'), { names })} title={names} className="flex items-center shrink-0">
      {shown.map((m, i) => (
        <span key={m.id} className={`rounded-full ring-2 ring-surface ${i > 0 ? '-ml-2' : ''}`}>
          <Avatar seed={m.email} name={m.name} size="xs" />
        </span>
      ))}
      {more > 0 && (
        <span className="-ml-2 h-6 min-w-6 px-1 rounded-full ring-2 ring-surface bg-surface-3 text-fg-muted text-[0.7143rem] font-semibold flex items-center justify-center tabular-nums">+{more}</span>
      )}
    </span>
  );
}
