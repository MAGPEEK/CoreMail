/**
 * 9.4 Web Push + service worker of the webmail (pure parts: lib/webPush.ts).
 *
 *   registerServiceWorker()       once at start-up (main.tsx): /sw.js, no caching
 *   dropPushOnLogout()            once at start-up: a logout ends this browser's subscription
 *   useServiceWorkerNavigation()  a notification click routes an open window
 *   useWebPush()                  opt-in state for Settings → Benachrichtigungen
 */
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, apiFetch } from '../api/client.js';
import { useAuthStore } from '../store/auth.js';
import {
  endsSession, openMessageTarget, pushAvailability, subscribeBody, urlBase64ToUint8Array, type PushAvailability,
} from '../lib/webPush.js';

const SW_URL = '/sw.js';

function hasServiceWorker(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
}

/** Registers the service worker (installable app, Web Push). Failures are not fatal. */
export function registerServiceWorker(): void {
  if (!hasServiceWorker() || !window.isSecureContext) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(SW_URL).catch(() => undefined);
  }, { once: true });
}

/**
 * 9.4: when the session of this browser ends (any tab, expiry, revocation) the
 * push subscription of the browser is cancelled — notifications (with sender
 * and subject when previews are on) must not keep arriving on a signed-out,
 * possibly shared device. The push service then answers the gateway with 410
 * and the gateway deletes the row (lib/push.ts). Turning push on again after
 * the next login is the user's choice.
 */
export function dropPushOnLogout(): void {
  if (!hasServiceWorker()) return;
  useAuthStore.subscribe((s, prev) => {
    if (!endsSession(prev.accessToken, s.accessToken)) return;
    void navigator.serviceWorker.getRegistration(SW_URL)
      .then((reg) => reg?.pushManager.getSubscription())
      .then((sub) => sub?.unsubscribe())
      .catch(() => undefined); // no registration / push service unreachable: the row expires on its 410
  });
}

/** A click on a new-mail notification opens the message in this window. */
export function useServiceWorkerNavigation(): void {
  const navigate = useNavigate();
  useEffect(() => {
    if (!hasServiceWorker()) return;
    const onMessage = (ev: MessageEvent) => {
      const target = openMessageTarget(ev.data);
      if (target) navigate(target);
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [navigate]);
}

function currentAvailability(): PushAvailability {
  const notification = typeof Notification !== 'undefined';
  return pushAvailability({
    serviceWorker: hasServiceWorker(),
    pushManager: typeof window !== 'undefined' && 'PushManager' in window,
    notification,
    secureContext: typeof window !== 'undefined' && window.isSecureContext,
    permission: notification ? Notification.permission : 'default',
  });
}

async function browserSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration(SW_URL) ?? await navigator.serviceWorker.register(SW_URL);
  return reg.pushManager.getSubscription();
}

async function vapidKey(): Promise<string> {
  const res = await apiFetch('/api/v1/push/vapid-public-key');
  if (res.status === 503) throw new Error('Der Server ist nicht für Push-Benachrichtigungen eingerichtet.');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { publicKey } = await res.json() as { publicKey?: unknown };
  if (typeof publicKey !== 'string' || !publicKey) throw new Error('Der Server ist nicht für Push-Benachrichtigungen eingerichtet.');
  return publicKey;
}

async function register(sub: PushSubscription, showPreview: boolean, keep: string[] = []): Promise<void> {
  const body = subscribeBody(sub.toJSON(), showPreview, keep);
  if (!body) throw new Error('Das Abonnement des Browsers ist unvollständig.');
  await api.post('/push/subscribe', body);
}

/**
 * 10.19.0: subscriptions made before server reminders listen to `mail.new` only;
 * re-register them once per page load so they also get `calendar.reminder`
 * (same device opt-in, preview choice kept). Best effort, silent.
 */
let topicsChecked = false;
export async function upgradePushTopics(): Promise<void> {
  if (topicsChecked || !hasServiceWorker() || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  topicsChecked = true;
  const reg = await navigator.serviceWorker.getRegistration(SW_URL);
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  const rows = await api.get<Array<{ endpoint: string; topics?: string[]; showPreview?: boolean }>>('/push/subscriptions');
  const row = rows.find((r) => r.endpoint === sub.endpoint);
  if (row && !row.topics?.includes('calendar.reminder')) await register(sub, !!row.showPreview, row.topics);
}

export interface WebPushState {
  availability: PushAvailability;
  /** null while the browser state is being read. */
  enabled: boolean | null;
  showPreview: boolean;
  busy: boolean;
  enable(): Promise<void>;
  disable(): Promise<void>;
  setShowPreview(value: boolean): Promise<void>;
}

/** Push opt-in of THIS browser (the subscription belongs to the device). */
export function useWebPush(): WebPushState {
  const [availability, setAvailability] = useState<PushAvailability>(currentAvailability);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [showPreview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (availability === 'unsupported' || availability === 'insecure') { setEnabled(false); return; }
    let alive = true;
    void (async () => {
      const sub = await browserSubscription().catch(() => null);
      if (!alive) return;
      setEnabled(!!sub);
      if (!sub) return;
      const rows = await api.get<Array<{ endpoint: string; showPreview?: boolean }>>('/push/subscriptions').catch(() => []);
      if (alive) setPreview(!!rows.find((r) => r.endpoint === sub.endpoint)?.showPreview);
    })();
    return () => { alive = false; };
  }, [availability]);

  const run = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } finally { setBusy(false); setAvailability(currentAvailability()); }
  }, []);

  const enable = useCallback(() => run(async () => {
    if (await Notification.requestPermission() !== 'granted') return;
    const reg = await navigator.serviceWorker.register(SW_URL);
    await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription()
      ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(await vapidKey()) });
    await register(sub, showPreview);
    setEnabled(true);
  }), [run, showPreview]);

  const disable = useCallback(() => run(async () => {
    const sub = await browserSubscription();
    if (sub) {
      await api.post('/push/unsubscribe', { endpoint: sub.endpoint });
      await sub.unsubscribe();
    }
    setEnabled(false);
  }), [run]);

  const setShowPreview = useCallback((value: boolean) => run(async () => {
    const sub = await browserSubscription();
    if (sub) await register(sub, value);
    setPreview(value);
  }), [run]);

  return { availability, enabled, showPreview, busy, enable, disable, setShowPreview };
}
