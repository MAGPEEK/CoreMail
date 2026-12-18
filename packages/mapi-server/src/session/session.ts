/**
 * In-memory state of one MAPI session context (MS-OXCMAPIHTTP 3.2.1): the
 * endpoint it belongs to (mailbox: Connect; address book: Bind), the
 * authenticated user, the request sequence cookie, the open server objects,
 * logons and queued notifications. The cookie values themselves are never
 * stored — only their hashes.
 */
import { createHash, randomBytes } from 'node:crypto';
import { ServerObjectTable } from '../rop/handles.js';
import { DRAFT_COUNTER_BASE } from '../ids.js';
import { NotificationQueue } from '../emsmdb/notify/queue.js';
import type { Endpoint } from '../http/envelope.js';
import type { LogonState } from '../objects/state.js';
import type { MapiUser } from '../store/types.js';

export type MapiCredential = 'password' | 'app_password' | 'external';

export interface SessionAuth {
  user: MapiUser;
  credential: MapiCredential;
  appPasswordId?: string;
  /** Opaque digest of the credentials the session was created with. */
  authKey: string;
}

/** Default byte budget of the server objects of one session (objects/footprint.ts). */
export const DEFAULT_SESSION_MEMORY_BYTES = 64 * 1024 * 1024;

export function newCookieValue(): string {
  return randomBytes(32).toString('base64url');
}

export function cookieDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class MapiSession {
  readonly id: string;
  readonly auth: SessionAuth;
  readonly objects = new ServerObjectTable();
  readonly logons = new Map<number, LogonState>();
  readonly createdAt: number;
  /** Digest of the sequence cookie the next request must present. */
  sequenceDigest: string;
  busy = false;
  lastUsed: number;
  closed = false;
  /** The outstanding NotificationWait (at most one per session; a second one is rejected). */
  notificationWait: AbortController | null = null;
  /** Notifications for the client's subscriptions and open tables (emsmdb/notify). */
  readonly notifications = new NotificationQueue();
  /** Byte budget of the open server objects (messages, attachments, streams). */
  readonly memoryLimit: number;
  readonly endpoint: Endpoint;
  /** Client IDs reserved by RopGetLocalReplicaIds in this session (bounded, store/local-ids.ts). */
  localIdsReserved = 0;
  /** When the shared / delegated logons were last re-checked (session/foreign-access.ts). */
  foreignCheckedAt = 0;
  private draftCounter = DRAFT_COUNTER_BASE;

  constructor(
    id: string, auth: SessionAuth, sequence: string, now: number,
    memoryLimit = DEFAULT_SESSION_MEMORY_BYTES, endpoint: Endpoint = 'emsmdb',
  ) {
    this.id = id;
    this.auth = auth;
    this.sequenceDigest = cookieDigest(sequence);
    this.createdAt = now;
    this.lastUsed = now;
    this.memoryLimit = memoryLimit;
    this.endpoint = endpoint;
  }

  get user(): MapiUser { return this.auth.user; }

  /** Ends a logon: its objects are released and its notifications dropped. */
  dropLogon(logonId: number): void {
    this.objects.releaseLogon(logonId);
    this.logons.delete(logonId);
    this.notifications.drop({ logonId });
  }

  /** Message ID counter for a message that has not been saved yet. */
  nextDraftCounter(): bigint {
    this.draftCounter += 1n;
    return this.draftCounter;
  }

  /** Checks the presented sequence cookie and rotates it; returns the new value or null. */
  advanceSequence(presented: string | undefined): string | null {
    if (!presented || cookieDigest(presented) !== this.sequenceDigest) return null;
    const next = newCookieValue();
    this.sequenceDigest = cookieDigest(next);
    return next;
  }
}
