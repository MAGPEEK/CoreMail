import { api, apiFetch } from './client.js';
import { apiErrorFromBody } from '../lib/errors.js';
import toast from 'react-hot-toast';
import { icsImportMessage, type IcsImportResult } from '../lib/icsImport.js';

/** POST /calendar/import with the file itself (text/calendar); no calendarId: the default calendar. */
export async function importIcsFile(file: File, calendarId?: string): Promise<IcsImportResult> {
  const query = calendarId ? `?calendarId=${encodeURIComponent(calendarId)}` : '';
  const res = await apiFetch(`/calendar/import${query}`, { method: 'POST', body: file }, 'text/calendar');
  if (!res.ok) throw apiErrorFromBody(await res.json().catch(() => ({ error: res.statusText })), res.status);
  return res.json() as Promise<IcsImportResult>;
}

/** POST /calendar/import for a mail attachment (the server reads it, no re-upload). */
export function importIcsAttachment(attachmentId: string): Promise<IcsImportResult> {
  return api.post<IcsImportResult>('/calendar/import', { attachmentId });
}

/** Toast with the import result (the calendar refreshes through the realtime calendar event). */
export function showIcsImport(r: IcsImportResult): void {
  const m = icsImportMessage(r);
  if (m.ok) toast.success(m.text);
  else toast.error(m.text, { duration: 8000 });
}
