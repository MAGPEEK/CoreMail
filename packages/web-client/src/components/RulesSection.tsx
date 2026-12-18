import { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  DndContext, closestCenter, KeyboardSensor, PointerSensor,
  useSensor, useSensors, type DragEndEvent,
} from '@dnd-kit/core';
import {
  arrayMove, SortableContext, sortableKeyboardCoordinates,
  useSortable, verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  Plus, Pencil, Trash2, GripVertical, Play, CheckCircle2,
  ListFilter, AlertCircle,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { fmt, translate, useT } from '../i18n/useT.js';
import { confirmDialog } from '../lib/confirm.js';
import { queryView } from '../lib/queryView.js';
import { QueryState } from './QueryState.js';
import { RuleEditorModal } from './RuleEditorModal.js';
import type { MailRule, RuleAction, RuleCondition } from '../api/rule-types.js';

function summarizeConditions(rule: MailRule): string {
  const t = translate;
  if (rule.conditions.length === 0) return t('rules_all_messages');
  const parts = rule.conditions.slice(0, 2).map((c) => {
    switch (c.field) {
      case 'from':     return fmt(t('rules_sum_from'), { v: String(c.value) });
      case 'to':       return fmt(t('rules_sum_to'), { v: String(c.value) });
      case 'subject':  return fmt(t('rules_sum_subject'), { v: String(c.value) });
      case 'body':     return fmt(t('rules_sum_body'), { v: String(c.value) });
      case 'hasAttachment': return t('rules_sum_attachment');
      case 'size':     return fmt(t('rules_sum_size'), { op: c.operator, v: String(c.value) });
      case 'sentOnlyToMe': return t('rules_sum_only_me');
      default:         return `${c.field} ${c.operator}`;
    }
  });
  const more = rule.conditions.length - 2 > 0 ? ` +${rule.conditions.length - 2}` : '';
  return parts.join(rule.matchAll ? ` ${t('rules_and')} ` : ` ${t('rules_or')} `) + more;
}

function summarizeActions(actions: RuleAction[]): string {
  const t = translate;
  return actions.slice(0, 2).map((a) => {
    switch (a.type) {
      case 'moveTo':       return t('rules_act_move');
      case 'copyTo':       return t('rules_act_copy');
      case 'delete':       return t('rules_act_delete');
      case 'hardDelete':   return t('rules_act_hard_delete');
      case 'markRead':     return t('rules_act_read');
      case 'markFlagged':  return t('rules_act_flag');
      case 'pin':          return t('rules_act_pin');
      case 'categorize':   return t('rules_act_categorize');
      case 'forward':      return fmt(t('rules_act_forward'), { v: a.address });
      case 'redirect':     return fmt(t('rules_act_redirect'), { v: a.address });
      case 'markJunk':     return t('rules_act_junk');
      case 'setImportance':return fmt(t('rules_act_importance'), { v: a.value });
    }
  }).join(', ') + (actions.length > 2 ? ` +${actions.length - 2}` : '');
}

function SortableRuleRow({ rule, onEdit, onRunNow }: {
  rule: MailRule;
  onEdit: (r: MailRule) => void;
  onRunNow: (r: MailRule) => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: rule.id });

  const toggle = useMutation({
    mutationFn: () => api.patch<MailRule>(`/user/rules/${rule.id}/toggle`, {}),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['rules'] }),
  });
  const remove = useMutation({
    mutationFn: () => api.delete(`/user/rules/${rule.id}`),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['rules'] }); toast.success(t('rules_deleted')); },
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`flex items-center gap-3 px-3 py-2.5 border-b border-line group ${
        rule.enabled ? '' : 'bg-surface-2'
      } hover:bg-surface-2 transition-colors`}
    >
      <button aria-label={t('rules_reorder')}
        {...attributes}
        {...listeners}
        className="cursor-grab active:cursor-grabbing text-fg-subtle hover:text-fg"
        title={t('rules_reorder')}
      >
        <GripVertical size={16} />
      </button>

      <button
        type="button"
        role="switch"
        aria-checked={rule.enabled}
        aria-label={t('rules_active')}
        onClick={() => toggle.mutate()}
        className={`shrink-0 w-9 h-5 rounded-full transition-colors ${
          rule.enabled ? 'bg-accent' : 'bg-line-strong'
        }`}
        title={rule.enabled ? t('rules_disable') : t('rules_enable')}
      >
        <span className={`block w-4 h-4 rounded-full bg-surface transition-transform ${
          rule.enabled ? 'translate-x-4' : 'translate-x-0.5'
        }`} />
      </button>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <p className="font-medium text-sm text-fg truncate" title={rule.name}>{rule.name}</p>
          {rule.stopProcessing && (
            <span title={t('rules_stop_tip')} className="text-[10px] px-1.5 py-0.5 rounded bg-warning-bg text-warning-fg">{t('rules_stop_badge')}</span>
          )}
        </div>
        <p className="text-xs text-fg-subtle truncate" title={`${t('rules_if')} ${summarizeConditions(rule)} → ${t('rules_then')} ${summarizeActions(rule.actions)}`}>
          <span className="text-fg-subtle">{t('rules_if')}</span> {summarizeConditions(rule)}
          <span className="mx-1.5 text-fg-subtle">→</span>
          <span className="text-fg-subtle">{t('rules_then')}</span> {summarizeActions(rule.actions)}
        </p>
      </div>

      <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity">
        <button aria-label={t('rules_run_now')} onClick={() => onRunNow(rule)} className="btn-ghost p-1.5" title={t('rules_run_now')}>
          <Play size={13} />
        </button>
        <button aria-label={t('edit')} onClick={() => onEdit(rule)} className="btn-ghost p-1.5" title={t('edit')}>
          <Pencil size={13} />
        </button>
        <button aria-label={t('delete')}
          onClick={async () => { if (await confirmDialog({ title: fmt(t('confirm_rule_delete_title'), { name: rule.name }), message: t('confirm_rule_delete_body'), confirmLabel: t('confirm_delete') })) remove.mutate(); }}
          className="btn-ghost p-1.5 text-danger-fg hover:bg-danger-bg"
          title={t('delete')}
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
}

export function RulesSection() {
  const t = useT();
  const qc = useQueryClient();
  const [editor, setEditor] = useState<{ open: boolean; rule: MailRule | null }>({ open: false, rule: null });

  const rulesQuery = useQuery<MailRule[]>({
    queryKey: ['rules'],
    queryFn: () => api.get<MailRule[]>('/user/rules'),
  });
  const rules = useMemo(() => rulesQuery.data ?? [], [rulesQuery.data]);
  const view = queryView(rulesQuery, rules.length);

  const reorder = useMutation({
    mutationFn: (ids: string[]) => api.post('/user/rules/reorder', { ids }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['rules'] }),
  });

  const runNow = useMutation({
    mutationFn: (id: string) => api.post<{ scanned: number; matched: number; moved: number; flagged: number }>(`/user/rules/${id}/run-now`, {}),
    onSuccess: (r) => toast.success(fmt(t('rules_run_done'), { matched: r.matched, scanned: r.scanned, moved: r.moved })),
    onError: () => toast.error(t('rules_run_failed')),
  });

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const sortedIds = useMemo(() => rules.map((r) => r.id), [rules]);

  const handleDragEnd = (e: DragEndEvent) => {
    const { active, over } = e;
    if (!over || active.id === over.id) return;
    const oldIdx = sortedIds.indexOf(active.id as string);
    const newIdx = sortedIds.indexOf(over.id as string);
    const newOrder = arrayMove(sortedIds, oldIdx, newIdx);
    qc.setQueryData<MailRule[]>(['rules'], (old) => {
      if (!old) return old;
      const map = new Map(old.map((r) => [r.id, r]));
      return newOrder.map((id) => map.get(id)!).filter(Boolean);
    });
    reorder.mutate(newOrder);
  };

  return (
    <section className="max-w-4xl">
      <div className="flex items-start justify-between gap-3 mb-2">
        <div>
          <h2 className="text-lg font-semibold text-fg flex items-center gap-2">
            <ListFilter size={18} aria-hidden="true" /> {t('section_rules')}
          </h2>
          <p className="text-sm text-fg-subtle mt-1">{t('rules_intro')}</p>
        </div>
        <button
          onClick={() => setEditor({ open: true, rule: null })}
          className="btn-primary text-sm shrink-0 whitespace-nowrap px-4"
        >
          <Plus size={14} /> {t('rules_new')}
        </button>
      </div>

      {view !== 'data' ? (
        <div className="mt-4 border border-line rounded-lg flex">
          <QueryState view={view} onRetry={() => { void rulesQuery.refetch(); }} rows={3}
            emptyText={t('rules_empty')}
            emptyAction={{ label: t('rules_new'), icon: <Plus size={14} />, onClick: () => setEditor({ open: true, rule: null }) }} />
        </div>
      ) : (
        <div className="mt-4 border border-line rounded-lg overflow-hidden bg-surface">
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
            <SortableContext items={sortedIds} strategy={verticalListSortingStrategy}>
              {rules.map((rule) => (
                <SortableRuleRow
                  key={rule.id}
                  rule={rule}
                  onEdit={(r) => setEditor({ open: true, rule: r })}
                  onRunNow={(r) => runNow.mutate(r.id)}
                />
              ))}
            </SortableContext>
          </DndContext>
        </div>
      )}

      <div className="mt-6 px-4 py-3 bg-info-bg border border-info-line rounded-lg flex gap-2.5 text-sm">
        <AlertCircle size={16} className="text-accent-fg shrink-0 mt-0.5" />
        <p className="text-accent-fg leading-relaxed">
          <CheckCircle2 size={12} className="inline mr-1" aria-hidden="true" />{t('rules_stop_hint')}
        </p>
      </div>

      {editor.open && (
        <RuleEditorModal
          rule={editor.rule}
          onClose={() => setEditor({ open: false, rule: null })}
          onSaved={() => {
            qc.invalidateQueries({ queryKey: ['rules'] });
            setEditor({ open: false, rule: null });
          }}
        />
      )}
    </section>
  );
}

// Type re-exports for parent imports
export type { MailRule, RuleAction, RuleCondition };
