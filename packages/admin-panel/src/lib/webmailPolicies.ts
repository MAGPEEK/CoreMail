/**
 * 9.4: webmail policies (admin API /admin/webmail-policies) — the level view
 * the API returns and the pure logic of the BCP editor: the editable draft,
 * the PUT body, extension lists. Tri-state switches resolve like the
 * protocol switches (lib/protocolAccess.ts).
 */
import { effectiveOf, type ProtocolSetting } from './protocolAccess.ts';

export const WEBMAIL_FEATURES = [
  'calendar', 'contacts', 'tasks', 'notes', 'rules', 'signatures', 'categories', 'recoverItems',
  'changePassword', 'themes', 'externalClients', 'appPasswords', 'sharedMailboxes', 'profilePhoto',
] as const;
export type WebmailFeature = typeof WEBMAIL_FEATURES[number];

export const EXTERNAL_IMAGE_MODES = ['ask', 'contacts', 'block'] as const;
export type ExternalImageMode = typeof EXTERNAL_IMAGE_MODES[number];

export type PolicyLevel = 'global' | 'domain' | 'user';
export type ValueSource = PolicyLevel | 'default';
export const CONTENT_KEYS = ['blockedExtensions', 'downloadOnlyExtensions', 'maxUploadMb', 'externalImages'] as const;
export type ContentKey = typeof CONTENT_KEYS[number];

export interface ContentSettings {
  blockedExtensions: string[] | null;
  downloadOnlyExtensions: string[] | null;
  maxUploadMb: number | null;
  externalImages: ExternalImageMode | null;
}
export interface ContentPolicy {
  blockedExtensions: string[];
  downloadOnlyExtensions: string[];
  maxUploadMb: number | null;
  externalImages: ExternalImageMode;
}

/** GET/PUT /admin/webmail-policies[/domains/:id|/users/:id]. */
export interface WebmailPolicyView {
  level: PolicyLevel;
  id?: string;
  features: WebmailFeature[];
  settings: { features: Record<WebmailFeature, ProtocolSetting>; content: ContentSettings };
  inherited: { features: Record<WebmailFeature, boolean>; content: ContentPolicy };
  effective: { features: Record<WebmailFeature, boolean>; content: ContentPolicy };
  sources: { features: Record<WebmailFeature, ValueSource>; content: Record<ContentKey, ValueSource> };
  /** PUT only: accounts in scope. */
  users?: number;
}

/** Largest accepted upload limit (MB) — same as the server. */
export const MAX_UPLOAD_MB = 10_240;

/** The switches as the editor groups them. */
export const FEATURE_GROUPS: ReadonlyArray<{ id: 'areas' | 'mail' | 'account'; features: readonly WebmailFeature[] }> = [
  { id: 'areas', features: ['calendar', 'contacts', 'tasks', 'notes', 'sharedMailboxes'] },
  { id: 'mail', features: ['rules', 'signatures', 'categories', 'recoverItems'] },
  { id: 'account', features: ['changePassword', 'profilePhoto', 'themes', 'externalClients', 'appPasswords'] },
];

/** GET /admin/webmail-policies/exceptions: domains and mailboxes with own values. */
export interface PolicyExceptions {
  /** Includes mailboxes the admin may not see. */
  total: number;
  items: Array<{ level: 'domain' | 'user'; id: string; name: string; features: Partial<Record<WebmailFeature, 'on' | 'off'>>; content: ContentKey[] }>;
}

/** "*.EXE, .js; tar.gz" → valid ['exe', 'js'], invalid ['tar.gz'] (same rule as the server). */
export function parseExtensionText(text: string): { valid: string[]; invalid: string[] } {
  const valid = new Set<string>();
  const invalid: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    if (!raw) continue;
    const ext = raw.toLowerCase().replace(/^[*.]+/, '');
    if (/^[a-z0-9][a-z0-9_+-]{0,19}$/.test(ext)) valid.add(ext);
    else invalid.push(raw);
  }
  return { valid: [...valid], invalid };
}

export function formatExtensions(list: readonly string[]): string {
  return list.join(', ');
}

/** A content value in the editor: inherited (below the server level), or an own value as text. */
export interface ValueDraft { inherit: boolean; text: string }
/** A list of file types; `typing` = still in the input field, not added yet. */
export interface ListDraft { inherit: boolean; list: string[]; typing: string }

/** Moves the usable types from the input field into the list; the rest stays in the field. */
export function addTyped(draft: ListDraft): ListDraft {
  const { valid, invalid } = parseExtensionText(draft.typing);
  return { inherit: false, list: [...new Set([...draft.list, ...valid])], typing: invalid.join(' ') };
}

export interface PolicyDraft {
  features: Record<WebmailFeature, ProtocolSetting>;
  blockedExtensions: ListDraft;
  downloadOnlyExtensions: ListDraft;
  maxUploadMb: ValueDraft;
  externalImages: ExternalImageMode | 'inherit';
}

const listDraft = (v: string[] | null, inherited: string[]): ListDraft => ({ inherit: v === null, list: [...(v ?? inherited)], typing: '' });

/** The editor state of a level view. */
export function draftFromView(view: WebmailPolicyView): PolicyDraft {
  const c = view.settings.content;
  const global = view.level === 'global';
  return {
    features: { ...view.settings.features },
    blockedExtensions: listDraft(c.blockedExtensions, view.inherited.content.blockedExtensions),
    downloadOnlyExtensions: listDraft(c.downloadOnlyExtensions, view.inherited.content.downloadOnlyExtensions),
    // server level: empty = no own limit; below: inherit = the broader value
    maxUploadMb: c.maxUploadMb === null
      ? { inherit: !global, text: global ? '' : String(view.inherited.content.maxUploadMb ?? '') }
      : { inherit: false, text: String(c.maxUploadMb) },
    externalImages: c.externalImages ?? 'inherit',
  };
}

export interface PolicyPatch {
  features?: Partial<Record<WebmailFeature, ProtocolSetting>>;
  content?: Partial<ContentSettings>;
}

export type PatchResult = { ok: true; patch: PolicyPatch } | { ok: false; error: ContentKey };

function sameList(a: readonly string[] | null, b: readonly string[] | null): boolean {
  return a === b || (!!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]));
}

/** The PUT body: only what differs from the stored level; an invalid upload limit or file type is refused. */
export function patchFromDraft(view: WebmailPolicyView, draft: PolicyDraft): PatchResult {
  const features: Partial<Record<WebmailFeature, ProtocolSetting>> = {};
  for (const f of WEBMAIL_FEATURES) if (draft.features[f] !== view.settings.features[f]) features[f] = draft.features[f];
  const stored = view.settings.content;
  const content: Partial<ContentSettings> = {};
  for (const key of ['blockedExtensions', 'downloadOnlyExtensions'] as const) {
    const typed = addTyped(draft[key]);
    if (!draft[key].inherit && typed.typing) return { ok: false, error: key };
    const next = draft[key].inherit ? null : typed.list;
    if (!sameList(next, stored[key])) content[key] = next;
  }
  let upload: number | null = null;
  if (!draft.maxUploadMb.inherit && draft.maxUploadMb.text.trim() !== '') {
    const n = Number(draft.maxUploadMb.text.trim());
    if (!Number.isInteger(n) || n < 1 || n > MAX_UPLOAD_MB) return { ok: false, error: 'maxUploadMb' };
    upload = n;
  }
  if (upload !== stored.maxUploadMb) content.maxUploadMb = upload;
  const images = draft.externalImages === 'inherit' ? null : draft.externalImages;
  if (images !== stored.externalImages) content.externalImages = images;
  const patch: PolicyPatch = {
    ...(Object.keys(features).length ? { features } : {}),
    ...(Object.keys(content).length ? { content } : {}),
  };
  return { ok: true, patch };
}

export function patchSize(p: PolicyPatch): number {
  return Object.keys(p.features ?? {}).length + Object.keys(p.content ?? {}).length;
}

/** Does the draft take the app passwords away (existing ones stop working at once)? */
export function turnsOffAppPasswords(view: WebmailPolicyView, draft: PolicyDraft): boolean {
  return view.effective.features.appPasswords && !effectiveOf(draft.features.appPasswords, view.inherited.features.appPasswords);
}
