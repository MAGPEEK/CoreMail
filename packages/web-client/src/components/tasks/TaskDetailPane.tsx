import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, Download, Paperclip, Plus, Star, Sun, Trash2, X } from 'lucide-react';
import toast from 'react-hot-toast';
import type { SharePerson, Task, TaskList } from '../../api/types.js';
import { AssigneeCard, TaskComments } from '../sharing/TaskSharing.js';
import { assigneeCandidates, canWrite, isShared } from '../../lib/sharing.js';
import { downloadFile } from '../../api/client.js';
import type { TaskOps } from '../../hooks/useTaskOps.js';
import { useWebmailFeatures } from '../../hooks/useWebmailFeatures.js';
import { PANE_CARD_CLASS } from '../../lib/paneLayout.js';
import { CategoryPicker, useCategoryDefs } from '../CategoryPicker.js';
import { RecurrenceField } from '../calendar/RecurrenceField.js';
import { RichNoteEditor } from './RichNoteEditor.js';
import { RoundCheck } from './TaskRow.js';
import { textToHtml } from './TaskForm.js';
import { subtasksOf } from '../../lib/taskItems.js';
import { formatSize } from '../../lib/composeRules.js';
import { toastError } from '../../lib/errors.js';
import { attachmentAccess, oversizedAttachment } from '../../lib/webmailFeatures.js';
import { isoToLocalInput, localInputToIso } from '../../lib/datetime.js';
import { sanitizeMailHtml } from '../../lib/mailHtml.js';
import { fmt, useT } from '../../i18n/useT.js';

const dayToIso = (d: string): string | null => (d ? `${d}T00:00:00.000Z` : null);
const FIELD = 'border border-line-strong rounded-md h-9 max-md:h-11 px-2 text-base bg-surface text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg min-w-0';
const LABEL = 'text-sm text-fg-muted';
const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg';
/** A full-width action row of a card ("Zu Mein Tag hinzufügen", "Datei hinzufügen"). */
const ACTION = `flex items-center gap-3 w-full h-10 max-md:h-11 px-2 rounded-lg text-base text-fg-muted hover:bg-surface-2 hover:text-fg transition-colors ${FOCUS}`;
const ICON_BTN = 'btn-icon max-md:min-w-11 max-md:min-h-11';
/** Server limit per task (409 TASK_ATTACHMENT_LIMIT); checked here first to save the upload. */
const MAX_FILES = 20;

/** One stacked card of the pane. */
function Card({ children, label }: { children: ReactNode; label?: string }) {
  return <section aria-label={label} className={`shrink-0 p-3 ${PANE_CARD_CLASS}`}>{children}</section>;
}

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
  /** 10.23: the list of the task (sharing, access). */
  list?: TaskList | undefined;
  color: string;
  ops: TaskOps;
  /** The user's local day (YYYY-MM-DD): what "Mein Tag" means today. */
  today: string;
  createdText: string;
  titleRef: React.RefObject<HTMLTextAreaElement | null>;
  onClose: () => void;
  onBack?: (() => void) | undefined;
  onDelete: () => void;
  onAllFields: () => void;
  onToggleDone: () => void;
}

/**
 * 10.19: the open task. Everything saves as you go (no Save button); the pane is keyed by the task id.
 * 10.21: stacked cards — title and steps, "Mein Tag", dates, categories, files, note.
 */
export function TaskDetailPane({
  className, task, tasks, lists, list, color, ops, today, createdText, titleRef, onClose, onBack, onDelete, onAllFields, onToggleDone,
}: Props) {
  const t = useT();
  const categoryDefs = useCategoryDefs();
  const content = useWebmailFeatures().content;
  const [title, setTitle] = useState(task.subject);
  const [note, setNote] = useState(task.bodyHtml ? sanitizeMailHtml(task.bodyHtml) : textToHtml(task.body ?? ''));
  const [newStep, setNewStep] = useState('');
  const [uploading, setUploading] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const { schedule, flush } = useAutosave((patch) => { void ops.patch(task.id, patch); });
  const steps = task.parentId ? [] : subtasksOf(tasks, task.id);
  const files = task.attachments ?? [];
  const done = task.status === 'COMPLETED';
  const writable = canWrite(list);
  const shared = isShared(list);
  const important = task.priority === 'HIGH';
  const inMyDay = task.myDayDate === today;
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

  const upload = async (picked: File[]) => {
    let count = files.length;
    for (const file of picked) {
      if (count >= MAX_FILES) { toast.error(t('tk_file_limit')); return; }
      if (attachmentAccess(file.name, content) === 'blocked') { toast.error(fmt(t('tk_file_blocked'), { name: file.name })); continue; }
      if (oversizedAttachment([file], content.maxUploadBytes) && content.maxUploadBytes !== null) {
        toast.error(fmt(t('compose_attachment_too_large'), { name: file.name, max: Math.max(1, Math.round(content.maxUploadBytes / 1024 / 1024)) }));
        continue;
      }
      setUploading((n) => n + 1);
      try { if (await ops.addFile(task.id, file)) count += 1; } finally { setUploading((n) => n - 1); }
    }
  };

  return (
    <section
      aria-label={t('tk_detail_label')}
      className={`flex flex-col gap-2 min-h-0 min-w-0 overflow-y-auto ${className}`}
      onKeyDown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) { flush(); onClose(); } }}
    >
      <Card>
        <div className="flex items-start gap-3">
          {onBack && (
            <button type="button" className={`${ICON_BTN} -ml-1`} onClick={onBack} aria-label={t('tk_back')}>
              <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
          <RoundCheck checked={done} color={color} label={t(done ? 'pim_mark_not_done' : 'pim_mark_done')} onToggle={onToggleDone} className="mt-1.5" disabled={!writable} />
          <textarea
            ref={titleRef}
            rows={1}
            value={title}
            aria-label={t('tk_title')}
            maxLength={500}
            readOnly={!writable}
            onChange={(e) => { setTitle(e.target.value.replace(/\n/g, ' ')); if (e.target.value.trim()) schedule({ subject: e.target.value.replace(/\n/g, ' ').trim() }); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
            onBlur={() => { if (!title.trim()) setTitle(task.subject); flush(); }}
            className={`flex-1 min-w-0 bg-transparent text-lg font-semibold leading-7 break-words resize-none overflow-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg rounded ${done ? 'line-through text-fg-subtle' : 'text-fg'}`}
          />
          <button
            type="button"
            aria-pressed={important}
            aria-label={t('tk_important')}
            title={t('tk_important')}
            disabled={!writable}
            onClick={() => patch({ priority: important ? 'NORMAL' : 'HIGH' })}
            className={`${ICON_BTN} ${important ? 'text-fg' : ''}`}
          >
            <Star size={16} strokeWidth={1.5} className={important ? 'fill-current text-accent-fg' : ''} aria-hidden="true" />
          </button>
          <button type="button" className={ICON_BTN} onClick={() => { flush(); onClose(); }} aria-label={t('tk_close')} title={t('tk_close')}>
            <X size={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>

        {!task.parentId && (
          <section aria-label={t('tk_steps')} className="mt-2">
            <ul className="flex flex-col">
              {steps.map((s) => (
                <li key={s.id} className="group flex items-center gap-3 min-h-10 max-md:min-h-11">
                  <RoundCheck checked={s.status === 'COMPLETED'} color={color}
                    label={t(s.status === 'COMPLETED' ? 'pim_mark_not_done' : 'pim_mark_done')}
                    disabled={!writable}
                    onToggle={() => { void ops.complete(s, s.status !== 'COMPLETED'); }} />
                  <input
                    defaultValue={s.subject}
                    aria-label={t('tk_step_name')}
                    readOnly={!writable}
                    maxLength={500}
                    onBlur={(e) => {
                      const v = e.currentTarget.value.trim();
                      if (!v) e.currentTarget.value = s.subject;
                      else if (v !== s.subject) void ops.patch(s.id, { subject: v });
                    }}
                    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                    className={`flex-1 min-w-0 bg-transparent text-base rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg ${s.status === 'COMPLETED' ? 'line-through text-fg-subtle' : 'text-fg'}`}
                  />
                  {writable && (
                    <button type="button" className={`${ICON_BTN} opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100`}
                      aria-label={t('tk_step_delete')} title={t('tk_step_delete')} onClick={() => { void ops.remove(s.id); }}>
                      <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />
                    </button>
                  )}
                </li>
              ))}
              {writable && <li className="flex items-center gap-3 min-h-10 max-md:min-h-11">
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
              </li>}
            </ul>
          </section>
        )}
      </Card>

      {shared && !task.parentId && (
        <Card label={t('as_assigned_label')}>
          <AssigneeCard
            assignee={task.assignee}
            candidates={assigneeCandidates(list)}
            canEdit={writable}
            onAssign={(p: SharePerson | null) => { void ops.assign(task.id, p); }}
          />
        </Card>
      )}

      <fieldset disabled={!writable} className="contents">
      {!task.parentId && (
        <Card>
          {inMyDay ? (
            <div className="flex items-center gap-3 min-h-10 max-md:min-h-11 px-2 text-base text-fg">
              <Sun size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
              <span className="flex-1 min-w-0 truncate">{t('tk_myday_added')}</span>
              <button type="button" className={ICON_BTN} aria-label={t('tk_myday_remove')} title={t('tk_myday_remove')} onClick={() => { void ops.setMyDay(task.id, null); }}>
                <X size={16} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>
          ) : (
            <button type="button" className={ACTION} onClick={() => { void ops.setMyDay(task.id, today); }}>
              <Sun size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />{t('tk_myday_add')}
            </button>
          )}
        </Card>
      )}

      <Card>
        <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-x-3 gap-y-3">
          <label htmlFor="tk-reminder" className={LABEL}>{t('tk_reminder')}</label>
          <div className="flex items-center gap-2">
            <input id="tk-reminder" type="datetime-local" value={task.reminder ? isoToLocalInput(task.reminder) : ''} className={`${FIELD} flex-1`}
              onChange={(e) => {
                const v = e.target.value;
                patch({ reminder: v ? localInputToIso(v) : null, reminderByMail: v ? task.reminderByMail : false }, { reminderFiredAt: null });
              }} />
            {task.reminder && (
              <button type="button" className={ICON_BTN} aria-label={t('tk_reminder_clear')} title={t('tk_reminder_clear')}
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

          <label htmlFor="tk-due" className={LABEL}>{t('tk_due')}</label>
          <div className="flex items-center gap-2">
            <input id="tk-due" type="date" value={task.dueDate?.slice(0, 10) ?? ''} className={`${FIELD} flex-1`}
              onChange={(e) => patch({ dueDate: dayToIso(e.target.value) })} />
            {task.dueDate && (
              <button type="button" className={ICON_BTN} aria-label={t('tk_due_clear')} title={t('tk_due_clear')} onClick={() => patch({ dueDate: null })}>
                <X size={16} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
          </div>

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
      </Card>

      {/* without any categories set up, the card would only show a setup hint */}
      {(categoryDefs.length > 0 || (task.categories?.length ?? 0) > 0) && (
        <Card>
          <CategoryPicker value={task.categories ?? []} onChange={(categories) => patch({ categories })} />
        </Card>
      )}

      {!task.parentId && (
        <Card label={t('tk_files')}>
          {files.length > 0 && (
            <ul className="flex flex-col mb-1">
              {files.map((f) => (
                <li key={f.id} className="flex items-center gap-2 min-h-10 max-md:min-h-11 px-2">
                  <Paperclip size={16} strokeWidth={1.5} className="shrink-0 text-fg-subtle" aria-hidden="true" />
                  <span className="flex-1 min-w-0 truncate text-base text-fg" title={f.filename}>{f.filename}</span>
                  <span className="shrink-0 text-sm text-fg-subtle tabular-nums">{formatSize(f.size)}</span>
                  <button type="button" className={ICON_BTN} aria-label={fmt(t('tk_file_download'), { name: f.filename })} title={fmt(t('tk_file_download'), { name: f.filename })}
                    onClick={() => { downloadFile(`/tasks/${task.id}/attachments/${f.id}`, f.filename).catch(toastError); }}>
                    <Download size={16} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                  <button type="button" className={ICON_BTN} aria-label={fmt(t('tk_file_remove'), { name: f.filename })} title={fmt(t('tk_file_remove'), { name: f.filename })}
                    onClick={() => { void ops.removeFile(task.id, f.id); }}>
                    <X size={16} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            tabIndex={-1}
            onChange={(e) => { const picked = [...(e.currentTarget.files ?? [])]; e.currentTarget.value = ''; void upload(picked); }}
          />
          <button type="button" className={ACTION} disabled={uploading > 0} onClick={() => fileRef.current?.click()}>
            <Plus size={16} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
            {uploading > 0 ? t('tk_file_uploading') : t('tk_file_add')}
          </button>
        </Card>
      )}

      <Card>
        <span className={`${LABEL} block mb-1`}>{t('tk_note')}</span>
        <RichNoteEditor html={note} label={t('tk_note')} readOnly={!writable} onChange={(html, text) => { setNote(html); schedule({ body: text, bodyHtml: html }); }} />
      </Card>
      </fieldset>

      {shared && !task.parentId && (
        <Card label={t('as_comments')}>
          <h3 className={`${LABEL} block mb-2`}>{t('as_comments')}</h3>
          <TaskComments taskId={task.id} canWrite={writable} />
        </Card>
      )}

      <footer className={`shrink-0 flex flex-wrap items-center gap-2 px-3 py-2 ${PANE_CARD_CLASS}`}>
        <p className="flex-1 min-w-0 text-sm text-fg-subtle truncate">{fmt(t('tk_created'), { when: createdText })}</p>
        {writable && <button type="button" className="btn-secondary text-sm max-md:min-h-11" onClick={() => { flush(); onAllFields(); }}>{t('tk_all_fields')}</button>}
        {writable && (
          <button type="button" className="btn-secondary text-sm max-md:min-h-11 inline-flex items-center gap-1.5 text-danger-fg" onClick={onDelete}>
            <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />{t('tk_delete')}
          </button>
        )}
      </footer>
    </section>
  );
}
