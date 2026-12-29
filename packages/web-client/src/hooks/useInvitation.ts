import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client.js';
import type { Message } from '../api/types.js';
import { useActiveMailbox } from './useActiveMailbox.js';

export type InvitationAnswer = 'ACCEPTED' | 'TENTATIVE' | 'DECLINED';
export interface Invitation {
  summary: string; location: string; start: string | null; end: string | null; allDay: boolean; recurring: boolean;
  organizer: string; answer: InvitationAnswer | null;
  problem: 'other-organizer' | 'outdated' | 'single-occurrence' | null;
  /** 12.7.1: the mail cancels the meeting (no answers); `inCalendar`: it can still be removed from the calendar. */
  cancelled?: boolean;
  inCalendar?: boolean;
}

export const invitationKey = (messageId: string) => ['invitation', messageId];

/**
 * 12.7.0: the meeting invitation of a message in the own mailbox (null: none). Asked only when the
 * mail has a calendar part (stored as an attachment row). `undefined` while it loads.
 */
export function useInvitation(msg: Message): Invitation | null | undefined {
  const { foreign } = useActiveMailbox();
  const enabled = !foreign && !!msg.attachments?.some((a) => /^(?:text\/calendar|application\/ics)/i.test(a.mimeType));
  const { data, isError } = useQuery({
    queryKey: invitationKey(msg.id),
    queryFn: () => api.get<{ invitation: Invitation | null }>(`/mail/messages/${msg.id}/invitation`),
    enabled,
  });
  return !enabled || isError ? null : data?.invitation;
}
