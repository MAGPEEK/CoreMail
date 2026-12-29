/**
 * 9.4: the compose area — inline in the reading pane (new mail, reply, reply
 * all, forward, a reopened draft) or in its own window (/compose/<draftId>).
 * Redesign: a raised card (inline) with the header row (Senden, icons, status,
 * Verwerfen), the address block, attachments, the body and the formatting bar at
 * the bottom; files dropped anywhere on it are attached. Server draft
 * semantics are those of 8.1/9.3 (autosave, undo hold, schedule, discard); the
 * inventory and the model are in docs/compose.md. Esc saves and closes,
 * Ctrl/⌘+Enter sends.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { EditorContent } from '@tiptap/react';
import { Paperclip } from 'lucide-react';
import toast from 'react-hot-toast';
import { ComposeCommandRow, type ComposeCommandActions, type ComposeCommandState, type ComposeStatusLine } from './ComposeCommandRow.js';
import { ComposeFormatBar } from './ComposeFormatBar.js';
import { GLASS_EDGE, ON_PICTURE } from '../../lib/paneLayout.js';
import { MessageOptionsDialog, type MessageOptions } from './MessageOptionsDialog.js';
import { AccessibilityDialog } from './AccessibilityDialog.js';
import { ComposeFields } from './ComposeFields.js';
import { AttachmentChips } from './AttachmentChips.js';
import { SchedulePopover } from './SchedulePopover.js';
import { useComposeTemplateActions } from './ComposeTemplateActions.js';
import { EmojiPopover } from './EmojiPopover.js';
import { PromptDialog } from '../PromptDialog.js';
import { isModalOpen } from '../Modal.js';
import { confirmDialog } from '../../lib/confirm.js';
import { queueHeldSend } from '../DelayedSendToast.js';
import { attachmentsAfterSave, finishRuntime, type ComposePayload } from './composeRuntime.js';
import { hasLiveOpener, postToOpenerAndWait, trackPopout } from './popoutChannel.js';
import { hasQuotedOriginal } from '../editorExtensions.js';
import { COMPOSE_EDITOR_CLASS, QUOTE_FOLDED_CLASS, useComposeEditor } from '../../hooks/useComposeEditor.js';
import { TableGrowHandles } from './TableGrowHandles.js';
import { useComposeSender } from '../../hooks/useComposeSender.js';
import { useComposeOriginal, useForwardAttachments, useOriginalAsAttachment } from '../../hooks/useComposeOriginal.js';
import { useComposeSignature } from '../../hooks/useComposeSignature.js';
import { useComposeDraft } from '../../hooks/useComposeDraft.js';
import { useWebmailFeatures } from '../../hooks/useWebmailFeatures.js';
import { oversizedAttachment, parseImageDecision } from '../../lib/webmailFeatures.js';
import { useUiPrefs, useUiStore, type ComposeAttachment, type ComposeContext, type ComposeSnapshot, type ComposeTabEntry } from '../../store/ui.js';
import { usePreferences, useRegional } from '../../store/preferences.js';
import { quoteMailHtml, textToQuotedHtml } from '../../lib/mailHtml.js';
import { replyThreading, safeLinkUrl } from '../../lib/compose.js';
import {
  buildQuoteHtml, composeBodyText, forwardsSingleAttachments, isLongQuote, isReplyMode, quotePrefFor, quoteStartsFolded, quoteStyleFor,
  quotedPart, subjectFor, textToParagraphsHtml, type TextBlock,
} from '../../lib/composeQuote.js';
import { commitText, fromList, initialRecipients, recipientList, sendBlockers, type RecipientValue } from '../../lib/recipients.js';
import {
  addAttachments, composeFieldVisibility, dragHasFiles, draftStatusText, hasPendingChanges, initialFocus,
  inlineImageProblem, MAX_ATTACHMENTS,
} from '../../lib/composeRules.js';
import { formatBarVisible } from '../../lib/composeToolbar.js';
import { isSendCombo } from '../../lib/shortcuts.js';
import { checkAccessibility, collectA11yItems, jumpTarget, type A11yIssue } from '../../lib/composeA11y.js';
import {
  MAX_NAME_CHECKS, applyNameCheck, mergeNameCheck, nameCheckQuery, nameCheckReplacements, needsNameCheck, resolveRecipient,
  type DirectoryEntry, type NameCheckResult, type UnresolvedReason,
} from '../../lib/nameCheck.js';
import { dateTimeInsertOptions } from '../../lib/composeFormat.js';
import { api } from '../../api/client.js';
import { POPOUT_FEATURES, popoutUrl, popoutWindowName, sendMessage, type SendFlags } from '../../lib/composePopout.js';
import { toImportance, type Importance } from '../../lib/importance.js';
import { toSensitivity, type Sensitivity } from '../../lib/sensitivity.js';
import { isDraftAttachment } from '../../lib/draft-autosave.js';
import { deleteDraft, sendDraft, unsendDraft, type LoadedDraft, type SavedDraftResponse } from '../../lib/draft-api.js';
import { needsAttachmentReminder } from '../../lib/attachmentReminder.js';
import { receiptRequestOption } from '../../lib/readBehaviour.js';
import { formatLongDateTime, formatTime } from '../../lib/regionalFormat.js';
import { composeTextDefaults } from '../../lib/composeFonts.js';
import { OWN_MAILBOX, senderDraftFields, senderFromDraft, senderKey } from '../../lib/mailboxContext.js';
import { toastError } from '../../lib/errors.js';
import { quoteWithoutRemote } from '../../lib/mailHtml.js';
import { parseSmimeMode, smimeStopOf, withoutAddresses, type SmimeStop, type StopAction } from '../../lib/smime.js';
import { useComposeSmime } from './useComposeSmime.js';
import { SmimeStopDialog } from './SmimeStopDialog.js';
import { fmt, useT } from '../../i18n/useT.js';

export type ComposeOutcome =
  | { kind: 'closed'; draftId: string | null; subject: string }
  | { kind: 'sent' } | { kind: 'scheduled' } | { kind: 'discarded' } | { kind: 'handedOff' } | { kind: 'poppedOut' }
  /** The draft is already open in a compose window (that window came to the front). */
  | { kind: 'elsewhere' };

export type ComposeVariant = 'inline' | 'window';

interface Props {
  tabKey: string;
  variant: ComposeVariant;
  /** Called after the compose was finished (the tab is gone). */
  onDone?: (outcome: ComposeOutcome) => void;
  /** 10.7: the draft tab strip at the top of the card (inline only). */
  tabStrip?: ReactNode;
}

const ROOT_CLASS: Record<ComposeVariant, string> = {
  // >= 768 px: the card is the content card of the floating layout (10.1); < 768 px: full screen, above the app rail
  // (z-50, later in the DOM); dialogs and menus stay above it
  inline: 'relative flex flex-col flex-1 min-w-0 min-h-0 max-md:bg-surface max-md:fixed max-md:inset-0 max-md:z-50',
  window: 'relative flex flex-col h-full min-h-0 bg-surface',
};

/** The card itself: raised with a border and a soft shadow inline from 768 px, flat otherwise. */
const CARD_CLASS: Record<ComposeVariant, string> = {
  inline: `relative flex flex-col flex-1 min-w-0 min-h-0 overflow-hidden bg-surface md:rounded-xl md:border md:border-line md:shadow-md animate-compose-in ${ON_PICTURE} ${GLASS_EDGE}`,
  window: 'relative flex flex-col flex-1 min-w-0 min-h-0 bg-surface',
};

/** The compose area of one draft tab (nothing while the tab does not exist). */
export function ComposePane({ tabKey, variant, onDone, tabStrip }: Props) {
  const tab = useUiStore((s) => s.compose.tabs.find((t) => t.key === tabKey));
  // The layout changed (turned tablet, resized window): the pane it replaces stores its text on unmount, after this first render
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  if (!tab || !ready) return null;
  return <ComposeForm tab={tab} variant={variant} tabStrip={tabStrip} {...(onDone ? { onDone } : {})} />;
}

type ComposeDialog = { kind: 'options' } | { kind: 'a11y'; issues: A11yIssue[] };

interface ContactHit { displayName?: string | null; email?: string | null }

/** Address book entries for one "Namen prüfen" query (own contacts + directory). */
async function lookupRecipient(entry: string): Promise<DirectoryEntry[]> {
  const q = nameCheckQuery(entry);
  if (!q) return [];
  const hits = await api.get<ContactHit[]>(`/contacts?q=${encodeURIComponent(q)}`);
  return hits.map((h) => ({ displayName: h.displayName ?? '', email: h.email ?? '' }));
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

function ComposeForm({ tab, variant, onDone, tabStrip }: { tab: ComposeTabEntry; variant: ComposeVariant; onDone?: (o: ComposeOutcome) => void; tabStrip?: ReactNode }) {
  const t = useT();
  const qc = useQueryClient();
  const ui = useUiStore;
  const [ctx] = useState<ComposeContext>(tab.ctx);
  const restore = ctx.restore;
  const mode = ctx.mode;
  const mailbox = ctx.mailbox ?? OWN_MAILBOX;
  const bodyFromSnapshot = !!restore && !restore.bodyPending;
  const loadFromServer = !!ctx.draftId && !restore;

  const sender = useComposeSender(mailbox, restore ?? {});
  const composePrefs = usePreferences((s) => s.prefs.compose);
  const density = usePreferences((s) => s.prefs.view.density);
  const updatePreferences = usePreferences((s) => s.update);
  const receiptOption = receiptRequestOption(usePreferences((s) => s.prefs.reading.requestReceipts));
  const regional = useRegional();
  const { sendDelaySec } = useUiPrefs();

  // ── Fields ─────────────────────────────────────────────────────────────────
  const [start] = useState(() => initialRecipients(mode, ctx, sender.ownAddresses));
  const [to, setTo] = useState<RecipientValue>(() => fromList(restore ? restore.to : start.to));
  const [cc, setCc] = useState<RecipientValue>(() => fromList(restore ? restore.cc : start.cc));
  const [bcc, setBcc] = useState<RecipientValue>(() => fromList(restore?.bcc ?? ctx.template?.bcc ?? []));
  const [showCc, setShowCc] = useState(restore?.showCc ?? false);
  const [showBcc, setShowBcc] = useState(restore?.showBcc ?? false);
  const [subject, setSubject] = useState(restore?.subject ?? subjectFor(mode, ctx.subject));
  const [attachments, setAttachments] = useState<ComposeAttachment[]>(restore?.attachments ?? ctx.attachments ?? []);
  const uploadLimit = useWebmailFeatures().content.maxUploadBytes;
  const [plainText, setPlainText] = useState(restore?.plainText ?? composePrefs.format === 'plain');
  const [requestReceipt, setRequestReceipt] = useState(restore?.requestReceipt ?? receiptOption.checked);
  const [deliveryReceipt, setDeliveryReceipt] = useState(restore?.deliveryReceipt ?? false);
  const [importance, setImportance] = useState<Importance>(restore?.importance ?? 'normal');
  const [sensitivity, setSensitivity] = useState<Sensitivity>(restore?.sensitivity ?? 'normal');
  const [showFrom, setShowFrom] = useState(restore?.showFrom ?? false);
  const [quoteFolded, setQuoteFolded] = useState(restore?.quoteFolded ?? false);
  const [scheduling, setScheduling] = useState(false);
  const [checkingNames, setCheckingNames] = useState(false);
  const [unresolved, setUnresolved] = useState<Record<string, UnresolvedReason>>({});
  const [dragging, setDragging] = useState(false);
  const [popover, setPopover] = useState<{ kind: 'schedule' | 'emoji'; anchor: HTMLElement } | null>(null);
  const [dialog, setDialog] = useState<ComposeDialog | null>(null);
  const [linkDialog, setLinkDialog] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const threading = useRef<NonNullable<ComposeSnapshot['threading']>>(restore?.threading ?? {});
  const recipientsTouched = useRef(!!restore);
  const bodyBuilt = useRef(bodyFromSnapshot || loadFromServer);
  const draftLoaded = useRef(!loadFromServer);
  const busyAction = useRef(false);
  const lastHtml = useRef(restore?.bodyHtml ?? '');
  const refs = { to: useRef<HTMLInputElement>(null), cc: useRef<HTMLInputElement>(null), bcc: useRef<HTMLInputElement>(null) };
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const insertImageRef = useRef<(file: File) => void>(() => undefined);

  const { original, originalId, loading: originalLoading } = useComposeOriginal({ mode, id: ctx.id, mailbox });
  // 12.8: protection (lock button), recipient marks and the stop dialog of a refused send
  const originalEncrypted = ctx.originalEncrypted === true || original?.smime?.encrypted === true;
  const noRemote = originalEncrypted || original?.externalImages === 'never';
  const smime = useComposeSmime({
    initial: restore?.smime, originalEncrypted, from: sender.selected?.address,
    entries: [...to.entries, ...cc.entries, ...bcc.entries], bcc: bcc.entries,
  });
  const [stop, setStop] = useState<(SmimeStop & { at?: Date }) | null>(ctx.smimeStop ?? null);
  const confirmPlain = useRef(false);
  const editor = useComposeEditor({
    label: t('compose_body'), placeholder: t('compose_body_placeholder'), onPasteImage: (f) => insertImageRef.current(f),
    // external images of the original only when the reader allowed them (reader click / trusted sender / policy)
    showExternalImages: () => !noRemote
      && (ctx.showExternalImages === true || parseImageDecision(original?.externalImages) === 'load'),
  });

  const editorHtml = () => {
    if (editor && !editor.isDestroyed) lastHtml.current = editor.getHTML();
    return lastHtml.current;
  };
  // 10.10.12: "Mit Zitierlinie": every line of the quoted original starts with "> " (both formats, also before switching to plain)
  const editorText = () => {
    if (!editor || editor.isDestroyed) return '';
    const blocks: TextBlock[] = [];
    editor.state.doc.forEach((n) => {
      blocks.push({ type: n.type.name, quote: n.attrs['quote'], text: n.textBetween(0, n.content.size, '\n', '\n') });
    });
    return composeBodyText(blocks);
  };

  // ── Server draft ─────────────────────────────────────────────────────────────
  const payload = (): ComposePayload => {
    // Threading: the original's Message-ID (+ References); the internal id only when it has none / did not load
    let th = threading.current;
    if (isReplyMode(mode) && ctx.id) th = original ? replyThreading(original) : { inReplyTo: ctx.id };
    if (mode === 'forward' && ctx.id) th = { forwardOf: ctx.id };
    return {
      to: recipientList(to),
      cc: recipientList(cc),
      bcc: recipientList(bcc),
      subject,
      // 9.4: plain-text format sends the text only
      bodyHtml: plainText ? '' : editorHtml(),
      bodyText: editorText(),
      ...(th.inReplyTo ? { inReplyTo: th.inReplyTo } : {}),
      ...(th.references ? { references: th.references } : {}),
      ...(th.forwardOf ? { forwardOf: th.forwardOf } : {}),
      ...senderDraftFields(sender.selected),
      importance,
      sensitivity,
      ...(smime.forDraft() ? { smime: smime.forDraft()! } : {}),
      keepAttachmentIds: attachments.filter(isDraftAttachment).map((a) => a.id),
      files: attachments.filter((a): a is File => !isDraftAttachment(a)),
      snapshot: [...attachments],
    };
  };

  const snapshot = (forwardPending = false): ComposeSnapshot => ({
    to: recipientList(to), cc: recipientList(cc), bcc: recipientList(bcc), subject,
    bodyHtml: editorHtml(), attachments: [...attachments],
    ...(editor ? { caret: editor.state.selection.head } : {}),
    showCc, showBcc, fromKey: sender.fromKey, draftSender: sender.draftSender,
    requestReceipt, deliveryReceipt, importance, sensitivity, showFrom, plainText, quoteFolded, signature: signature.state(), threading: threading.current,
    ...(smime.forDraft() ? { smime: smime.forDraft()! } : {}),
    ...(bodyBuilt.current ? {} : { bodyPending: true }),
    ...(forwardPending ? { forwardPending: true } : {}),
  });

  const onLoaded = (d: LoadedDraft) => {
    draftLoaded.current = true;
    setTo(fromList(d.to));
    setCc(fromList(d.cc));
    setBcc(fromList(d.bcc));
    setShowCc(d.cc.length > 0);
    setShowBcc(d.bcc.length > 0);
    setSubject(d.subject);
    setAttachments(d.attachments);
    threading.current = {
      ...(d.inReplyTo ? { inReplyTo: d.inReplyTo } : {}),
      ...(d.references.length ? { references: d.references.join(' ') } : {}),
      ...(d.forwardOf ? { forwardOf: d.forwardOf } : {}),
    };
    // sender of the reopened draft (own address when it has none)
    const fromDraft = senderFromDraft(d.sendAs, d.sendOnBehalfOf, sender.ownEmail);
    sender.setDraftSender(fromDraft);
    sender.setFromKey(fromDraft ? senderKey(fromDraft) : 'self:');
    setImportance(toImportance(d.importance));
    setSensitivity(toSensitivity(d.sensitivity));
    smime.choose(parseSmimeMode(d.smime));
    if (!d.bodyHtml && d.bodyText) setPlainText(true);
    editor?.commands.setContent(d.bodyHtml || textToParagraphsHtml(d.bodyText));
    setQuoteFolded(!!d.inReplyTo && isLongQuote(quotedPart(d.bodyHtml)));
    focusInitial(d.to.length);
  };

  const onSaved = (saved: SavedDraftResponse, state: ComposePayload) => {
    setAttachments((cur) => {
      const r = attachmentsAfterSave(cur, state, saved);
      if (r.lost > 0) toast.error(fmt(t('compose_draft_attach_lost'), { n: r.lost }));
      return r.list;
    });
    ui.getState().updateComposeTab(tab.key, { draftId: saved.id });
    void qc.invalidateQueries({ queryKey: ['messages'] });
  };

  const forwardLoadingRef = useRef(false);
  const { runtime, saveInfo, draftLoading } = useComposeDraft({
    tabKey: tab.key, ctx, editor, loadFromServer, payload,
    // 9.4: a draft open in a compose window is not opened inline a second time
    ...(variant === 'inline' ? { onElsewhere: () => { toast(t('compose_open_elsewhere')); end({ kind: 'elsewhere' }); } } : {}),
    freeze: () => (draftLoaded.current ? snapshot(forwardLoadingRef.current) : null),
    onLoaded, onSaved,
  });
  const saver = runtime.saver;
  const touch = () => saver.touch();

  // ── Body ─────────────────────────────────────────────────────────────────────
  // 10.10.12: Settings → Verfassen decides how the original is inserted
  // frozen when the compose opens: a later pref change (settings, sync) must not re-key the attachment fetches
  const [quotePref] = useState(() => quotePrefFor(mode, composePrefs));
  const quoteStyle = quoteStyleFor(quotePref);
  const quoteHtml = () => {
    if (mode === 'new' || !quoteStyle) return '';
    const body = ctx.bodyHtml || (original ? (original.bodyHtml || textToQuotedHtml(original.bodyText ?? '')) : '');
    if (!body) return '';
    // Sender, recipients, subject and body of the original are untrusted: escaped / sanitised
    return buildQuoteHtml({
      fromAddr: original?.fromAddr ?? ctx.fromAddr ?? '',
      fromName: original?.fromName ?? ctx.fromName,
      date: original?.date ?? ctx.date,
      toAddrs: original?.toAddrs ?? ctx.toAddrs,
      ccAddrs: original?.ccAddrs ?? ctx.ccAddrs,
      subject: original?.subject ?? ctx.subject,
    }, noRemote ? quoteWithoutRemote(body) : quoteMailHtml(body), {
      from: t('compose_q_from'), sent: t('compose_q_sent'), to: t('compose_q_to'), cc: t('compose_q_cc'), subject: t('compose_q_subject'),
    }, (d) => formatLongDateTime(d, regional), quoteStyle);
  };
  const waiting = (!!originalId && originalLoading) || sender.pending;
  const signature = useComposeSignature({
    editor,
    build: bodyFromSnapshot || loadFromServer ? 'never' : (waiting ? 'wait' : 'now'),
    replyOrForward: mode !== 'new',
    signatureKey: sender.signatureKey,
    quoteHtml,
    leadHtml: () => ctx.template?.bodyHtml ?? '',
    fontDefaults: composeTextDefaults(composePrefs),
    initial: restore?.signature,
    onBuilt: (quote) => {
      bodyBuilt.current = true;
      setQuoteFolded(quoteStartsFolded(mode, quote));
      focusInitial();
    },
  });

  // Snapshot (tab switch, undo send): its body as it was
  const snapshotApplied = useRef(false);
  useEffect(() => {
    if (!editor || !bodyFromSnapshot || snapshotApplied.current || !restore) return;
    snapshotApplied.current = true;
    // keep trailing and double spaces: without them the stored caret position lands elsewhere
    editor.commands.setContent(restore.bodyHtml, false, { preserveWhitespace: true });
    editor.commands.focus(restore.caret ?? 'start');
  }, [editor]);

  const addFetched = (files: File[]) => setAttachments((prev) => addAttachments([], [...files, ...prev]).list);
  const filesPending = !restore || !!restore.forwardPending;
  // a forward with "Ursprüngliche Nachricht anfügen" carries the single attachments inside the .eml
  const forwardAttachLoading = useForwardAttachments({
    enabled: forwardsSingleAttachments(mode, quotePref) && filesPending,
    original,
    mailbox,
    add: addFetched,
  });
  const originalAttachLoading = useOriginalAsAttachment({
    enabled: mode !== 'new' && quotePref === 'attach' && filesPending,
    original,
    mailbox,
    add: addFetched,
  });
  const forwardLoading = forwardAttachLoading || originalAttachLoading;
  forwardLoadingRef.current = forwardLoading;

  // Reply (all): An / Cc again once the original (the list has no Cc) or the own address is known
  const ownKey = sender.ownAddresses.join(',');
  useEffect(() => {
    if (!isReplyMode(mode) || restore || recipientsTouched.current) return;
    const r = initialRecipients(mode, original ?? ctx, sender.ownAddresses);
    setTo(fromList(r.to));
    setCc(fromList(r.cc));
  }, [original, ownKey]);

  // The tab strip and an own window show the subject as typed
  useEffect(() => { ui.getState().updateComposeTab(tab.key, { subject }); }, [subject]);

  function focusInitial(toCount = recipientList(to).length) {
    requestAnimationFrame(() => {
      if (initialFocus(mode, toCount) === 'to') refs.to.current?.focus();
      else editor?.commands.focus('start');
    });
  }

  // ── Actions ──────────────────────────────────────────────────────────────────
  const busy = forwardLoading || draftLoading || scheduling;
  const blockers = sendBlockers({ to, cc, bcc });
  // 10.1: Senden stays usable without a recipient and says what is missing (readyToSend)
  const canSend = !busy;
  const invalidateMail = () => {
    void qc.invalidateQueries({ queryKey: ['messages'] });
    void qc.invalidateQueries({ queryKey: ['folders'] });
  };
  const announce = (text: string) => setAnnouncement(text);

  /** Saves the current state as the server draft (forced) and returns its id. */
  const saveNow = async (): Promise<string> => {
    saver.touch();
    const id = await saver.flush();
    if (!id) throw new Error(t('draft_save_failed'));
    return id;
  };

  const returnFocus = () => {
    if (variant === 'window') return;
    const el = runtime.returnFocus;
    requestAnimationFrame(() => {
      if (el?.isConnected) el.focus();
      else document.querySelector<HTMLElement>('[data-coremail-toolbar] [data-roving-stop]')?.focus();
    });
  };

  /** The tab is done: no more saving, the compose area goes away. */
  const end = (outcome: ComposeOutcome) => {
    finishRuntime(tab.key);
    ui.getState().closeCompose(tab.key);
    returnFocus();
    onDone?.(outcome);
  };

  /** Checks before a send; false = do not send. */
  const readyToSend = async (): Promise<boolean> => {
    if (!canSend || busyAction.current || runtime.finished) return false;
    if (blockers.missingTo) {
      toast.error(t('compose_send_need_to_focus'));
      refs.to.current?.focus();
      return false;
    }
    if (blockers.invalid.length) {
      toast.error(fmt(t('compose_invalid_recipients'), { list: blockers.invalid.slice(0, 3).join(', ') }));
      return false;
    }
    const forgotten = needsAttachmentReminder(composePrefs.attachmentReminder, attachments.length, subject, editorHtml());
    return !forgotten || confirmDialog({
      title: t('confirm_attachment_title'), message: fmt(t('confirm_attachment_body'), { word: forgotten }),
      confirmLabel: t('confirm_send_anyway'), tone: 'primary',
    });
  };
  const sendFlags = (): SendFlags => ({
    requestReceipt: requestReceipt && receiptOption.visible, requestDeliveryReceipt: deliveryReceipt,
    ...(smime.forSend() ? { smime: smime.forSend()! } : {}), ...(confirmPlain.current ? { confirmPlain: true } : {}),
  });
  const sendOptions = () => {
    const f = sendFlags();
    return {
      ...(f.requestReceipt ? { requestReceipt: true } : {}), ...(f.requestDeliveryReceipt ? { requestDeliveryReceipt: true } : {}),
      ...(f.smime ? { smime: f.smime } : {}), ...(f.confirmPlain ? { confirmPlain: true } : {}),
    };
  };
  /** An unprotected forward of an encrypted mail: asked before the window closes; the server asks as well. */
  const askPlainForward = (at?: Date): boolean => {
    if (isReplyMode(mode) || !originalEncrypted || confirmPlain.current || smime.forSend() === 'encrypt') return false;
    setStop({ code: 'SMIME_REPLY_PLAIN', missing: [], ...(at ? { at } : {}) });
    return true;
  };

  /**
   * Senden / Ctrl+Enter: the mail is saved as a server draft and handed to the
   * server with the undo hold (Settings → Ansicht, default 10 s) — sent even if
   * this tab is closed. Undo reopens the draft. In its own window the send is
   * handed to the main window (its undo toast) and the window closes.
   */
  const send = async () => {
    if (askPlainForward() || !(await readyToSend())) return;
    if (variant === 'window' && hasLiveOpener()) { void handOffSend(); return; }
    sendHere();
  };

  const sendHere = () => {
    const restoreSnapshot = snapshot();
    const { smimeStop: _, ...baseCtx } = ctx;
    const options = sendOptions();
    confirmPlain.current = false;
    queueHeldSend({
      delaySec: sendDelaySec,
      start: async () => {
        const id = await saveNow();
        await sendDraft(id, { undoDelaySec: sendDelaySec, ...options });
        return id;
      },
      undo: (id) => unsendDraft(id),
      reopenAfterUndo: (id) => ({ mode: 'new', draftId: id, mailbox }),
      reopenOnError: (err) => {
        const smimeStop = smimeStopOf(err);
        return { ...baseCtx, restore: restoreSnapshot, ...(saver.draftId ? { draftId: saver.draftId } : {}), ...(smimeStop ? { smimeStop } : {}) };
      },
      onSent: invalidateMail,
    });
    // the draft is in the Drafts folder now; the list shows it until it is sent
    setTimeout(invalidateMail, 1500);
    end({ kind: 'sent' });
  };

  /**
   * Own window: the main window sends (and answers `accepted`). Without an
   * answer — main window reloaded, busy or gone — this window sends itself;
   * the server's send claim keeps it to one send either way.
   */
  const handOffSend = async () => {
    busyAction.current = true;
    try {
      const id = await saveNow();
      if (await postToOpenerAndWait(sendMessage(id, sendFlags(), mailbox))) { end({ kind: 'handedOff' }); return; }
    } catch (err) {
      toastError(err);
      return;
    } finally {
      busyAction.current = false;
    }
    sendHere();
  };

  const schedule = async (date: Date) => {
    setPopover(null);
    if (askPlainForward(date) || !(await readyToSend())) return;
    busyAction.current = true;
    setScheduling(true);
    try {
      const id = await saveNow();
      const options = sendOptions();
      confirmPlain.current = false;
      await sendDraft(id, { scheduledAt: date.toISOString(), ...options });
      toast.success(fmt(t('compose_scheduled'), { date: formatLongDateTime(date, regional) }));
      invalidateMail();
      end({ kind: 'scheduled' });
    } catch (err) {
      const refused = smimeStopOf(err);
      if (refused) setStop({ ...refused, at: date });
      else toastError(err);
    } finally {
      busyAction.current = false;
      setScheduling(false);
    }
  };

  const onStopAction = (action: StopAction) => {
    const at = stop?.at;
    const missing = stop?.missing ?? [];
    setStop(null);
    if (action === 'removeMissing') {
      for (const [value, set] of [[to, setTo], [cc, setCc], [bcc, setBcc]] as const) {
        set({ ...value, entries: withoutAddresses(value.entries, missing) });
      }
      recipientsTouched.current = true;
      touch();
      return;
    }
    if (action === 'signOnly') smime.choose('sign');
    if (action === 'sendEncrypted') smime.choose('encrypt');
    if (action === 'sendUnprotected') smime.choose('none');
    if (action === 'sendPlain' || action === 'sendUnprotected') confirmPlain.current = true;
    touch();
    if (at) void schedule(at); else void send();
  };

  const discard = async () => {
    if (!(await confirmDialog({ title: t('confirm_draft_discard_title'), message: t('confirm_draft_discard_body'), confirmLabel: t('confirm_discard') }))) return;
    runtime.finished = true;
    saver.dispose();                    // no further autosave
    try {
      // a save may be running: wait for its result to know the latest version
      const id = saver.draftId || saver.status === 'saving' ? await saver.flush().catch(() => saver.draftId) : null;
      if (id) await deleteDraft(id);
      saver.forget();
      toast(t('draft_discarded'), { duration: 3000 });
      void qc.invalidateQueries({ queryKey: ['messages'] });
      end({ kind: 'discarded' });
    } catch (err) {
      runtime.finished = false;
      toastError(err);
    }
  };

  /** ✕ / Esc: saves and closes; asks only when the draft cannot be saved. */
  const close = async () => {
    if (busyAction.current) return;
    busyAction.current = true;
    const pending = hasPendingChanges(saver.status);
    try {
      await saver.flush();
    } catch {
      const ok = await confirmDialog({ title: t('confirm_close_unsaved_title'), message: t('confirm_close_unsaved_body'), confirmLabel: t('confirm_close_anyway') });
      if (!ok) { busyAction.current = false; return; }
    }
    saver.dispose();
    if (pending && saver.draftId) toast.success(t('draft_saved_closed'));
    end({ kind: 'closed', draftId: saver.draftId, subject });
  };

  const saveDraftNow = () => {
    saver.touch();
    // the reason (e.g. too large) is shown, not only that it failed
    saver.flush().then(() => toast.success(t('draft_saved_closed')), toastError);
  };

  /** "In neuem Fenster öffnen": save, open /compose/<id>, close the inline compose. */
  const popOut = async () => {
    // opened inside the click (popup blockers), pointed at the draft once it is saved
    const win = window.open('', popoutWindowName(tab.key), POPOUT_FEATURES);
    if (!win) { toast.error(t('compose_popout_blocked')); return; }
    busyAction.current = true;
    try {
      const id = await saveNow();
      saver.dispose();
      trackPopout(win);
      win.location.replace(popoutUrl(id, mailbox));
      end({ kind: 'poppedOut' });
    } catch (err) {
      win.close();
      toastError(err);
    } finally {
      busyAction.current = false;
    }
  };

  const togglePlain = async () => {
    if (!plainText) {
      const text = editorText();
      if (text.trim() && !(await confirmDialog({ title: t('confirm_plain_title'), message: t('confirm_plain_body'), confirmLabel: t('confirm_convert'), tone: 'primary' }))) return;
      editor?.commands.setContent(textToParagraphsHtml(text));
      setQuoteFolded(false);
    }
    setPlainText((v) => !v);
    touch();
  };

  const addFiles = (picked: File[]) => {
    // 9.4 webmail policy: per-attachment size limit (the server refuses larger files too)
    const tooLarge = oversizedAttachment(picked, uploadLimit);
    if (tooLarge && uploadLimit !== null) {
      toast.error(fmt(t('compose_attachment_too_large'), { name: tooLarge.name, max: Math.max(1, Math.round(uploadLimit / 1024 / 1024)) }));
    }
    const files = uploadLimit === null ? picked : picked.filter((f) => f.size <= uploadLimit);
    if (files.length === 0) return;
    const r = addAttachments(attachments, files, MAX_ATTACHMENTS);
    if (r.rejected) toast.error(fmt(t('compose_too_many_attachments'), { max: MAX_ATTACHMENTS, n: r.rejected }));
    setAttachments(r.list);
    touch();
  };

  const insertImage = (file: File) => {
    if (plainText) return;              // plain text carries no pictures (attach the file instead)
    const problem = inlineImageProblem(file);
    if (problem) { toast.error(t(problem === 'type' ? 'compose_image_type' : 'compose_image_size')); return; }
    readFileAsDataUrl(file).then((src) => {
      if (src) editor?.chain().focus().setImage({ src }).run();
    }, toastError);
  };
  insertImageRef.current = insertImage;

  const applyLink = (url: string) => {
    const href = safeLinkUrl(url);
    if (!href || !editor) return;
    if (editor.state.selection.empty && !editor.isActive('link')) {
      editor.chain().focus().insertContent({ type: 'text', text: url.trim(), marks: [{ type: 'link', attrs: { href } }] }).run();
    } else {
      editor.chain().focus().extendMarkRange('link').setLink({ href }).run();
    }
    setLinkDialog(null);
  };
  const openLink = () => setLinkDialog((editor?.getAttributes('link')['href'] as string | undefined) ?? 'https://');

  /**
   * "Namen prüfen": every entry that is not yet "Name <address>" is looked up
   * in the address book (lib/nameCheck.ts); unresolved ones are marked. The
   * result is merged into the fields as they are by then: whatever the user
   * types or changes while the lookups run is kept.
   */
  const checkNames = async () => {
    const fields = [[to, setTo], [cc, setCc], [bcc, setBcc]] as const;
    const lists = fields.map(([v]) => recipientList(v));
    const pending = [...new Set(lists.flat().filter(needsNameCheck))].slice(0, MAX_NAME_CHECKS);
    setCheckingNames(true);
    fields.forEach(([v, set]) => set(commitText(v)));   // typed text is checked as a recipient, new text starts empty
    try {
      const found = new Map(await Promise.all(pending.map(async (e) => [e, await lookupRecipient(e)] as const)));
      const marked: Record<string, UnresolvedReason> = {};
      fields.forEach(([, set], i) => {
        const results = lists[i]!.map((e): NameCheckResult => {
          const hits = found.get(e);
          return hits ? resolveRecipient(e, hits) : { kind: 'known', entry: e };
        });
        const r = applyNameCheck(results);
        Object.assign(marked, r.unresolved);
        const replacements = nameCheckReplacements(lists[i]!, results);
        set((current) => mergeNameCheck(current, replacements));
      });
      setUnresolved(marked);
      recipientsTouched.current = true;
      touch();
      const open = Object.keys(marked);
      const text = open.length ? fmt(t('compose_names_unresolved'), { list: open.join(', ') }) : t('compose_names_ok');
      announce(text);
      if (open.length) toast.error(text); else toast.success(text);
    } catch (err) {
      toastError(err);
    } finally {
      setCheckingNames(false);
    }
  };

  const openAccessibilityCheck = () => {
    if (!editor) return;
    setDialog({ kind: 'a11y', issues: checkAccessibility(collectA11yItems(editor.state.doc)) });
  };

  /** "Übernehmen" / "Dekorativ": sets the picture's alt attribute through the editor, then checks again. */
  const applyImageAlt = (pos: number, alt: string) => {
    if (!editor) return;
    editor.chain().command(({ tr, state }) => {
      const node = state.doc.nodeAt(pos);
      if (node?.type.name !== 'image') return false;
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, alt });
      return true;
    }).run();
    touch();
    openAccessibilityCheck();
  };

  /** "Anzeigen" of an accessibility issue: the dialog closes, the cursor goes there. */
  const showIssue = (issue: A11yIssue) => {
    setDialog(null);
    const target = jumpTarget(issue);
    // after the dialog has handed focus back to its opener
    requestAnimationFrame(() => {
      if (!editor || editor.isDestroyed) return;
      const pos = Math.min(target.pos, editor.state.doc.content.size);
      const chain = editor.chain().focus();
      (target.select === 'node' ? chain.setNodeSelection(pos) : chain.setTextSelection(pos)).scrollIntoView().run();
    });
  };

  const applyOptions = (o: MessageOptions) => {
    setDialog(null);
    setSensitivity(o.sensitivity);
    setRequestReceipt(o.requestReceipt);
    setDeliveryReceipt(o.deliveryReceipt);
    touch();
  };

  // 10.1 mail templates ("…" menu)
  const templates = useComposeTemplateActions({
    editor,
    plainText,
    fields: () => ({ subject, to: recipientList(to), cc: recipientList(cc), bcc: recipientList(bcc) }),
    apply: (plan) => {
      if (plan.subject !== undefined) setSubject(plan.subject);
      if (plan.to) setTo(fromList(plan.to));
      if (plan.cc) setCc(fromList(plan.cc));
      if (plan.bcc) setBcc(fromList(plan.bcc));
      if (plan.to || plan.cc || plan.bcc) recipientsTouched.current = true;
      touch();
    },
  });

  const commandActions: ComposeCommandActions = {
    send: () => { void send(); },
    openSchedule: (anchor) => setPopover({ kind: 'schedule', anchor }),
    discard: () => { void discard(); },
    attachFile: () => fileInput.current?.click(),
    insertImage: () => imageInput.current?.click(),
    openEmoji: (anchor) => setPopover({ kind: 'emoji', anchor }),
    pickSignature: (id) => { signature.pick(id); touch(); },
    dateTimes: () => dateTimeInsertOptions(new Date(), regional).map((o) => o.text),
    insertText: (text) => { editor?.chain().focus().insertContent(text).run(); },
    saveDraft: saveDraftNow,
    insertTemplate: templates.insertTemplate,
    saveAsTemplate: templates.saveAsTemplate,
    toggleFrom: () => { setShowFrom((v) => !v); },
    checkNames: () => { void checkNames(); },
    setImportance: (level) => { setImportance(level); touch(); },
    togglePlain: () => { void togglePlain(); },
    toggleFormatBar: () => updatePreferences({ compose: { composeFormatBar: !composePrefs.composeFormatBar } }),
    openOptions: () => setDialog({ kind: 'options' }),
    setSmime: (m) => { smime.choose(m); touch(); },
    checkAccessibility: openAccessibilityCheck,
    popOut: () => { void popOut(); },
    close: () => { void close(); },
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // keys typed in the link dialog (a portal) bubble here too
    if (isModalOpen()) return;
    if (isSendCombo(e.nativeEvent)) { e.preventDefault(); void send(); return; }
    if (e.key === 'Escape' && !e.defaultPrevented && !popover) { e.preventDefault(); void close(); }
  };

  const edited = <V,>(setter: (v: V) => void, recipients = false) => (v: V) => {
    setter(v);
    if (recipients) recipientsTouched.current = true;
    touch();
  };

  // ── View ─────────────────────────────────────────────────────────────────────
  const visibility = composeFieldVisibility({
    senderCount: sender.choices.length, showFrom, showCc, showBcc, ccCount: recipientList(cc).length, bccCount: recipientList(bcc).length,
  });
  const status = draftStatusText(saveInfo.status, saveInfo.savedAt, draftLoading);
  const statusText = status.kind === 'loading' ? t('compose_loading')
    : status.kind === 'saving' ? t('draft_saving')
      : status.kind === 'failed' ? t('draft_save_failed')
        : status.kind === 'locked' ? t(runtime.newerElsewhere ? 'draft_newer_elsewhere' : 'draft_locked')
          : status.kind === 'savedAt' ? fmt(t('draft_saved_at'), { time: formatTime(status.at, regional) }) : '';
  const statusLine: ComposeStatusLine = { text: statusText, failed: status.kind === 'failed', busy: status.kind === 'loading' || busy };
  const formatBarShown = formatBarVisible(plainText, composePrefs.composeFormatBar);
  const sendBlockedReason = busy ? t('compose_send_busy') : blockers.missingTo ? t('compose_send_need_to') : undefined;
  const quoteShown = hasQuotedOriginal(editor);
  const commandState: ComposeCommandState = {
    canSend, sendBlockedReason, plainText, importance, signatures: signature.signatures,
    fromShown: visibility.from, fromAutomatic: visibility.fromAutomatic, checkingNames,
    emojiOpen: popover?.kind === 'emoji', formatBarShown, inWindow: variant === 'window', smime: smime.shown,
  };

  // 10.7: no ribbon — the card always shows its full header (Senden split, Anhängen, Bild,
  // Signatur, "Aa", "…", pop-out, discard, close); every former ribbon command lives in the
  // Senden menu, the "…" menu, the formatting bar or its flyout (lib/commandPlacement.ts).
  return (
    <section
      aria-label={fmt(t('compose_region'), { subject: subject.trim() || t('compose_new_message') })}
      data-shortcut-scope="compose"
      onKeyDown={onKeyDown}
      onDragEnter={(e) => { if (dragHasFiles(e.dataTransfer?.types)) { e.preventDefault(); setDragging(true); } }}
      onDragOver={(e) => { if (dragHasFiles(e.dataTransfer?.types)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={(e) => {
        if (!dragHasFiles(e.dataTransfer?.types)) return;
        e.preventDefault();
        setDragging(false);
        addFiles(Array.from(e.dataTransfer.files));
      }}
      className={ROOT_CLASS[variant]}
    >
      <div className={CARD_CLASS[variant]}>
        {variant === 'inline' && tabStrip}
        <ComposeCommandRow state={commandState} actions={commandActions} status={statusLine} />
        <div className="flex-1 min-h-0 overflow-y-auto">
          <ComposeFields
            visibility={visibility}
            density={density}
            senders={sender.choices}
            sender={sender.selected}
            onSender={(key) => { sender.setFromKey(key); touch(); }}
            to={to} cc={cc} bcc={bcc}
            onTo={edited(setTo, true)} onCc={edited(setCc, true)} onBcc={edited(setBcc, true)}
            onShowCc={() => { setShowCc(true); requestAnimationFrame(() => refs.cc.current?.focus()); }}
            onShowBcc={() => { setShowBcc(true); requestAnimationFrame(() => refs.bcc.current?.focus()); }}
            subject={subject}
            onSubject={edited(setSubject)}
            onAnnounce={announce}
            unresolved={unresolved}
            marks={smime.marks}
            refs={refs}
          />
          {attachments.length > 0 && (
            <div className="px-4 pt-3">
              <AttachmentChips attachments={attachments} onRemove={(i) => { setAttachments((prev) => prev.filter((_, idx) => idx !== i)); touch(); }} />
            </div>
          )}
          {/* 10.18.0: formatting sits on top of the body and stays in view while scrolling */}
          <div className={formatBarShown ? "sticky top-0 z-10 bg-surface pt-3" : undefined}>
          {formatBarShown && (
            <ComposeFormatBar
              editor={editor}
              defaultSize={composeTextDefaults(composePrefs).fontSize}
              emojiOpen={popover?.kind === 'emoji'}
              actions={{ openLink, insertImage: commandActions.insertImage, openEmoji: commandActions.openEmoji }}
            />
          )}
          </div>
          <div className="relative">
            {editor?.isEmpty && (
              <p aria-hidden="true" className="absolute left-6 top-4 text-base leading-[1.6] text-fg-subtle pointer-events-none select-none">
                {t('compose_body_placeholder')}
              </p>
            )}
            <EditorContent editor={editor} className={`${COMPOSE_EDITOR_CLASS} ${quoteFolded ? QUOTE_FOLDED_CLASS : ''}`} />
            {/* 10.2: "+" handles at the table edge — an overlay, never part of the mail */}
            <TableGrowHandles editor={editor} enabled={!plainText} />
          </div>
          {quoteShown && (
            <div className="px-6 pb-4">
              <button
                type="button"
                aria-expanded={!quoteFolded}
                onClick={() => setQuoteFolded((v) => !v)}
                className="px-3 h-6 rounded-full border border-line-strong text-fg-muted hover:bg-surface-2 text-[0.9286rem] leading-none"
              >
                <span aria-hidden="true">… </span>{t(quoteFolded ? 'compose_quote_show' : 'compose_quote_hide')}
              </button>
            </div>
          )}
        </div>

        {dragging && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-surface/90 border-2 border-dashed border-accent-fg pointer-events-none">
            <p className="flex items-center gap-2 text-sm font-medium text-accent-fg"><Paperclip size={16} aria-hidden="true" /> {t('compose_drop')}</p>
          </div>
        )}
      </div>
      <input ref={fileInput} type="file" multiple hidden onChange={(e) => { addFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
      <input ref={imageInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden
        onChange={(e) => { const f = e.target.files?.[0]; if (f) insertImage(f); e.target.value = ''; }} />
      <span className="sr-only" role="status" aria-live="polite">{announcement}</span>

      {popover?.kind === 'schedule' && (
        <SchedulePopover anchor={popover.anchor} onSchedule={(d) => { void schedule(d); }} onClose={() => setPopover(null)} />
      )}
      {popover?.kind === 'emoji' && (
        <EmojiPopover
          anchor={popover.anchor}
          onPick={(emoji) => { setPopover(null); editor?.chain().focus().insertContent(emoji).run(); }}
          onClose={() => setPopover(null)}
        />
      )}
      {linkDialog !== null && (
        <PromptDialog
          title={t('compose_link_title')}
          label={t('compose_link_label')}
          initialValue={linkDialog}
          confirmText={t('compose_link_apply')}
          cancelText={t('cancel')}
          validate={(v) => (safeLinkUrl(v) ? null : t('compose_link_invalid'))}
          requiredText={t('compose_link_invalid')}
          onConfirm={applyLink}
          onCancel={() => { setLinkDialog(null); editor?.commands.focus(); }}
        />
      )}
      {dialog?.kind === 'options' && (
        <MessageOptionsDialog
          initial={{ sensitivity, requestReceipt, deliveryReceipt }}
          receiptVisible={receiptOption.visible}
          onApply={applyOptions}
          onCancel={() => setDialog(null)}
        />
      )}
      {templates.element}
      {/* only once the draft is there: loading it would undo the choice */}
      {stop && !busy && draftLoaded.current && <SmimeStopDialog stop={stop} othersLeft={[to, cc, bcc].some((v) => withoutAddresses(v.entries, stop.missing).length > 0)} onAction={onStopAction} onClose={() => { confirmPlain.current = false; setStop(null); }} />}
      {dialog?.kind === 'a11y' && (
        <AccessibilityDialog issues={dialog.issues} onShow={showIssue} onApplyAlt={applyImageAlt} onClose={() => setDialog(null)} />
      )}
    </section>
  );
}
