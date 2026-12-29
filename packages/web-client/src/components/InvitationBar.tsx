/**
 * 12.7.0: meeting invitation of an open message — what it is about and the user's answer.
 * The server writes the calendar and mails the organizer (api-gateway routes/invitations.ts).
 * 12.7.1: an accepted invitation leaves the inbox; a cancellation offers to remove the event.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CalendarClock } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import type { Message, ThreadMessage } from '../api/types.js';
import { useActiveMailbox } from '../hooks/useActiveMailbox.js';
import { invitationKey, useInvitation, type InvitationAnswer } from '../hooks/useInvitation.js';
import { threadQuery } from '../hooks/useThread.js';
import { fmt, useT } from '../i18n/useT.js';
import { threadIdsInFolder } from '../lib/conversationView.js';
import { invitationWhen } from '../lib/invitationWhen.js';
import { listNeighbour } from '../lib/openAfterRemoval.js';
import { useRegional } from '../store/preferences.js';
import { useUiStore } from '../store/ui.js';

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
  const mailbox = useActiveMailbox();
  /** What the reading pane shows once this mail has left its folder; nothing when the user opened something else meanwhile. */
  const planLeave = (): (() => void) => {
    const { selectedMessageId: row, selectedThreadId: thread, openThread, setSelectedMessage } = useUiStore.getState();
    if (!row) return () => undefined;
    const others = thread
      ? threadIdsInFolder(qc.getQueryData<ThreadMessage[]>(threadQuery(mailbox, thread).queryKey) ?? [], msg.folderId ?? '').filter((id) => id !== msg.id)
      : [];
    const openNext = listNeighbour.current?.(row) ?? (() => setSelectedMessage(null));
    return () => {
      if (useUiStore.getState().selectedMessageId !== row) return;
      // the rest of the conversation stays open; its list row carries the id of the newest message left
      if (thread && others.length > 0) { if (row === msg.id) openThread(others.at(-1)!, thread); }
      else openNext();
    };
  };
  const calendarChanged = () => {
    void qc.invalidateQueries({ queryKey: invitationKey(msg.id) });
    void qc.invalidateQueries({ queryKey: ['calendar-events'] });
    void qc.invalidateQueries({ queryKey: ['event'] });
  };
  // Errors are reported by the global MutationCache handler (main.tsx)
  const respond = useMutation({
    mutationFn: async (answer: InvitationAnswer) => {
      const leave = planLeave();
      const { moved } = await api.post<{ moved?: boolean }>(`/mail/messages/${msg.id}/invitation`, { answer });
      return moved ? leave : null;
    },
    onSuccess: (leave, answer) => {
      toast.success(t(leave ? 'mlx_inv_accepted_moved' : ANSWERS.find((a) => a.answer === answer)!.done));
      if (!leave) return;
      leave();
      for (const queryKey of [['messages'], ['folders'], ['message', msg.id]]) void qc.invalidateQueries({ queryKey });
    },
    onSettled: calendarChanged,
  });
  const remove = useMutation({
    mutationFn: () => api.delete(`/mail/messages/${msg.id}/invitation/event`),
    onSuccess: () => { toast.success(t('mlx_inv_removed')); },
    onSettled: calendarChanged,
  });
  if (!inv) return null;
  // a date whose series is not in the calendar can only be declined
  const offered = inv.cancelled ? [] : !inv.problem ? ANSWERS : inv.problem === 'single-occurrence' ? ANSWERS.filter((a) => a.answer === 'DECLINED') : [];
  const details = [invitationWhen(inv, regional), inv.recurring ? t('mlx_inv_series') : '', inv.location].filter(Boolean).join(' · ');

  return (
    <section aria-label={t('mlx_inv_label')} className="px-4 py-2.5 border-b border-line shrink-0 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm bg-surface-2 text-fg">
      <CalendarClock size={16} aria-hidden="true" className="text-fg-subtle shrink-0" />
      <div className="flex-1 min-w-48">
        <p className="font-semibold leading-tight break-words">{inv.summary || t('mlx_inv_label')}</p>
        <p className="text-xs text-fg-muted break-words">{details}</p>
        <p className="text-xs text-fg-subtle break-words">
          {inv.problem ? t(inv.problem === 'outdated' ? 'mlx_inv_outdated' : inv.problem === 'single-occurrence' ? 'mlx_inv_no_series' : 'mlx_inv_other_organizer')
            : inv.cancelled ? fmt(t(inv.inCalendar ? 'mlx_inv_cancelled' : 'mlx_inv_cancelled_gone'), { organizer: inv.organizer })
              : fmt(t('mlx_inv_reply_to'), { organizer: inv.organizer })}
        </p>
      </div>
      {inv.cancelled && inv.inCalendar && !inv.problem && (
        <button type="button" className="btn-secondary text-xs" disabled={remove.isPending} onClick={() => remove.mutate()}>{t('mlx_inv_remove')}</button>
      )}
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
