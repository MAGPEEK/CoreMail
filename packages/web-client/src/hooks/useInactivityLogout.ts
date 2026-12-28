/**
 * useInactivityLogout — MWA (Web Client)
 *
 * Reads inactivityTimeoutMinutes from the public config endpoint and logs
 * the user out automatically after X minutes without mouse/keyboard input.
 *
 * - 0 = disabled (no auto-logout)
 * - Warns 60 seconds before logout via toast
 * - Input in any tab counts for all of them (lib/inactivity.ts)
 * - Events that reset the timer: mousemove, mousedown, keydown, touchstart, scroll
 */

import { useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { api, logoutSession } from '../api/client.js';
import { logoutWithDraftFlush } from '../lib/compose-flush.js';
import { translate } from '../i18n/useT.js';
import { ACTIVITY_WRITE_MS, LAST_ACTIVITY_KEY, LIMIT_KEY, idleRemainingMs } from '../lib/inactivity.js';

const WARN_BEFORE_MS = 60_000; // 1 minute advance warning
/** Timers may fire a little early or late; less than this is "now". */
const SLACK_MS = 500;

/** Storage may be blocked in the browser: then every tab counts alone. */
function readShared(): string | null {
  try { return localStorage.getItem(LAST_ACTIVITY_KEY); } catch { return null; }
}
/** The limit the tabs use, for the windows without their timer; 0 = none. */
function readLimit(): number {
  try { return Number(localStorage.getItem(LIMIT_KEY)) || 0; } catch { return 0; }
}
function writeShared(now: number): void {
  try { localStorage.setItem(LAST_ACTIVITY_KEY, String(now)); } catch { /* see readShared */ }
}

/** Minutes of the global setting; null = not known right now. */
async function globalMinutes(): Promise<number | null> {
  const r = await fetch('/api/v1/admin/settings/public').catch(() => null);
  return r?.ok ? ((await r.json()) as { inactivityTimeoutMinutes?: number }).inactivityTimeoutMinutes ?? 0 : null;
}

/**
 * The personal setting; while it was never read, the global one for the time being (`personal: false`).
 * null = not known right now (keep the limit in use).
 */
async function loadMinutes(known: boolean): Promise<{ minutes: number; personal: boolean } | null> {
  try {
    // through the API client: the access token of an idle tab may have expired
    const p = await api.get<{ inactivityTimeoutMinutes: number | null; inactivityTimeoutMinutesGlobal: number }>('/user/preferences');
    return { minutes: p.inactivityTimeoutMinutes ?? p.inactivityTimeoutMinutesGlobal, personal: true };
  } catch {
    const minutes = known ? null : await globalMinutes();
    return minutes === null ? null : { minutes, personal: false };
  }
}

/** The setting must not keep an idle session open because the server does not answer. */
const LIMIT_TIMEOUT_MS = 5_000;
/** Next try while the limit has never been read. */
const RETRY_MS = 60_000;

const EVENTS = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll'] as const;

/** For windows without the app frame (a draft or a mail of its own): input there counts for the tabs, too. */
export function useActivityShare() {
  useEffect(() => {
    let last = Date.now(); // opening the window counts as input
    writeShared(last);
    const mark = () => {
      const now = Date.now();
      if (Math.abs(now - last) < ACTIVITY_WRITE_MS) return;
      // the time ran out during standby: this input comes too late, the tab signs out
      const limit = readLimit();
      if (limit > 0 && idleRemainingMs(last, readShared(), limit, now) <= 0) return;
      last = now;
      writeShared(now);
    };
    EVENTS.forEach((e) => window.addEventListener(e, mark, { passive: true }));
    return () => EVENTS.forEach((e) => window.removeEventListener(e, mark));
  }, []);
}

export function useInactivityLogout() {
  const timeoutRef    = useRef<ReturnType<typeof setTimeout> | null>(null);
  const warnTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const warnToastId    = useRef<string | null>(null);
  const limitMsRef     = useRef<number>(0); // 0 = disabled
  const lastInputRef   = useRef<number>(Date.now()); // opening the page counts as input
  const lastWriteRef   = useRef<number>(0);
  const knownRef       = useRef(false); // the personal limit was read once
  const checkingRef    = useRef(false); // deciding, or already signing out
  const aliveRef       = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const load = () => void refreshLimit().then(() => {
      if (!aliveRef.current) return;
      if (limitMsRef.current > 0) scheduleLogout(remaining());
      if (!knownRef.current) retry = setTimeout(load, RETRY_MS);
    });
    load();
    return () => { aliveRef.current = false; clearTimeout(retry); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const reset = () => {
      if (checkingRef.current) return;
      // the time ran out while the timers slept (standby): this input comes too late
      if (limitMsRef.current > 0 && remaining() <= 0) { check(); return; }
      const now = Date.now();
      lastInputRef.current = now;
      if (Math.abs(now - lastWriteRef.current) >= ACTIVITY_WRITE_MS) {
        lastWriteRef.current = now;
        writeShared(now);
      }
      if (limitMsRef.current === 0) return;
      dismissWarning();
      scheduleLogout();
    };
    reset();

    EVENTS.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    document.addEventListener('visibilitychange', reset);

    return () => {
      EVENTS.forEach((e) => window.removeEventListener(e, reset));
      document.removeEventListener('visibilitychange', reset);
      clearTimeouts();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function clearTimeouts() {
    if (timeoutRef.current)     clearTimeout(timeoutRef.current);
    if (warnTimeoutRef.current) clearTimeout(warnTimeoutRef.current);
  }

  function dismissWarning() {
    if (warnToastId.current) toast.dismiss(warnToastId.current);
    warnToastId.current = null;
  }

  function remaining(): number {
    const now = Date.now();
    // the clock was set back: count from now on, else nobody is signed out until it has caught up
    lastInputRef.current = Math.min(lastInputRef.current, now);
    if (Number(readShared()) > now) writeShared(now);
    return idleRemainingMs(lastInputRef.current, readShared(), limitMsRef.current, now);
  }

  /** Reads the limit again: it may have changed since this tab was opened. */
  async function refreshLimit(): Promise<void> {
    const loading = loadMinutes(knownRef.current).catch(() => null);
    // the first answer is waited for: without it nobody would be signed out
    const read = !knownRef.current && limitMsRef.current === 0 ? await loading : await Promise.race([
      loading,
      new Promise<null>((resolve) => { setTimeout(() => resolve(null), LIMIT_TIMEOUT_MS); }),
    ]);
    // a slower read that only found the global limit does not replace the personal one
    if (!read || (knownRef.current && !read.personal)) return;
    const { minutes, personal } = read;
    knownRef.current ||= personal;
    limitMsRef.current = minutes > 0 ? minutes * 60_000 : 0;
    try { localStorage.setItem(LIMIT_KEY, String(limitMsRef.current)); } catch { /* see readShared */ }
  }

  /** The time is up as far as this tab knows: sign out, unless the limit or another tab says otherwise. */
  function check() {
    if (checkingRef.current) return;
    checkingRef.current = true;
    void refreshLimit().then(() => {
      if (!aliveRef.current) return;
      dismissWarning();
      const left = remaining();
      if (limitMsRef.current > 0 && left <= SLACK_MS) { signOut(); return; }
      checkingRef.current = false;
      scheduleLogout(left);
    });
  }

  function scheduleLogout(left = limitMsRef.current) {
    clearTimeouts();
    const limit = limitMsRef.current;
    if (limit === 0) return;

    // Advance warning (only if timeout is long enough)
    if (limit > WARN_BEFORE_MS * 2) {
      warnTimeoutRef.current = setTimeout(() => {
        void refreshLimit().then(() => {
          if (!aliveRef.current || checkingRef.current) return;
          // another tab was used or the limit was changed meanwhile
          const now = remaining();
          if (limitMsRef.current === 0 || now > WARN_BEFORE_MS + SLACK_MS) { scheduleLogout(now); return; }
          // the text says "one minute" = WARN_BEFORE_MS
          dismissWarning();
          warnToastId.current = toast(
            translate('inactivity_warning'),
            { duration: WARN_BEFORE_MS, style: { maxWidth: 400 } },
          );
        });
      }, Math.max(0, left - WARN_BEFORE_MS));
    }

    // Actual logout
    timeoutRef.current = setTimeout(check, Math.max(0, left));
  }

  function signOut() {
    clearTimeouts();
    toast(translate('inactivity_logged_out'), { duration: 5000 });
    // Revoke the refresh token server-side, then clear local state
    // 8.1: open compose drafts are saved first (max 3 s); the page reload below
    // drops all cached data
    void logoutWithDraftFlush({ logout: logoutSession, clearCache: () => undefined }).finally(() => {
      setTimeout(() => { window.location.href = '/login'; }, 800);
    });
  }
}
