/**
 * 12.7.0: meeting invitation of an open message — what it is about and the user's answer.
 * The server writes the calendar and mails the organizer (api-gateway routes/invitations.ts).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CalendarClock } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import type { Message } from '../api/types.js';
import { invitationKey, useInvitation, type InvitationAnswer } from '../hooks/useInvitation.js';
import { fmt, useT } from '../i18n/useT.js';
import { invitationWhen } from '../lib/invitationWhen.js';
import { useRegional } from '../store/preferences.js';

const ANSWERS = [
  { answer: 'ACCEPTED', label: 'mlx_inv_accept', done: 'mlx_inv_accepted' },
  { answer: 'TENTATIVE', label: 'mlx_inv_maybe', done: 'mlx_inv_tentative' },
  { answer: 'DECLINED', label: 'mlx_inv_decline', done: 'mlx_inv_declined' },
] as const;

export function InvitationBar({ msg }: { msg: Message }) {
  const t = useT();
  const qc = useQueryClient();
  const regional = useRegional();
  const inv = useInvitation(msg);
  // Errors are reported by the global MutationCache handler (main.tsx)
  const respond = useMutation({
    mutationFn: (answer: InvitationAnswer) => api.post(`/mail/messages/${msg.id}/invitation`, { answer }),
    onSuccess: (_r, answer) => { toast.success(t(ANSWERS.find((a) => a.answer === answer)!.done)); },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: invitationKey(msg.id) });
      void qc.invalidateQueries({ queryKey: ['calendar-events'] });
      void qc.invalidateQueries({ queryKey: ['event'] });
    },
  });
  if (!inv) return null;
  // a date whose series is not in the calendar can only be declined
  const offered = !inv.problem ? ANSWERS : inv.problem === 'single-occurrence' ? ANSWERS.filter((a) => a.answer === 'DECLINED') : [];
  const details = [invitationWhen(inv, regional), inv.recurring ? t('mlx_inv_series') : '', inv.location].filter(Boolean).join(' · ');

  return (
    <section aria-label={t('mlx_inv_label')} className="px-4 py-2.5 border-b border-line shrink-0 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm bg-surface-2 text-fg">
      <CalendarClock size={16} aria-hidden="true" className="text-fg-subtle shrink-0" />
      <div className="flex-1 min-w-48">
        <p className="font-semibold leading-tight break-words">{inv.summary || t('mlx_inv_label')}</p>
        <p className="text-xs text-fg-muted break-words">{details}</p>
        <p className="text-xs text-fg-subtle break-words">
          {inv.problem ? t(inv.problem === 'outdated' ? 'mlx_inv_outdated' : inv.problem === 'single-occurrence' ? 'mlx_inv_no_series' : 'mlx_inv_other_organizer')
            : fmt(t('mlx_inv_reply_to'), { organizer: inv.organizer })}
        </p>
      </div>
      {offered.length > 0 && (
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('mlx_inv_answer')}>
          {offered.map(({ answer, label }) => (
            <button
              key={answer}
              type="button"
              aria-pressed={inv.answer === answer}
              className={`${inv.answer === answer ? 'btn-primary' : 'btn-secondary'} text-xs`}
              disabled={respond.isPending}
              onClick={() => respond.mutate(answer)}
            >
              {t(label)}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
