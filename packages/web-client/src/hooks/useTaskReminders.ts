import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import type { CalendarEvent, Task } from '../api/types.js';
import { SAFETY_REFETCH_MS } from '../lib/realtimeEvents.js';
import { tabRole } from '../lib/tabRole.js';
import { useWebmailFeatures } from './useWebmailFeatures.js';
import { upgradePushTopics } from './useWebPush.js';
import {
  dueReminders, markSeen, parseReminderMessage, reminderMessage, type ReminderFire, type ReminderSeen, type ReminderTask,
} from '../lib/taskReminders.js';
import { eventReminderItems } from '../lib/reminderSources.js';
import { hintNotification, reminderHref } from '../lib/notifications.js';
import { useNotifications } from '../store/notifications.js';
import { fmt, translate } from '../i18n/useT.js';

// ── localStorage — persist reminders ───────────────────────────────────────────
// Keys "taskId:reminderEpochMs" (lib/taskReminders.ts reminderKey): a popup fires
// exactly once per (task, timestamp), also across reloads and tabs.

const REMINDER_STORAGE_KEY = 'coremail:notified-reminders';

function loadNotifiedReminders(): Set<string> {
  try {
    const raw = localStorage.getItem(REMINDER_STORAGE_KEY);
    return raw ? new Set<string>(JSON.parse(raw) as string[]) : new Set();
  } catch { return new Set(); }
}

function saveNotifiedReminders(set: Set<string>): void {
  try {
    // Keep the list bounded
    const list = [...set].slice(-500);
    localStorage.setItem(REMINDER_STORAGE_KEY, JSON.stringify(list));
  } catch { /* localStorage quota — ignore */ }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function showReminderToast(fire: Pick<ReminderFire, 'kind' | 'key' | 'subject'>): void {
  const text = fmt(translate(fire.kind === 'due' ? 'task_toast_due' : 'task_toast_reminder'), { subject: fire.subject });
  if (fire.kind === 'due') {
    toast(text, { duration: 8000, id: `due:${fire.key}` });
  } else {
    toast(text, { duration: 12_000, id: `rem:${fire.key}` });
  }
  // 10.7: also listed in the bell panel of the rail (this session)
  useNotifications.getState().add(hintNotification('reminder', `${fire.kind}:${fire.key}`, text, Date.now(), reminderHref(fire.key)));
}

async function sendReminderMail(subject: string, itemId: string): Promise<void> {
  const profile = await api.get<{ email: string }>('/user/profile');
  if (!profile?.email) return;
  // 9.4: event reminders ("event:…") name the appointment, task reminders the task
  const text = translate(itemId.startsWith('event:') ? 'reminder_mail_event' : 'reminder_mail_task');
  await api.post('/mail/send', {
    to:       [profile.email],
    subject:  `${translate('notifications_kind_reminder')}: ${subject}`,
    bodyText: fmt(text, { subject }),
    bodyHtml: `<p>${fmt(escapeHtml(text), { subject: `<strong>${escapeHtml(subject)}</strong>` })}</p>`,
  });
}

/** Window of calendar events whose reminders are watched (now − 1 h … now + 8 days). */
function reminderEventWindow(): { start: string; end: string } {
  const hour = 60 * 60_000;
  const now = Math.floor(Date.now() / hour) * hour;
  return { start: new Date(now - hour).toISOString(), end: new Date(now + 8 * 24 * hour).toISOString() };
}

/**
 * Due-date + reminder watcher for tasks. Mounted once in the app Layout, so
 * reminders fire on every page (not only while /tasks is open). 9.4: only the
 * leading tab of the browser evaluates them (one toast set, one reminder mail);
 * the other tabs show what it announces (lib/taskReminders.ts). 10.19: the
 * reminders of tasks and flagged mails fire on the server (reminder worker, live
 * event `reminder` → hooks/useRealtime.ts), so they are not evaluated here — only
 * the "due today" toast of tasks and the reminders of calendar events, which keep
 * their reminder mail here (lib/reminderSources.ts).
 */
export function useTaskReminders() {
  const seen = useRef<ReminderSeen>({ due: new Set(), reminders: loadNotifiedReminders() });
  const tasksRef = useRef<ReminderTask[] | undefined>(undefined);

  // 9.4: no reminders while the tasks module is off (webmail policy)
  const tasksEnabled = useWebmailFeatures().features.tasks;
  const { data: allTasks } = useQuery({
    queryKey: ['tasks', 'all'],
    queryFn: () => api.get<Task[]>('/tasks'),
    enabled: tasksEnabled,
    refetchInterval: SAFETY_REFETCH_MS, // 9.4: live via tasks events
    meta: { silentError: true },
  });
  const [eventWindow, setEventWindow] = useState(reminderEventWindow);
  useEffect(() => {
    const id = setInterval(() => setEventWindow(reminderEventWindow()), 60 * 60_000);
    void upgradePushTopics().catch(() => undefined);
    return () => clearInterval(id);
  }, []);
  const { data: events } = useQuery({
    queryKey: ['calendar-events', 'reminders', eventWindow.start, eventWindow.end],
    queryFn: () => api.get<CalendarEvent[]>(`/calendar/events?start=${encodeURIComponent(eventWindow.start)}&end=${encodeURIComponent(eventWindow.end)}`),
    refetchInterval: SAFETY_REFETCH_MS,
    meta: { silentError: true },
  });
  useEffect(() => {
    // tasks may be switched off by policy (undefined): events still remind. Task reminders belong to the server (10.19)
    const dueOnly = (allTasks ?? []).filter((t) => !t.parentId).map((t) => ({ ...t, reminder: null, reminderByMail: false }));
    tasksRef.current = [...dueOnly, ...eventReminderItems(events ?? [], new Date())];
  }, [allTasks, events]);

  // Stable callback; reads data via refs (no stale closure in the interval)
  const check = useCallback(() => {
    const tasks = tasksRef.current;
    if (!tasks || !tabRole.isLeader()) return;
    const fires = dueReminders(tasks, new Date(), seen.current);
    for (const fire of fires) markSeen(seen.current, fire);
    if (fires.some((f) => f.kind === 'reminder')) saveNotifiedReminders(seen.current.reminders);
    for (const fire of fires) {
      showReminderToast(fire);
      tabRole.broadcast(reminderMessage(fire));
      if (fire.mail) void sendReminderMail(fire.subject, fire.taskId).catch(() => { /* best-effort */ });
    }
  }, []);

  useEffect(() => {
    const offLeader = tabRole.onLeaderChange((isLeader) => {
      if (!isLeader) return;
      // another tab may have fired reminders meanwhile (persisted in localStorage)
      for (const key of loadNotifiedReminders()) seen.current.reminders.add(key);
      check();
    });
    const offMessage = tabRole.onMessage((m) => {
      const fire = parseReminderMessage(m);
      if (fire && markSeen(seen.current, fire)) showReminderToast(fire);
    });
    return () => { offLeader(); offMessage(); };
  }, [check]);

  useEffect(() => {
    check();
    const id = setInterval(check, 30_000);
    return () => clearInterval(id);
  }, [check, allTasks, events]); // check immediately when the reminder items change
}
