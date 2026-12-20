import { useState, useEffect } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { X, Plus, Trash2, Save, ChevronDown, ChevronUp, Info } from 'lucide-react';
import { Modal } from './Modal.js';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import type {
  MailRule, RuleCondition, RuleAction, RuleField, RuleOperator, RulePreset,
} from '../api/rule-types.js';
import type { Folder, Category } from '../api/types.js';
import { useWebmailFeatures } from '../hooks/useWebmailFeatures.js';
import { fmt, useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { NumberInput } from './NumberInput.js';

interface Props {
  rule: MailRule | null;            // null = new rule
  preset?: RulePreset;              // Prefill when creating from a mail
  onClose: () => void;
  onSaved: () => void;
}

// ── Labels ────────────────────────────────────────────────────────────────────
const FIELD_LABEL: Record<RuleField, TranslationKey> = {
  from:          'dlg_rf_from',
  to:            'dlg_rf_to',
  cc:            'dlg_rf_cc',
  bcc:           'dlg_rf_bcc',
  recipient:     'dlg_rf_recipient',
  subject:       'dlg_rf_subject',
  body:          'dlg_rf_body',
  hasAttachment: 'dlg_rf_attachment',
  size:          'dlg_rf_size',
  importance:    'dlg_rf_importance',
  sentOnlyToMe:  'dlg_rf_only_me',
};

const OP_LABEL: Record<RuleOperator, TranslationKey> = {
  contains:    'dlg_ro_contains',
  notContains: 'dlg_ro_not_contains',
  equals:      'dlg_ro_equals',
  notEquals:   'dlg_ro_not_equals',
  startsWith:  'dlg_ro_starts',
  endsWith:    'dlg_ro_ends',
  regex:       'dlg_ro_regex',
  greaterThan: 'dlg_ro_gt',
  lessThan:    'dlg_ro_lt',
  is:          'dlg_ro_is',
};

const ACTION_LABEL: Record<RuleAction['type'], TranslationKey> = {
  moveTo:        'dlg_ra_move',
  copyTo:        'dlg_ra_copy',
  delete:        'dlg_ra_delete',
  hardDelete:    'dlg_ra_hard_delete',
  markRead:      'dlg_ra_read',
  markFlagged:   'dlg_ra_flag',
  pin:           'dlg_ra_pin',
  categorize:    'dlg_ra_categorize',
  forward:       'dlg_ra_forward',
  redirect:      'dlg_ra_redirect',
  markJunk:      'dlg_ra_junk',
  setImportance: 'dlg_ra_importance',
};

// Fields grouped by value type (for operator/input selection)
const NUM_FIELDS:  RuleField[] = ['size'];
const BOOL_FIELDS: RuleField[] = ['hasAttachment', 'sentOnlyToMe'];
const ENUM_FIELDS: RuleField[] = ['importance'];

function defaultOperator(field: RuleField): RuleOperator {
  if (NUM_FIELDS.includes(field)) return 'greaterThan';
  if (BOOL_FIELDS.includes(field)) return 'is';
  if (ENUM_FIELDS.includes(field)) return 'equals';
  return 'contains';
}

function operatorsFor(field: RuleField): RuleOperator[] {
  if (NUM_FIELDS.includes(field))  return ['equals', 'notEquals', 'greaterThan', 'lessThan'];
  if (BOOL_FIELDS.includes(field)) return ['is'];
  if (ENUM_FIELDS.includes(field)) return ['equals', 'notEquals'];
  return ['contains', 'notContains', 'equals', 'notEquals', 'startsWith', 'endsWith', 'regex'];
}

// ── Condition-Row ─────────────────────────────────────────────────────────────
function ConditionRow({ value, onChange, onRemove }: {
  value: RuleCondition;
  onChange: (next: RuleCondition) => void;
  onRemove: () => void;
}) {
  const t = useT();
  const ops = operatorsFor(value.field);

  return (
    <div className="flex items-center gap-2 mb-1.5">
      <select
        value={value.field}
        onChange={(e) => {
          const newField = e.target.value as RuleField;
          onChange({ field: newField, operator: defaultOperator(newField), value: BOOL_FIELDS.includes(newField) ? true : '' });
        }}
        className="text-sm border border-line-strong rounded px-2 py-1.5 min-w-[10rem]"
      >
        {Object.entries(FIELD_LABEL).map(([k, v]) => <option key={k} value={k}>{t(v)}</option>)}
      </select>

      <select
        value={value.operator}
        onChange={(e) => onChange({ ...value, operator: e.target.value as RuleOperator })}
        className="text-sm border border-line-strong rounded px-2 py-1.5 min-w-[8.5714rem]"
      >
        {ops.map((op) => <option key={op} value={op}>{t(OP_LABEL[op])}</option>)}
      </select>

      {BOOL_FIELDS.includes(value.field) ? (
        <select
          value={String(value.value)}
          onChange={(e) => onChange({ ...value, value: e.target.value === 'true' })}
          className="text-sm border border-line-strong rounded px-2 py-1.5"
        >
          <option value="true">{t('dlg_yes')}</option>
          <option value="false">{t('dlg_no')}</option>
        </select>
      ) : ENUM_FIELDS.includes(value.field) ? (
        <select
          value={String(value.value)}
          onChange={(e) => onChange({ ...value, value: e.target.value })}
          className="text-sm border border-line-strong rounded px-2 py-1.5"
        >
          <option value="high">{t('dlg_imp_high')}</option>
          <option value="normal">{t('dlg_imp_normal')}</option>
          <option value="low">{t('dlg_imp_low')}</option>
        </select>
      ) : NUM_FIELDS.includes(value.field) ? (
        <NumberInput
          value={Number(value.value) || 0}
          onValueChange={(n) => onChange({ ...value, value: n })}
          className="flex-1 text-sm border border-line-strong rounded px-2 py-1.5"
          placeholder={t('dlg_rule_bytes')}
        />
      ) : (
        <input
          type="text"
          value={String(value.value)}
          onChange={(e) => onChange({ ...value, value: e.target.value })}
          className="flex-1 text-sm border border-line-strong rounded px-2 py-1.5"
          placeholder={t('dlg_rule_value_ph')}
        />
      )}

      <button aria-label={t('dlg_rule_cond_remove')}
        onClick={onRemove}
        className="p-1.5 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded"
        title={t('dlg_rule_cond_remove')}
      >
        <Trash2 size={14} />
      </button>
    </div>
  );
}

// ── Action-Row ────────────────────────────────────────────────────────────────
function ActionRow({ value, onChange, onRemove, folders, categories }: {
  value: RuleAction;
  onChange: (next: RuleAction) => void;
  onRemove: () => void;
  folders: Folder[];
  categories: Category[];
}) {
  const t = useT();
  const changeType = (type: RuleAction['type']) => {
    switch (type) {
      case 'moveTo':
      case 'copyTo':       onChange({ type, folderId: folders[0]?.id ?? '' });   break;
      case 'categorize':   onChange({ type, categoryId: categories[0]?.id ?? '' }); break;
      case 'forward':
      case 'redirect':     onChange({ type, address: '' });                       break;
      case 'setImportance': onChange({ type, value: 'high' });                    break;
      default:             onChange({ type } as RuleAction);
    }
  };

  return (
    <div className="flex items-center gap-2 mb-1.5">
      <select
        value={value.type}
        onChange={(e) => changeType(e.target.value as RuleAction['type'])}
        className="text-sm border border-line-strong rounded px-2 py-1.5 min-w-[14.2857rem]"
      >
        {Object.entries(ACTION_LABEL).map(([k, v]) => <option key={k} value={k}>{t(v)}</option>)}
      </select>

      {(value.type === 'moveTo' || value.type === 'copyTo') && (
        <select
          value={value.folderId}
          onChange={(e) => onChange({ ...value, folderId: e.target.value })}
          className="flex-1 text-sm border border-line-strong rounded px-2 py-1.5"
        >
          <option value="">{t('dlg_rule_pick_folder')}</option>
          {folders.map((f) => <option key={f.id} value={f.id}>{f.displayName ?? f.name}</option>)}
        </select>
      )}

      {value.type === 'categorize' && (
        <select
          value={value.categoryId}
          onChange={(e) => onChange({ ...value, categoryId: e.target.value })}
          className="flex-1 text-sm border border-line-strong rounded px-2 py-1.5"
        >
          <option value="">{t('dlg_rule_pick_category')}</option>
          {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      )}

      {(value.type === 'forward' || value.type === 'redirect') && (
        <input
          type="email"
          value={value.address}
          onChange={(e) => onChange({ ...value, address: e.target.value })}
          placeholder={t('dlg_rule_address_ph')}
          className="flex-1 text-sm border border-line-strong rounded px-2 py-1.5"
        />
      )}

      {value.type === 'setImportance' && (
        <select
          value={value.value}
          onChange={(e) => onChange({ ...value, value: e.target.value as 'high' | 'normal' | 'low' })}
          className="flex-1 text-sm border border-line-strong rounded px-2 py-1.5"
        >
          <option value="high">{t('dlg_imp_high')}</option>
          <option value="normal">{t('dlg_imp_normal')}</option>
          <option value="low">{t('dlg_imp_low')}</option>
        </select>
      )}

      <button aria-label={t('dlg_rule_act_remove')}
        onClick={onRemove}
        className="p-1.5 text-fg-subtle hover:text-danger-fg hover:bg-danger-bg rounded"
        title={t('dlg_rule_act_remove')}
      >
        <Trash2 size={14} />
      </button>
    </div>
  );
}

// ── Editor-Modal ──────────────────────────────────────────────────────────────
export function RuleEditorModal({ rule, preset, onClose, onSaved }: Props) {
  const t = useT();
  const isNew = rule === null;

  const [name, setName] = useState(rule?.name ?? '');
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [matchAll, setMatchAll] = useState(rule?.matchAll ?? true);
  const [stopProcessing, setStopProcessing] = useState(rule?.stopProcessing ?? false);
  const [conditions, setConditions] = useState<RuleCondition[]>(rule?.conditions ?? []);
  const [exceptions, setExceptions] = useState<RuleCondition[]>(rule?.exceptions ?? []);
  const [actions, setActions] = useState<RuleAction[]>(rule?.actions ?? []);
  const [showExceptions, setShowExceptions] = useState((rule?.exceptions?.length ?? 0) > 0);

  // Preset for "create from mail": From address as condition
  useEffect(() => {
    if (isNew && preset && conditions.length === 0) {
      const init: RuleCondition[] = [];
      if (preset.fromAddr) init.push({ field: 'from', operator: 'contains', value: preset.fromAddr });
      if (init.length > 0) {
        setConditions(init);
        setName(fmt(t('dlg_rule_for'), { v: preset.fromAddr ?? preset.subject ?? '' }));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { data: folders = [] } = useQuery<Folder[]>({
    queryKey: ['folders'],
    queryFn: () => api.get<Folder[]>('/mail/folders'),
  });
  const { data: categories = [] } = useQuery<Category[]>({
    queryKey: ['categories'],
    queryFn: () => api.get<Category[]>('/categories'),
    enabled: useWebmailFeatures().features.categories, // 9.4: module switch
  });

  // Server-side validation message (e.g. a refused regex pattern) shown inline
  const [saveError, setSaveError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: async () => {
      setSaveError(null);
      const body = { name, enabled, matchAll, stopProcessing, conditions, exceptions, actions, priority: rule?.priority ?? 0 };
      if (isNew) return api.post<MailRule>('/user/rules', body);
      return api.put<MailRule>(`/user/rules/${rule.id}`, body);
    },
    onSuccess: () => { toast.success(t(isNew ? 'dlg_rule_created' : 'dlg_rule_updated')); onSaved(); },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : t('dlg_save_failed');
      setSaveError(msg);
      toast.error(msg);
    },
  });

  const canSave = name.trim().length > 0 && actions.length > 0;

  return (
    <Modal
      onClose={onClose}
      labelledBy="rule-editor-title"
      overlayClassName="fixed inset-0 z-50 flex items-center justify-center bg-scrim/40 p-4"
      className="bg-surface rounded-lg shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-line shrink-0">
          <h2 id="rule-editor-title" className="text-base font-semibold text-fg">
            {isNew ? t('rules_new') : t('dlg_rule_edit')}
          </h2>
          <button aria-label={t('close')} onClick={onClose} className="btn-ghost p-1.5"><X size={16} /></button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {/* Name */}
          <div>
            <label htmlFor="rule-editor-name" className="block text-sm font-medium text-fg-muted mb-1.5">
              {t('dlg_rule_name')}
            </label>
            <input
              id="rule-editor-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('dlg_rule_name_ph')}
              className="w-full text-sm border border-line-strong rounded px-3 py-2"
              autoFocus
            />
          </div>

          {/* Conditions */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-fg-muted">
                <span className="inline-block w-6 h-6 rounded-full bg-accent text-white text-xs font-semibold leading-6 text-center mr-2">1</span>
                {t('dlg_rule_when')}
              </h3>
              <label className="flex items-center gap-2 text-xs text-fg-muted">
                <span>{t('dlg_rule_join')}</span>
                <select
                  value={matchAll ? 'all' : 'any'}
                  onChange={(e) => setMatchAll(e.target.value === 'all')}
                  className="border border-line-strong rounded px-2 py-1 text-xs"
                >
                  <option value="all">{t('dlg_rule_all')}</option>
                  <option value="any">{t('dlg_rule_any')}</option>
                </select>
              </label>
            </div>
            {conditions.length === 0 && (
              <p className="text-xs text-fg-subtle italic mb-2">{t('dlg_rule_no_cond')}</p>
            )}
            {conditions.map((c, i) => (
              <ConditionRow
                key={i}
                value={c}
                onChange={(next) => setConditions(conditions.map((x, j) => j === i ? next : x))}
                onRemove={() => setConditions(conditions.filter((_, j) => j !== i))}
              />
            ))}
            <button
              onClick={() => setConditions([...conditions, { field: 'from', operator: 'contains', value: '' }])}
              className="text-xs text-accent-fg hover:underline flex items-center gap-1 mt-1"
            >
              <Plus size={12} /> {t('dlg_rule_add_cond')}
            </button>
          </div>

          {/* Actions */}
          <div>
            <h3 className="text-sm font-semibold text-fg-muted mb-2">
              <span className="inline-block w-6 h-6 rounded-full bg-accent text-white text-xs font-semibold leading-6 text-center mr-2">2</span>
              {t('dlg_rule_do')}
            </h3>
            {actions.length === 0 && (
              <p className="text-xs text-danger-fg italic mb-2 flex items-center gap-1">
                <Info size={12} /> {t('dlg_rule_need_action')}
              </p>
            )}
            {actions.map((a, i) => (
              <ActionRow
                key={i}
                value={a}
                onChange={(next) => setActions(actions.map((x, j) => j === i ? next : x))}
                onRemove={() => setActions(actions.filter((_, j) => j !== i))}
                folders={folders}
                categories={categories}
              />
            ))}
            <button
              onClick={() => setActions([...actions, { type: 'moveTo', folderId: folders[0]?.id ?? '' }])}
              className="text-xs text-accent-fg hover:underline flex items-center gap-1 mt-1"
            >
              <Plus size={12} /> {t('dlg_rule_add_action')}
            </button>
          </div>

          {/* Exceptions (collapsible) */}
          <div>
            <button
              onClick={() => setShowExceptions((s) => !s)}
              className="flex items-center gap-1.5 text-sm font-semibold text-fg-muted hover:text-accent-fg"
            >
              {showExceptions ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              <span className="inline-block w-6 h-6 rounded-full bg-surface-3 text-fg-muted text-xs font-semibold leading-6 text-center">3</span>
              {t('dlg_rule_except')}
            </button>
            {showExceptions && (
              <div className="mt-2 ml-6">
                {exceptions.length === 0 && (
                  <p className="text-xs text-fg-subtle italic mb-2">{t('dlg_rule_no_except')}</p>
                )}
                {exceptions.map((e, i) => (
                  <ConditionRow
                    key={i}
                    value={e}
                    onChange={(next) => setExceptions(exceptions.map((x, j) => j === i ? next : x))}
                    onRemove={() => setExceptions(exceptions.filter((_, j) => j !== i))}
                  />
                ))}
                <button
                  onClick={() => setExceptions([...exceptions, { field: 'from', operator: 'contains', value: '' }])}
                  className="text-xs text-accent-fg hover:underline flex items-center gap-1 mt-1"
                >
                  <Plus size={12} /> {t('dlg_rule_add_except')}
                </button>
              </div>
            )}
          </div>

          {/* Footer options */}
          <div className="space-y-2 pt-3 border-t border-line">
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={stopProcessing}
                onChange={(e) => setStopProcessing(e.target.checked)}
                className="rounded border-line-strong text-accent-fg focus:ring-accent-fg"
              />
              <span className="text-fg-muted">{t('dlg_rule_stop')}</span>
            </label>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="rounded border-line-strong text-accent-fg focus:ring-accent-fg"
              />
              <span className="text-fg-muted">{t('dlg_rule_enabled')}</span>
            </label>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-line shrink-0">
          {saveError && (
            <p role="alert" className="mr-auto text-xs text-danger-fg flex items-center gap-1 break-all">
              <Info size={12} className="shrink-0" /> {saveError}
            </p>
          )}
          <button onClick={onClose} className="btn-secondary text-sm">{t('cancel')}</button>
          <button
            onClick={() => save.mutate()}
            disabled={!canSave || save.isPending}
            className="btn-primary text-sm disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Save size={14} /> {save.isPending ? t('dlg_saving') : t('save')}
          </button>
        </div>
    </Modal>
  );
}
