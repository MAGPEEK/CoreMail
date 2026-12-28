import type { ReactNode } from 'react';
import { AlertCircle, CheckCircle2, MinusCircle } from 'lucide-react';

const TONES = { muted: [MinusCircle, 'text-fg-muted'], warning: [AlertCircle, 'text-warning-fg'], danger: [AlertCircle, 'text-danger-fg'] } as const;

/** A state as icon and text; `tone` is the look while it is not on. */
export function StateLine({ on, tone = 'muted', children }: { on: boolean; tone?: keyof typeof TONES; children: ReactNode }) {
  const [Icon, color] = on ? [CheckCircle2, 'text-success-fg'] as const : TONES[tone];
  return <p className={`flex items-start gap-1.5 ${color}`}><Icon size={14} className="mt-[3px] shrink-0" aria-hidden="true" /><span className="min-w-0">{children}</span></p>;
}
