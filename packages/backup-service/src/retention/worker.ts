/**
 * Retention worker ("MFA", managed folder assistant) — tag-based retention.
 *
 * What the MFA does per run:
 *   1. Resolve the mailboxes of every enabled policy: GLOBAL (all active users and
 *      shared mailboxes; 10.13: deactivated / pending accounts and inactive shared
 *      mailboxes too only when the policy has `includeInactive` — opt-in, existing
 *      policies keep the 10.12 reach), DOMAIN (users and shared mailboxes of the
 *      domain, active or not), USER.
 *      Mailboxes without a policy are processed too when a user put a personal tag
 *      on one of their folders or items (personal tags are offered to every user).
 *   2. Conflict rule — tags of several policies are merged per mailbox; for the
 *      same slot (the DPT, or the RPT of one default folder) the most specific
 *      assignment wins (USER > DOMAIN > GLOBAL), then the longest retention period
 *      (the safer choice), then the smaller tag id — deterministic, never "whichever
 *      policy the database returned first". Slots are independent: a USER policy
 *      with only a Junk RPT still gets the DPT of a GLOBAL policy (docs/retention.md).
 *      10.13: a policy with `countFromDeactivation` measures the age of an item of
 *      a deactivated account from User.deactivatedAt (an item delivered later: from
 *      its delivery), so its period runs from the deactivation.
 *   3. Effective tag of an item, nearest first:
 *        personal tag on the item
 *        → personal tag on its folder, else the RPT of its folder when that is a
 *          default folder (top level: INBOX, Sent, Trash, Junk, Drafts, Outbox, Archive)
 *        → the same for the parent folder, its parent, … (subfolders inherit)
 *        → the DPT.
 *      A disabled personal tag means "not processed".
 *   4. If `createdAt (delivery) + tag.retentionDays <= now` the tag action runs
 *      (never the sender-controlled Date header, see ./expiry.ts; a restored item
 *      gets a grace period after its restore, `Message.restoredAt`):
 *        • MOVE_TO_ARCHIVE             — move to "Archive" (items already in the
 *                                        Archive folder or below it stay where they are)
 *        • DELETE_AND_ALLOW_RECOVERY   — move to "Recoverable Items/Deletions"
 *                                        (softDeletedAt), restorable in the webmail
 *        • PERMANENTLY_DELETE          — removed (expunge + purge)
 *        • MARK_AS_PAST_RETENTION_LIMIT — sets retentionExpiresAt once (no move)
 *        • legacy MOVE_TO_FOLDER       — move to the policy's targetFolder
 *   5. Recovery sweep (all mailboxes): items in Deletions whose softDeletedAt is
 *      older than DELETED_ITEM_RETENTION_DAYS (default 30 — the same window the
 *      webmail shows for "Gelöschte Elemente wiederherstellen"; 0 = keep) are
 *      purged; anything in "Recoverable Items/Purges" is purged.
 *   6. Throttling: RETENTION_WORK_CYCLE_SEC (default 24 h) per run; the run also
 *      stops between pages when its cluster lock is lost (AbortSignal).
 *   7. 10.13 evidence: every written batch (≤ BATCH_SIZE items of one tag in one
 *      folder) gets one AuditLog row (actor "System", `retention.batch.delete|move|mark`,
 *      target = mailbox, tag, count, the first AUDIT_ID_CAP message ids) and the
 *      same event for the log forwarder. A dry run (RETENTION_DRY_RUN) and a preview
 *      (previewRetentionPolicy) count everything and write nothing but their run row.
 *
 * Every message write goes through the message store (moveMessages, touchMessages,
 * expunge — atomic UID/modSeq, realtime publish after commit); rows are removed
 * only through storage purgeRecoverableItems() (ActiveSync item state, objects).
 *
 * Legacy: a policy without tags (pre-v3.11) is treated like one tag: scope
 * ALL_ITEMS → DPT, INBOX / SENT_ITEMS / DELETED_ITEMS / JUNK → RPT of that folder.
 */

import { prisma } from '@coremail/storage/prisma';
import {
  moveMessages, touchMessages, expunge, purgeRecoverableItems, refreshFolderCounters,
  deletedItemRetentionDays, folderParents, folderPath, announceFolderListChange, emitLogEvent,
  type MoveOpts,
} from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { retentionDecision } from './expiry.js';

const log = createLogger('retention:mfa');

const RECOVERABLE_ROOT      = 'Recoverable Items';
const RECOVERABLE_DELETIONS = 'Recoverable Items/Deletions';
const RECOVERABLE_PURGES    = 'Recoverable Items/Purges';
const ARCHIVE_NAME          = 'Archive';
const DAY_MS                = 86_400_000;
/** Messages read per page of a folder. */
const PAGE_SIZE             = 2000;
/** Messages written per transaction (and per audit row). */
const BATCH_SIZE            = 500;
/** Message ids listed in one batch audit row (the row always has the full count). */
export const AUDIT_ID_CAP   = 200;
/** Items listed in a preview response (the counts are never capped). */
export const PREVIEW_SAMPLE_CAP = 200;
/** Mailboxes listed in a preview response (largest first; the totals cover all). */
export const PREVIEW_MAILBOX_CAP = 500;

export interface RetentionRunResult {
  runId:              string;
  dryRun:             boolean;
  policiesProcessed:  number;
  mailboxesScanned:   number;
  itemsScanned:       number;
  itemsArchived:      number;
  itemsSoftDeleted:   number;
  /** Rows removed from the database in this run (permanent deletion + expired recoverable items). */
  itemsHardDeleted:   number;
  itemsMarked:        number;
  throttled:          boolean;
  errors:             string[];
}

// ── Tags (pure) ──────────────────────────────────────────────────────────────

export type TagType = 'DPT' | 'RPT' | 'PERSONAL';
export type TagAction =
  | 'MOVE_TO_ARCHIVE' | 'DELETE_AND_ALLOW_RECOVERY' | 'PERMANENTLY_DELETE' | 'MARK_AS_PAST_RETENTION_LIMIT'
  | 'MOVE_TO_FOLDER'; // legacy policies only

export interface EffectiveTag {
  id: string;
  name: string;
  type: TagType;
  action: TagAction;
  retentionDays: number;
  enabled: boolean;
  folderTarget: string | null;
  /** Legacy MOVE_TO_FOLDER: name of the target folder. */
  targetFolder?: string | null;
  /** 10.13: from a policy with countFromDeactivation (age of a deactivated account's items from its deactivation). */
  fromDeactivation?: boolean;
}

interface TagRow {
  id: string; name: string; type: string; action: string; retentionDays: number;
  folderTarget: string | null; enabled: boolean;
}

export interface PolicyRow {
  id: string;
  name: string;
  retentionDays: number;
  action: string;
  targetFolder: string | null;
  scope: string;
  countFromDeactivation?: boolean;
  /** 10.13: a GLOBAL assignment reaches inactive accounts and shared mailboxes too (opt-in). */
  includeInactive?: boolean;
  assignments: Array<{ target: string; targetId: string }>;
  policyTags: Array<{ tag: TagRow }>;
}

/** Specificity of an assignment: USER overrides DOMAIN, DOMAIN overrides GLOBAL. */
export const ASSIGNMENT_RANK: Record<string, number> = { GLOBAL: 0, DOMAIN: 1, USER: 2 };

function toTag(t: TagRow): EffectiveTag {
  return {
    id: t.id, name: t.name, type: t.type as TagType, action: t.action as TagAction,
    retentionDays: t.retentionDays, enabled: t.enabled, folderTarget: t.folderTarget,
  };
}

const LEGACY_SCOPE_TARGET: Record<string, string | null> = {
  ALL_ITEMS: null, INBOX: 'INBOX', SENT_ITEMS: 'SENT_ITEMS', DELETED_ITEMS: 'DELETED_ITEMS', JUNK: 'JUNK_EMAIL',
};

/**
 * Pure: the synthetic tag of a legacy policy (no tags, retentionDays > 0), or
 * null. The legacy scope is kept: a "Junk, 14 days" policy must never act on
 * the whole mailbox.
 */
export function legacyTag(p: Pick<PolicyRow, 'id' | 'name' | 'retentionDays' | 'action' | 'targetFolder' | 'scope' | 'policyTags'>): EffectiveTag | null {
  if (p.policyTags.length > 0 || !(p.retentionDays > 0)) return null;
  if (!(p.scope in LEGACY_SCOPE_TARGET)) return null;
  const target = LEGACY_SCOPE_TARGET[p.scope] ?? null;
  let action: TagAction;
  if (p.action === 'ARCHIVE') action = 'MOVE_TO_ARCHIVE';
  else if (p.action === 'DELETE') action = 'PERMANENTLY_DELETE';
  else if (p.action === 'MOVE_TO_FOLDER' && p.targetFolder) action = 'MOVE_TO_FOLDER';
  else return null;
  return {
    id: `legacy:${p.id}`, name: `legacy:${p.name}`,
    type: target ? 'RPT' : 'DPT', action, retentionDays: p.retentionDays, enabled: true,
    folderTarget: target ?? 'ALL_OTHER',
    ...(action === 'MOVE_TO_FOLDER' ? { targetFolder: p.targetFolder } : {}),
  };
}

/** Pure: the DPT / RPT tags a policy contributes (enabled ones; personal tags apply from folders and items). */
export function policyTagsOf(p: PolicyRow): EffectiveTag[] {
  const legacy = legacyTag(p);
  const tags = legacy ? [legacy] : p.policyTags
    .map((pt) => toTag(pt.tag))
    .filter((t) => t.enabled && (t.type === 'DPT' || (t.type === 'RPT' && t.folderTarget !== null && t.folderTarget !== 'ALL_OTHER')));
  return p.countFromDeactivation ? tags.map((t) => ({ ...t, fromDeactivation: true })) : tags;
}

/**
 * Pure (10.13): the time an item's retention period counts from — its delivery,
 * or for a tag of a countFromDeactivation policy on a deactivated account the
 * deactivation (an item delivered after it: its delivery).
 */
export function ageBasis(deliveredAt: Date, tag: Pick<EffectiveTag, 'fromDeactivation'>, deactivatedAt: Date | null | undefined): Date {
  if (!tag.fromDeactivation || !deactivatedAt || Number.isNaN(deactivatedAt.getTime())) return deliveredAt;
  return deactivatedAt.getTime() > deliveredAt.getTime() ? deactivatedAt : deliveredAt;
}

export interface MergedTags {
  dpt: EffectiveTag | null;
  /** RPT per folder target (INBOX, SENT_ITEMS, …). */
  rpt: Map<string, EffectiveTag>;
}

/**
 * Pure: merges the tags of every policy that applies to a mailbox. Per slot (the
 * DPT, or the RPT of one folder target) the tag of the most specific assignment
 * wins, then the longest retention period (the safer choice), then the smaller id.
 */
export function mergePolicyTags(entries: ReadonlyArray<{ rank: number; tags: readonly EffectiveTag[] }>): MergedTags {
  const best = new Map<string, { rank: number; tag: EffectiveTag }>();
  const wins = (a: { rank: number; tag: EffectiveTag }, b: { rank: number; tag: EffectiveTag }): boolean =>
    a.rank !== b.rank ? a.rank > b.rank
      : a.tag.retentionDays !== b.tag.retentionDays ? a.tag.retentionDays > b.tag.retentionDays
        : a.tag.id < b.tag.id;
  for (const e of entries) {
    for (const tag of e.tags) {
      const slot = tag.type === 'DPT' ? 'DPT' : tag.type === 'RPT' && tag.folderTarget ? `RPT:${tag.folderTarget}` : null;
      if (!slot) continue;
      const cand = { rank: e.rank, tag };
      const cur = best.get(slot);
      if (!cur || wins(cand, cur)) best.set(slot, cand);
    }
  }
  const rpt = new Map<string, EffectiveTag>();
  for (const [slot, v] of best) if (slot.startsWith('RPT:')) rpt.set(slot.slice(4), v.tag);
  return { dpt: best.get('DPT')?.tag ?? null, rpt };
}

/** Pure: the default-folder target of a TOP-LEVEL folder name (subfolders inherit instead). */
export function defaultFolderTarget(name: string): string | null {
  const n = name.toLowerCase();
  if (n === 'inbox') return 'INBOX';
  if (n === 'sent' || n === 'sent items') return 'SENT_ITEMS';
  if (n === 'trash' || n === 'deleted items') return 'DELETED_ITEMS';
  if (n === 'junk' || n === 'junk e-mail' || n === 'spam') return 'JUNK_EMAIL';
  if (n === 'drafts') return 'DRAFTS';
  if (n === 'outbox') return 'OUTBOX';
  if (n === 'archive') return 'ARCHIVE';
  return null;
}

export interface FolderNode {
  id: string;
  name: string;
  displayName: string;
  parentId: string | null;
  retentionTagId: string | null;
}

export interface FolderRule {
  /** Recoverable Items (and below): never processed by the tag pass. */
  skip: boolean;
  /** Tag of the folder's items without an own personal tag (null = none). */
  tag: EffectiveTag | null;
  /** The folder and its ancestors, nearest first. */
  path: string[];
}

/** Pure: the effective folder tag of every folder of a mailbox (inheritance, see module doc). */
export function folderRules(
  folders: readonly FolderNode[],
  tagsById: ReadonlyMap<string, EffectiveTag>,
  merged: MergedTags,
): Map<string, FolderRule> {
  const parents = folderParents(folders);
  const byId = new Map(folders.map((f) => [f.id, f]));
  const out = new Map<string, FolderRule>();
  for (const f of folders) {
    const path = folderPath(f.id, parents);
    if (path.some((id) => byId.get(id)?.name.startsWith(RECOVERABLE_ROOT))) {
      out.set(f.id, { skip: true, tag: null, path });
      continue;
    }
    let tag: EffectiveTag | null | undefined;
    for (const id of path) {
      const node = byId.get(id);
      if (!node) break;
      const personal = node.retentionTagId ? tagsById.get(node.retentionTagId) : undefined;
      if (personal && personal.type === 'PERSONAL') { tag = personal; break; }
      if (!parents.get(id)) {
        const target = defaultFolderTarget(node.name);
        const rpt = target ? merged.rpt.get(target) : undefined;
        if (rpt) { tag = rpt; break; }
      }
    }
    out.set(f.id, { skip: false, tag: tag === undefined ? merged.dpt : tag, path });
  }
  return out;
}

/** Pure: the tag that decides about one item (its own personal tag first). */
export function itemTag(itemTagId: string | null, rule: FolderRule, tagsById: ReadonlyMap<string, EffectiveTag>): EffectiveTag | null {
  const own = itemTagId ? tagsById.get(itemTagId) : undefined;
  // Only PERSONAL tags count on an item — runs before 10.2 wrote DPT/RPT ids there (MARK).
  if (own && own.type === 'PERSONAL') return own;
  return rule.tag;
}

// ── Public Entry ─────────────────────────────────────────────────────────────

/** Per mailbox and folder: what a preview found (10.13). */
export interface PreviewCounts { archive: number; softDelete: number; hardDelete: number; mark: number }
export interface PreviewFolder extends PreviewCounts { folderId: string; folder: string }
export interface PreviewMailbox extends PreviewCounts { mailboxId: string; owner: string | null; folders: PreviewFolder[] }
export interface PreviewSample {
  mailboxId: string; owner: string | null; folder: string; messageId: string;
  deliveredAt: string; expiresAt: string; action: keyof PreviewCounts; tag: string;
}
export interface RetentionPreview {
  runId: string;
  policyId: string;
  totals: PreviewCounts & { mailboxes: number; itemsScanned: number };
  /** Largest first, at most PREVIEW_MAILBOX_CAP; `mailboxesTotal` counts all with a planned action. */
  mailboxes: PreviewMailbox[];
  mailboxesTotal: number;
  /** At most PREVIEW_SAMPLE_CAP items. */
  sample: PreviewSample[];
  throttled: boolean;
  errors: string[];
}

const emptyCounts = (): PreviewCounts => ({ archive: 0, softDelete: 0, hardDelete: 0, mark: 0 });

/** Collects preview counts (never capped) and a capped sample. */
class PreviewCollector {
  private readonly boxes = new Map<string, PreviewMailbox & { byFolder: Map<string, PreviewFolder> }>();
  readonly sample: PreviewSample[] = [];

  add(mailboxId: string, owner: string | null, folder: FolderNode, action: keyof PreviewCounts, n: number): void {
    let box = this.boxes.get(mailboxId);
    if (!box) { box = { mailboxId, owner, folders: [], byFolder: new Map(), ...emptyCounts() }; this.boxes.set(mailboxId, box); }
    let f = box.byFolder.get(folder.id);
    if (!f) { f = { folderId: folder.id, folder: folder.name, ...emptyCounts() }; box.byFolder.set(folder.id, f); box.folders.push(f); }
    f[action] += n;
    box[action] += n;
  }

  addSample(s: PreviewSample): void {
    if (this.sample.length < PREVIEW_SAMPLE_CAP) this.sample.push(s);
  }

  /** Mailboxes with a planned action, largest first (all of them; the caller caps the list). */
  mailboxes(): PreviewMailbox[] {
    const size = (c: PreviewCounts) => c.archive + c.softDelete + c.hardDelete + c.mark;
    return [...this.boxes.values()]
      .map(({ byFolder: _f, ...b }) => ({ ...b, folders: [...b.folders].sort((x, y) => size(y) - size(x)) }))
      .sort((a, b) => size(b) - size(a));
  }
}

interface ExecuteOptions {
  dryRun: boolean;
  signal?: AbortSignal;
  /** Preview of one policy: only the mailboxes it reaches (treated as enabled), no sweep, nothing written. */
  previewPolicyId?: string;
  maxSeconds?: number;
}

export async function runRetentionPolicies(signal?: AbortSignal): Promise<RetentionRunResult> {
  return (await execute({ dryRun: process.env['RETENTION_DRY_RUN'] === 'true', ...(signal ? { signal } : {}) })).result;
}

/**
 * 10.13: "Vorschau" of one policy from the admin panel — the planner over every
 * mailbox the policy reaches, with the policy treated as enabled and merged with
 * the other enabled policies exactly like a real run (so the numbers are what
 * enabling / keeping it would do). Writes nothing but a run row (dryRun, policyId).
 * Counts are complete; the response lists at most PREVIEW_MAILBOX_CAP mailboxes
 * and PREVIEW_SAMPLE_CAP sample items. Null when the policy does not exist.
 * Bounded by RETENTION_PREVIEW_MAX_SEC (default 240 s, then `throttled`).
 */
export async function previewRetentionPolicy(policyId: string, signal?: AbortSignal): Promise<RetentionPreview | null> {
  const maxSeconds = positiveInt(process.env['RETENTION_PREVIEW_MAX_SEC'], 240);
  const out = await execute({ dryRun: true, previewPolicyId: policyId, maxSeconds, ...(signal ? { signal } : {}) });
  if (!out.preview) return null;
  const all = out.preview.mailboxes();
  const totals = all.reduce((t, m) => {
    t.archive += m.archive; t.softDelete += m.softDelete; t.hardDelete += m.hardDelete; t.mark += m.mark;
    return t;
  }, { ...emptyCounts(), mailboxes: out.result.mailboxesScanned, itemsScanned: out.result.itemsScanned });
  return {
    runId: out.result.runId,
    policyId,
    totals,
    mailboxes: all.slice(0, PREVIEW_MAILBOX_CAP),
    mailboxesTotal: all.length,
    sample: out.preview.sample,
    throttled: out.result.throttled,
    errors: out.result.errors,
  };
}

async function execute(opts: ExecuteOptions): Promise<{ result: RetentionRunResult; preview: PreviewCollector | null }> {
  const { dryRun } = opts;
  const workCycleSec = Math.min(positiveInt(process.env['RETENTION_WORK_CYCLE_SEC'], 86_400), opts.maxSeconds ?? Infinity);
  const deletionsDays = deletedItemRetentionDays();
  const preview = opts.previewPolicyId ? new PreviewCollector() : null;

  let policies: PolicyRow[] = [];
  if (opts.previewPolicyId) {
    // resolved before the run row exists: an unknown policy leaves no run behind
    policies = await loadPolicies();
    if (!policies.some((p) => p.id === opts.previewPolicyId)) {
      const p = await prisma.retentionPolicy.findFirst({
        where: { id: opts.previewPolicyId },
        include: { assignments: true, policyTags: { include: { tag: true } } },
      }) as unknown as PolicyRow | null;
      if (!p) return { result: emptyResult('', dryRun), preview: null };
      policies.push(p);
    }
  }

  const run = await prisma.managedFolderRun.create({
    data: {
      workCycleSeconds: workCycleSec, startedAt: new Date(), dryRun,
      ...(opts.previewPolicyId ? { policyId: opts.previewPolicyId } : {}),
    },
  });
  const startMs = Date.now();
  const result = emptyResult(run.id, dryRun);
  const ctx: RunContext = {
    dryRun, deadlineMs: startMs + workCycleSec * 1000, result, owners: new Map(), preview,
    ...(opts.signal ? { signal: opts.signal } : {}),
  };

  log.info({ dryRun, workCycleSec, deletionsDays, previewPolicyId: opts.previewPolicyId }, 'MFA run started');

  try {
    if (!opts.previewPolicyId) policies = await loadPolicies();
    const tagsById = new Map((await prisma.retentionTag.findMany({
      select: { id: true, name: true, type: true, action: true, retentionDays: true, folderTarget: true, enabled: true },
    })).map((t) => [t.id, toTag(t as TagRow)]));

    const perMailbox = await resolvePoliciesPerMailbox(policies, tagsById, ctx.owners);
    if (opts.previewPolicyId) {
      for (const [mailboxId, applicable] of perMailbox) {
        if (!applicable.some((a) => a.policy.id === opts.previewPolicyId)) perMailbox.delete(mailboxId);
      }
    }
    result.policiesProcessed = policies.length;

    for (const [mailboxId, applicable] of perMailbox) {
      if (stopped(ctx)) break;
      try {
        const merged = mergePolicyTags(applicable.map((a) => ({ rank: a.rank, tags: policyTagsOf(a.policy) })));
        await applyForMailbox(mailboxId, merged, tagsById, ctx);
        result.mailboxesScanned += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error({ mailboxId, err }, 'Mailbox run failed');
        result.errors.push(`Mailbox ${mailboxId}: ${msg}`);
      }
    }

    // the recovery sweep is not policy-specific: a preview leaves it out
    if (!preview && !stopped(ctx)) await sweepRecoverableItems(deletionsDays, ctx);
  } catch (err) {
    log.error({ err }, 'MFA run aborted with error');
    result.errors.push(err instanceof Error ? err.message : String(err));
  }

  await prisma.managedFolderRun.update({
    where: { id: run.id },
    data: {
      completedAt:      new Date(),
      mailboxesScanned: result.mailboxesScanned,
      itemsScanned:     result.itemsScanned,
      itemsArchived:    result.itemsArchived,
      itemsSoftDeleted: result.itemsSoftDeleted,
      itemsHardDeleted: result.itemsHardDeleted,
      itemsMarked:      result.itemsMarked,
      throttled:        result.throttled,
      ...(result.errors.length > 0 ? { errorMessage: result.errors.join('; ').slice(0, 4000) } : {}),
    },
  });

  log.info(result, 'MFA run finished');
  return { result, preview };
}

function emptyResult(runId: string, dryRun: boolean): RetentionRunResult {
  return {
    runId, dryRun,
    policiesProcessed: 0, mailboxesScanned: 0, itemsScanned: 0,
    itemsArchived: 0, itemsSoftDeleted: 0, itemsHardDeleted: 0, itemsMarked: 0,
    throttled: false, errors: [],
  };
}

async function loadPolicies(): Promise<PolicyRow[]> {
  return await prisma.retentionPolicy.findMany({
    where: { enabled: true },
    include: { assignments: true, policyTags: { include: { tag: true } } },
  }) as unknown as PolicyRow[];
}

/** Owner of a mailbox (audit target name; deactivation time of a deactivated user account). */
interface OwnerInfo { email: string | null; deactivatedAt: Date | null }

interface RunContext {
  dryRun: boolean;
  deadlineMs: number;
  signal?: AbortSignal;
  result: RetentionRunResult;
  owners: Map<string, OwnerInfo>;
  preview: PreviewCollector | null;
}

/** True (and the run marked throttled / failed) when the work cycle is over or the lock was lost. */
function stopped(ctx: RunContext): boolean {
  if (ctx.signal?.aborted) {
    if (!ctx.result.errors.includes('run lock lost — stopped')) ctx.result.errors.push('run lock lost — stopped');
    return true;
  }
  if (Date.now() > ctx.deadlineMs) { ctx.result.throttled = true; return true; }
  return false;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

// ── Resolve policies per mailbox ─────────────────────────────────────────────

interface Applicable { policy: PolicyRow; rank: number }

type OwnerRow = { id: string; email?: string; active?: boolean; deactivatedAt?: Date | null; mailbox: { id: string } | null };
const USER_OWNER = { id: true, email: true, active: true, deactivatedAt: true, mailbox: { select: { id: true } } } as const;
const SHARED_OWNER = { id: true, email: true, mailbox: { select: { id: true } } } as const;

async function resolvePoliciesPerMailbox(
  policies: PolicyRow[],
  tagsById: ReadonlyMap<string, EffectiveTag>,
  owners: Map<string, OwnerInfo> = new Map(),
): Promise<Map<string, Applicable[]>> {
  const byMailbox = new Map<string, Map<string, Applicable>>();
  const add = (o: OwnerRow | null | undefined, policy: PolicyRow, rank: number): void => {
    const mailboxId = o?.mailbox?.id;
    if (!mailboxId) return;
    if (!owners.has(mailboxId)) {
      owners.set(mailboxId, {
        email: o.email ?? null,
        deactivatedAt: o.active === false && o.deactivatedAt instanceof Date ? o.deactivatedAt : null,
      });
    }
    const list = byMailbox.get(mailboxId) ?? new Map<string, Applicable>();
    const cur = list.get(policy.id);
    if (!cur || rank > cur.rank) list.set(policy.id, { policy, rank });
    byMailbox.set(mailboxId, list);
  };
  // [active only, all] — loaded once each, on first use
  const globalOwners: [OwnerRow[] | null, OwnerRow[] | null] = [null, null];
  const loadGlobalOwners = async (includeInactive: boolean): Promise<OwnerRow[]> => {
    const i = includeInactive ? 1 : 0;
    const where = includeInactive ? {} : { active: true };
    return globalOwners[i] ??= [
      ...await prisma.user.findMany({ where, select: USER_OWNER }),
      ...await prisma.sharedMailbox.findMany({ where, select: SHARED_OWNER }),
    ];
  };

  for (const policy of policies) {
    for (const a of policy.assignments) {
      const rank = ASSIGNMENT_RANK[a.target];
      if (rank === undefined) continue;
      if (a.target === 'GLOBAL') {
        // 10.13: inactive accounts / shared mailboxes only with the policy's opt-in
        for (const o of await loadGlobalOwners(policy.includeInactive === true)) add(o, policy, rank);
      } else if (a.target === 'DOMAIN' && a.targetId) {
        const dom = await prisma.domain.findUnique({ where: { name: a.targetId }, select: { id: true } });
        if (!dom) continue;
        const domOwners: OwnerRow[] = [
          ...await prisma.user.findMany({ where: { domainId: dom.id }, select: USER_OWNER }),
          ...await prisma.sharedMailbox.findMany({ where: { domainId: dom.id }, select: SHARED_OWNER }),
        ];
        for (const o of domOwners) add(o, policy, rank);
      } else if (a.target === 'USER' && a.targetId) {
        add(await prisma.user.findUnique({ where: { id: a.targetId }, select: USER_OWNER }), policy, rank);
      }
    }
  }

  // Personal tags are offered to every user — a mailbox without a policy whose
  // owner tagged a folder or an item is processed for those tags.
  const personalIds = [...tagsById.values()].filter((t) => t.type === 'PERSONAL').map((t) => t.id);
  const out = new Map<string, Applicable[]>();
  for (const [mailboxId, list] of byMailbox) out.set(mailboxId, [...list.values()]);
  if (personalIds.length > 0) {
    const tagged = new Set<string>();
    for (const f of await prisma.folder.findMany({ where: { retentionTagId: { in: personalIds } }, select: { mailboxId: true } })) {
      tagged.add(f.mailboxId);
    }
    for (const m of await prisma.message.findMany({
      where: { retentionTagId: { in: personalIds }, deletedAt: null },
      select: { folder: { select: { mailboxId: true } } },
      distinct: ['folderId'],
    })) tagged.add(m.folder.mailboxId);
    for (const mailboxId of tagged) if (!out.has(mailboxId)) out.set(mailboxId, []);
  }
  return out;
}

// ── Per-mailbox application ──────────────────────────────────────────────────

type Bucket = 'archive' | 'softDelete' | 'hardDelete' | `folder:${string}`;

const PREVIEW_ACTION: Record<string, keyof PreviewCounts> = { archive: 'archive', softDelete: 'softDelete', hardDelete: 'hardDelete' };

async function applyForMailbox(
  mailboxId: string,
  merged: MergedTags,
  tagsById: ReadonlyMap<string, EffectiveTag>,
  ctx: RunContext,
): Promise<void> {
  const folders: FolderNode[] = await prisma.folder.findMany({
    where: { mailboxId },
    select: { id: true, name: true, displayName: true, parentId: true, retentionTagId: true },
  });
  const rules = folderRules(folders, tagsById, merged);
  const archive = folders.find((f) => f.name === ARCHIVE_NAME) ?? folders.find((f) => f.displayName === 'Archiv') ?? null;
  const byName = (name: string) => folders.find((f) => f.name === name) ?? folders.find((f) => f.displayName === name) ?? null;
  const anyPersonal = [...tagsById.values()].some((t) => t.type === 'PERSONAL');
  const owner = ctx.owners.get(mailboxId) ?? null;
  const touched = new Set<string>();
  let foldersCreated = false;
  let deletionsId: string | null = folders.find((f) => f.name === RECOVERABLE_DELETIONS)?.id ?? null;

  const deletionsFolder = async (): Promise<string> => {
    if (deletionsId) return deletionsId;
    const rootId = await ensureFolder(mailboxId, folders, RECOVERABLE_ROOT, 'Recoverable Items', null);
    deletionsId = await ensureFolder(mailboxId, folders, RECOVERABLE_DELETIONS, 'Deletions', rootId);
    foldersCreated = true;
    return deletionsId;
  };

  try {
    for (const folder of folders) {
      const rule = rules.get(folder.id);
      if (!rule || rule.skip) continue;
      // No folder tag and no personal tag that an item could carry: nothing to do here.
      if (!rule.tag && !anyPersonal) continue;
      let cursor: string | undefined;
      for (;;) {
        if (stopped(ctx)) return;
        const page = await prisma.message.findMany({
          where: { folderId: folder.id, deletedAt: null, softDeletedAt: null, ...(cursor ? { id: { gt: cursor } } : {}) },
          select: { id: true, createdAt: true, restoredAt: true, retentionTagId: true, retentionExpiresAt: true },
          orderBy: { id: 'asc' },
          take: PAGE_SIZE,
        });
        if (page.length === 0) break;
        cursor = page[page.length - 1]!.id;
        ctx.result.itemsScanned += page.length;

        // per bucket AND tag: one audit row names exactly one tag
        // tagIds: the stored item tags seen in the bucket (all resolve to `tag`) — part of the write guard
        const buckets = new Map<string, { bucket: Bucket; tag: EffectiveTag; ids: string[]; tagIds: Set<string | null> }>();
        const marks = new Map<string, { tag: EffectiveTag; items: Array<{ id: string; expiresAt: Date }> }>();
        const now = new Date();
        for (const m of page) {
          const tag = itemTag(m.retentionTagId, rule, tagsById);
          if (!tag || !tag.enabled) continue;
          const basis = ageBasis(m.createdAt, tag, owner?.deactivatedAt);
          const { expired, expiresAt } = retentionDecision(basis, tag, now, m.restoredAt);
          if (!expired || !expiresAt) continue;
          let bucket: Bucket | null = null;
          switch (tag.action) {
            case 'MOVE_TO_ARCHIVE':
              // Items in the Archive folder (or below it) are archived already.
              if (archive && !rule.path.includes(archive.id)) bucket = 'archive';
              break;
            case 'MOVE_TO_FOLDER': {
              const target = tag.targetFolder ? byName(tag.targetFolder) : null;
              if (target && !rule.path.includes(target.id) && !target.name.startsWith(RECOVERABLE_ROOT)) bucket = `folder:${target.id}`;
              break;
            }
            case 'DELETE_AND_ALLOW_RECOVERY': bucket = 'softDelete'; break;
            case 'PERMANENTLY_DELETE': bucket = 'hardDelete'; break;
            case 'MARK_AS_PAST_RETENTION_LIMIT':
              if (m.retentionExpiresAt?.getTime() !== expiresAt.getTime()) {
                const e = marks.get(tag.id) ?? { tag, items: [] };
                e.items.push({ id: m.id, expiresAt });
                marks.set(tag.id, e);
                ctx.preview?.addSample(sampleOf(mailboxId, owner, folder, m, expiresAt, 'mark', tag));
              }
              break;
          }
          if (bucket) {
            const key = `${bucket}|${tag.id}`;
            const e = buckets.get(key) ?? { bucket, tag, ids: [], tagIds: new Set<string | null>() };
            e.ids.push(m.id);
            e.tagIds.add(m.retentionTagId);
            buckets.set(key, e);
            ctx.preview?.addSample(sampleOf(mailboxId, owner, folder, m, expiresAt, PREVIEW_ACTION[bucket] ?? 'archive', tag));
          }
        }

        for (const { bucket, tag, ids, tagIds } of buckets.values()) {
          const kind = PREVIEW_ACTION[bucket] ?? 'archive';
          // Write only rows still as selected: a message moved, deleted or re-tagged since the page read is left alone.
          const guard: Guard = {
            folderId: folder.id, deletedAt: null, softDeletedAt: null,
            OR: [...tagIds].map((retentionTagId) => ({ retentionTagId })),
          };
          ctx.preview?.add(mailboxId, owner?.email ?? null, folder, kind, ids.length);
          for (const chunk of chunks(ids, BATCH_SIZE)) {
            if (bucket === 'hardDelete') {
              if (ctx.dryRun) { ctx.result.itemsHardDeleted += chunk.length; continue; }
              const { ids: removed, n } = await hardDelete(mailboxId, chunk, guard);
              ctx.result.itemsHardDeleted += n;
              if (removed.length > 0) await auditBatch(ctx, mailboxId, 'delete', removed, n, { mode: 'permanent', ...tagFields(tag), folder: folder.name });
            } else if (bucket === 'softDelete') {
              if (ctx.dryRun) { ctx.result.itemsSoftDeleted += chunk.length; continue; }
              const target = await deletionsFolder();
              const { mapping } = await prisma.$transaction((tx) => moveMessages(tx, chunk, target, {
                targetMailboxId: mailboxId, sourceMailboxId: mailboxId, data: { softDeletedAt: new Date() }, where: guard,
              }));
              touched.add(target);
              if (mapping.length > 0) {
                await auditBatch(ctx, mailboxId, 'delete', mapping.map((x) => x.id), mapping.length, { mode: 'recoverable', ...tagFields(tag), folder: folder.name });
              }
              ctx.result.itemsSoftDeleted += mapping.length;
            } else {
              const target = bucket === 'archive' ? archive! : folders.find((f) => f.id === bucket.slice('folder:'.length))!;
              if (ctx.dryRun) { ctx.result.itemsArchived += chunk.length; continue; }
              const { mapping } = await prisma.$transaction((tx) => moveMessages(tx, chunk, target.id, {
                targetMailboxId: mailboxId, sourceMailboxId: mailboxId, where: guard,
              }));
              touched.add(target.id);
              if (mapping.length > 0) {
                await auditBatch(ctx, mailboxId, 'move', mapping.map((x) => x.id), mapping.length, { ...tagFields(tag), folder: folder.name, targetFolder: target.name });
              }
              ctx.result.itemsArchived += mapping.length;
            }
            if (!ctx.dryRun) touched.add(folder.id);
          }
        }
        for (const { tag, items } of marks.values()) {
          ctx.preview?.add(mailboxId, owner?.email ?? null, folder, 'mark', items.length);
          for (const part of chunks(items, BATCH_SIZE)) {
            if (!ctx.dryRun) {
              await prisma.$transaction(async (tx) => {
                for (const { id, expiresAt } of part) await touchMessages(tx, [id], { retentionExpiresAt: expiresAt }, {
                  mailboxId, where: { folderId: folder.id, deletedAt: null, softDeletedAt: null },
                });
              });
              await auditBatch(ctx, mailboxId, 'mark', part.map((p) => p.id), part.length, { ...tagFields(tag), folder: folder.name });
            }
            ctx.result.itemsMarked += part.length;
          }
        }
        if (page.length < PAGE_SIZE) break;
      }
    }
  } finally {
    if (touched.size > 0) await refreshFolderCounters(touched);
    if (foldersCreated) announceFolderListChange(mailboxId);
  }
}

function sampleOf(
  mailboxId: string, owner: OwnerInfo | null, folder: FolderNode,
  m: { id: string; createdAt: Date }, expiresAt: Date, action: keyof PreviewCounts, tag: EffectiveTag,
): PreviewSample {
  return {
    mailboxId, owner: owner?.email ?? null, folder: folder.name, messageId: m.id,
    deliveredAt: m.createdAt.toISOString(), expiresAt: expiresAt.toISOString(), action, tag: tag.name,
  };
}

const tagFields = (tag: EffectiveTag): Record<string, unknown> => ({
  tagId: tag.id, tag: tag.name, tagAction: tag.action, retentionDays: tag.retentionDays,
  ...(tag.fromDeactivation ? { countFromDeactivation: true } : {}),
});

/**
 * 10.13: one AuditLog row per written batch (actor "System"; written directly —
 * retention evidence never depends on the audit-log toggle) plus the same event
 * for the log forwarder. A failed audit write never undoes the batch: it is
 * recorded as a run error so the run history shows the gap.
 */
async function auditBatch(
  ctx: RunContext, mailboxId: string, kind: 'delete' | 'move' | 'mark',
  ids: readonly string[], count: number, details: Record<string, unknown>,
): Promise<void> {
  const action = `retention.batch.${kind}`;
  const owner = ctx.owners.get(mailboxId)?.email ?? null;
  const changes = {
    runId: ctx.result.runId, count, ...details,
    messageIds: ids.slice(0, AUDIT_ID_CAP),
    ...(ids.length > AUDIT_ID_CAP ? { messageIdsTotal: ids.length } : {}),
  };
  try {
    await prisma.auditLog.create({
      data: {
        actorEmail: 'System', action, targetType: 'mailbox', targetId: mailboxId,
        ...(owner ? { targetName: owner } : {}),
        changes: changes as never, success: true,
      },
    });
  } catch (err) {
    log.error({ err, mailboxId, action }, 'Retention audit row not written');
    ctx.result.errors.push(`Mailbox ${mailboxId}: audit row for ${action} (${count}) not written`);
  }
  emitLogEvent({
    category: 'audit', action, outcome: 'success',
    fields: {
      user: { name: 'System' },
      coremail: { mailbox: { id: mailboxId, ...(owner ? { owner } : {}) }, retention: changes },
    },
  });
}

type Guard = NonNullable<MoveOpts['where']>;

/**
 * Removes live rows for good: expunge (message store: modSeq, realtime) only the rows that
 * still match `guard`, then purge exactly those (rows, item state, objects).
 */
async function hardDelete(mailboxId: string, ids: string[], guard: Guard): Promise<{ ids: string[]; n: number }> {
  const expunged = await prisma.$transaction(async (tx) => {
    const modSeq = (await expunge(tx, ids, { mailboxId, where: guard })).get(mailboxId);
    if (modSeq === undefined) return [];
    // the rows this expunge wrote carry its modSeq (the mailbox lock is held until commit)
    return (await tx.message.findMany({ where: { id: { in: ids }, modSeq }, select: { id: true } })).map((r) => r.id);
  });
  // never purge without ids: purgeRecoverableItems(mailboxId) empties every recoverable item of the mailbox
  if (expunged.length === 0) return { ids: [], n: 0 };
  return { ids: expunged, n: await purgeRecoverableItems(mailboxId, expunged) };
}

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// ── Recovery sweep ───────────────────────────────────────────────────────────

async function sweepRecoverableItems(deletionsDays: number, ctx: RunContext): Promise<void> {
  // 1. Deletions: softDeletedAt older than the deleted-item retention → removed.
  //    0 days = kept until purged by hand (like DELETED_ITEM_RETENTION_DAYS=0 for tombstones).
  if (deletionsDays > 0) {
    const cutoff = new Date(Date.now() - deletionsDays * DAY_MS);
    const deletionFolders = await prisma.folder.findMany({ where: { name: RECOVERABLE_DELETIONS }, select: { id: true, mailboxId: true } });
    for (const df of deletionFolders) {
      if (stopped(ctx)) return;
      try {
        await purgeFolder(df, { softDeletedAt: { lt: cutoff } }, ctx, 'deletions');
      } catch (err) {
        log.error({ err, mailboxId: df.mailboxId }, 'Recoverable items sweep failed');
        ctx.result.errors.push(`Mailbox ${df.mailboxId}: sweep: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  // 2. Purges (filled by runs before 10.2, or by a client): removed.
  const purgeFolders = await prisma.folder.findMany({ where: { name: RECOVERABLE_PURGES }, select: { id: true, mailboxId: true } });
  for (const pf of purgeFolders) {
    if (stopped(ctx)) return;
    try {
      await purgeFolder(pf, {}, ctx, 'purges');
    } catch (err) {
      log.error({ err, mailboxId: pf.mailboxId }, 'Purges sweep failed');
      ctx.result.errors.push(`Mailbox ${pf.mailboxId}: purge: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Removes the matching rows of a Recoverable Items folder in batches. Pages by id
 * (10.13: a dry run counts every row — it used to stop after the first 500).
 */
async function purgeFolder(
  f: { id: string; mailboxId: string }, where: { softDeletedAt?: { lt: Date } }, ctx: RunContext, source: 'deletions' | 'purges',
): Promise<void> {
  let cursor: string | undefined;
  for (;;) {
    const ids = (await prisma.message.findMany({
      where: { folderId: f.id, deletedAt: null, ...where, ...(cursor ? { id: { gt: cursor } } : {}) },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
    })).map((m) => m.id);
    if (ids.length === 0) return;
    cursor = ids[ids.length - 1];
    if (ctx.dryRun) {
      ctx.result.itemsHardDeleted += ids.length;
    } else {
      const { ids: removed, n } = await hardDelete(f.mailboxId, ids, { folderId: f.id, deletedAt: null, ...where });
      ctx.result.itemsHardDeleted += n;
      if (removed.length > 0) await auditBatch(ctx, f.mailboxId, 'delete', removed, n, {
        mode: 'purge', source, ...(where.softDeletedAt ? { deletedBefore: where.softDeletedAt.lt.toISOString() } : {}),
      });
    }
    if (ids.length < BATCH_SIZE || stopped(ctx)) return;
  }
}


// ── Helpers ──────────────────────────────────────────────────────────────────

/** The folder `name` of the mailbox — created (hidden for IMAP subscriptions) when missing. */
async function ensureFolder(mailboxId: string, folders: FolderNode[], name: string, displayName: string, parentId: string | null): Promise<string> {
  const found = folders.find((f) => f.name === name);
  if (found) return found.id;
  let created: FolderNode;
  try {
    created = await prisma.folder.create({
      data: { mailboxId, name, displayName, ...(parentId ? { parentId } : {}), subscribed: false },
      select: { id: true, name: true, displayName: true, parentId: true, retentionTagId: true },
    });
  } catch (err) {
    // Created meanwhile (unique mailboxId + name): use that one.
    const existing = await prisma.folder.findFirst({
      where: { mailboxId, name },
      select: { id: true, name: true, displayName: true, parentId: true, retentionTagId: true },
    });
    if (!existing) throw err;
    created = existing;
  }
  folders.push(created);
  return created.id;
}
