import { useEffect, useId, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  RotateCcw, Upload, Trash2, Plus, X, AlertTriangle, Mail, Loader2, Image as ImageIcon, ChevronDown,
} from 'lucide-react';
import { Modal } from '../components/Modal.js';
import { api, apiFetch } from '../api/client.js';
import { ApiError } from '../lib/errors.js';
import { Toggle } from '../components/Toggle.js';
import { WriteGuard } from '../components/Can.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { setBranding } from '../hooks/useBranding.js';
import { useT } from '../i18n/useT.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { SaveBar } from '../components/SaveBar.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import {
  ASSET_ERROR_TEXT, ASSET_MAX_BYTES, ASSET_TYPES, FOOTER_LINK_ERROR_TEXT, FOOTER_LABEL_MAX, FOOTER_LINKS_MAX,
  LOGIN_TEXT_MAX, PRODUCT_NAME_MAX, checkAssetFile, normalizeHex, validateFooterLink,
  type AssetErrorCode, type AssetSlot, type BrandingAssets, type FooterLink,
} from '../lib/branding.js';
import {
  applyDefault, applySuggestion, changeCount, draftFrom, editDraft,
  effectiveAssets, parseAdminBranding, parseFieldError, parseWarnings, releasedPreviewUrls, savePlan, saveSummary,
  validateDraft, withAssetRemoved, withAssetUpload,
  type AdminBranding, type AssetChange, type AssetChanges, type BrandingDraft, type BrandingWarning, type DefaultField,
  type DraftField, type StepResult,
} from '../lib/brandingForm.js';
import { PREVIEW_THEME_VARS, previewLogo, previewStyle } from '../lib/brandingPreview.js';
import { BUILTIN_BACKGROUND_IDS, BUILTIN_BACKGROUND_LABELS, builtinBackgroundUrl, isBuiltinBackground, parseDefaultBackground } from '../lib/backgroundPrefs.js';
import {
  BRANDING_SECTIONS, activeSectionAt, previewForSection, sectionDomId, type BrandingSection, type PreviewApp,
} from '../lib/brandingSections.js';

// 9.3 — BCP → Organisation → Branding. API contract: docs/plans/branding-9.3.md.
// 10.14.0 layout: one page with three sections (Logo & Farben, Anmeldeseite,
// Webmail) behind an in-page section nav on the left, the preview on the right
// (it follows the active section; it wraps below the form when space is short),
// one sticky action bar. Image changes are part of the draft (lib/brandingForm.ts).

/** Distance below the top of the scroll container at which a section counts as reached. */
const SECTION_LINE_PX = 96;

const SECTION_LABEL_KEY = {
  brand: 'arx_br_logo_colors', login: 'arx_br_login', webmail: 'arx_br_webmail',
} as const satisfies Record<BrandingSection, string>;

const QUERY_KEY = ['admin-branding'] as const;

/** Updates the page data and the running app (title, favicon, colours) at once. */
function useBrandingWriter() {
  const qc = useQueryClient();
  return (raw: unknown) => {
    const a = parseAdminBranding(raw);
    qc.setQueryData(QUERY_KEY, a);
    setBranding(a.branding);
    void qc.invalidateQueries({ queryKey: QUERY_KEY });
    return a;
  };
}

/** Readable text of a failed image request (contract codes TYPE, SIZE, DIMENSIONS, SVG_UNSAFE). */
function requestErrorText(err: unknown, fallback: string): string {
  const code = err instanceof ApiError ? err.code : undefined;
  if (code && code in ASSET_ERROR_TEXT) return ASSET_ERROR_TEXT[code as AssetErrorCode];
  return err instanceof Error && err.message ? err.message : fallback;
}

// ── Page ──────────────────────────────────────────────────────────────────────

export function BrandingPage() {
  const t = useT();
  const confirm = useConfirm();
  const { can } = usePermissions();
  const canWrite = can('organisation', 'write');
  const writeBranding = useBrandingWriter();
  const { data, isLoading, isError, error } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: async () => parseAdminBranding(await api.get<unknown>('/admin/branding')),
    meta: { silentError: true },
  });

  const [draft, setDraft] = useState<BrandingDraft | null>(null);
  const [changes, setChanges] = useState<AssetChanges>({});
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<DraftField, string>>>({});
  const [assetErrors, setAssetErrors] = useState<Partial<Record<AssetSlot, string>>>({});
  const [formError, setFormError] = useState('');
  const [warnings, setWarnings] = useState<BrandingWarning[]>([]);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  /** null = not toggled yet: open when a header colour or a locked accent is stored */
  const [moreColorsOpen, setMoreColorsOpen] = useState<boolean | null>(null);
  const [section, setSection] = useState<BrandingSection>('brand');
  /** A preview chosen by hand; null = the one that belongs to the active section. */
  const [previewPick, setPreviewPick] = useState<PreviewApp | null>(null);
  const [previewTheme, setPreviewTheme] = useState<'light' | 'dark'>('light');
  const [linksOpen, setLinksOpen] = useState(false);
  const [bgOpen, setBgOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  /** scrollTop right after a nav jump: scroll events at that position keep the clicked section. */
  const jumpTop = useRef<number | null>(null);

  // The draft is taken from the server once; later refetches (saves,
  // invalidation) do not overwrite unsaved edits.
  useEffect(() => { if (data && !draft) setDraft(draftFrom(data)); }, [data, draft]);

  // A new section brings its own preview.
  useEffect(() => { setPreviewPick(null); }, [section]);

  // The active section follows scrolling of the BCP content area (<main>).
  const ready = !!draft;
  useEffect(() => {
    const main = rootRef.current?.closest('main');
    if (!main) return;
    const onScroll = () => {
      // the jump itself (and layout shifts after it) must not replace the clicked section; a real scroll does
      if (jumpTop.current !== null && Math.abs(main.scrollTop - jumpTop.current) < 24) return;
      jumpTop.current = null;
      const top = main.getBoundingClientRect().top;
      const tops = BRANDING_SECTIONS.map((s) => (document.getElementById(sectionDomId(s))?.getBoundingClientRect().top ?? Infinity) - top);
      const atBottom = main.scrollTop > 0 && main.scrollTop + main.clientHeight >= main.scrollHeight - 4;
      setSection(BRANDING_SECTIONS[activeSectionAt(tops, SECTION_LINE_PX, atBottom)] ?? 'brand');
    };
    main.addEventListener('scroll', onScroll, { passive: true });
    return () => main.removeEventListener('scroll', onScroll);
  }, [ready]);

  /** Section nav: jump to the section and move focus to its heading. */
  const goTo = (s: BrandingSection) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    setSection(s);
    const el = document.getElementById(sectionDomId(s));
    el?.scrollIntoView({ block: 'start' });
    jumpTop.current = rootRef.current?.closest('main')?.scrollTop ?? null;
    el?.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
  };

  // Object URLs of chosen files are released when the page goes away.
  const changesRef = useRef(changes);
  changesRef.current = changes;
  useEffect(() => () => { for (const url of releasedPreviewUrls(changesRef.current, {})) URL.revokeObjectURL(url); }, []);

  const count = data && draft ? changeCount(draft, data, changes) : 0;
  const header = (action?: ReactNode) => (
    <PageHeader titleKey="nav_branding" description={t('arx_br_desc')} {...(action ? { action } : {})} />
  );

  if (isLoading || (data && !draft)) {
    return (
      <div className="p-6 flex items-center gap-2 text-sm text-fg-subtle" role="status">
        <Loader2 size={16} className="animate-spin" aria-hidden="true" /> {t('arx_br_loading')}
      </div>
    );
  }
  if (isError || !data || !draft) {
    return (
      <div className="p-6 max-w-3xl">
        {header()}
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger-line bg-danger-bg px-4 py-3 text-sm text-danger-fg">
          <AlertTriangle size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{error instanceof Error && error.message ? t('arx_br_load_error_detail').replace('{msg}', error.message) : t('arx_br_load_error')}</span>
        </div>
      </div>
    );
  }

  const localErrors = validateDraft(draft);
  const errors: Partial<Record<DraftField, string>> = { ...fieldErrors, ...localErrors };
  const savedAssets = data.branding.assets;
  const assets = effectiveAssets(savedAssets, changes);
  // "Weitere Farboptionen": open while a value is stored there, always open while it holds an error or a warning.
  const moreColorsForced = !!errors.headerColor || warnings.some((w) => w.field === 'headerColor');
  const showMoreColors = moreColorsForced || (moreColorsOpen ?? (data.branding.headerColor !== null || !data.branding.allowUserAccent));
  const footerLinksInvalid = draft.footerLinks.some((l) => validateFooterLink(l) !== null);
  const previewApp: PreviewApp = previewPick ?? previewForSection(section);

  /** Replaces the pending image changes and releases object URLs nobody shows any more. */
  const replaceChanges = (next: AssetChanges) => {
    for (const url of releasedPreviewUrls(changes, next)) URL.revokeObjectURL(url);
    setChanges(next);
  };

  const update = <K extends keyof Omit<BrandingDraft, 'useDefault'>>(key: K, value: BrandingDraft[K]) => {
    setDraft((d) => (d ? editDraft(d, key, value) : d));
    setFieldErrors((e) => { const n = { ...e }; delete n[key as DraftField]; return n; });
    setFormError('');
  };

  // "Standard verwenden": back to the server default (BRANDING_NAME / BRANDING_COLOR, else the built-in one).
  const toDefault = (field: DefaultField) => {
    setDraft((d) => (d ? applyDefault(d, field, data) : d));
    setFieldErrors((e) => { const n = { ...e }; delete n[field]; return n; });
    setFormError('');
  };

  const setAssetError = (slot: AssetSlot, message: string | null) => setAssetErrors((e) => {
    const n = { ...e };
    if (message) n[slot] = message; else delete n[slot];
    return n;
  });

  const pickFile = (slot: AssetSlot, file: File) => {
    const pre = checkAssetFile(slot, file);
    if (pre) {
      setAssetError(slot, `${ASSET_ERROR_TEXT[pre]} ${pre === 'SIZE' ? t('arx_br_size_allowed').replace('{kb}', String(Math.round(ASSET_MAX_BYTES[slot] / 1024))) : ''}`.trim());
      return;
    }
    setAssetError(slot, null);
    setFormError('');
    replaceChanges(withAssetUpload(changes, slot, file, URL.createObjectURL(file)));
  };

  const removeAsset = (slot: AssetSlot) => {
    setAssetError(slot, null);
    setFormError('');
    replaceChanges(withAssetRemoved(changes, slot, savedAssets));
  };

  const discard = () => {
    replaceChanges({});
    setDraft(draftFrom(data));
    setFieldErrors({});
    setAssetErrors({});
    setFormError('');
  };

  // Images first, then the settings (the API has no request for both); every failed part is reported.
  const save = async () => {
    if (Object.keys(localErrors).length > 0) {
      setFormError(t('arx_br_fix_fields'));
      return;
    }
    const plan = savePlan(draft, data, changes);
    if (plan.length === 0) return;
    setSaving(true);
    setFormError('');
    try {
      await runSave(plan);
    } finally {
      setSaving(false);
    }
  };

  const runSave = async (plan: ReturnType<typeof savePlan>) => {
    const results: StepResult[] = [];
    let settingsAnswer: AdminBranding | null = null;
    let nextWarnings: BrandingWarning[] = [];
    for (const step of plan) {
      try {
        if (step.kind === 'upload') {
          writeBranding(await api.postFile<unknown>(`/admin/branding/assets/${step.slot}`, step.file, step.file.type));
        } else if (step.kind === 'remove') {
          writeBranding(await api.delete<unknown>(`/admin/branding/assets/${step.slot}`));
        } else {
          const res = await apiFetch('/admin/branding', { method: 'PUT', body: JSON.stringify(step.body) });
          const body: unknown = await res.json().catch(() => null);
          if (!res.ok) {
            const { field, message } = parseFieldError(body, `HTTP ${res.status}`);
            if (field) setFieldErrors({ [field]: message });
            results.push({ step, error: message });
            continue;
          }
          settingsAnswer = writeBranding(body);
          nextWarnings = parseWarnings(body);
        }
        results.push({ step, error: null });
      } catch (err) {
        results.push({ step, error: requestErrorText(err, t('arx_br_request_failed')) });
      }
    }
    const summary = saveSummary(results);
    // Failed image changes stay in the draft (retry or discard); saved ones are done.
    const kept: AssetChanges = {};
    for (const slot of summary.failedSlots) {
      const c: AssetChange | undefined = changes[slot];
      if (c) kept[slot] = c;
    }
    replaceChanges(kept);
    setAssetErrors(Object.fromEntries(results.flatMap((r) => (r.error && r.step.kind !== 'settings' ? [[r.step.slot, r.error]] : []))));
    if (settingsAnswer) {
      setDraft(draftFrom(settingsAnswer));
      setFieldErrors({});
    }
    setWarnings(nextWarnings);
    if (summary.ok) toast.success(nextWarnings.length ? t('arx_br_saved_check') : t('arx_br_saved'));
    else setFormError(summary.message ?? t('arx_br_save_failed'));
  };

  const reset = async () => {
    if (!(await confirm({ title: t('arx_br_reset_title'), message: t('arx_br_reset_message'), confirmLabel: t('arx_br_reset_confirm') }))) return;
    setResetting(true);
    try {
      const saved = writeBranding(await api.post<unknown>('/admin/branding/reset', {}));
      replaceChanges({});
      setDraft(draftFrom(saved));
      setFieldErrors({});
      setAssetErrors({});
      setFormError('');
      setWarnings([]);
      toast.success(t('arx_br_reset_done'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('arx_br_reset_failed'));
    } finally {
      setResetting(false);
    }
  };

  const takeSuggestion = (w: BrandingWarning) => {
    setDraft((d) => (d ? applySuggestion(d, w) : d));
    setWarnings((ws) => ws.filter((x) => x !== w));
  };

  const assetProps = (slot: AssetSlot) => ({
    slot,
    url: assets[slot],
    pending: changes[slot],
    error: assetErrors[slot],
    canWrite: canWrite && !saving,
    onPick: (file: File) => pickFile(slot, file),
    onRemove: () => removeAsset(slot),
  });

  const bgValue = parseDefaultBackground(draft.defaultBackground);
  const bgId = bgValue.startsWith('builtin:') ? bgValue.slice('builtin:'.length) : '';
  const bgThumb = isBuiltinBackground(bgId) ? builtinBackgroundUrl(bgId, false) : null;
  const bgLabel = isBuiltinBackground(bgId) ? BUILTIN_BACKGROUND_LABELS[bgId] : t('arx_br_bg_none');
  const editorsDisabled = !canWrite || saving;

  return (
    <div ref={rootRef} className={`${PAGE_CLASS} pb-0`}>
      {header(
        <button type="button" className="btn-secondary" onClick={() => void reset()} disabled={!canWrite || saving || resetting}>
          {resetting ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RotateCcw size={14} aria-hidden="true" />}
          {t('arx_br_reset')}
        </button>,
      )}
      <div className="flex flex-wrap items-start gap-6">
        {/* in-page section nav: outside the WriteGuard, read-only admins navigate too */}
        <nav aria-label={t('arx_br_sections')} className="sticky top-4 z-10 flex-[0_0_11rem] self-start">
          <ul className="space-y-0.5">
            {BRANDING_SECTIONS.map((s) => {
              const on = s === section;
              return (
                <li key={s}>
                  <a href={`#${sectionDomId(s)}`} onClick={goTo(s)} {...(on ? { 'aria-current': 'location' as const } : {})}
                    className={`block rounded-r border-l-2 py-2 pl-2.5 pr-3 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg ${on
                      ? 'border-accent bg-surface-3 font-medium text-fg'
                      : 'border-transparent text-fg-muted hover:bg-surface-3 hover:text-fg'}`}>
                    {t(SECTION_LABEL_KEY[s])}
                  </a>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="flex min-w-0 flex-1 flex-wrap items-start gap-6">
          <WriteGuard area="organisation" className="flex-[999_1_28rem] space-y-6">
            {warnings.length > 0 && <WarningsBox warnings={warnings} onUse={takeSuggestion} />}

            <FormSection section="brand" description={t('arx_br_logo_colors_desc')}>
              <TextField id="branding-name" label={t('arx_br_product_name')} value={draft.productName} maxLength={PRODUCT_NAME_MAX}
                onChange={(v) => update('productName', v)} error={errors.productName}
                hint={<>{t('arx_br_product_name_hint')}{draft.useDefault.productName ? ` ${t('arx_br_current_default')}` : ''}</>}
                {...(draft.useDefault.productName ? {} : { onUseDefault: () => toDefault('productName') })} />
              <div>
                <AssetField {...assetProps('logoLight')} label={t('arx_br_logo')}
                  hint={t('arx_br_logo_hint')} emptyText={t('hint_default')} />
                <AssetField {...assetProps('logoDark')} label={t('arx_br_logo_dark')}
                  hint={t('arx_br_logo_dark_hint')}
                  emptyText={assets.logoLight ? t('arx_br_like_logo') : t('hint_default')} darkSurface />
                <AssetField {...assetProps('favicon')} label={t('arx_br_favicon')}
                  hint={t('arx_br_favicon_hint')}
                  emptyText={assets.logoLight ? t('arx_br_from_logo') : t('hint_default')} />
              </div>
              <hr className="border-line" />
              <ColorField id="branding-primary" label={t('arx_br_primary')} value={draft.primaryColor}
                onChange={(v) => update('primaryColor', v)} error={errors.primaryColor}
                hint={<>{t('arx_br_primary_hint')}{draft.useDefault.primaryColor ? ` ${t('arx_br_current_default')}` : ''}</>}
                {...(draft.useDefault.primaryColor ? {} : { onUseDefault: () => toDefault('primaryColor') })} />
              {/* native disclosure: a disabled fieldset does not disable <summary>, read-only admins still see the values */}
              <details open={showMoreColors} onToggle={(e) => setMoreColorsOpen(e.currentTarget.open)} className="group border-t border-line pt-3">
                <summary className="flex min-h-8 w-fit cursor-pointer list-none items-center gap-2 rounded text-sm font-semibold text-accent-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg [&::-webkit-details-marker]:hidden">
                  <ChevronDown size={16} aria-hidden="true" className="shrink-0 -rotate-90 transition-transform group-open:rotate-0" />
                  {t('arx_br_more_colors').replace('{n}', '2')}
                </summary>
                <div className="mt-4 space-y-5">
                  <div className="space-y-3">
                    <div className="flex items-center gap-3">
                      <Toggle active={draft.headerColor !== null} label={t('arx_br_header_own')}
                        onToggle={() => update('headerColor', draft.headerColor === null ? (normalizeHex(draft.primaryColor) ?? '#0078d4') : null)} />
                      <span className="text-sm text-fg">{t('arx_br_header_own')}</span>
                    </div>
                    {draft.headerColor === null ? (
                      <p className="text-xs text-fg-subtle">{t('arx_br_header_uses_primary')}</p>
                    ) : (
                      <ColorField id="branding-header" label={t('arx_br_header_color')} value={draft.headerColor}
                        onChange={(v) => update('headerColor', v)} error={errors.headerColor}
                        hint={t('arx_br_header_hint')} />
                    )}
                  </div>
                  <SwitchRow label={t('arx_br_user_accent')} checked={draft.allowUserAccent}
                    onChange={(v) => update('allowUserAccent', v)}
                    hint={t('arx_br_user_accent_hint')} />
                </div>
              </details>
            </FormSection>

            <FormSection section="login" description={t('arx_br_login_desc')}>
              <AssetField {...assetProps('loginBackground')} label={t('arx_br_login_bg')}
                hint={t('arx_br_login_bg_hint')} emptyText={t('arx_br_no_image')} wide />
              <TextAreaField id="branding-login-text" label={t('arx_br_welcome')} value={draft.loginText} maxLength={LOGIN_TEXT_MAX}
                onChange={(v) => update('loginText', v)} error={errors.loginText}
                hint={t('arx_br_welcome_hint')} />
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-4">
                <div className="min-w-0 flex-1 basis-40">
                  <p className="text-sm font-medium text-fg">{t('arx_br_links')}</p>
                  <p id="branding-links-summary" className="truncate text-xs text-fg-subtle">
                    {draft.footerLinks.length > 0 ? draft.footerLinks.map((l) => l.label.trim() || '…').join(' · ') : t('arx_br_links_none')}
                  </p>
                  {(footerLinksInvalid || errors.footerLinks) && (
                    <p id="branding-links-error" className="text-xs text-danger-fg">{footerLinksInvalid ? t('arx_br_links_invalid') : errors.footerLinks}</p>
                  )}
                </div>
                <button type="button" className="btn-secondary" onClick={() => setLinksOpen(true)}
                  aria-describedby={`branding-links-summary${footerLinksInvalid || errors.footerLinks ? ' branding-links-error' : ''}`}>
                  {t('arx_br_links_edit')}
                </button>
              </div>
              <SwitchRow label={t('arx_br_powered_by')} checked={draft.showPoweredBy}
                onChange={(v) => update('showPoweredBy', v)} hint={t('arx_br_powered_by_hint')} />
            </FormSection>

            <FormSection section="webmail">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <span className="block h-14 w-24 shrink-0 overflow-hidden rounded border border-line-strong bg-surface-2">
                  {bgThumb && <img src={bgThumb} alt="" className="h-full w-full object-cover" />}
                </span>
                <div className="min-w-0 flex-1 basis-40">
                  <p className="text-sm font-medium text-fg">{t('arx_br_bg_legend')}</p>
                  <p id="branding-bg-summary" className="text-xs text-fg-subtle">{bgLabel} · {t('arx_br_bg_hint')}</p>
                </div>
                <button type="button" className="btn-secondary" onClick={() => setBgOpen(true)} aria-describedby="branding-bg-summary">
                  {t('arx_br_bg_choose')}
                </button>
              </div>
            </FormSection>
          </WriteGuard>

          <PreviewPanel draft={draft} assets={assets} app={previewApp} theme={previewTheme}
            onApp={setPreviewPick} onTheme={setPreviewTheme} />
        </div>
      </div>

      {linksOpen && (
        <Modal onClose={() => setLinksOpen(false)} labelledBy="branding-links-title" layout="drawer"
          overlayClassName="fixed inset-0 z-50 flex justify-end bg-scrim/40"
          className="flex h-full w-full flex-col bg-surface shadow-2xl md:w-[36rem] md:max-w-full">
          <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
            <h2 id="branding-links-title" className="text-base font-semibold text-fg">{t('arx_br_links')}</h2>
            <button type="button" onClick={() => setLinksOpen(false)} aria-label={t('action_close')} className="btn-ghost shrink-0 rounded p-1">
              <X size={16} className="text-fg-subtle" aria-hidden="true" />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto px-5 py-4">
            <fieldset disabled={editorsDisabled} className="m-0 min-w-0 border-0 p-0">
              <FooterLinksEditor links={draft.footerLinks} onChange={(l) => update('footerLinks', l)} error={errors.footerLinks} />
            </fieldset>
          </div>
          <div className="flex flex-wrap items-center gap-3 border-t border-line px-5 py-3">
            <p className="mr-auto text-xs text-fg-subtle">{t('arx_br_applies_on_save')}</p>
            <button type="button" className="btn-primary" onClick={() => setLinksOpen(false)}>{t('arx_br_done')}</button>
          </div>
        </Modal>
      )}

      {bgOpen && (
        <Modal onClose={() => setBgOpen(false)} labelledBy="branding-bg-title" className="w-full max-w-2xl rounded-lg bg-surface p-5 shadow-2xl">
          <h2 id="branding-bg-title" className="mb-3 text-base font-semibold text-fg">{t('arx_br_bg_legend')}</h2>
          <fieldset disabled={editorsDisabled} className="m-0 min-w-0 border-0 p-0">
            <DefaultBackgroundPicker value={draft.defaultBackground} onChange={(v) => update('defaultBackground', v)} />
          </fieldset>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <p className="mr-auto text-xs text-fg-subtle">{t('arx_br_applies_on_save')}</p>
            <button type="button" className="btn-primary" onClick={() => setBgOpen(false)}>{t('arx_br_done')}</button>
          </div>
        </Modal>
      )}

      <SaveBar count={count} saving={saving} error={formError || null} canWrite={canWrite && !resetting}
        onSave={() => void save()} onDiscard={discard} />
    </div>
  );
}

/** One section of the page: card, focusable heading (target of the section nav), one-line description. */
function FormSection({ section, description, children }: { section: BrandingSection; description?: string; children: ReactNode }) {
  const t = useT();
  const id = sectionDomId(section);
  return (
    <section id={id} className="card scroll-mt-4 space-y-5" aria-labelledby={`${id}-heading`}>
      <div>
        <h2 id={`${id}-heading`} tabIndex={-1} className="rounded text-base font-semibold text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg">
          {t(SECTION_LABEL_KEY[section])}
        </h2>
        {description && <p className="mt-0.5 text-xs text-fg-subtle">{description}</p>}
      </div>
      {children}
    </section>
  );
}

/** Theme token variables of the light or dark look, for a surface that must show that look. */
function themeVars(dark: boolean): CSSProperties {
  return Object.fromEntries(
    Object.entries(PREVIEW_THEME_VARS[dark ? 'dark' : 'light']).map(([k, v]) => [`--${k}`, v]),
  ) as CSSProperties;
}

// ── Form fields ───────────────────────────────────────────────────────────────

function FieldMessages({ id, hint, error }: { id: string; hint?: ReactNode; error?: string | undefined }) {
  return (
    <>
      {hint && <p id={`${id}-hint`} className="text-xs text-fg-subtle mt-1">{hint}</p>}
      {error && <p id={`${id}-error`} className="text-xs text-danger-fg mt-1">{error}</p>}
    </>
  );
}

const describedBy = (id: string, hint: unknown, error: unknown) =>
  [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined;

/** "Standard verwenden" next to a field whose value is stored (or edited). */
function UseDefaultButton({ label, onClick }: { label: string; onClick: () => void }) {
  const t = useT();
  return (
    <button type="button" className="btn-ghost shrink-0" onClick={onClick} aria-label={`${label}: ${t('arx_br_use_default')}`}>
      <RotateCcw size={14} aria-hidden="true" /> {t('arx_br_use_default')}
    </button>
  );
}

function TextField({ id, label, value, onChange, maxLength, hint, error, onUseDefault }: {
  id: string; label: string; value: string; onChange: (v: string) => void; maxLength: number; hint?: ReactNode; error?: string | undefined;
  onUseDefault?: () => void;
}) {
  return (
    <div>
      <label htmlFor={id} className="field-label">{label}</label>
      <div className="flex flex-wrap items-center gap-2">
        <input id={id} className="input max-w-md" value={value} maxLength={maxLength} onChange={(e) => onChange(e.target.value)}
          aria-invalid={!!error} aria-describedby={describedBy(id, hint, error)} />
        {onUseDefault && <UseDefaultButton label={label} onClick={onUseDefault} />}
      </div>
      <FieldMessages id={id} hint={hint} error={error} />
    </div>
  );
}

function TextAreaField({ id, label, value, onChange, maxLength, hint, error }: {
  id: string; label: string; value: string; onChange: (v: string) => void; maxLength: number; hint?: ReactNode; error?: string | undefined;
}) {
  const count = [...value].length;
  return (
    <div>
      <label htmlFor={id} className="field-label">{label}</label>
      <textarea id={id} className="input min-h-[5rem]" value={value} maxLength={maxLength} rows={3}
        onChange={(e) => onChange(e.target.value)} aria-invalid={!!error} aria-describedby={describedBy(id, hint, error)} />
      <div className="flex justify-between gap-2">
        <FieldMessages id={id} hint={hint} error={error} />
        <span className="text-xs text-fg-subtle mt-1 shrink-0" aria-live="polite">{count}/{maxLength}</span>
      </div>
    </div>
  );
}

function ColorField({ id, label, value, onChange, hint, error, onUseDefault }: {
  id: string; label: string; value: string; onChange: (v: string) => void; hint?: ReactNode; error?: string | undefined;
  onUseDefault?: () => void;
}) {
  const t = useT();
  const normalized = normalizeHex(value);
  return (
    <div>
      <label htmlFor={id} className="field-label">{label} (Hex)</label>
      <div className="flex items-center gap-2">
        <input type="color" aria-label={`${label}: ${t('arx_br_color_picker')}`} value={normalized ?? '#000000'}
          onChange={(e) => onChange(e.target.value)}
          className="h-9 w-12 shrink-0 cursor-pointer rounded border border-line-strong bg-surface p-0.5" />
        <input id={id} className="input w-32 font-mono" value={value} maxLength={7} spellCheck={false} autoComplete="off"
          placeholder="#0078d4" onChange={(e) => onChange(e.target.value)}
          aria-invalid={!!error} aria-describedby={describedBy(id, hint, error)} />
        {onUseDefault && <UseDefaultButton label={label} onClick={onUseDefault} />}
      </div>
      <FieldMessages id={id} hint={hint} error={error} />
    </div>
  );
}

/**
 * 10.1: "Standard-Hintergrund" — the webmail background of users without an own
 * choice: Keiner or one of the built-in pictures (the webmail serves them at
 * /backgrounds/…; the same set as Einstellungen → Darstellung).
 */
function DefaultBackgroundPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const t = useT();
  const current = parseDefaultBackground(value);
  const options: { value: string; label: string; src: string | null }[] = [
    { value: 'none', label: t('arx_br_bg_none'), src: null },
    ...BUILTIN_BACKGROUND_IDS.map((id) => ({ value: `builtin:${id}`, label: BUILTIN_BACKGROUND_LABELS[id], src: builtinBackgroundUrl(id, false) })),
  ];
  return (
    <fieldset className="min-w-0 border-0 p-0 m-0 space-y-2">
      {/* the dialog title shows the same words */}
      <legend className="sr-only">{t('arx_br_bg_legend')}</legend>
      <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
        {options.map((o) => (
          <label key={o.value} className="group flex flex-col gap-1 cursor-pointer">
            <input type="radio" name="branding-default-background" value={o.value} checked={current === o.value}
              onChange={() => onChange(o.value)} className="peer sr-only" />
            <span className={`block aspect-[16/10] rounded-md overflow-hidden border-2 peer-focus-visible:ring-2 peer-focus-visible:ring-accent-fg ${
              current === o.value ? 'border-accent' : 'border-line group-hover:border-line-strong'
            }`}>
              {o.src ? <img src={o.src} alt="" className="w-full h-full object-cover" loading="lazy" /> : <span className="block w-full h-full bg-surface-2" />}
            </span>
            <span className={`text-xs leading-tight ${current === o.value ? 'text-accent-fg font-semibold' : 'text-fg-muted'}`}>{o.label}</span>
          </label>
        ))}
      </div>
      <p className="text-xs text-fg-subtle">{t('arx_br_bg_hint')}</p>
    </fieldset>
  );
}

function SwitchRow({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string }) {
  return (
    <div className="flex items-start gap-3">
      <Toggle active={checked} onToggle={() => onChange(!checked)} label={label} />
      <div>
        <p className="text-sm text-fg">{label}</p>
        {hint && <p className="text-xs text-fg-subtle mt-0.5">{hint}</p>}
      </div>
    </div>
  );
}

function FooterLinksEditor({ links, onChange, error }: { links: FooterLink[]; onChange: (l: FooterLink[]) => void; error?: string | undefined }) {
  const t = useT();
  const baseId = useId();
  const set = (i: number, patch: Partial<FooterLink>) => onChange(links.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <fieldset className="min-w-0 border-0 p-0 m-0 space-y-2">
      <legend className="field-label">{t('arx_br_links_legend').replace('{n}', String(FOOTER_LINKS_MAX))}</legend>
      {links.length === 0 && <p className="text-xs text-fg-subtle">{t('arx_br_links_none')}</p>}
      {links.map((l, i) => {
        const err = validateFooterLink(l);
        const errId = `${baseId}-${i}-error`;
        return (
          <div key={i} className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <input className="input w-40" value={l.label} maxLength={FOOTER_LABEL_MAX} placeholder={t('arx_br_link_label')}
                aria-label={t('arx_br_link_n_label').replace('{n}', String(i + 1))} aria-invalid={err === 'LABEL_EMPTY' || err === 'LABEL_TOO_LONG'}
                {...(err ? { 'aria-describedby': errId } : {})}
                onChange={(e) => set(i, { label: e.target.value })} />
              <input className="input flex-1 min-w-[12rem]" value={l.url} placeholder={t('arx_br_link_url_ph')} type="text" inputMode="url"
                aria-label={t('arx_br_link_n_url').replace('{n}', String(i + 1))} aria-invalid={!!err && err.startsWith('URL')}
                {...(err ? { 'aria-describedby': errId } : {})}
                onChange={(e) => set(i, { url: e.target.value })} />
              <button type="button" className="btn-ghost" aria-label={t('arx_br_link_n_remove').replace('{n}', String(i + 1))}
                onClick={() => onChange(links.filter((_, j) => j !== i))}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            {err && <p id={errId} className="text-xs text-danger-fg">{FOOTER_LINK_ERROR_TEXT[err]}</p>}
          </div>
        );
      })}
      <button type="button" className="btn-secondary" disabled={links.length >= FOOTER_LINKS_MAX}
        onClick={() => onChange([...links, { label: '', url: 'https://' }])}>
        <Plus size={14} aria-hidden="true" /> {t('arx_br_link_add')}
      </button>
      {error && !links.some((l) => validateFooterLink(l)) && <p className="text-xs text-danger-fg">{error}</p>}
    </fieldset>
  );
}

function WarningsBox({ warnings, onUse }: { warnings: BrandingWarning[]; onUse: (w: BrandingWarning) => void }) {
  const t = useT();
  return (
    <div role="status" className="rounded-lg border border-warning-line bg-warning-bg px-4 py-3 space-y-2">
      <p className="flex items-center gap-2 text-sm font-semibold text-warning-fg">
        <AlertTriangle size={15} aria-hidden="true" /> {t('arx_br_warnings')}
      </p>
      <ul className="space-y-2">
        {warnings.map((w, i) => (
          <li key={i} className="flex flex-wrap items-center gap-2 text-sm text-fg">
            <span>{w.field === 'headerColor' ? t('arx_br_header_color') : w.field === 'primaryColor' ? t('arx_br_primary') : w.field}: {w.message}</span>
            {w.suggestion && (w.field === 'primaryColor' || w.field === 'headerColor') && (
              <button type="button" className="btn-secondary" onClick={() => onUse(w)}>
                <span aria-hidden="true" className="inline-block h-3.5 w-3.5 rounded-sm border border-line-strong" style={{ backgroundColor: w.suggestion }} />
                {t('arx_br_take_suggestion').replace('{c}', w.suggestion)}
              </button>
            )}
          </li>
        ))}
      </ul>
      <p className="text-xs text-fg-muted">{t('arx_br_suggestion_note')}</p>
    </div>
  );
}

// ── Images ────────────────────────────────────────────────────────────────────

/**
 * One image slot of the draft as a compact row: thumbnail, name, one-line
 * hint, "Hochladen"/"Ersetzen" (or drop a file on the row), "Entfernen".
 * Nothing is uploaded here — the page saves pending changes with "Speichern".
 */
function AssetField({ slot, label, hint, url, pending, error, emptyText, canWrite, darkSurface = false, wide = false, onPick, onRemove }: {
  slot: AssetSlot; label: string; hint: ReactNode; url: string | null; pending: AssetChange | undefined;
  error: string | undefined; emptyText: string; canWrite: boolean; darkSurface?: boolean;
  /** Landscape thumbnail (background images). */
  wide?: boolean;
  onPick: (file: File) => void; onRemove: () => void;
}) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const [dragOver, setDragOver] = useState(false);
  const status = pending?.kind === 'upload' ? t('arx_br_asset_new')
    : pending?.kind === 'remove' ? t('arx_br_asset_removed') : null;
  const describedIds = [`${baseId}-hint`, status ? `${baseId}-status` : '', error ? `${baseId}-error` : ''].filter(Boolean).join(' ');

  return (
    <div role="group" aria-labelledby={`${baseId}-label`}
      onDragOver={(e) => { if (!canWrite) return; e.preventDefault(); setDragOver(true); }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (!canWrite) return;
        const file = e.dataTransfer.files[0];
        if (file) onPick(file);
      }}
      className={`flex flex-wrap items-center gap-x-4 gap-y-2 rounded border-t border-line py-3 first:border-t-0 first:pt-0 ${
        dragOver ? 'bg-accent/5 ring-2 ring-accent-fg' : ''
      }`}
    >
      {/* the dark-mode logo is shown on the dark surface, everything else on the light one */}
      <div style={themeVars(darkSurface)} className={`flex h-14 shrink-0 items-center justify-center overflow-hidden rounded border border-line-strong bg-surface-2 p-1 ${wide ? 'w-24' : 'w-14'}`}>
        {url
          ? <img src={url} alt={`${label}: ${pending?.kind === 'upload' ? t('arx_br_img_new') : t('arx_br_img_current')}`}
              className={wide ? 'h-full w-full object-cover' : 'max-h-12 max-w-full object-contain'} />
          : <ImageIcon size={16} className="text-fg-muted" aria-hidden="true" />}
      </div>
      <div className="min-w-0 flex-1 basis-40">
        <p id={`${baseId}-label`} className="text-sm font-medium text-fg">{label}</p>
        <p id={`${baseId}-hint`} className="text-xs text-fg-subtle">{url ? hint : <>{emptyText} · {hint}</>}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button type="button" className="btn-secondary" disabled={!canWrite} onClick={() => inputRef.current?.click()}
          aria-label={`${label}: ${url ? t('arx_br_replace') : t('arx_br_upload')}`} aria-describedby={describedIds}>
          <Upload size={14} aria-hidden="true" /> {url ? t('arx_br_replace') : t('arx_br_upload')}
        </button>
        <input ref={inputRef} type="file" className="hidden" tabIndex={-1} aria-hidden="true" accept={ASSET_TYPES[slot].join(',')}
          onChange={(e) => { const f = e.target.files?.[0]; if (f) onPick(f); e.target.value = ''; }} />
        {url && (
          <button type="button" className="btn-ghost" disabled={!canWrite} onClick={onRemove}
            aria-label={`${label}: ${t('arx_br_remove')}`}>
            <Trash2 size={14} aria-hidden="true" /> {t('arx_br_remove')}
          </button>
        )}
      </div>
      {status && <p id={`${baseId}-status`} className="basis-full text-xs text-fg-muted">{status}</p>}
      {error && <p id={`${baseId}-error`} role="alert" className="basis-full text-xs text-danger-fg">{error}</p>}
    </div>
  );
}

// ── Live preview ──────────────────────────────────────────────────────────────

/** Two to three options as native radio buttons (arrow keys move the choice). */
function Segmented<T extends string>({ name, legend, value, options, onChange }: {
  name: string; legend: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void;
}) {
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0">
      <legend className="sr-only">{legend}</legend>
      <div className="inline-flex rounded border border-line-strong bg-surface p-0.5">
        {options.map((o) => (
          <label key={o.value} className="cursor-pointer">
            <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)}
              className="peer sr-only" />
            <span className={`block rounded px-2.5 py-1 text-xs font-medium peer-focus-visible:ring-2 peer-focus-visible:ring-accent-fg ${
              value === o.value ? 'bg-accent text-white' : 'text-fg-muted hover:bg-surface-2 hover:text-fg'
            }`}>{o.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function PreviewPanel({ draft, assets, app, theme, onApp, onTheme }: {
  draft: BrandingDraft; assets: BrandingAssets; app: PreviewApp; theme: 'light' | 'dark';
  onApp: (v: PreviewApp) => void; onTheme: (v: 'light' | 'dark') => void;
}) {
  const t = useT();
  const dark = theme === 'dark';
  return (
    <aside className="sticky top-4 min-w-0 max-w-[26rem] flex-[1_1_20rem] space-y-3 self-start rounded-lg border border-line bg-surface p-4"
      aria-labelledby="branding-preview">
      <div className="flex flex-wrap items-baseline gap-2">
        <h2 id="branding-preview" className="mr-auto text-sm font-semibold text-fg">{t('arx_br_preview')}</h2>
        <span className="text-xs text-fg-subtle">{t('arx_br_preview_follows')}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Segmented name="branding-preview-app" legend={t('arx_br_preview_for')} value={app} onChange={onApp}
          options={[
            { value: 'brand', label: t('arx_br_logo_colors') },
            { value: 'webmail', label: t('arx_br_webmail') },
            { value: 'login', label: t('arx_br_login') },
          ]} />
        <Segmented name="branding-preview-theme" legend={t('arx_br_preview_scheme')} value={theme} onChange={onTheme}
          options={[{ value: 'light', label: t('arx_br_light') }, { value: 'dark', label: t('arx_br_dark') }]} />
      </div>
      {app === 'brand' && <IdentityPreview draft={draft} assets={assets} dark={dark} />}
      {(app === 'brand' || app === 'webmail') &&<WebmailPreview draft={draft} assets={assets} dark={dark} />}
      {app === 'login' && <LoginPreview draft={draft} assets={assets} dark={dark} />}
      <p className="text-xs text-fg-subtle">{t('arx_br_preview_note')}</p>
    </aside>
  );
}

/**
 * Logo & Farben: a browser tab with favicon and product name, and the logo on a
 * light and a dark surface. Decorative copy of the real UI: nothing in it is focusable.
 */
function IdentityPreview({ draft, assets, dark }: { draft: BrandingDraft; assets: BrandingAssets; dark: boolean }) {
  const t = useT();
  const name = draft.productName.trim() || 'CoreMail';
  // own favicon → the logo (the server derives the favicon from it) → the built-in icon (unsaved images are blob: URLs)
  const favicon = assets.favicon || assets.logoLight;
  return (
    <figure style={previewStyle(draft, dark) as CSSProperties} className="m-0 space-y-3 overflow-hidden rounded-lg border border-line-strong bg-canvas p-3 text-fg"
      aria-label={t('arx_br_preview_logo').replace('{scheme}', dark ? t('arx_br_dark') : t('arx_br_light'))}>
      <div className="rounded-t-md bg-surface-3 px-2 pt-2">
        <div className="flex max-w-[15rem] items-center gap-2 rounded-t-md bg-surface px-3 py-1.5 text-xs text-fg">
          {favicon
            ? <img src={favicon} alt="" className="h-4 w-4 shrink-0 object-contain" />
            : <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm bg-accent"><Mail size={10} className="text-white" aria-hidden="true" /></span>}
          <span className="truncate">{name}</span>
          <X size={12} className="ml-auto shrink-0 text-fg-subtle" aria-hidden="true" />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {([false, true] as const).map((onDark) => {
          const logo = previewLogo(assets, onDark);
          return (
            <div key={String(onDark)} style={themeVars(onDark)} className="flex h-24 flex-col items-center justify-center gap-2 rounded border border-line-strong bg-surface-2 p-2">
              {logo
                ? <img src={logo} alt="" className="max-h-10 max-w-full object-contain" />
                : <span className="flex h-8 w-8 items-center justify-center rounded bg-accent"><Mail size={16} className="text-white" aria-hidden="true" /></span>}
              <span className="text-[11px] text-fg-muted">{onDark ? t('arx_br_pv_on_dark') : t('arx_br_pv_on_light')}</span>
            </div>
          );
        })}
      </div>
    </figure>
  );
}

/**
 * Webmail with the unsaved values: top bar and the default background, in the
 * light or dark look (token variables set on the container,
 * lib/brandingPreview.ts). Decorative copy of the real UI: nothing in it is focusable.
 */
function WebmailPreview({ draft, assets, dark }: { draft: BrandingDraft; assets: BrandingAssets; dark: boolean }) {
  const t = useT();
  const name = draft.productName.trim() || 'CoreMail';
  const logo = previewLogo(assets, dark);
  const bg = parseDefaultBackground(draft.defaultBackground);
  const bgId = bg.startsWith('builtin:') ? bg.slice('builtin:'.length) : '';
  const bgUrl = isBuiltinBackground(bgId) ? builtinBackgroundUrl(bgId, dark) : null;
  return (
    <figure style={previewStyle(draft, dark) as CSSProperties} className="m-0 overflow-hidden rounded-lg border border-line-strong bg-canvas text-fg"
      aria-label={t('arx_br_preview_webmail').replace('{scheme}', dark ? t('arx_br_dark') : t('arx_br_light'))}>
      <div className="flex h-10 items-center gap-3 bg-header px-3 text-header-fg">
        <span className="flex min-w-0 items-center gap-2 text-sm font-semibold">
          {logo ? <img src={logo} alt="" className="max-h-6 max-w-[5rem] w-auto object-contain" /> : <Mail size={15} aria-hidden="true" />}
          <span className="truncate">{name}</span>
        </span>
        <span className="rounded bg-header-overlay/25 px-2 py-0.5 text-xs font-semibold shadow-[inset_0_-2px_0_currentColor]">Mail</span>
        <span className="px-2 py-0.5 text-xs">{t('arx_br_pv_calendar')}</span>
      </div>
      <div className="relative flex gap-2 p-3">
        {bgUrl && <div aria-hidden="true" className="absolute inset-0 bg-cover bg-center" style={{ backgroundImage: `url("${bgUrl}")` }} />}
        <div className="relative w-1/3 space-y-1.5 rounded bg-surface p-2">
          <div className="rounded bg-accent py-1 text-center text-[11px] font-medium text-white">{t('arx_br_pv_new_mail')}</div>
          <div className="h-2 rounded bg-surface-3" />
          <div className="h-2 w-3/4 rounded bg-surface-3" />
          <div className="h-2 w-2/3 rounded bg-surface-3" />
        </div>
        <div className="relative flex-1 space-y-2 rounded bg-surface p-2">
          {[0, 1, 2].map((i) => (
            <div key={i} className={`space-y-1 rounded border-l-2 px-1.5 py-1 ${i === 0 ? 'border-accent bg-accent/10' : 'border-transparent'}`}>
              <div className="h-2 w-1/2 rounded bg-line-strong" />
              <div className="h-2 w-5/6 rounded bg-surface-3" />
            </div>
          ))}
        </div>
      </div>
    </figure>
  );
}

/**
 * Login page with the unsaved values: background image, logo, product name,
 * welcome text, footer links. Decorative copy of the real UI: nothing in it is focusable.
 */
function LoginPreview({ draft, assets, dark }: { draft: BrandingDraft; assets: BrandingAssets; dark: boolean }) {
  const t = useT();
  const name = draft.productName.trim() || 'CoreMail';
  const logo = previewLogo(assets, dark);
  const bg = assets.loginBackground;
  const links = draft.footerLinks.filter((l) => validateFooterLink(l) === null).slice(0, FOOTER_LINKS_MAX);
  return (
    <figure style={previewStyle(draft, dark) as CSSProperties} className="m-0 overflow-hidden rounded-lg border border-line-strong bg-canvas text-fg"
      aria-label={t('arx_br_preview_login').replace('{scheme}', dark ? t('arx_br_dark') : t('arx_br_light'))}>
      <div className="relative flex min-h-[16rem] flex-col items-center justify-center gap-2 bg-accent px-4 py-6">
        {bg ? (
          <>
            <div aria-hidden="true" className="absolute inset-0 bg-cover bg-center" style={{ backgroundImage: `url("${bg}")` }} />
            <div aria-hidden="true" className="absolute inset-0 bg-scrim/40" />
          </>
        ) : (
          <div aria-hidden="true" className="absolute inset-0 bg-gradient-to-br from-transparent to-scrim/40" />
        )}
        <div className="relative w-full max-w-[15rem] rounded-lg bg-surface p-4 shadow-xl">
          <div className="flex items-center justify-center gap-2">
            {logo
              ? <img src={logo} alt="" className="max-h-8 max-w-[5rem] w-auto object-contain" />
              : <span className="flex h-7 w-7 items-center justify-center rounded bg-accent"><Mail size={14} className="text-white" aria-hidden="true" /></span>}
            <span className="min-w-0 break-words text-sm font-bold text-fg">{name}</span>
          </div>
          {draft.loginText.trim() && (
            <p className="mt-2 whitespace-pre-line break-words text-center text-xs text-fg-muted">{draft.loginText}</p>
          )}
          <div className="mt-3 h-6 rounded border border-line-strong bg-surface" />
          <div className="mt-2 h-6 rounded border border-line-strong bg-surface" />
          <div className="mt-2 rounded bg-accent py-1 text-center text-xs font-medium text-white">{t('arx_br_pv_sign_in')}</div>
          <p className="mt-2 text-center text-[11px] text-accent-fg underline">{t('arx_br_pv_forgot')}</p>
        </div>
        {(links.length > 0 || draft.showPoweredBy) && (
          <div className="relative flex max-w-[15rem] flex-wrap justify-center gap-x-2 rounded bg-surface px-2 py-1 text-[11px] text-fg-muted">
            {links.map((l, i) => <span key={i} className="text-accent-fg underline">{l.label}</span>)}
            {draft.showPoweredBy && <span>Powered by CoreMail</span>}
          </div>
        )}
      </div>
    </figure>
  );
}
