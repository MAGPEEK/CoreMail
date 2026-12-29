/** 12.7.1: answer of a delete; `false`: the event is gone, but the decline to its organizer could not be sent. */
export interface DeletedEvent { organizerInformed?: false }

/** 12.7.1: text keys of the confirmation: what is removed and who hears of it (`informs` = `deleteInforms` of the event). */
export function deleteConfirmKeys(scope: 'event' | 'occurrence' | 'series', informs: 'attendees' | 'organizer' | null | undefined) {
  if (informs === 'attendees' && scope !== 'occurrence') return ['confirm_event_delete_attendees'] as const;
  const removed = scope === 'occurrence' ? 'confirm_occurrence_delete_body' : scope === 'series' ? 'cal_series_delete_body' : 'confirm_event_delete_body';
  return informs === 'organizer' ? [removed, 'confirm_event_delete_organizer'] as const : [removed] as const;
}

/** 10.14.0: a delete whose target is already gone (404) counts as done — the user wanted it gone. */
export function deleteAlreadyDone(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 404;
}
