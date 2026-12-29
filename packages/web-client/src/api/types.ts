import type { FolderMyRights } from '../lib/folderPermissions.js';

export type RetentionTagAction =
  | 'MOVE_TO_ARCHIVE'
  | 'DELETE_AND_ALLOW_RECOVERY'
  | 'PERMANENTLY_DELETE'
  | 'MARK_AS_PAST_RETENTION_LIMIT';

export interface RetentionTag {
  id: string;
  name: string;
  description: string;
  retentionDays: number;
  action: RetentionTagAction;
  isSystem: boolean;
}

export interface FolderRetentionTag {
  id: string;
  name: string;
  retentionDays: number;
  action?: RetentionTagAction;
}

export interface Folder {
  id: string;
  name: string;
  displayName?: string;
  parentId: string | null;
  totalCount: number;
  unreadCount: number;
  isFavorite?: boolean;
  sortOrder?: number;
  color?: string | null;
  isSystem?: boolean;
  /** 10.23: a desktop client's sync helper folder; listed only while it holds mail. */
  clientHidden?: boolean;
  retentionTagId?: string | null;
  retentionTag?: FolderRetentionTag | null;
  /** w3 (foreign mailboxes): path entry or visible without read right — shown, not selectable, no counts. */
  noSelect?: boolean;
  /** w3 (foreign mailboxes): the user's effective rights on the folder. */
  myRights?: FolderMyRights;
}

export interface Category {
  id: string;
  name: string;
  color: string;
  isFavorite?: boolean;
  sortOrder?: number;
}

export interface MessageSummary {
  id: string;
  uid: number;
  subject: string;
  fromAddr: string;
  fromName?: string;
  toAddrs: string[];
  date: string;
  flags: string[];
  rawSize: number;
  pinnedAt?: string | null;
  snoozeUntil?: string | null;
  /** 10.7: one-line text preview for the third row of the list (optional; not every list endpoint sends it). */
  preview?: string | null;
  // v3.18.6: rspamd score at delivery time. null = not scanned.
  // 0 = explicitly marked as ham (by the user via "Not spam")
  spamScore?: number | null;
  // v3.18.7: Scheduled send — when set, the mail is in the Sent folder but not
  // yet sent. scheduledStatus shows the state: PENDING = waiting to be sent,
  // SENT = already sent, CANCELLED = sending cancelled
  scheduledAt?: string | null;
  scheduledStatus?: 'PENDING' | 'SENT' | 'CANCELLED' | null;
  attachments: { id: string; filename: string; mimeType: string; size: number; contentId?: string | null; inline?: boolean }[];
  categories?: Category[];
  /** Folder of the message (always set by list + search endpoints since v6.0) */
  folderId?: string;
  /** Conversation (RFC 5322 threading; the message's own id when it has none) */
  threadId: string;
  /** 9.4: follow-up flag ('none' on pre-9.4 rows — lib/followUp.ts derives it from \Flagged) */
  flagStatus?: FollowUpStatus;
  flagStartAt?: string | null;
  flagDueAt?: string | null;
  flagReminderAt?: string | null;
  flagCompletedAt?: string | null;
}

export type FollowUpStatus = 'none' | 'flagged' | 'complete';

/** 9.4: GET /mail/follow-up — flagged mails for "Gekennzeichnete Elemente und Aufgaben". */
export interface FlaggedMail {
  id: string;
  folderId: string;
  folderName: string;
  subject: string;
  fromName: string;
  fromAddr: string;
  date: string;
  flagStatus: FollowUpStatus;
  flagStartAt: string | null;
  flagDueAt: string | null;
  flagReminderAt: string | null;
  flagCompletedAt: string | null;
}

export type BulkAction =
  | 'read' | 'unread'
  | 'flag' | 'unflag'
  | 'pin'  | 'unpin'
  | 'move' | 'delete' | 'archive'
  | 'spam' | 'notSpam';

export type MessageFilter = 'all' | 'unread' | 'flagged' | 'attachments';

/** 12.8: S/MIME state of a message. */
export interface SmimeInfo {
  encrypted: boolean;   // the root of the message is enveloped or authenticated-enveloped data
  signed: boolean;      // S/MIME signature on the root, or directly inside the encryption after opening
  decrypted?: boolean | null;  // null: not encrypted
  decryptError?: 'no-key' | 'failed' | 'too-large' | 'busy' | null;
  /** certificate of a correct signature and what this user did with it; null: none usable for a contact */
  cert?: { fingerprint: string; state: 'organisation' | 'verified' | 'accepted' | 'new' | 'changed' } | null;
  attachmentsBlocked?: boolean; // malware found in a decrypted attachment
  status: 'trusted' | 'valid-untrusted' | 'invalid' | null;  // null: not signed, or not checked
  reason: 'untrusted-issuer' | 'expired' | 'not-yet-valid' | 'not-for-email' | 'weak'
        | 'revoked' | 'address-mismatch' | 'altered' | 'unsupported' | null;  // null with 'trusted'
  signerEmail: string | null;  // only when the signature itself is correct
  signerName: string | null;   // only with 'trusted'
  fromMatches: boolean | null;
  checkedAt: string | null;    // arrival time the verdict refers to
}

export interface Message extends MessageSummary {
  /** 12.8: null for ordinary mail, absent from older servers */
  smime?: SmimeInfo | null;
  ccAddrs: string[];
  bodyText: string;
  bodyHtml: string;
  folderId: string;
  /** RFC 5322 Message-ID header (with angle brackets), null for some imported mails */
  messageId?: string | null;
  /** In-Reply-To header of this message */
  inReplyTo?: string | null;
  /** 9.4: read receipt requested by this address (Disposition-Notification-To), null = none */
  dispositionNotificationTo?: string | null;
  /** 9.4: importance of the mail ('high' | 'low'), null / absent = normal */
  importance?: string | null;
  /** 9.4: Sensitivity header ('personal' | 'private' | 'confidential'), null / absent = normal */
  sensitivity?: string | null;
  /** 9.4: external images by the webmail policy — 'load' | 'ask' | 'block' (absent = ask); 12.8: 'never' for decrypted mail */
  externalImages?: string;
}

export interface MessagesResponse {
  messages: MessageSummary[];
  total: number;
  limit: number;
  offset: number;
  /** Search only: parsed operators (from:, is:unread, …) for the chip row */
  chips?: SearchChip[];
}

/** One row of the conversation view: GET /folders/:id/messages?view=conversations. */
export interface ConversationSummary {
  threadId: string;
  /** newest message of the thread in this folder */
  latest: MessageSummary;
  /** messages of the thread in this folder */
  count: number;
  /** messages of the thread in all folders except Trash / Junk */
  totalCount: number;
  /** unread messages in this folder */
  unread: number;
  /** senders of the thread (lower-case addresses, first appearance first, no duplicates) */
  participants: string[];
  hasAttachments: boolean;
  flagged: boolean;
}

export interface ConversationsResponse {
  conversations: ConversationSummary[];
  total: number;
  limit: number;
  offset: number;
}

/** A message of GET /threads/:threadId (all folders except Trash / Junk, date ascending). */
export type ThreadMessage = MessageSummary & { folderId: string; folderName: string; folderRole: string | null };

/** Body of POST /threads/:threadId/actions — acts on the thread's messages in folderId. */
export interface ThreadActionBody {
  folderId: string;
  action: 'read' | 'unread' | 'flag' | 'unflag' | 'move' | 'delete';
  targetFolderId?: string;
}

export interface SearchChip {
  key: string;
  value: string;
  negate: boolean;
  /** false = operator with an invalid value, ignored by the server */
  valid: boolean;
  /** Token as typed (used to remove the operator from the query) */
  raw: string;
}

export interface Calendar {
  id: string;
  name: string;
  color: string;
  icon?: string | null;
  sortOrder?: number;
  isDefault?: boolean;
  // v3.18.14 Calendar Sharing
  shared?: boolean;
  ownerId?: string;
  ownerDisplayName?: string | null;
  ownerEmail?: string | null;
  permission?: 'OWNER' | 'READ' | 'WRITE';
  // v3.18.16: shareId only when shared=true — frontend for PATCH/reorder/self-remove
  shareId?: string;
}

export interface CalendarShare {
  id: string;
  calendarId: string;
  granteeId: string;
  granteeEmail: string;
  granteeDisplayName: string;
  permission: 'READ' | 'WRITE';
  comment?: string;
  createdAt: string;
}

export interface CalendarEvent {
  id: string;
  calendarId: string;
  summary: string;
  dtStart: string;
  dtEnd: string;
  recurring: boolean;
  icalData?: string;
  // v3.18.15 Event Visibility (RFC 5545 CLASS)
  classification?: 'PUBLIC' | 'PRIVATE' | 'CONFIDENTIAL';
  // v3.18.25 / v3.18.27
  description?: string;
  location?: string;
  organizer?: string | null;
  /** All-day events: dtStart/dtEnd are UTC midnights, dtEnd exclusive — use the date part only. */
  allDay?: boolean;
  rrule?: string | null;
  /** Set on expanded instances of a recurring series (original start, ISO). */
  recurrenceId?: string | null;
  /** Unique per instance: "<id>:<recurrenceId>" (series) or the event id. */
  instanceId?: string;
  uid?: string;
  sequence?: number;
  attendees?: EventAttendee[];
  // Permission info (from GET /events/:id)
  canWrite?: boolean;
  readOnly?: boolean;
  /** 12.7.1, detail only: formatted text (untrusted HTML, see EventNotes) and who gets mail when the event is deleted. */
  descriptionHtml?: string | null;
  deleteInforms?: 'attendees' | 'organizer' | null;
  /** 12.8.0, list only: categories (own calendar), what the whole series has when this date was changed, and */
  categories?: string[];
  series?: { showAs: ShowAs; classification: 'PUBLIC' | 'PRIVATE' | 'CONFIDENTIAL' };
  /** the own answer to someone else's meeting (absent: nothing to answer or over), of this date and of the series, */
  answer?: EventAnswer | null;
  seriesAnswer?: EventAnswer | null;
  /** whom a reply goes to (never oneself), and: a grantee may neither change this event nor take a copy. */
  replyTo?: { organizer: string | null; all: string[] };
  protected?: boolean;
  /** 9.4: "Anzeigen als" */
  showAs?: ShowAs;
  /** 9.4: reminder of the owner (list: `reminder`, detail: the two fields) */
  reminder?: { minutes: number; byMail: boolean } | null;
  reminderMinutes?: number | null;
  reminderByMail?: boolean;
}

export type ShowAs = 'FREE' | 'TENTATIVE' | 'BUSY' | 'OOF';
export type EventAnswer = 'ACCEPTED' | 'TENTATIVE' | 'DECLINED';

export interface EventAttendee {
  email: string;
  cn?: string;
  partstat?: 'NEEDS-ACTION' | 'ACCEPTED' | 'DECLINED' | 'TENTATIVE';
  role?: 'REQ-PARTICIPANT' | 'OPT-PARTICIPANT' | 'CHAIR' | 'NON-PARTICIPANT';
  rsvp?: boolean;
}

export interface Contact {
  id: string;
  displayName: string;
  email: string;
  email2: string;
  company: string;
  phone: string;
  mobile: string;
  department: string;
  jobTitle: string;
  notes: string;
  photoUrl?: string | null;
  categories?: string[];
  vcardData?: string;
}

export type TaskStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED' | 'WAITING' | 'DEFERRED';

/** 10.21: a file of a task (GET/POST /tasks/:id/attachments). */
export interface TaskAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

/** 10.23: access of the caller to a task list / notebook. */
export type ShareAccess = 'owner' | 'write' | 'read';
export type SharePermission = 'READ' | 'WRITE';
export interface SharePerson { id: string; name: string; email: string }
/** Owner first, then the grantees (GET /task-lists, GET /notebooks). */
export interface ShareMember extends SharePerson { permission: SharePermission | 'OWNER' | 'owner' }
/** A row of GET …/shares (owner only). */
export interface ShareGrant { id: string; user: SharePerson; permission: SharePermission; createdAt: string }
export interface TaskComment { id: string; body: string; createdAt: string; author: SharePerson | null; canDelete: boolean }

export interface Task {
  id: string;
  subject: string;
  body: string;
  status: TaskStatus;
  priority: 'LOW' | 'NORMAL' | 'HIGH';
  dueDate: string | null;
  reminder: string | null;
  reminderByMail: boolean;
  completedAt: string | null;
  createdAt: string;
  // 9.4: full task form
  startDate?: string | null;
  percentComplete?: number;
  isPrivate?: boolean;
  rrule?: string | null;
  totalWorkMinutes?: number | null;
  actualWorkMinutes?: number | null;
  mileage?: string;
  billingInfo?: string;
  companies?: string;
  bodyHtml?: string;
  // 10.19: lists, subtasks, order, categories, server reminder marker
  listId?: string | null;
  parentId?: string | null;
  sortOrder?: number;
  categories?: string[];
  reminderFiredAt?: string | null;
  // 10.21: "Mein Tag" (the user's local day it was added) and files
  myDayDate?: string | null;
  attachments?: TaskAttachment[];
  // 10.23: assignment (shared lists)
  assigneeId?: string | null;
  assignee?: SharePerson | null;
}

/** 10.19: a task list of the user (GET /task-lists). */
export interface TaskList {
  id: string;
  name: string;
  color: string;
  icon: string | null;
  sortOrder: number;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  openCount: number;
  // 10.23: sharing — absent on servers without it (= own list)
  access?: ShareAccess;
  owner?: SharePerson | null;
  members?: ShareMember[];
}

export interface Note {
  id: string;
  title: string;
  body?: string;
  color: string;
  category: string;
  updatedAt: string;
}

/** 10.20: a notebook (GET /notebooks); one nesting level. */
export interface Notebook {
  id: string;
  name: string;
  color: string | null;
  parentId: string | null;
  sortOrder: number;
  isDefault: boolean;
  /** Notes in it, trashed ones excluded. */
  noteCount: number;
  // 10.23: sharing — absent on servers without it (= own notebook)
  access?: ShareAccess;
  owner?: SharePerson | null;
  members?: ShareMember[];
}

/** 10.20: a row of GET /notes. */
export interface NoteItem {
  id: string;
  subject: string;
  color: string;
  categories: string[];
  notebookId: string | null;
  pinnedAt: string | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** First ~160 characters of the text. */
  snippet: string;
  checklist: { done: number; total: number } | null;
  hasImage: boolean;
}

/** 10.20: GET /notes/:id (also for a trashed note). */
export interface NoteDetail extends NoteItem {
  body: string;
  bodyHtml: string | null;
}

export interface UserProfile {
  id: string;
  email: string;
  displayName: string;
  role: string;
  quotaBytes: number;
  usedBytes: number;
}
