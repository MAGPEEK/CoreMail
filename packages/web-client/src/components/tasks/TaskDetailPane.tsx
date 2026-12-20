import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, Flag, Plus, Trash2, X } from 'lucide-react';
import type { Task, TaskList } from '../../api/types.js';
import type { TaskOps } from '../../hooks/useTaskOps.js';
import { PaneCard } from '../PaneCard.js';
import { CategoryPicker } from '../CategoryPicker.js';
import { RecurrenceField } from '../calendar/RecurrenceField.js';
import { RichNoteEditor } from './RichNoteEditor.js';
import { RoundCheck } from './TaskRow.js';
import { textToHtml } from './TaskForm.js';
import { subtasksOf } from '../../lib/taskItems.js';
import { isoToLocalInput, localInputToIso } from '../../lib/datetime.js';
import { sanitizeMailHtml } from '../../lib/mailHtml.js';
import { fmt, useT } from '../../i18n/useT.js';

const dayToIso = (d: string): string | null => (d ? `${d}T00:00:00.000Z` : null);
const FIELD = 'border border-line-strong rounded-md h-9 px-2 text-base bg-surface text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg min-w-0';
const LABEL = 'text-sm text-fg-muted';

/** Collects field changes and sends them once, 600 ms after the last one, on blur, and when the pane closes. */
function useAutosave(send: (patch: Record<string, unknown>) => void) {
  const sendRef = useRef(send);
  sendRef.current = send;
  const pending = useRef<Record<string, unknown>>({});
  const timer = useRef<number | undefined>(undefined);
  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    const patch = pending.current;
    pending.current = {};
    if (Object.keys(patch).length) sendRef.current(patch);
  }, []);
  const schedule = useCallback((patch: Record<string, unknown>) => {
    pending.current = { ...pending.current, ...patch };
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, 600);
  }, [flush]);
  useEffect(() => flush, [flush]);
  return { schedule, flush };
}

interface Props {
  className: string;
  task: Task;
  tasks: Task[];
  lists: TaskList[];
  color: string;
  ops: TaskOps;
  today: string;
  createdText: string;
  titleRef: React.RefObject<HTMLTextAreaElement | null>;
  onClose: () => void;
  onBack?: (() => void) | undefined;
  onDelete: () => void;
  onAllFields: () => void;
  onToggleDone: () => void;
}

/** 10.19: the open task. Everything saves as you go (no Save button); the pane is keyed by the task id. */
export function TaskDetailPane({
  className, task, tasks, lists, color, ops, today, createdText, titleRef, onClose, onBack, onDelete, onAllFields, onToggleDone,
}: Props) {
  const t = useT();
  const [title, setTitle] = useState(task.subject);
  const [note, setNote] = useState(task.bodyHtml ? sanitizeMailHtml(task.bodyHtml) : textToHtml(task.body ?? ''));
  const [newStep, setNewStep] = useState('');
  const { schedule, flush } = useAutosave((patch) => { void ops.patch(task.id, patch); });
  const steps = task.parentId ? [] : subtasksOf(tasks, task.id);
  const done = task.status === 'COMPLETED';
  // grow with the text so a long title wraps instead of being cut off
  useLayoutEffect(() => {
    const el = titleRef.current;
    if (el) { el.style.height = 'auto'; el.style.height = `${el.scrollHeight}px`; }
  }, [title, titleRef]);
  const patch = (p: Record<string, unknown>, local?: Partial<Task>) => { void ops.patch(task.id, p, local); };

  const addStep = () => {
    const subject = newStep.trim();
    if (!subject) return;
    setNewStep('');
    void ops.create({ subject, parentId: task.id, listId: task.listId });
  };

  return (
    <PaneCard label={t('tk_detail_label')} className={className}>
      <div
        className="flex-1 min-h-0 overflow-y-auto"
        onKeyDown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) { flush(); onClose(); } }}
      >
        <div className="flex items-center gap-1 px-3 pt-3">
          {onBack && (
            <button type="button" className="btn-icon" onClick={onBack} aria-label={t('tk_back')}>
              <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
          <div className="flex-1" />
          <button
            type="button"
            aria-pressed={task.priority === 'HIGH'}
            aria-label={t('tk_important')}
            title={t('tk_important')}
            onClick={() => patch({ priority: task.priority === 'HIGH' ? 'NORMAL' : 'HIGH' })}
            className={`btn-icon ${task.priority === 'HIGH' ? 'bg-surface-3 text-fg' : ''}`}
          >
            <Flag size={16} strokeWidth={1.5} className={task.priority === 'HIGH' ? 'fill-current' : ''} aria-hidden="true" />
          </button>
          <button type="button" className="btn-icon" onClick={() => { flush(); onClose(); }} aria-label={t('tk_close')} title={t('tk_close')}>
            <X size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>

        <div className="px-4 pt-2 pb-4 flex flex-col gap-5">
          <div className="flex items-start gap-3">
            <RoundCheck checked={done} color={color} label={t(done ? 'pim_mark_not_done' : 'pim_mark_done')} onToggle={onToggleDone} className="mt-1" />
            <textarea
              ref={titleRef}
              rows={1}
              value={title}
              aria-label={t('tk_title')}
              maxLength={500}
              onChange={(e) => { setTitle(e.target.value.replace(/\n/g, ' ')); if (e.target.value.trim()) schedule({ subject: e.target.value.replace(/\n/g, ' ').trim() }); }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
              onBlur={() => { if (!title.trim()) setTitle(task.subject); flush(); }}
              className={`flex-1 min-w-0 bg-transparent text-lg font-semibold leading-7 break-words resize-none overflow-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg rounded ${done ? 'line-through text-fg-subtle' : 'text-fg'}`}
            />
          </div>

          {!task.parentId && (
            <section aria-label={t('tk_steps')}>
              <h3 className={`${LABEL} mb-1`}>{t('tk_steps')}</h3>
              <ul className="flex flex-col">
                {steps.map((s) => (
                  <li key={s.id} className="group flex items-center gap-3 min-h-10">
                    <RoundCheck checked={s.status === 'COMPLETED'} color={color}
                      label={t(s.status === 'COMPLETED' ? 'pim_mark_not_done' : 'pim_mark_done')}
                      onToggle={() => { void ops.complete(s, s.status !== 'COMPLETED'); }} />
                    <input
                      defaultValue={s.subject}
                      aria-label={t('tk_step_name')}
                      maxLength={500}
                      onBlur={(e) => {
                        const v = e.currentTarget.value.trim();
                        if (!v) e.currentTarget.value = s.subject;
                        else if (v !== s.subject) void ops.patch(s.id, { subject: v });
                      }}
                      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                      className={`flex-1 min-w-0 bg-transparent text-base rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg ${s.status === 'COMPLETED' ? 'line-through text-fg-subtle' : 'text-fg'}`}
                    />
                    <button type="button" className="btn-icon opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                      aria-label={t('tk_step_delete')} title={t('tk_step_delete')} onClick={() => { void ops.remove(s.id); }}>
                      <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />
                    </button>
                  </li>
                ))}
                <li className="flex items-center gap-3 min-h-10">
                  <Plus size={16} strokeWidth={1.5} className="shrink-0 mx-0.5 text-fg-subtle" aria-hidden="true" />
                  <input
                    value={newStep}
                    aria-label={t('tk_step_add')}
                    placeholder={t('tk_step_add')}
                    maxLength={500}
                    onChange={(e) => setNewStep(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addStep(); } }}
                    className="flex-1 min-w-0 bg-transparent text-base text-fg placeholder-fg-subtle rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg"
                  />
                </li>
              </ul>
            </section>
          )}

          <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-x-3 gap-y-3 border-t border-line pt-4">
            <label htmlFor="tk-due" className={LABEL}>{t('tk_due')}</label>
            <div className="flex items-center gap-2">
              <input id="tk-due" type="date" value={task.dueDate?.slice(0, 10) ?? ''} className={`${FIELD} flex-1`}
                onChange={(e) => patch({ dueDate: dayToIso(e.target.value) })} />
              {task.dueDate && (
                <button type="button" className="btn-icon" aria-label={t('tk_due_clear')} title={t('tk_due_clear')} onClick={() => patch({ dueDate: null })}>
                  <X size={16} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
            </div>

            <label htmlFor="tk-reminder" className={LABEL}>{t('tk_reminder')}</label>
            <div className="flex items-center gap-2">
              <input id="tk-reminder" type="datetime-local" value={task.reminder ? isoToLocalInput(task.reminder) : ''} className={`${FIELD} flex-1`}
                onChange={(e) => {
                  const v = e.target.value;
                  patch({ reminder: v ? localInputToIso(v) : null, reminderByMail: v ? task.reminderByMail : false }, { reminderFiredAt: null });
                }} />
              {task.reminder && (
                <button type="button" className="btn-icon" aria-label={t('tk_reminder_clear')} title={t('tk_reminder_clear')}
                  onClick={() => patch({ reminder: null, reminderByMail: false })}>
                  <X size={16} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
            </div>
            {task.reminder && (
              <>
                <span />
                <label className="inline-flex items-center gap-2 text-base text-fg-muted">
                  <input type="checkbox" className="rounded" checked={task.reminderByMail}
                    onChange={(e) => patch({ reminderByMail: e.target.checked })} />
                  {t('tk_reminder_mail')}
                </label>
              </>
            )}

            {!task.parentId && (
              <>
                <span className={`${LABEL} self-start pt-2`}>{t('tk_repeat')}</span>
                <RecurrenceField
                  bare
                  date={task.dueDate?.slice(0, 10) || today}
                  rrule={task.rrule ?? null}
                  onChange={(rrule) => patch({ rrule, ...(rrule && !task.dueDate ? { dueDate: dayToIso(today) } : {}) })}
                />
              </>
            )}

            <label htmlFor="tk-list" className={LABEL}>{t('tk_list')}</label>
            <select id="tk-list" value={task.listId ?? ''} className={FIELD}
              onChange={(e) => { if (e.target.value) void ops.move(task.id, e.target.value); }}>
              {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </div>

          <CategoryPicker value={task.categories ?? []} onChange={(categories) => patch({ categories })} />

          <div>
            <span className={`${LABEL} block mb-1`}>{t('tk_note')}</span>
            <RichNoteEditor html={note} label={t('tk_note')} onChange={(html, text) => { setNote(html); schedule({ body: text, bodyHtml: html }); }} />
          </div>
        </div>
      </div>

      <footer className="shrink-0 flex items-center gap-2 border-t border-line px-4 py-3">
        <p className="flex-1 min-w-0 text-sm text-fg-subtle truncate">{fmt(t('tk_created'), { when: createdText })}</p>
        <button type="button" className="btn-secondary text-sm" onClick={() => { flush(); onAllFields(); }}>{t('tk_all_fields')}</button>
        <button type="button" className="btn-secondary text-sm inline-flex items-center gap-1.5 text-danger-fg" onClick={onDelete}>
          <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />{t('tk_delete')}
        </button>
      </footer>
    </PaneCard>
  );
}
