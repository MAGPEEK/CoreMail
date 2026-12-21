/**
 * Which banners an open message shows above its body — the reading pane and
 * every open card of the conversation pane (10.10) use the same decision
 * (components/MessageBanners.tsx). No imports — unit-tested.
 */
export interface BannerInput {
  /** rspamd score at delivery (null = not scanned) */
  spamScore: number | null | undefined;
  inJunkFolder: boolean;
  inDraftsFolder: boolean;
  /** shared / delegated mailbox shown */
  foreign: boolean;
  scheduledAt?: string | null | undefined;
  scheduledStatus?: string | null | undefined;
  /** the message's Date header (send time); tells a chosen send time from the undo-send hold */
  date?: string | null | undefined;
  /** useReadReceipt's action ('ask' shows the banner) */
  receiptAction: string;
}

export interface Banners {
  /** high risk (score ≥ 6), in the junk folder, or spam signals (score ≥ 3); null = no banner */
  spam: 'high' | 'junk' | 'signals' | null;
  receipt: boolean;
  /** own Drafts folder: "continue editing" */
  draft: boolean;
  /** scheduled send (pending / sent / cancelled) */
  scheduled: boolean;
}

/** Longest undo-send hold (api-gateway MAX_SEND_HOLD_MS = 30 s) plus clock slack. */
const UNDO_HOLD_MAX_MS = 60_000;

export function messageBanners(m: BannerInput): Banners {
  const score = m.spamScore ?? null;
  const spamShown = (score !== null && score >= 3.0) || m.inJunkFolder;
  return {
    spam: !spamShown ? null : score !== null && score >= 6.0 ? 'high' : m.inJunkFolder ? 'junk' : 'signals',
    receipt: m.receiptAction === 'ask',
    draft: !m.foreign && m.inDraftsFolder && !m.scheduledStatus,
    // FAILED (delivery gave up; the bounce is in the inbox) shows no banner; neither does the
    // undo-send hold (send time at most 30 s after the Date header), only a send time the user chose
    scheduled: !!m.scheduledAt && (m.scheduledStatus === 'PENDING' || m.scheduledStatus === 'SENT' || m.scheduledStatus === 'CANCELLED')
      && !(m.date && Date.parse(m.scheduledAt) - Date.parse(m.date) <= UNDO_HOLD_MAX_MS),
  };
}

/** Headline of the spam banner — also the tooltip of the spam mark on conversation sub-rows and cards. */
export function spamBannerTitle(spam: NonNullable<Banners['spam']>): string {
  return spam === 'high' ? 'Diese Nachricht wurde als Spam erkannt — möglicherweise gefährlich.'
    : spam === 'junk' ? 'Diese Nachricht liegt im Junk-Ordner.'
      : 'Diese Nachricht zeigt Spam-Signale.';
}
