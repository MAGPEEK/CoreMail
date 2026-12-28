/**
 * useInactivityLogout — BCP (Admin Panel)
 *
 * Reads inactivityTimeoutMinutes from the public config endpoint and logs
 * the admin out automatically after X minutes without mouse/keyboard input.
 *
 * - 0 = disabled (no auto-logout)
 * - Warns 60 seconds before logout via toast
 * - Input in any tab counts for all of them (lib/inactivity.ts)
 * - Events that reset the timer: mousemove, mousedown, keydown, touchstart, scroll, visibilitychange
 */

import { useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { logoutSession } from '../api/client.js';
import { translate } from '../i18n/useT.js';
import { ACTIVITY_WRITE_MS, LAST_ACTIVITY_KEY, idleRemainingMs } from '../lib/inactivity.js';

const WARN_BEFORE_MS = 60_000; // 1 minute advance warning
/** Timers may fire a little early or late; less than this is "now". */
const SLACK_MS = 500;

/** Storage may be blocked in the browser: then every tab counts alone. */
function readShared(): string | null {
  try { return localStorage.getItem(LAST_ACTIVITY_KEY); } catch { return null; }
}
function writeShared(now: number): void {
  try { localStorage.setItem(LAST_ACTIVITY_KEY, String(now)); } catch { /* see readShared */ }
}

export function useInactivityLogout() {
  const timeoutRef     = useRef<ReturnType<typeof setTimeout> | null>(null);
  const warnTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const warnToastId    = useRef<string | null>(null);
  const limitMsRef     = useRef<number>(0); // 0 = disabled
  const lastInputRef   = useRef<number>(Date.now()); // opening the page counts as input
  const lastWriteRef   = useRef<number>(0);

  useEffect(() => {
    // Load public config (no auth required)
    void fetch('/api/v1/admin/settings/public')
      .then((r) => r.ok ? r.json() as Promise<{ inactivityTimeoutMinutes?: number }> : null)
      .then((cfg) => {
        const minutes = cfg?.inactivityTimeoutMinutes ?? 0;
        limitMsRef.current = minutes > 0 ? minutes * 60_000 : 0;
        if (limitMsRef.current > 0) scheduleLogout();
      })
      .catch(() => { /* Ignore errors — no auto-logout */ });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const reset = () => {
      const now = Date.now();
      lastInputRef.current = now;
      if (now - lastWriteRef.current >= ACTIVITY_WRITE_MS) {
        lastWriteRef.current = now;
        writeShared(now);
      }
      if (limitMsRef.current === 0) return;
      dismissWarning();
      scheduleLogout();
    };
    reset();

    const events = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll'] as const;
    events.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    document.addEventListener('visibilitychange', reset);

    return () => {
      events.forEach((e) => window.removeEventListener(e, reset));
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

  const remaining = () => idleRemainingMs(lastInputRef.current, readShared(), limitMsRef.current, Date.now());

  function scheduleLogout(left = limitMsRef.current) {
    clearTimeouts();
    const limit = limitMsRef.current;
    if (limit === 0) return;

    // Advance warning (if timeout > 2× WARN_BEFORE_MS)
    if (limit > WARN_BEFORE_MS * 2) {
      warnTimeoutRef.current = setTimeout(() => {
        // another tab was used meanwhile
        const now = remaining();
        if (now > WARN_BEFORE_MS + SLACK_MS) { scheduleLogout(now); return; }
        // the text says "one minute" = WARN_BEFORE_MS
        warnToastId.current = toast(
          translate('inactivity_warning'),
          { duration: WARN_BEFORE_MS, style: { maxWidth: 400 } },
        );
      }, Math.max(0, left - WARN_BEFORE_MS));
    }

    // Actual logout
    timeoutRef.current = setTimeout(() => {
      dismissWarning();
      const now = remaining();
      if (now > SLACK_MS) { scheduleLogout(now); return; }
      toast(translate('inactivity_logged_out'), { duration: 5000 });
      // Revoke the refresh token server-side, then clear local tokens (BCP lives under /bcp)
      void logoutSession().finally(() => {
        setTimeout(() => { window.location.href = '/bcp/login'; }, 800);
      });
    }, left);
  }
}
