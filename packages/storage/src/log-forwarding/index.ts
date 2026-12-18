/**
 * 10.13.0: log forwarding (SIEM). Every audit, security, sign-in and mail-flow
 * row is also handed to emitLogEvent(); the forwarder (syslog RFC 5424 over
 * TLS / HTTPS webhook, ECS-style JSON) sends it from a bounded in-process queue.
 * Callers never await it and it never throws: forwarding must not slow or
 * break the write path.
 *
 * This file is the shared contract; the implementation lives next to it.
 */

/** Event families an operator can enable per target. */
export type LogEventCategory = 'audit' | 'security' | 'authentication' | 'mailflow';

export interface LogEvent {
  category: LogEventCategory;
  /** ECS `event.action`, e.g. `mailbox.rule.update`, `smtp.rcpt.rejected`, `user.login`. */
  action: string;
  /** ECS `event.outcome`. */
  outcome?: 'success' | 'failure' | 'unknown';
  /** When it happened (defaults to now). */
  at?: Date;
  /**
   * ECS-style fields (nested objects: `source.ip`, `user.name`, `email.from.address`,
   * `email.to.address[]`, `email.subject`, `email.message_id`, `tls.version`,
   * `trace.id`, `http.request.id` …). Addresses and subjects are redacted by the
   * forwarder according to its settings — pass them in clear.
   */
  fields: Record<string, unknown>;
}

let sink: ((e: LogEvent) => void) | null = null;

/** Registered by the forwarder at service start; null = forwarding off (the default). */
export function setLogEventSink(fn: ((e: LogEvent) => void) | null): void {
  sink = fn;
}

/** Hand one event to the forwarder. Never throws, never blocks. */
export function emitLogEvent(e: LogEvent): void {
  if (!sink) return;
  try { sink(e); } catch { /* forwarding must never break the caller */ }
}
