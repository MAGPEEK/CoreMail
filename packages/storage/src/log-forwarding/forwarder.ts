/**
 * 10.13.0: the log forwarder of one service process.
 *
 * Every service calls startLogForwarding(<service>) once at start. It loads the
 * settings (model LogForwardingSettings), registers the sink of emitLogEvent()
 * while at least one target is on, reloads on CHANNEL_SETTINGS_RELOAD
 * ({type:'log-forwarding'}, plus every 5 minutes as a fallback) and publishes its
 * counters every 15 s to the Redis hash `logfwd:status` (field
 * `<service>@<host>:<pid>`), which the admin panel reads for all processes.
 *
 * Each target has its own bounded queue (queue.ts), so a dead webhook never
 * holds back syslog. Documents are built and redacted when the event is
 * emitted (ecs.ts), with the settings of that moment.
 */
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { CHANNEL_SETTINGS_RELOAD, createLogger, getRedisClient, peekRedisClient } from '@coremail/core';
import { setLogEventSink, type LogEvent } from './index.js';
import { addressHmacKey, buildEcsDoc, type EcsContext, type EcsDoc } from './ecs.js';
import { TargetQueue, type QueueStats, type TargetQueueOptions } from './queue.js';
import { errorClass, ForwardError, postWebhook, SyslogConnection, syslogFrame, syslogSeverity, type SyslogTarget } from './transports.js';
import { isLogForwardingReload, loadLogForwardingConfig, type LogForwardingConfig } from './settings.js';

const log = createLogger('log-forwarding');

export const LOG_FORWARDING_STATUS_KEY = 'logfwd:status';
const STATUS_INTERVAL_MS = 15_000;
/** Entries older than this are processes that stopped — pruned on read. */
const STATUS_STALE_MS = 120_000;

function appVersion(): string {
  if (process.env['COREMAIL_VERSION']) return process.env['COREMAIL_VERSION'];
  try {
    return (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export interface ForwarderTransports {
  syslog: (target: SyslogTarget) => { send: (frames: string[]) => Promise<void>; close: () => void };
  webhook: (cfg: LogForwardingConfig['webhook']) => (docs: EcsDoc[]) => Promise<void>;
}

const realTransports: ForwarderTransports = {
  syslog: (target) => new SyslogConnection(target),
  webhook: (cfg) => (docs) => postWebhook(cfg, docs),
};

export interface ProcessForwardingStatus {
  service: string;
  host: string;
  pid: number;
  updatedAt: string;
  syslog: QueueStats | null;
  webhook: QueueStats | null;
}

const sameSyslogTarget = (a: SyslogTarget | null, b: SyslogTarget): boolean =>
  !!a && a.host === b.host && a.port === b.port && a.tls === b.tls && a.caPem === b.caPem;

/** The forwarder state of one process (exported for tests; services use startLogForwarding). */
export class Forwarder {
  readonly syslogQueue: TargetQueue<string>;
  readonly webhookQueue: TargetQueue<EcsDoc>;
  private config: LogForwardingConfig | null = null;
  private syslogTarget: SyslogTarget | null = null;
  private syslogConn: ReturnType<ForwarderTransports['syslog']> | null = null;
  private readonly ctx: EcsContext;

  constructor(
    readonly service: string,
    private readonly transports: ForwarderTransports = realTransports,
    queueOptions: TargetQueueOptions = {},
    private readonly hmacKey: () => Buffer | null = addressHmacKey,
  ) {
    this.ctx = { service, host: hostname(), version: appVersion() };
    this.syslogQueue = new TargetQueue<string>(null, queueOptions);
    this.webhookQueue = new TargetQueue<EcsDoc>(null, queueOptions);
  }

  get active(): boolean {
    return !!this.config && (this.config.syslog.enabled || this.config.webhook.enabled);
  }

  /** Applies (new) settings: transports, queues and the emitLogEvent sink. */
  apply(config: LogForwardingConfig): void {
    this.config = config;
    const s = config.syslog;
    if (s.enabled) {
      const target: SyslogTarget = { host: s.host, port: s.port, tls: s.tls, caPem: s.caPem };
      if (!sameSyslogTarget(this.syslogTarget, target)) {
        this.syslogConn?.close();
        this.syslogConn = this.transports.syslog(target);
        this.syslogTarget = target;
      }
      const conn = this.syslogConn!;
      this.syslogQueue.setSender((frames) => conn.send(frames));
    } else {
      this.syslogConn?.close();
      this.syslogConn = null;
      this.syslogTarget = null;
      this.syslogQueue.setSender(null);
      this.syslogQueue.clear();
    }
    if (config.webhook.enabled) {
      // 10.13 review: never post without the secret the receiver expects (key changed) — every
      // batch fails as `secret_unreadable` (status error), like the test path
      this.webhookQueue.setSender(config.secretUnreadable
        ? () => Promise.reject(new ForwardError('secret_unreadable'))
        : this.transports.webhook(config.webhook));
    } else {
      this.webhookQueue.setSender(null);
      this.webhookQueue.clear();
    }
    setLogEventSink(this.active ? (e) => this.handle(e) : null);
  }

  /** The sink: builds the document once and queues it for every target that takes the category. */
  handle(e: LogEvent): void {
    const c = this.config;
    if (!c) return;
    const toSyslog = c.syslog.enabled && c.syslog.categories.includes(e.category);
    const toWebhook = c.webhook.enabled && c.webhook.categories.includes(e.category);
    if (!toSyslog && !toWebhook) return;
    const doc = buildEcsDoc(e, this.ctx, c.redaction, this.hmacKey());
    if (toSyslog) {
      this.syslogQueue.push(syslogFrame(doc, e.category, syslogSeverity(e.outcome), {
        facility: c.syslog.facility, appName: c.syslog.appName, hostname: this.ctx.host, procId: String(process.pid),
      }));
    }
    if (toWebhook) this.webhookQueue.push(doc);
  }

  status(): ProcessForwardingStatus {
    return {
      service: this.service,
      host: this.ctx.host,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
      syslog: this.config?.syslog.enabled ? this.syslogQueue.snapshot() : null,
      webhook: this.config?.webhook.enabled ? this.webhookQueue.snapshot() : null,
    };
  }

  get statusField(): string {
    return `${this.service}@${this.ctx.host}:${process.pid}`;
  }
}

let started: Forwarder | null = null;

/** Publishes this process's counters (or removes its entry when forwarding is off). */
async function publishStatus(fw: Forwarder): Promise<void> {
  const redis = peekRedisClient();
  if (!redis || redis.status !== 'ready') return;
  try {
    if (fw.active) {
      await redis.hset(LOG_FORWARDING_STATUS_KEY, fw.statusField, JSON.stringify(fw.status()));
      await redis.expire(LOG_FORWARDING_STATUS_KEY, 86_400);
    } else {
      await redis.hdel(LOG_FORWARDING_STATUS_KEY, fw.statusField);
    }
  } catch (err) {
    log.debug({ err }, 'Log forwarding status not published');
  }
}

/**
 * Starts log forwarding for this process (idempotent). Never throws: without a
 * database or Redis the sink simply stays off until the settings load.
 */
export function startLogForwarding(service: string): void {
  if (started) return;
  const fw = new Forwarder(service);
  started = fw;
  let retry: NodeJS.Timeout | null = null;
  const reload = (): void => {
    loadLogForwardingConfig()
      .then((c) => { fw.apply(c); void publishStatus(fw); })
      .catch((err: unknown) => {
        log.warn({ err }, 'Log forwarding settings not loaded — retrying in 30 s');
        if (!retry) {
          retry = setTimeout(() => { retry = null; reload(); }, 30_000);
          retry.unref();
        }
      });
  };
  reload();
  setInterval(reload, 5 * 60_000).unref();
  setInterval(() => { if (fw.active) void publishStatus(fw); }, STATUS_INTERVAL_MS).unref();
  try {
    const sub = getRedisClient().duplicate();
    sub.on('error', (err) => log.warn({ err }, 'log forwarding subscriber error'));
    sub.on('message', (_channel: string, message: string) => { if (isLogForwardingReload(message)) reload(); });
    void sub.subscribe(CHANNEL_SETTINGS_RELOAD).catch((err: unknown) => log.warn({ err }, 'log forwarding subscribe failed'));
  } catch (err) {
    log.warn({ err }, 'log forwarding subscriber not started — settings reload every 5 minutes');
  }
}

/** Minimal Redis surface for reading the status hash (tests pass a fake). */
export interface StatusRedis {
  hgetall(key: string): Promise<Record<string, string>>;
  hdel(key: string, ...fields: string[]): Promise<number>;
}

/** The counters of every process that published within the last 2 minutes; stale entries are removed. */
export async function readLogForwardingStatus(
  redis: StatusRedis | null = peekRedisClient(), now = Date.now(),
): Promise<ProcessForwardingStatus[]> {
  if (!redis) return [];
  const all = await redis.hgetall(LOG_FORWARDING_STATUS_KEY);
  const fresh: ProcessForwardingStatus[] = [];
  const stale: string[] = [];
  for (const [field, raw] of Object.entries(all)) {
    try {
      const s = JSON.parse(raw) as ProcessForwardingStatus;
      if (now - Date.parse(s.updatedAt) <= STATUS_STALE_MS) fresh.push(s); else stale.push(field);
    } catch {
      stale.push(field);
    }
  }
  if (stale.length > 0) await redis.hdel(LOG_FORWARDING_STATUS_KEY, ...stale).catch(() => 0);
  return fresh.sort((a, b) => a.service.localeCompare(b.service) || a.host.localeCompare(b.host) || a.pid - b.pid);
}

export type TestResult = { ok: true } | { ok: false; error: string };

/**
 * Sends one test event right now (outside the queues) to every enabled target of
 * `config` — the admin panel's "Testereignis senden". Results carry coarse error
 * classes only.
 */
export async function sendLogForwardingTest(
  config: LogForwardingConfig,
  fields: Record<string, unknown> = {},
  service = 'api-gateway',
  transports: ForwarderTransports = realTransports,
): Promise<{ syslog?: TestResult; webhook?: TestResult }> {
  const event: LogEvent = {
    category: 'audit',
    action: 'log-forwarding.test',
    outcome: 'success',
    fields: { ...fields, message: 'CoreMail log forwarding test event' },
  };
  const ctx: EcsContext = { service, host: hostname(), version: appVersion() };
  const doc = buildEcsDoc(event, ctx, config.redaction, addressHmacKey());
  const run = async (fn: () => Promise<void>): Promise<TestResult> => {
    try { await fn(); return { ok: true }; } catch (err) { return { ok: false, error: errorClass(err) }; }
  };
  const out: { syslog?: TestResult; webhook?: TestResult } = {};
  const s = config.syslog;
  if (s.enabled) {
    const conn = transports.syslog({ host: s.host, port: s.port, tls: s.tls, caPem: s.caPem });
    out.syslog = await run(() => conn.send([syslogFrame(doc, 'audit', syslogSeverity('success'), {
      facility: s.facility, appName: s.appName, hostname: ctx.host, procId: String(process.pid),
    })]));
    conn.close();
  }
  if (config.webhook.enabled) {
    if (config.secretUnreadable) out.webhook = { ok: false, error: 'secret_unreadable' };
    else out.webhook = await run(() => transports.webhook(config.webhook)([doc]));
  }
  return out;
}
