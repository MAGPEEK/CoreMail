/** Server limits for the session (RFC 8620 §2) — no DB dependency so tests can load them. */
export interface JmapLimits {
  maxSizeUpload: number;
  maxConcurrentUpload: number;
  maxSizeRequest: number;
  maxConcurrentRequests: number;
  maxCallsInRequest: number;
  maxObjectsInGet: number;
  maxObjectsInSet: number;
  maxSizeAttachmentsPerEmail: number;
}

export const LIMITS: JmapLimits = {
  maxSizeUpload: 50 * 1024 * 1024,
  maxConcurrentUpload: 4,
  maxSizeRequest: 10 * 1024 * 1024,
  maxConcurrentRequests: 8,
  maxCallsInRequest: 64,
  maxObjectsInGet: 500,
  maxObjectsInSet: 500,
  maxSizeAttachmentsPerEmail: 25 * 1024 * 1024,
};

/** RFC 8621 §1.3.3 maxDelayedSend (seconds) — upper bound for FUTURERELEASE (RFC 4865). */
export const MAX_DELAYED_SEND_SEC = 30 * 24 * 3600;

/** Running cap on blob bytes one Blob/get or Email/parse call emits: 500 ids × a 50 MB blob would exhaust memory. */
export const MAX_BLOB_GET_BYTES = 64 * 1024 * 1024;
