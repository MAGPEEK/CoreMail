/**
 * Server objects (MS-OXCROPS 1.3.1) a session holds behind its handles:
 * logons, folders, tables, messages, attachments, streams and notification
 * subscriptions. Plain state; behaviour lives in the ROP handlers.
 */
import type { PropertyBag } from '../props/bag.js';
import type { Restriction } from '../props/restriction.js';
import type { NamedPropertyMap } from '../props/named.js';
import type { StoreGuids } from '../ids.js';
import type { AttachmentRecord, CalendarEventRecord, MailboxRef, MessageSummary } from '../store/types.js';
import type { MailboxView } from './mailbox-view.js';
import type { SyncConfig } from '../ics/config.js';
import type { IcsState, StateUpload, SyncKind } from '../ics/state.js';
import type { DownloadTransfer } from '../ics/download.js';
import type { FastTransferSource } from '../ics/transfer.js';
import type { FxUpload } from '../ics/fx-upload.js';
import type { CopyContext } from '../ics/copy-stream.js';

export interface LogonState {
  logonId: number;
  logonFlags: number;
  mailbox: MailboxRef;
  guids: StoreGuids;
  view: MailboxView;
  named: NamedPropertyMap;
  /** Submission size limit at logon (PidTagMaximumSubmitMessageSize). */
  maxSubmitBytes: number;
  /**
   * Mailbox modSeq up to which new messages were announced (NewMail); set when
   * the first notification subscription of the logon is registered.
   */
  notifiedModSeq: bigint | null;
  /** 10.16.0: message counters of the Drafts rows saved through the Outbox in this logon, listed there until sent (rop/ops/message.ts). */
  outbox?: Set<bigint>;
  /** 10.16.0: Message-IDs this logon assigned at RopCreateMessage and has not sent yet; only these are sent (rop/ops/message.ts). */
  messageIds?: Set<string>;
}

export interface RecipientState {
  rowId: number;
  /** 1 To, 2 Cc, 3 Bcc. */
  type: number;
  displayName: string;
  /** SMTP address (resolved from X500 DNs). */
  email: string;
  props: PropertyBag;
}

export interface AttachmentState {
  num: number;
  props: PropertyBag;
  /** Stored attachment row (null for attachments created in this session). */
  record: AttachmentRecord | null;
  /** Content written by the client (PidTagAttachDataBinary). */
  data: Buffer | null;
  /** SaveChangesAttachment was called (new attachments only count afterwards). */
  saved: boolean;
  /**
   * 10.11: the embedded message (RopOpenEmbeddedMessage) of an appointment exception; 10.11.2: also
   * of an attached message (afEmbeddedMessage), whose original octets `record` / `data` hold until
   * the client changes it (objects/embedded.ts).
   */
  embedded?: MessageState;
}

export interface MessageState {
  folderCounter: bigint;
  /** MID counter (UID of a stored message, session counter for new ones). */
  counter: bigint;
  /** Stored row; null while the message only exists in this session. */
  summary: MessageSummary | null;
  props: PropertyBag;
  recipients: RecipientState[];
  attachments: AttachmentState[];
  nextAttachNum: number;
  readOnly: boolean;
  /** Content (bodies, attachments) of the stored row has been loaded into props. */
  contentLoaded: boolean;
  submitted: boolean;
  /** Folder-associated information (view settings …): kept for the session only. */
  associated: boolean;
  /** Created by RopSynchronizationImportMessageChange: what RopSaveChangesMessage writes. */
  imported: ImportTarget | null;
  /** 10.11: an appointment of a calendar folder (what RopSaveChangesMessage writes to). */
  appointment?: AppointmentContext;
  /** 10.11: an embedded message (appointment exception): RopSaveChangesMessage commits it to this attachment only. */
  embeddedIn?: AttachmentState;
  /** 10.11.2: nesting level of an embedded message (1 = attached to a top-level message; objects/embedded.ts). */
  embedLevel?: number;
  /** 10.16.0: the Message-ID a new mail message got at RopCreateMessage, stored and sent with it (objects/props.ts). */
  messageId?: string;
  /** 10.16.0: a contact of the Contacts folder (objects/contact.ts): its id (null: not stored yet) and the properties it was served with. */
  contact?: { id: string | null; base: PropertyBag | null };
}

/**
 * 10.11: the calendar event behind an appointment. record = the event as last served or
 * saved (null: created in this session, not saved yet); base = a copy of the message as
 * the client got it then, so a save writes only what the client changed since.
 */
export interface AppointmentContext {
  calendarId: string;
  record: CalendarEventRecord | null;
  base: MessageSnapshot | null;
}

/** 10.11: properties, recipients and attachments of a message at one point in time. */
export interface MessageSnapshot {
  props: PropertyBag;
  recipients: RecipientState[];
  attachments: AttachmentState[];
}

/**
 * The message an ICS upload changes (MS-OXCFXICS 3.2.5.9.4.2): a new one
 * (`clientId` = the ID it keeps, `replacedId` = a client ID that could not be
 * kept), a stored one, or none (`dropped`: the message is gone, moved away, or
 * the server version won a conflict). `pcl` = the uploaded version's
 * PidTagPredecessorChangeList; `uploadState` = the collector's ICS state that
 * records the change numbers written (3.2.5.9.4).
 */
export type ImportTarget =
  | { kind: 'new'; folderId: string; clientId: bigint | null; replacedId: bigint | null; pcl: Buffer | null; uploadState: IcsState }
  | { kind: 'existing'; summary: MessageSummary; pcl: Buffer | null; uploadState: IcsState }
  /**
   * 10.11: an appointment (MessageState.appointment) or a FAI message (associated): written by
   * their own writers; `clientId` = the ID a new object may keep (null: stored or foreign).
   */
  | { kind: 'object'; clientId: bigint | null; pcl: Buffer | null; uploadState: IcsState }
  | { kind: 'dropped' };

export type StreamTarget =
  | { kind: 'message'; message: MessageState }
  | { kind: 'attachment'; message: MessageState; attachment: AttachmentState }
  | { kind: 'readonly' };

export interface StreamState {
  target: StreamTarget;
  tag: number;
  data: Buffer;
  /** Bytes in `data` that belong to the stream (data may be over-allocated). */
  size: number;
  position: number;
  writable: boolean;
  dirty: boolean;
}

export interface SortOrder { tag: number; descending: boolean }

export type TableSource =
  | { kind: 'hierarchy'; folderCounter: bigint; depth: boolean }
  | { kind: 'contents'; folderCounter: bigint; associated: boolean }
  | { kind: 'attachments'; message: MessageState }
  /** 10.10.18: folder permissions as a desktop client reads them; 10.15.0: the two reserved entries (permissions are managed in webmail/BCP). */
  | { kind: 'permissions' }
  /** 10.14.0: the server-side rules of a folder (MS-OXORULE); empty (rules are managed in webmail). */
  | { kind: 'rules' };

export interface TableState {
  source: TableSource;
  columns: number[];
  sort: SortOrder[];
  restriction: Restriction | null;
  /** Cursor (index of the next row). */
  position: number;
  /** Materialized rows (null = load on next use). */
  rows: PropertyBag[] | null;
  /** Table notifications are sent (the table was not opened with NoNotifications). */
  notify: boolean;
}

/** A RopRegisterNotification subscription (delivered by NotificationWait, see emsmdb/notification-wait.ts). */
export interface NotificationSubscription {
  notificationTypes: number;
  wholeStore: boolean;
  folderId: bigint;
  messageId: bigint;
}

/** A synchronization download context (RopSynchronizationConfigure). */
export interface SyncDownload {
  config: SyncConfig;
  /** The initial ICS state (uploaded before the first GetBuffer). */
  state: IcsState;
  stateUpload: StateUpload | null;
  /** Started by the first RopFastTransferSourceGetBuffer. */
  transfer: DownloadTransfer | null;
}

/** A synchronization upload context (RopSynchronizationOpenCollector). */
export interface SyncUpload {
  kind: SyncKind;
  folderCounter: bigint;
  state: IcsState;
  stateUpload: StateUpload | null;
}

export type ServerObject =
  | { kind: 'logon'; logon: LogonState }
  | { kind: 'syncDownload'; logon: LogonState; sync: SyncDownload }
  | { kind: 'syncUpload'; logon: LogonState; sync: SyncUpload }
  // 10.11.1: `copy` = the context of a copy stream (CopyTo / CopyProperties / CopyMessages)
  | { kind: 'fastTransfer'; logon: LogonState; source: FastTransferSource; copy?: CopyContext }
  // 10.11.1: a FastTransfer upload (RopFastTransferDestinationConfigure)
  | { kind: 'fastTransferUpload'; logon: LogonState; upload: FxUpload }
  | { kind: 'folder'; logon: LogonState; counter: bigint }
  // 10.18.0: a folder the server deleted on behalf of a client upload (RopOpenFolder); only a contents download of it works
  | { kind: 'deletedFolder'; logon: LogonState; counter: bigint }
  | { kind: 'table'; logon: LogonState; table: TableState }
  | { kind: 'message'; logon: LogonState; message: MessageState }
  | { kind: 'attachment'; logon: LogonState; message: MessageState; attachment: AttachmentState }
  | { kind: 'stream'; logon: LogonState; stream: StreamState }
  | { kind: 'notification'; logon: LogonState; subscription: NotificationSubscription };

export type ObjectKind = ServerObject['kind'];
