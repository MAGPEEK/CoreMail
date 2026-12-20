/**
 * In-memory MailStore for the ROP and HTTP tests (test-only). One mailbox per
 * user plus optional foreign mailboxes; sending records the job instead of
 * queueing it.
 */
import { randomUUID } from 'node:crypto';
import { granteeMayWrite, parseCalendarObject } from '@coremail/core/calendar';
import { eventForViewer } from '@coremail/storage';
import type {
  AssociatedRecord, AttachmentRecord, CalendarAccess, CalendarEventKey, CalendarEventRecord, CalendarEventWrite, CalendarRecord, CalendarWrite, ClientIdOwner, ComposedMessage, ContactBook, ContactKey, ContactRecord, ContactWrite, DirectoryRecord, DirectoryStore, FolderCommit, FolderRecord, IdRange, ImportOptions,
  MailboxRef, MailStore, MapiObjectTarget, MapiUser, MessageContent, MessageSummary, NewMessage, SubmissionLimits, SubmitResult,
  SyncRow,
} from '../store/types.js';
import { DELETED_APPOINTMENT_FLAG, MailboxFullError, MAX_ASSOCIATED_PER_FOLDER } from '../store/types.js';
import type { FolderPointerValue } from '../store/folder-pointers.js';
import { LOCAL_ID_BASE } from '../ics/keys.js';
import { keyOf, type NamedEntry } from '../props/named.js';
import { contains, normalize } from '../ics/globset.js';

export interface MemoryMessage {
  summary: MessageSummary;
  content: MessageContent;
  attachmentData: Map<string, Buffer>;
  deleted: boolean;
}

/** A MapiObject row (the prisma-store table). */
export interface MemoryMapiObject {
  mailboxId: string; clientId: bigint | null; messageId: string | null; folderId: string | null; pcl: Buffer | null;
  calendarId?: string | null; calendarEventId?: string | null; contactId?: string | null;
}

export interface SentRecord { user: MapiUser; mailbox: MailboxRef; message: ComposedMessage; saveCopy: boolean }

const UNBOUND = { messageId: null, folderId: null, calendarId: null, calendarEventId: null, contactId: null };

export class MemoryStore implements MailStore {
  readonly mailboxes = new Map<string, MailboxRef>();
  readonly folders: Array<FolderRecord & { mailboxId: string }> = [];
  readonly messages: MemoryMessage[] = [];
  readonly sent: SentRecord[] = [];
  /** Foreign mailboxes a user may open: userId → refs. */
  readonly access = new Map<string, MailboxRef[]>();
  readonly directory = new Map<string, string>();
  limits: SubmissionLimits = { maxMessageBytes: 25 * 1024 * 1024, maxRecipients: 100 };
  /** 10.5: true = the user's hourly send rate is reached (submit → rate-limited). */
  rateLimited = false;
  /** Addresses the user may send as (lower case; null: any — storage sender identity in production). */
  allowedSenders: string[] | null = null;
  /** Messages stored by importMessage (with their options). */
  readonly imported: Array<{ message: ComposedMessage; opts: ImportOptions }> = [];
  /** 10.11.2: every composed draft saveDraft stored, in order. */
  readonly savedDrafts: ComposedMessage[] = [];
  readonly replaced = new Map<string, Set<bigint>>();
  readonly mapiObjects: MemoryMapiObject[] = [];
  private seq = 0;
  private uid = 100;
  private modSeq = 0n;
  private nextLocalId = LOCAL_ID_BASE;

  addMailbox(ref: MailboxRef, folders: string[] = ['INBOX', 'Drafts', 'Sent', 'Trash', 'Junk', 'Archive']): void {
    this.mailboxes.set(ref.mailboxId, ref);
    for (const name of folders) this.addFolder(ref.mailboxId, name, null);
  }

  addFolder(mailboxId: string, name: string, parentId: string | null, displayName = name): FolderRecord & { mailboxId: string } {
    const f = {
      id: `f${++this.seq}`, mailboxId, name, displayName, parentId, totalCount: 0, unreadCount: 0,
      createdAt: new Date('2026-01-01T00:00:00Z'), clientId: null,
    };
    this.folders.push(f);
    return f;
  }

  folderByName(mailboxId: string, name: string): FolderRecord & { mailboxId: string } {
    const f = this.folders.find((x) => x.mailboxId === mailboxId && x.name === name);
    if (!f) throw new Error(`no folder ${name}`);
    return f;
  }

  addMessage(folderId: string, fields: Partial<MessageSummary> & { bodyText?: string; bodyHtml?: string; attachments?: Array<AttachmentRecord & { data: Buffer }> } = {}): MemoryMessage {
    const atts = fields.attachments ?? [];
    const modSeq = ++this.modSeq;
    const summary: MessageSummary = {
      id: `m${++this.seq}`, folderId, uid: ++this.uid, flags: [], subject: 'Hello', fromAddr: 'sender@example.test',
      fromName: 'Sender', toAddrs: ['user@example.test'], ccAddrs: [], messageIdHeader: `<m${this.seq}@example.test>`,
      inReplyTo: null, date: new Date('2026-02-01T10:00:00Z'), createdAt: new Date('2026-02-01T10:00:05Z'),
      rawSize: 1234, hasAttachments: atts.length > 0, modSeq, createdModSeq: modSeq, clientId: null, pcl: null, ...fields,
    };
    const msg: MemoryMessage = {
      summary,
      content: {
        bodyText: fields.bodyText ?? 'Body text', bodyHtml: fields.bodyHtml ?? '', bccAddrs: [],
        attachments: atts.map(({ data: _d, ...rec }) => rec),
      },
      attachmentData: new Map(atts.map((a) => [a.id, a.data])),
      deleted: false,
    };
    this.messages.push(msg);
    this.recount(folderId);
    return msg;
  }

  private live(folderId: string): MemoryMessage[] {
    return this.messages.filter((m) => !m.deleted && m.summary.folderId === folderId);
  }

  private recount(folderId: string): void {
    const f = this.folders.find((x) => x.id === folderId);
    if (!f) return;
    const live = this.live(folderId);
    f.totalCount = live.length;
    f.unreadCount = live.filter((m) => !m.summary.flags.includes('\\Seen')).length;
  }

  async resolveLogon(user: MapiUser, essdn: string): Promise<MailboxRef | null> {
    const own = [...this.mailboxes.values()].find((m) => m.kind === 'own' && m.directoryId === user.userId) ?? null;
    if (!essdn) return own;
    const id = essdn.slice(essdn.lastIndexOf('=') + 1);
    if (id === user.userId) return own;
    return (this.access.get(user.userId) ?? []).find((m) => m.directoryId === id) ?? null;
  }

  async resolveLegacyDn(dn: string): Promise<string | null> {
    return this.directory.get(dn.slice(dn.lastIndexOf('=') + 1)) ?? null;
  }

  async listFolders(mailboxId: string): Promise<FolderRecord[]> {
    return this.folders.filter((f) => f.mailboxId === mailboxId)
      .map(({ mailboxId: _m, ...f }) => ({
        ...f, clientId: this.mapiObjects.find((o) => o.folderId === f.id)?.clientId ?? null,
        modSeq: this.messages.filter((m) => m.summary.folderId === f.id).reduce((max, m) => (m.summary.modSeq > max ? m.summary.modSeq : max), 0n),
      }));
  }

  /** A summary with its MapiObject data (only while the row lies in the ID's mailbox). */
  private withMapi(s: MessageSummary): MessageSummary {
    const o = this.mapiObjects.find((x) => x.messageId === s.id);
    const valid = o !== undefined && o.mailboxId === this.folders.find((f) => f.id === s.folderId)?.mailboxId;
    return { ...s, clientId: valid ? o.clientId : null, pcl: valid ? o.pcl : null };
  }

  async createFolder(mailbox: MailboxRef, parent: FolderRecord | null, displayName: string): Promise<FolderRecord | 'exists' | 'invalid-name'> {
    const name = parent ? `${parent.name}.${displayName}` : displayName;
    if (this.folders.some((f) => f.mailboxId === mailbox.mailboxId && f.name === name)) return 'exists';
    const { mailboxId: _m, ...f } = this.addFolder(mailbox.mailboxId, name, parent?.id ?? null, displayName);
    return f;
  }

  async deleteFolder(mailbox: MailboxRef, folderId: string): Promise<'ok' | 'not-found' | 'no-trash'> {
    const i = this.folders.findIndex((f) => f.id === folderId && f.mailboxId === mailbox.mailboxId);
    if (i < 0) return 'not-found';
    this.folders.splice(i, 1);
    for (const o of this.mapiObjects) if (o.folderId === folderId) o.folderId = null; // onDelete SetNull
    return 'ok';
  }

  async listMessages(folderId: string): Promise<MessageSummary[]> {
    return this.live(folderId).map((m) => this.withMapi(m.summary));
  }

  /** Calls of listSyncRows / messagesByRowIds (tests check the ICS download reads slim). */
  readonly reads = { syncRows: 0, rowIds: [] as string[][] };

  async listSyncRows(folderId: string): Promise<SyncRow[]> {
    this.reads.syncRows++;
    return this.live(folderId).map((m) => {
      const s = this.withMapi(m.summary);
      return { id: s.id, uid: s.uid, flags: s.flags, modSeq: s.modSeq, createdAt: s.createdAt, clientId: s.clientId };
    });
  }

  async messagesByRowIds(folderId: string, ids: readonly string[]): Promise<MessageSummary[]> {
    this.reads.rowIds.push([...ids]);
    return this.live(folderId).filter((x) => ids.includes(x.summary.id)).map((m) => this.withMapi(m.summary));
  }

  async findMessage(folderId: string, uid: number): Promise<MessageSummary | null> {
    const m = this.live(folderId).find((x) => x.summary.uid === uid);
    return m ? this.withMapi(m.summary) : null;
  }

  async loadContent(message: MessageSummary): Promise<MessageContent> {
    const m = this.messages.find((x) => x.summary.id === message.id);
    if (!m) throw new Error('vanished');
    return m.content;
  }

  async loadAttachment(id: string): Promise<Buffer> {
    for (const m of this.messages) { const d = m.attachmentData.get(id); if (d) return d; }
    throw new Error('no attachment');
  }

  async setRead(_mailbox: MailboxRef, message: MessageSummary, read: boolean): Promise<bigint | null> {
    const m = this.messages.find((x) => x.summary.id === message.id)!;
    const flags = m.summary.flags.filter((f) => f !== '\\Seen');
    if (m.summary.flags.includes('\\Seen') === read) return null;
    m.summary.flags = read ? [...flags, '\\Seen'] : flags;
    m.summary.modSeq = ++this.modSeq;
    this.recount(m.summary.folderId);
    return m.summary.modSeq;
  }

  /** Changes a message's flags with a new modSeq (another client, tests). */
  touch(message: MemoryMessage, flags: string[]): void {
    message.summary.flags = flags;
    message.summary.modSeq = ++this.modSeq;
    this.recount(message.summary.folderId);
  }

  async deleteMessages(_mailbox: MailboxRef, folderId: string, uids: number[]): Promise<number> {
    const hit = this.live(folderId).filter((m) => uids.includes(m.summary.uid));
    for (const m of hit) { m.deleted = true; m.summary.modSeq = ++this.modSeq; }
    this.recount(folderId);
    return hit.length;
  }

  async moveOrCopy(source: { folderId: string }, target: { folderId: string }, uids: number[], copy: boolean): Promise<number> {
    const hit = this.live(source.folderId).filter((m) => uids.includes(m.summary.uid));
    for (const m of hit) {
      const modSeq = ++this.modSeq;
      if (copy) {
        this.messages.push({ ...m, summary: { ...m.summary, id: `m${++this.seq}`, uid: ++this.uid, folderId: target.folderId, modSeq, createdModSeq: modSeq } });
      } else {
        Object.assign(m.summary, { folderId: target.folderId, uid: ++this.uid, modSeq, createdModSeq: modSeq });
      }
    }
    this.recount(source.folderId);
    this.recount(target.folderId);
    return hit.length;
  }

  async saveDraft(mailbox: MailboxRef, folderId: string, message: ComposedMessage, replaces: MessageSummary | null): Promise<MessageSummary> {
    if (replaces) await this.deleteMessages(mailbox, replaces.folderId, [replaces.uid]);
    const m = this.addMessage(folderId, {
      flags: ['\\Draft', '\\Seen'], subject: message.subject, fromAddr: mailbox.email, toAddrs: message.to, ccAddrs: message.cc,
      bodyText: message.bodyText, bodyHtml: message.bodyHtml, inReplyTo: message.inReplyTo, ...(message.messageId ? { messageIdHeader: message.messageId } : {}),
      // as the MIME parser stores them: one row per part, its decoded content
      attachments: message.attachments.map((a) => ({
        id: `att${++this.seq}`, filename: a.filename, mimeType: a.mimeType, size: a.content.length, contentId: a.contentId, inline: a.inline, data: a.content,
      })),
    });
    this.savedDrafts.push(message);
    return { ...m.summary };
  }

  async submissionLimits(): Promise<SubmissionLimits> {
    return this.limits;
  }

  async submit(user: MapiUser, mailbox: MailboxRef, message: ComposedMessage, opts: { saveCopy: boolean; draft: MessageSummary | null }): Promise<SubmitResult> {
    if (mailbox.readOnly) return { ok: false, reason: 'read-only' };
    const recipients = message.to.length + message.cc.length + message.bcc.length;
    if (recipients === 0) return { ok: false, reason: 'no-recipients' };
    if (recipients > this.limits.maxRecipients) return { ok: false, reason: 'too-many-recipients' };
    const size = message.bodyText.length + message.bodyHtml.length + message.attachments.reduce((n, a) => n + a.content.length, 0);
    if (size > this.limits.maxMessageBytes) return { ok: false, reason: 'too-large' };
    if (this.rateLimited) return { ok: false, reason: 'rate-limited' };
    const from = (message.from ?? mailbox.email).toLowerCase();
    if (this.allowedSenders && !this.allowedSenders.includes(from)) return { ok: false, reason: 'sender-not-allowed' };
    this.sent.push({ user, mailbox, message, saveCopy: opts.saveCopy });
    if (opts.draft) await this.deleteMessages(mailbox, opts.draft.folderId, [opts.draft.uid]);
    return { ok: true, jobId: `job-${this.sent.length}` };
  }

  async highestModSeq(): Promise<bigint> {
    return this.modSeq;
  }

  async messagesCreatedSince(folderIds: readonly string[], sinceModSeq: bigint, limit: number): Promise<NewMessage[]> {
    return this.messages
      .filter((m) => !m.deleted && folderIds.includes(m.summary.folderId) && m.summary.createdModSeq > sinceModSeq)
      .sort((a, b) => Number(a.summary.createdModSeq - b.summary.createdModSeq))
      .slice(0, limit)
      .map((m) => ({
        folderId: m.summary.folderId, uid: m.summary.uid, read: m.summary.flags.includes('\\Seen'),
        createdModSeq: m.summary.createdModSeq, clientId: this.withMapi(m.summary).clientId,
      }));
  }

  async importMessage(_mailbox: MailboxRef, folderId: string, message: ComposedMessage, opts: ImportOptions): Promise<MessageSummary> {
    this.imported.push({ message, opts });
    const m = this.addMessage(folderId, {
      flags: opts.read ? ['\\Seen'] : [], subject: message.subject, fromAddr: message.from ?? '', toAddrs: message.to,
      ccAddrs: message.cc, bodyText: message.bodyText, bodyHtml: message.bodyHtml, ...(opts.date ? { date: opts.date } : {}),
      ...(message.messageId ? { messageIdHeader: message.messageId } : {}),
    });
    return { ...m.summary };
  }

  async renameFolder(mailbox: MailboxRef, folderId: string, parent: FolderRecord | null, displayName: string): Promise<'ok' | 'exists' | 'invalid-name' | 'not-found'> {
    const f = this.folders.find((x) => x.id === folderId && x.mailboxId === mailbox.mailboxId);
    if (!f) return 'not-found';
    const name = parent ? `${parent.name}.${displayName}` : displayName;
    if (this.folders.some((x) => x.mailboxId === mailbox.mailboxId && x.name === name && x.id !== folderId)) return 'exists';
    const old = f.name;
    for (const x of this.folders) {
      if (x.mailboxId === mailbox.mailboxId && x.name.startsWith(`${old}.`)) x.name = name + x.name.slice(old.length);
    }
    Object.assign(f, { name, displayName, parentId: parent?.id ?? null });
    return 'ok';
  }

  async reserveLocalIds(_mailboxId: string, count: number): Promise<bigint> {
    const first = this.nextLocalId;
    this.nextLocalId += BigInt(count);
    return first;
  }

  async localIdsHandedOutBelow(): Promise<bigint | null> {
    return this.nextLocalId;
  }

  async findMessagesByCounters(folderId: string, counters: readonly bigint[]): Promise<Map<bigint, MessageSummary>> {
    const out = new Map<bigint, MessageSummary>();
    const live = this.live(folderId).map((m) => this.withMapi(m.summary));
    for (const c of counters) {
      const hit = live.find((s) => BigInt(s.uid) === c) ?? live.find((s) => s.clientId === c);
      if (hit) out.set(c, hit);
    }
    return out;
  }

  async messageByRowId(id: string): Promise<MessageSummary | null> {
    const m = this.messages.find((x) => x.summary.id === id && !x.deleted);
    return m ? this.withMapi(m.summary) : null;
  }

  async clientIdOwner(mailboxId: string, clientId: bigint): Promise<ClientIdOwner | null> {
    const fai = this.associated.find((a) => a.mailboxId === mailboxId && a.counter === clientId);
    if (fai) return { kind: 'associated', folderCounter: fai.folderCounter };
    const o = this.mapiObjects.find((x) => x.mailboxId === mailboxId && x.clientId === clientId);
    if (!o) return null;
    if (o.folderId) return { kind: 'folder', folderId: o.folderId };
    if (o.calendarId) return { kind: 'calendar', calendarId: o.calendarId };
    if (o.calendarEventId) return { kind: 'event', eventId: o.calendarEventId };
    if (o.contactId) return { kind: 'contact', contactId: o.contactId };
    if (o.messageId && this.messages.some((m) => m.summary.id === o.messageId && !m.deleted)) return { kind: 'message', messageId: o.messageId };
    return { kind: 'retired' };
  }

  async assignedClientIds(mailboxId: string, ranges: readonly IdRange[]): Promise<bigint[]> {
    const sorted = normalize(ranges);
    return [
      ...this.mapiObjects.filter((o) => o.mailboxId === mailboxId && o.clientId !== null).map((o) => o.clientId!),
      ...this.associated.filter((a) => a.mailboxId === mailboxId).map((a) => a.counter),
    ].filter((id) => contains(sorted, id));
  }

  async bindMapiObject(mailboxId: string, target: MapiObjectTarget, data: { clientId?: bigint; pcl?: Buffer }): Promise<void> {
    const [key, value] = Object.entries(target)[0] as [keyof typeof UNBOUND, string];
    const isMine = (o: MemoryMapiObject): boolean => o[key] === value;
    const bind = (o: MemoryMapiObject): void => {
      Object.assign(o, UNBOUND, { [key]: value });
      if (data.pcl) o.pcl = data.pcl;
    };
    let mine = this.mapiObjects.find(isMine);
    if (data.clientId !== undefined && mine && mine.clientId !== null && mine.clientId !== data.clientId) {
      Object.assign(mine, UNBOUND); mine = undefined; // the old ID retires
    }
    const holder = data.clientId === undefined ? undefined : this.mapiObjects.find((o) => o.mailboxId === mailboxId && o.clientId === data.clientId);
    if (holder && holder !== mine) {
      if (mine) this.mapiObjects.splice(this.mapiObjects.indexOf(mine), 1);
      bind(holder);
    } else if (mine) {
      if (data.clientId !== undefined) mine.clientId = data.clientId;
      if (data.pcl) mine.pcl = data.pcl;
    } else {
      const o: MemoryMapiObject = { mailboxId, clientId: data.clientId ?? null, messageId: null, folderId: null, pcl: null };
      bind(o);
      this.mapiObjects.push(o);
    }
    // the unique columns of MapiObject, as PostgreSQL enforces them
    for (const column of Object.keys(UNBOUND) as Array<keyof typeof UNBOUND>) {
      const values = this.mapiObjects.map((o) => o[column]).filter((v) => v != null);
      if (new Set(values).size !== values.length) throw new Error(`unique violation: mapi_objects.${column}`);
    }
  }

  readonly pointers = new Map<string, Map<number, FolderPointerValue>>();

  async folderPointers(mailboxId: string): Promise<Map<number, FolderPointerValue>> {
    return new Map(this.pointers.get(mailboxId) ?? []);
  }

  async setFolderPointers(mailboxId: string, values: ReadonlyMap<number, FolderPointerValue>): Promise<void> {
    this.pointers.set(mailboxId, new Map([...(this.pointers.get(mailboxId) ?? []), ...values]));
  }

  async hideClientFolders(mailboxId: string, folderIds: readonly string[]): Promise<void> {
    for (const f of this.folders) if (f.mailboxId === mailboxId && folderIds.includes(f.id)) f.clientHidden = true;
  }

  async replacedLocalIds(mailboxId: string): Promise<Set<bigint>> {
    return new Set(this.replaced.get(mailboxId) ?? []);
  }

  async addReplacedLocalIds(mailboxId: string, ids: readonly bigint[]): Promise<void> {
    const set = this.replaced.get(mailboxId) ?? new Set<bigint>();
    for (const id of ids) set.add(id);
    this.replaced.set(mailboxId, set);
  }

  readonly deletedFolders = new Map<string, Set<bigint>>();

  async isDeletedFolder(mailboxId: string, id: bigint): Promise<boolean> {
    return this.deletedFolders.get(mailboxId)?.has(id) ?? false;
  }

  async addDeletedFolderIds(mailboxId: string, ids: readonly bigint[]): Promise<void> {
    const set = this.deletedFolders.get(mailboxId) ?? new Set<bigint>();
    for (const id of ids) set.add(id);
    this.deletedFolders.set(mailboxId, set);
  }

  async foreignAccess(user: MapiUser, mailbox: MailboxRef): Promise<MailboxRef | null> {
    return (this.access.get(user.userId) ?? []).find((m) => m.mailboxId === mailbox.mailboxId) ?? null;
  }

  // ── Calendar (10.11; 10.12: shared and delegated calendars, as prisma-store calendarGrants) ──
  readonly calendars: Array<Omit<CalendarRecord, 'eventCount' | 'access' | 'masked' | 'sharedBy'> & { userId: string }> = [];
  readonly events: CalendarEventRecord[] = [];
  /** 10.12: CalendarShare rows. */
  readonly shares: Array<{ calendarId: string; granteeId: string; permission: 'READ' | 'WRITE' }> = [];
  /** 10.12: the classification column of events (absent: PUBLIC). */
  readonly classes = new Map<string, string>();
  /** 10.12: names of calendar owners (sharedBy, organizer defaults); absent: `<userId>@example.test`. */
  readonly users = new Map<string, { email: string; displayName: string }>();

  addCalendar(userId: string, name: string, fields: Partial<Omit<CalendarRecord, 'eventCount'>> = {}): Omit<CalendarRecord, 'eventCount' | 'access' | 'masked' | 'sharedBy'> & { userId: string } {
    const c = { id: `c${++this.seq}`, name, isDefault: false, sortOrder: 0, createdAt: new Date('2026-01-01T00:00:00Z'), clientId: null, userId, ...fields };
    this.calendars.push(c);
    return c;
  }

  addEvent(calendarId: string, icalData: string, fields: Partial<CalendarEventRecord> & { classification?: string } = {}): CalendarEventRecord {
    const { classification, ...rest } = fields;
    const e = {
      id: `e${++this.seq}`, calendarId, icalData,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, this.seq)), updatedAt: new Date('2026-03-01T00:00:00Z'), mapiProps: null,
      changeNumber: 0n, pcl: null, ...rest,
    };
    this.events.push(e);
    if (classification) this.classes.set(e.id, classification);
    return e;
  }

  /** MAPI property bags by event id, with the event version they belong to (storage MapiCalendarProps). */
  readonly bags = new Map<string, { props: Buffer; eventUpdatedAt: Date }>();
  /** Calendar objects written by the calendar write methods (event create / update), in order. */
  readonly eventWrites: string[] = [];
  private eventClock = Date.UTC(2026, 2, 1, 12);

  /** Another client (webmail, CalDAV) changes an event: a new version, the MAPI bag goes stale. */
  touchEvent(id: string, icalData: string, classification?: string): void {
    const e = this.events.find((x) => x.id === id)!;
    e.icalData = icalData;
    e.updatedAt = new Date(this.eventClock += 1000);
    if (classification) this.classes.set(id, classification);
  }

  private userOf(id: string): { email: string; displayName: string } {
    return this.users.get(id) ?? { email: `${id}@example.test`, displayName: id };
  }

  private grants(mailbox: MailboxRef): Map<string, { ownerUserId: string; access: CalendarAccess; masked: boolean; viewer: boolean }> {
    const out = new Map<string, { ownerUserId: string; access: CalendarAccess; masked: boolean; viewer: boolean }>();
    if (mailbox.kind === 'shared') return out;
    const own = mailbox.kind === 'own';
    const access: CalendarAccess = own ? 'owner' : mailbox.readOnly ? 'read' : 'write';
    for (const c of this.calendars) if (c.userId === mailbox.directoryId) out.set(c.id, { ownerUserId: c.userId, access, masked: !own, viewer: false });
    if (!own) return out;
    for (const s of this.shares) {
      const c = this.calendars.find((x) => x.id === s.calendarId);
      if (!c || c.userId === mailbox.directoryId || s.granteeId !== mailbox.directoryId) continue;
      out.set(c.id, { ownerUserId: c.userId, access: s.permission === 'WRITE' ? 'write' : 'read', masked: true, viewer: true });
    }
    return out;
  }

  /** The event as the logon sees it (storage eventForViewer), null: hidden or not in its calendars. */
  private viewed(mailbox: MailboxRef, e: CalendarEventRecord): (CalendarEventRecord & { masked: boolean }) | null {
    const g = this.grants(mailbox).get(e.calendarId);
    return g ? eventForViewer(e, this.classes.get(e.id) ?? 'PUBLIC', !g.masked) : null;
  }

  private writableCalendar(mailbox: MailboxRef, calendarId: string): { ownerUserId: string; viewer: boolean } | null {
    const g = mailbox.readOnly ? undefined : this.grants(mailbox).get(calendarId);
    return g && g.access !== 'read' ? g : null;
  }

  private writableEvent(mailbox: MailboxRef, id: string): CalendarEventRecord | undefined {
    const e = this.events.find((x) => x.id === id);
    const g = e ? this.writableCalendar(mailbox, e.calendarId) : null;
    if (!e || !g) return undefined;
    return !this.grants(mailbox).get(e.calendarId)!.masked || granteeMayWrite(e.icalData, this.classes.get(e.id) ?? 'PUBLIC') ? e : undefined;
  }

  private setBag(id: string, props: Buffer | null, version: Date): void {
    if (props && props.length > 0) this.bags.set(id, { props, eventUpdatedAt: version });
    else this.bags.delete(id);
  }

  /** A client ID of an object, only while its MapiObject row belongs to `mailbox` (prisma-store). */
  private clientIdOf(column: 'calendarId' | 'calendarEventId', id: string, mailbox: MailboxRef): bigint | null {
    const o = this.mapiObjects.find((x) => x[column] === id);
    return o && o.mailboxId === mailbox.mailboxId ? o.clientId : null;
  }

  async listCalendars(mailbox: MailboxRef): Promise<CalendarRecord[]> {
    const grants = this.grants(mailbox);
    return this.calendars.filter((c) => grants.has(c.id)).map(({ userId, ...c }) => {
      const g = grants.get(c.id)!;
      const shown = this.events.filter((e) => e.calendarId === c.id && this.viewed(mailbox, e));
      return {
        ...c, eventCount: shown.length, clientId: this.clientIdOf('calendarId', c.id, mailbox),
        access: g.access, masked: g.masked, sharedBy: g.viewer ? { userId, ...this.userOf(userId) } : null,
        commit: this.commitOf(shown, `cal:${c.id}`),
      };
    });
  }

  /** 10.16.2: DAV tombstones (storage dav-tombstones) the delete methods record. */
  readonly tombstones: Array<{ collection: string; deletedAt: Date }> = [];

  private tombstone(collection: string): void {
    this.tombstones.push({ collection, deletedAt: new Date(this.eventClock += 1000) });
  }

  /** 10.16.2: newest change or deletion of `items` (prisma-store listCalendars / contactBook). */
  private commitOf(items: ReadonlyArray<{ updatedAt: Date }>, collection: string): FolderCommit {
    const gone = this.tombstones.filter((t) => t.collection === collection);
    const times = [...items.map((i) => i.updatedAt.getTime()), ...gone.map((t) => t.deletedAt.getTime())];
    return { at: times.length === 0 ? null : new Date(Math.max(...times)), deleted: gone.length };
  }

  async calendarEventKeys(mailbox: MailboxRef): Promise<CalendarEventKey[]> {
    return this.events.filter((e) => this.viewed(mailbox, e))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
      .map((e) => ({ id: e.id, calendarId: e.calendarId, clientId: this.clientIdOf('calendarEventId', e.id, mailbox) }));
  }

  /** Change numbers of event versions (storage MapiEventChange / 10.12 MapiEventView): a version first seen gets the next modSeq. */
  private readonly eventChanges = new Map<string, { key: string; changeNumber: bigint; pcl: Buffer | null }>();
  private versionKey = (e: CalendarEventRecord): string => `${e.calendarId}:${e.updatedAt.getTime()}`;
  /** The row of the CN `mailbox` sees: the owner's (event id) or a viewer mailbox's own. */
  private changeKey(mailbox: MailboxRef, e: CalendarEventRecord): string {
    return this.grants(mailbox).get(e.calendarId)?.viewer ? `${mailbox.mailboxId}|${e.id}` : e.id;
  }

  private observe(mailbox: MailboxRef, e: CalendarEventRecord): { changeNumber: bigint; pcl: Buffer | null } {
    const c = this.eventChanges.get(this.changeKey(mailbox, e));
    if (c && c.key === this.versionKey(e)) return c;
    return this.stamp(mailbox, e, null);
  }

  /** A MAPI write's CN; the CNs every other mailbox holds for the event go stale (storage writeChangeNumber). */
  private stamp(mailbox: MailboxRef, e: CalendarEventRecord, pcl: Buffer | null): { changeNumber: bigint; pcl: Buffer | null } {
    const c = { key: this.versionKey(e), changeNumber: ++this.modSeq, pcl };
    const mine = this.changeKey(mailbox, e);
    for (const k of [...this.eventChanges.keys()]) if (k !== mine && (k === e.id || k.endsWith(`|${e.id}`))) this.eventChanges.delete(k);
    this.eventChanges.set(mine, c);
    return c;
  }

  async calendarEvents(mailbox: MailboxRef, ids: readonly string[]): Promise<CalendarEventRecord[]> {
    const grants = this.grants(mailbox);
    return this.events.filter((e) => ids.includes(e.id)).flatMap((e) => {
      const bag = this.bags.get(e.id);
      const fresh = { ...e, mapiProps: bag && bag.eventUpdatedAt.getTime() === e.updatedAt.getTime() ? bag.props : null };
      const g = grants.get(e.calendarId);
      const view = g ? eventForViewer(fresh, this.classes.get(e.id) ?? 'PUBLIC', !g.masked) : null;
      if (!view) return [];
      const { masked, ...rest } = view;
      const { changeNumber, pcl } = this.observe(mailbox, e);
      return [{ ...rest, changeNumber, pcl, ...(masked ? { masked } : {}), ...(g!.viewer ? { owner: this.userOf(g!.ownerUserId) } : {}) }];
    });
  }

  async calendarChangeNumbers(mailbox: MailboxRef, calendarId: string): Promise<Map<string, bigint>> {
    return new Map(this.events.filter((e) => e.calendarId === calendarId && this.viewed(mailbox, e)).map((e) => [e.id, this.observe(mailbox, e).changeNumber]));
  }

  async findCalendarEventByUid(mailbox: MailboxRef, uid: string): Promise<CalendarEventRecord | null> {
    const own = new Set(mailbox.kind === 'own' ? this.calendars.filter((c) => c.userId === mailbox.directoryId).map((c) => c.id) : []);
    const e = this.events.find((x) => own.has(x.calendarId) && parseCalendarObject(x.icalData)?.main.uid?.toLowerCase() === uid.toLowerCase());
    return e ? (await this.calendarEvents(mailbox, [e.id]))[0] ?? null : null;
  }

  // Same rules as storage calendar/event-store.ts (UID unique per calendar and unchanged) and prisma-store (writable calendars only).
  async createCalendarEvent(mailbox: MailboxRef, calendarId: string, icalData: string, props: Buffer | null, pcl: Buffer | null = null): Promise<CalendarEventWrite> {
    if (!this.writableCalendar(mailbox, calendarId)) return { ok: false, reason: 'not-found' };
    const uid = parseCalendarObject(icalData)?.main.uid;
    if (!uid) return { ok: false, reason: 'invalid' };
    if (this.events.some((e) => e.calendarId === calendarId && parseCalendarObject(e.icalData)?.main.uid === uid)) return { ok: false, reason: 'uid-clash' };
    const at = new Date(this.eventClock += 1000);
    const cls = /^CLASS:(\w+)/m.exec(icalData)?.[1];
    const e = this.addEvent(calendarId, icalData, { createdAt: at, updatedAt: at, ...(cls ? { classification: cls.toUpperCase() } : {}) });
    this.setBag(e.id, props, at);
    this.stamp(mailbox, e, pcl);
    this.eventWrites.push(icalData);
    return { ok: true, id: e.id };
  }

  async updateCalendarEvent(mailbox: MailboxRef, eventId: string, icalData: string | null, props: Buffer | null, pcl: Buffer | null = null): Promise<CalendarEventWrite> {
    const e = this.writableEvent(mailbox, eventId);
    if (!e) return { ok: false, reason: 'not-found' };
    if (icalData !== null && icalData !== e.icalData) {
      const uid = parseCalendarObject(icalData)?.main.uid;
      if (!uid || uid !== parseCalendarObject(e.icalData)?.main.uid) return { ok: false, reason: 'invalid' };
      e.icalData = icalData;
      e.updatedAt = new Date(this.eventClock += 1000);
      this.eventWrites.push(icalData);
    }
    this.setBag(e.id, props, e.updatedAt);
    this.stamp(mailbox, e, pcl);
    return { ok: true, id: e.id };
  }

  async deleteCalendarEvents(mailbox: MailboxRef, ids: readonly string[]): Promise<number> {
    const doomed = ids.map((id) => this.writableEvent(mailbox, id)).filter((e): e is CalendarEventRecord => e !== undefined);
    for (const e of doomed) { this.events.splice(this.events.indexOf(e), 1); this.bags.delete(e.id); this.dropEvent(e.id); this.tombstone(`cal:${e.calendarId}`); }
    return doomed.length;
  }

  async moveCalendarEvent(mailbox: MailboxRef, eventId: string, toCalendarId: string, copy: boolean): Promise<CalendarEventWrite> {
    const e = this.writableEvent(mailbox, eventId);
    const from = e ? this.writableCalendar(mailbox, e.calendarId) : null;
    const to = this.writableCalendar(mailbox, toCalendarId);
    if (!e || !from || !to || from.ownerUserId !== to.ownerUserId || from.viewer || to.viewer) return { ok: false, reason: 'not-found' };
    if (copy) {
      const uid = parseCalendarObject(e.icalData)!.main.uid!;
      return this.createCalendarEvent(mailbox, toCalendarId, e.icalData.split(`UID:${uid}`).join(`UID:${randomUUID()}`), null);
    }
    e.calendarId = toCalendarId;
    return { ok: true, id: e.id };
  }

  /** 10.12: messages stored by storeDeletedAppointment, with the calendar object each carries. */
  readonly deletedAppointments = new Map<string, string>();

  async storeDeletedAppointment(mailbox: MailboxRef, folderId: string, icalData: string, subject: string): Promise<MessageSummary> {
    if (this.quotaFull) throw new MailboxFullError();
    const m = this.addMessage(folderId, { flags: ['\\Seen', DELETED_APPOINTMENT_FLAG], subject, fromAddr: mailbox.email, fromName: mailbox.displayName, toAddrs: [], bodyText: subject });
    m.content.appointment = icalData;
    this.deletedAppointments.set(m.summary.id, icalData);
    return { ...m.summary };
  }

  /** 10.12: true = the hard quota is reached (storeDeletedAppointment → MailboxFullError). */
  quotaFull = false;

  private ownCalendar(mailbox: MailboxRef, calendarId: string): (typeof this.calendars)[number] | undefined {
    // 10.12: the owner's own logon only (as the Prisma store)
    return mailbox.kind !== 'own' || mailbox.readOnly ? undefined : this.calendars.find((x) => x.id === calendarId && x.userId === mailbox.directoryId);
  }

  async createCalendar(mailbox: MailboxRef, name: string): Promise<CalendarWrite> {
    if (mailbox.kind !== 'own' || mailbox.readOnly) return { ok: false, reason: 'not-found' };
    if (!name.trim() || name.trim().length > 80) return { ok: false, reason: 'invalid' };
    return { ok: true, id: this.addCalendar(mailbox.directoryId, name.trim(), { sortOrder: 100 + this.seq }).id };
  }

  async renameCalendar(mailbox: MailboxRef, calendarId: string, name: string): Promise<CalendarWrite> {
    const c = this.ownCalendar(mailbox, calendarId);
    if (!c) return { ok: false, reason: 'not-found' };
    if (!name.trim() || name.trim().length > 80) return { ok: false, reason: 'invalid' };
    c.name = name.trim();
    return { ok: true, id: c.id };
  }

  async deleteCalendar(mailbox: MailboxRef, calendarId: string): Promise<CalendarWrite> {
    const c = this.ownCalendar(mailbox, calendarId);
    if (!c) return { ok: false, reason: 'not-found' };
    if (c.isDefault) return { ok: false, reason: 'default-calendar' };
    this.calendars.splice(this.calendars.indexOf(c), 1);
    for (const e of this.events.filter((x) => x.calendarId === calendarId)) { this.events.splice(this.events.indexOf(e), 1); this.dropEvent(e.id); }
    for (const o of this.mapiObjects) if (o.calendarId === calendarId) o.calendarId = null; // onDelete SetNull
    return { ok: true, id: c.id };
  }

  /** An event row is gone: its changes cascade, its client ID retires (onDelete SetNull). */
  private dropEvent(id: string): void {
    for (const k of [...this.eventChanges.keys()]) if (k === id || k.endsWith(`|${id}`)) this.eventChanges.delete(k);
    for (const o of this.mapiObjects) if (o.calendarEventId === id) o.calendarEventId = null;
  }

  // ── Contacts (10.16.0, as prisma-store contactOwner and storage contacts/contact-mapi.ts) ──
  readonly contactRows: Array<{ id: string; userId: string; vcardData: string; createdAt: Date; updatedAt: Date }> = [];
  /** Users whose contacts module is off. */
  readonly contactsOff = new Set<string>();
  /** vCards written by the contact write methods (create / update), in order. */
  readonly contactWrites: string[] = [];
  /** What the contact writes announced (realtime `contacts`). */
  readonly contactEvents: Array<{ userId: string; action: 'create' | 'update' | 'delete'; ids: string[] }> = [];
  private readonly contactChanges = new Map<string, { key: number; changeNumber: bigint; pcl: Buffer | null }>();

  addContact(userId: string, vcardData: string, fields: { createdAt?: Date; updatedAt?: Date } = {}): { id: string } {
    const c = {
      id: `k${++this.seq}`, userId, vcardData,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, this.seq)), updatedAt: new Date('2026-03-01T00:00:00Z'), ...fields,
    };
    this.contactRows.push(c);
    return c;
  }

  /** Another client (webmail, CardDAV, ActiveSync) changes a contact: a new version. */
  touchContact(id: string, vcardData: string): void {
    const c = this.contactRows.find((x) => x.id === id)!;
    c.vcardData = vcardData;
    c.updatedAt = new Date(this.eventClock += 1000);
  }

  private contactOwner(mailbox: MailboxRef): { userId: string; access: 'write' | 'read' } | null {
    if (mailbox.kind === 'shared' || this.contactsOff.has(mailbox.directoryId)) return null;
    return { userId: mailbox.directoryId, access: mailbox.readOnly ? 'read' : 'write' };
  }

  private contactChange(c: { id: string; updatedAt: Date }, pcl: Buffer | null, write: boolean): { changeNumber: bigint; pcl: Buffer | null } {
    const stored = this.contactChanges.get(c.id);
    if (!write && stored && stored.key === c.updatedAt.getTime()) return stored;
    const next = { key: c.updatedAt.getTime(), changeNumber: ++this.modSeq, pcl };
    this.contactChanges.set(c.id, next);
    return next;
  }

  private writableContacts(mailbox: MailboxRef): string | null {
    const o = this.contactOwner(mailbox);
    return o?.access === 'write' ? o.userId : null;
  }

  async contactBook(mailbox: MailboxRef): Promise<ContactBook | null> {
    const o = this.contactOwner(mailbox);
    if (!o) return null;
    const rows = this.contactRows.filter((c) => c.userId === o.userId);
    const adopted = this.mapiObjects.filter((m) => m.mailboxId === mailbox.mailboxId && m.contactId != null).length;
    return { access: o.access, count: rows.length, newest: Math.max(0, ...rows.map((c) => c.createdAt.getTime())), adopted, commit: this.commitOf(rows, `contacts:${o.userId}`) };
  }

  /** How often every contact key was read (contactKeys without `since`). */
  contactKeyLoads = 0;

  async contactKeys(mailbox: MailboxRef, since?: Date): Promise<ContactKey[]> {
    const o = this.contactOwner(mailbox);
    if (!since) this.contactKeyLoads++;
    return this.contactRows.filter((c) => c.userId === o?.userId && (!since || c.createdAt >= since))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
      .map((c) => {
        const m = this.mapiObjects.find((x) => x.contactId === c.id);
        return { id: c.id, clientId: m && m.mailboxId === mailbox.mailboxId ? m.clientId : null };
      });
  }

  async contacts(mailbox: MailboxRef, ids: readonly string[]): Promise<ContactRecord[]> {
    const o = this.contactOwner(mailbox);
    return this.contactRows.filter((c) => c.userId === o?.userId && ids.includes(c.id))
      .map(({ userId, ...c }) => ({ ...c, ...this.contactChange(c, null, false) }));
  }

  async contactChangeNumbers(mailbox: MailboxRef): Promise<Map<string, bigint>> {
    const o = this.contactOwner(mailbox);
    return new Map(this.contactRows.filter((c) => c.userId === o?.userId).map((c) => [c.id, this.contactChange(c, null, false).changeNumber]));
  }

  async createContact(mailbox: MailboxRef, vcardData: string, pcl: Buffer | null = null): Promise<ContactWrite> {
    const userId = this.writableContacts(mailbox);
    if (!userId) return { ok: false, reason: 'not-found' };
    if (this.quotaFull) throw new MailboxFullError();
    const at = new Date(this.eventClock += 1000);
    const c = this.addContact(userId, vcardData, { createdAt: at, updatedAt: at });
    this.contactChange(this.contactRows.find((x) => x.id === c.id)!, pcl, true);
    this.contactWrites.push(vcardData);
    this.contactEvents.push({ userId, action: 'create', ids: [c.id] });
    return { ok: true, id: c.id };
  }

  async updateContact(mailbox: MailboxRef, id: string, vcardData: string, pcl: Buffer | null = null): Promise<ContactWrite> {
    const userId = this.writableContacts(mailbox);
    const c = this.contactRows.find((x) => x.id === id && x.userId === userId);
    if (!c) return { ok: false, reason: 'not-found' };
    if (this.quotaFull) throw new MailboxFullError();
    c.vcardData = vcardData;
    c.updatedAt = new Date(this.eventClock += 1000);
    this.contactChange(c, pcl, true);
    this.contactWrites.push(vcardData);
    this.contactEvents.push({ userId: c.userId, action: 'update', ids: [id] });
    return { ok: true, id };
  }

  async deleteContacts(mailbox: MailboxRef, ids: readonly string[]): Promise<number> {
    const userId = this.writableContacts(mailbox);
    const doomed = this.contactRows.filter((c) => c.userId === userId && ids.includes(c.id));
    for (const c of doomed) {
      this.contactRows.splice(this.contactRows.indexOf(c), 1);
      this.contactChanges.delete(c.id);
      this.tombstone(`contacts:${c.userId}`);
      for (const o of this.mapiObjects) if (o.contactId === c.id) o.contactId = null; // onDelete SetNull
    }
    if (doomed.length > 0) this.contactEvents.push({ userId: userId!, action: 'delete', ids: doomed.map((c) => c.id) });
    return doomed.length;
  }

  // ── Folder-associated messages (10.11) ──
  readonly associated: Array<AssociatedRecord & { mailboxId: string }> = [];

  async listAssociated(mailboxId: string, folderCounter: bigint): Promise<AssociatedRecord[]> {
    return this.associated.filter((a) => a.mailboxId === mailboxId && a.folderCounter === folderCounter).map(({ mailboxId: _m, ...a }) => a);
  }

  async associatedCounts(mailboxId: string): Promise<Map<bigint, number>> {
    const counts = new Map<bigint, number>();
    for (const a of this.associated) if (a.mailboxId === mailboxId) counts.set(a.folderCounter, (counts.get(a.folderCounter) ?? 0) + 1);
    return counts;
  }

  /** 10.16.1: the stored named-property maps (mailbox → entries); survive forgetNamedProperties like the DB. */
  readonly namedEntries = new Map<string, NamedEntry[]>();

  async namedProperties(mailboxId: string): Promise<NamedEntry[]> {
    return [...(this.namedEntries.get(mailboxId) ?? [])];
  }

  async addNamedProperties(mailboxId: string, entries: readonly NamedEntry[]): Promise<void> {
    const list = this.namedEntries.get(mailboxId) ?? [];
    for (const e of entries) {
      const same = list.find((x) => x.id === e.id || keyOf(x.name) === keyOf(e.name));
      if (same && (same.id !== e.id || keyOf(same.name) !== keyOf(e.name))) throw new Error('named property ID or name registered for another entry');
      if (!same) list.push(e);
    }
    this.namedEntries.set(mailboxId, list);
  }

  /** FAI writes per mailbox (the production store audits those of shared / delegated logons). */
  readonly associatedWrites: Array<{ mailboxId: string; kind: MailboxRef['kind'] }> = [];

  async saveAssociated(
    mailbox: MailboxRef, folderCounter: bigint, counter: bigint | null, props: Buffer, opts: { keepCounter?: boolean; pcl?: Buffer | null } = {},
  ): Promise<AssociatedRecord | 'folder-full'> {
    const { mailboxId } = mailbox;
    const pcl = opts.pcl ?? null;
    this.associatedWrites.push({ mailboxId, kind: mailbox.kind });
    const hit = counter === null ? undefined : this.associated.find((a) => a.mailboxId === mailboxId && a.folderCounter === folderCounter && a.counter === counter);
    if (hit) {
      Object.assign(hit, { props, updatedAt: new Date(), changeNumber: ++this.modSeq, pcl });
      return { ...hit };
    }
    if ((await this.listAssociated(mailboxId, folderCounter)).length >= MAX_ASSOCIATED_PER_FOLDER) return 'folder-full';
    const id = counter !== null && opts.keepCounter ? counter : await this.reserveLocalIds(mailboxId, 1);
    const row = { mailboxId, folderCounter, counter: id, props, createdAt: new Date(), updatedAt: new Date(), changeNumber: ++this.modSeq, pcl };
    this.associated.push(row);
    return { ...row };
  }

  async deleteAssociated(mailbox: MailboxRef, folderCounter: bigint, counters: readonly bigint[]): Promise<number> {
    const { mailboxId } = mailbox;
    const doomed = this.associated.filter((a) => a.mailboxId === mailboxId && a.folderCounter === folderCounter && counters.includes(a.counter));
    for (const a of doomed) {
      this.associated.splice(this.associated.indexOf(a), 1);
      this.mapiObjects.push({ mailboxId, clientId: a.counter, messageId: null, folderId: null, pcl: null }); // the ID retires
    }
    return doomed.length;
  }
}

/** In-memory address book source (test-only): the same records for every user. */
export class MemoryDirectory implements DirectoryStore {
  records: DirectoryRecord[] = [];
  loads = 0;

  async listDirectory(): Promise<DirectoryRecord[]> {
    this.loads += 1;
    return this.records;
  }
}
