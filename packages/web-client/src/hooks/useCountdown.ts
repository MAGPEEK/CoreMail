import { useCallback, useEffect, useState } from 'react';
import { secondsLeft } from '../lib/loginThrottle.js';

/**
 * 10.8: a seconds countdown (login wait time). `start(s)` begins it,
 * `remaining` ticks down to 0, `started` is the value it was started with.
 */
export function useCountdown(): { remaining: number; started: number; start: (seconds: number) => void } {
  const [endAt, setEndAt] = useState(0);
  const [started, setStarted] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (endAt <= Date.now()) return;
    const id = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= endAt) clearInterval(id);
    }, 250);
    return () => clearInterval(id);
  }, [endAt]);

  const start = useCallback((seconds: number) => {
    const n = Date.now();
    setNow(n);
    setStarted(seconds);
    setEndAt(n + seconds * 1000);
  }, []);

  return { remaining: secondsLeft(endAt, now), started, start };
}
