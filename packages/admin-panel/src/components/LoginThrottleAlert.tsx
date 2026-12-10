import { useT } from '../i18n/useT.js';
import { throttleTextKey } from '../lib/loginThrottle.js';

interface Props {
  /** Seconds left (visible countdown). */
  remaining: number;
  /** Seconds the wait started with — what screen readers hear, once. */
  started: number;
  /** Centre the text (MFA step). */
  center?: boolean;
}

/**
 * 10.8: the login wait time in the error region (same alert style). The
 * visible text counts down; the ticking part is aria-hidden so screen readers
 * announce the message once instead of every second.
 */
export function LoginThrottleAlert({ remaining, started, center = false }: Props) {
  const t = useT();
  const text = (s: number) => t(throttleTextKey(s)).replace('{seconds}', String(s));
  return (
    <div role="alert" className={`bg-danger-bg border border-danger-line rounded px-3 py-2 text-sm text-danger-fg${center ? ' text-center' : ''}`}>
      <span aria-hidden="true">{text(remaining)}</span>
      <span className="sr-only">{text(started)}</span>
    </div>
  );
}
