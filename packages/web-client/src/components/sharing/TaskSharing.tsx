import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2, UserPlus } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../../api/client.js';
import type { SharePerson, TaskComment } from '../../api/types.js';
import { Avatar } from '../Avatar.js';
import { ContextMenu } from '../ContextMenu.js';
import { personName } from '../../lib/sharing.js';
import { useRegional } from '../../store/preferences.js';
import { formatDateTime } from '../../lib/regionalFormat.js';
import { fmt, useT } from '../../i18n/useT.js';

/** 10.23: assignment and comments of a task in a shared list. */

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg';
const ICON_BTN = 'btn-icon max-md:min-w-11 max-md:min-h-11';

export interface AssigneeProps {
  assignee: SharePerson | null | undefined;
  candidates: SharePerson[];
  /** Owner and WRITE members assign; READ members only see. */
  canEdit: boolean;
  onAssign: (person: SharePerson | null) => void;
  /** Names the task for the button label. */
  taskName: string;
}

/** The assignee avatar of a task row; an unassigned task offers a muted "assign" button. */
export function AssigneeCell({ assignee, candidates, canEdit, onAssign, taskName }: AssigneeProps) {
  const t = useT();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const box = `justify-self-center shrink-0 w-8 h-8 max-md:w-11 max-md:h-11 inline-flex items-center justify-center rounded-full ${FOCUS}`;
  if (!assignee && !canEdit) return <span className="w-8 max-md:w-11" />;
  const open = (e: React.MouseEvent<HTMLButtonElement>) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom }); };
  const label = assignee ? fmt(t('as_assigned_to'), { name: personName(assignee) }) : fmt(t('as_assign_task'), { name: taskName });
  const body = assignee
    ? <Avatar seed={assignee.email} name={assignee.name} size="xs" />
    : <UserPlus size={16} strokeWidth={1.5} className="text-fg-subtle" aria-hidden="true" />;
  return (
    <>
      {canEdit ? (
        <button type="button" className={`${box} hover:bg-surface-3 transition-colors`} aria-haspopup="menu" aria-label={label} title={label} onClick={open}>{body}</button>
      ) : (
        <span className={box} role="img" aria-label={label} title={label}>{body}</span>
      )}
      {menu && <AssigneeMenu x={menu.x} y={menu.y} current={assignee ?? null} candidates={candidates} onAssign={onAssign} onClose={() => setMenu(null)} />}
    </>
  );
}

function AssigneeMenu({ x, y, current, candidates, onAssign, onClose }: {
  x: number; y: number; current: SharePerson | null; candidates: SharePerson[]; onAssign: (p: SharePerson | null) => void; onClose: () => void;
}) {
  const t = useT();
  return (
    <ContextMenu
      x={x}
      y={y}
      autoFocus
      onClose={onClose}
      items={[
        { label: t('as_nobody'), checked: !current, onClick: () => onAssign(null) },
        ...candidates.map((p) => ({ label: personName(p), checked: current?.id === p.id, onClick: () => onAssign(p) })),
      ]}
    />
  );
}

/** Card "Zugewiesen an": the assignee and a picker (owner and members of the list). */
export function AssigneeCard({ assignee, candidates, canEdit, onAssign }: Omit<AssigneeProps, 'taskName'>) {
  const t = useT();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  return (
    <div className="flex items-center gap-3 min-h-10 max-md:min-h-11">
      <span className="w-24 shrink-0 text-sm text-fg-muted">{t('as_assigned_label')}</span>
      {canEdit ? (
        <button
          type="button"
          aria-haspopup="menu"
          aria-label={t('as_assigned_label')}
          onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom }); }}
          className={`flex-1 min-w-0 flex items-center gap-2 h-9 max-md:h-11 px-2 rounded-lg text-base hover:bg-surface-2 transition-colors text-left ${FOCUS}`}
        >
          {assignee && <Avatar seed={assignee.email} name={assignee.name} size="xs" />}
          <span className={`truncate ${assignee ? 'text-fg' : 'text-fg-subtle'}`}>{assignee ? personName(assignee) : t('as_nobody')}</span>
        </button>
      ) : (
        <span className="flex-1 min-w-0 flex items-center gap-2 text-base">
          {assignee && <Avatar seed={assignee.email} name={assignee.name} size="xs" />}
          <span className={`truncate ${assignee ? 'text-fg' : 'text-fg-subtle'}`}>{assignee ? personName(assignee) : t('as_nobody')}</span>
        </span>
      )}
      {menu && <AssigneeMenu x={menu.x} y={menu.y} current={assignee ?? null} candidates={candidates} onAssign={onAssign} onClose={() => setMenu(null)} />}
    </div>
  );
}

/** Card "Kommentare": plain text, newest last; the input shows for owner and WRITE members. */
export function TaskComments({ taskId, canWrite }: { taskId: string; canWrite: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const regional = useRegional();
  const [text, setText] = useState('');
  const key = ['tasks', 'comments', taskId] as const;
  const comments = useQuery({ queryKey: key, queryFn: () => api.get<TaskComment[]>(`/tasks/${taskId}/comments`) });
  const after = () => { void qc.invalidateQueries({ queryKey: key }); };
  const add = useMutation({
    mutationFn: (body: string) => api.post(`/tasks/${taskId}/comments`, { body }),
    onSuccess: () => { setText(''); after(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/tasks/${taskId}/comments/${id}`),
    onSuccess: after,
    onError: (e: Error) => toast.error(e.message),
  });
  const send = () => { const body = text.trim(); if (body && !add.isPending) add.mutate(body); };
  const items = comments.data ?? [];
  return (
    <div className="flex flex-col gap-2">
      {items.length > 0 && (
        <ul className="flex flex-col gap-3">
          {items.map((c) => (
            <li key={c.id} className="group flex items-start gap-3">
              <Avatar seed={c.author?.email ?? c.id} name={c.author?.name} size="xs" className="mt-0.5" />
              <div className="min-w-0 flex-1">
                <p className="text-sm text-fg-subtle truncate">
                  <span className="font-medium text-fg-muted">{c.author ? personName(c.author) : t('as_author_gone')}</span>
                  {' · '}{formatDateTime(new Date(c.createdAt), regional)}
                </p>
                <p className="text-base text-fg whitespace-pre-wrap break-words">{c.body}</p>
              </div>
              {c.canDelete && (
                <button type="button" className={`${ICON_BTN} opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100`}
                  aria-label={t('as_comment_delete')} title={t('as_comment_delete')} onClick={() => remove.mutate(c.id)}>
                  <Trash2 size={16} strokeWidth={1.5} aria-hidden="true" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {comments.isSuccess && items.length === 0 && !canWrite && <p className="text-base text-fg-subtle">{t('as_comments_none')}</p>}
      {canWrite && (
        <textarea
          rows={2}
          value={text}
          maxLength={4000}
          aria-label={t('as_comment_add')}
          placeholder={t('as_comment_add')}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
          className={`w-full resize-none rounded-md border border-line-strong bg-surface px-2 py-1.5 text-base text-fg placeholder-fg-subtle ${FOCUS}`}
        />
      )}
    </div>
  );
}
