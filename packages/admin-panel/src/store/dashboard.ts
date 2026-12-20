import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { DEFAULT_ORDER as FLOW_ORDER, migrateLegacyOrder } from '../lib/dashboardOrder.js';

// ── Widget catalog ──────────────────────────────────────────────────────────
// Each value must be unique — it is stored as a key in localStorage.
// Simply add new widgets here; default-on via `DEFAULT_VISIBILITY`.
export type WidgetId =
  | 'kpi-users'
  | 'kpi-domains'
  | 'kpi-messages'
  | 'kpi-storage'
  | 'queue-status'
  | 'mails-chart'
  | 'storage-ranking'
  | 'domains-chart'
  | 'recent-errors'
  | 'recent-audit'
  | 'system-strip'
  | 'server-info'
  | 'server-resources'
  | 'recent-logins'
  | 'security-stats'
  | 'attack-events';

export const WIDGET_CATALOG: { id: WidgetId; label: string; group: 'kpi' | 'charts' | 'lists' | 'server' }[] = [
  { id: 'kpi-users',        label: 'Benutzer',                     group: 'kpi' },
  { id: 'kpi-domains',      label: 'Domains',                      group: 'kpi' },
  { id: 'kpi-messages',     label: 'E-Mails',                      group: 'kpi' },
  { id: 'kpi-storage',      label: 'Speicher',                     group: 'kpi' },
  { id: 'queue-status',     label: 'SMTP-Queue-Status',            group: 'charts' },
  { id: 'mails-chart',      label: 'E-Mail-Aktivität (7 Tage)',    group: 'charts' },
  { id: 'storage-ranking',  label: 'Speicher-Ranking (Top 10)',    group: 'lists' },
  { id: 'domains-chart',    label: 'Domains & Benutzerverteilung', group: 'charts' },
  { id: 'recent-errors',    label: 'Letzte Fehler & Warnungen',    group: 'lists' },
  { id: 'recent-audit',     label: 'Letzte Admin-Aktionen',        group: 'lists' },
  { id: 'system-strip',     label: 'System-Info-Leiste',           group: 'kpi' },
  { id: 'server-info',      label: 'Server-Info (Uptime, Version)', group: 'server' },
  { id: 'server-resources', label: 'Server-Ressourcen (RAM, CPU)', group: 'server' },
  { id: 'recent-logins',    label: 'Letzte Anmeldungen',           group: 'lists' },
  { id: 'security-stats',   label: 'Sicherheits-Statistik (24h)',  group: 'server' },
  { id: 'attack-events',    label: 'Angriffs-Erkennung (Live)',    group: 'lists'  },
];

const DEFAULT_VISIBILITY: Record<WidgetId, boolean> = {
  'kpi-users':        true,
  'kpi-domains':      true,
  'kpi-messages':     true,
  'kpi-storage':      true,
  'queue-status':     true,
  'mails-chart':      true,
  'storage-ranking':  true,
  'domains-chart':    true,
  'recent-errors':    true,
  'recent-audit':     true,
  'system-strip':     true,
  'server-info':      true,
  'server-resources': true,
  'recent-logins':    true,
  'security-stats':   true,
  'attack-events':    true,
};

const DEFAULT_ORDER: WidgetId[] = [...FLOW_ORDER];

interface DashboardStore {
  visible:       Record<WidgetId, boolean>;
  order:         WidgetId[]; // flat order — dashboard sorts per group by this index
  toggle:        (id: WidgetId) => void;
  setAll:        (value: boolean) => void;
  resetDefaults: () => void;
  moveWidget:    (from: number, to: number) => void;
  setOrder:      (order: WidgetId[]) => void;
}

export const useDashboardStore = create<DashboardStore>()(
  persist(
    (set, get) => ({
      visible: { ...DEFAULT_VISIBILITY },
      order:   [...DEFAULT_ORDER],
      toggle: (id) => set({ visible: { ...get().visible, [id]: !get().visible[id] } }),
      setAll: (value) => set({
        visible: Object.fromEntries(WIDGET_CATALOG.map((w) => [w.id, value])) as Record<WidgetId, boolean>,
      }),
      resetDefaults: () => set({ visible: { ...DEFAULT_VISIBILITY }, order: [...DEFAULT_ORDER] }),
      setOrder: (order) => set({ order }),
      // Semantics: `to` is the "insert before this index" position.
      // Value `to === length` = append to the end.
      // Important: if `from < to`, `splice(from,1)` shifts all subsequent
      // indices down by 1, hence the correction via `to - 1`.
      moveWidget: (from, to) => {
        const current = get().order;
        if (!Number.isInteger(from) || !Number.isInteger(to)) return;
        if (from < 0 || from >= current.length) return;
        if (to < 0 || to > current.length) return;
        if (from === to || from + 1 === to) return; // no no-op move
        const next = [...current];
        const [moved] = next.splice(from, 1);
        const insertAt = from < to ? to - 1 : to;
        next.splice(insertAt, 0, moved!);
        set({ order: next });
      },
    }),
    {
      name: 'coremail-dashboard-v1',
      // v2 (10.12.1): one flowing grid instead of fixed rows; keep the layout a saved order showed
      version: 2,
      migrate: (persisted, version) => {
        const p = (persisted ?? {}) as Partial<DashboardStore>;
        return (version < 2 && Array.isArray(p.order) ? { ...p, order: migrateLegacyOrder(p.order) } : p) as DashboardStore;
      },
      // Set missing keys (e.g. after an update with new widgets) to default
      merge: (persisted, current) => {
        const p = persisted as Partial<DashboardStore> | undefined;
        // Order migration: keep all known IDs, persisted order first,
        // then append new widgets from DEFAULT_ORDER at the end.
        const validIds = new Set<WidgetId>(DEFAULT_ORDER);
        const persistedOrder = (p?.order ?? []).filter((id): id is WidgetId => validIds.has(id as WidgetId));
        const missingFromPersisted = DEFAULT_ORDER.filter((id) => !persistedOrder.includes(id));
        const mergedOrder: WidgetId[] = [...persistedOrder, ...missingFromPersisted];
        return {
          ...current,
          ...(p ?? {}),
          visible: { ...DEFAULT_VISIBILITY, ...(p?.visible ?? {}) },
          order:   mergedOrder,
        };
      },
    },
  ),
);
