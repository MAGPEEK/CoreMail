/**
 * 12.8: the S/MIME side of one compose tab: the chosen protection, the preset
 * shown while nothing is chosen, and the recipient marks. The rules are in
 * lib/smime.ts.
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import {
  MAX_STATE_ADDRESSES, modeToSend, needsRecipientStates, presetMode, recipientMark, stateAddresses,
  type RecipientMark, type RecipientStates, type SmimeMode, type SmimeSettings,
} from '../../lib/smime.js';

const STATE_DEBOUNCE_MS = 400;

export function useComposeSmime(o: {
  initial: SmimeMode | undefined; originalEncrypted: boolean; from: string | undefined; entries: readonly string[]; bcc: readonly string[];
}) {
  const [chosen, setChosen] = useState(o.initial);
  // payload and send read it before the next render
  const chosenRef = useRef(o.initial);
  const choose = (mode: SmimeMode | undefined) => { chosenRef.current = mode; setChosen(mode); };

  const key = stateAddresses(o.entries).join(',');
  const [debounced, setDebounced] = useState(key);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(key), STATE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [key]);
  const addresses = debounced ? debounced.split(',') : [];

  const { data: settings } = useQuery({ queryKey: ['smime-settings'], queryFn: () => api.get<SmimeSettings>('/smime/settings'), staleTime: 60_000 });
  const needed = needsRecipientStates(chosen, o.originalEncrypted, settings);
  const { data: states } = useQuery({
    queryKey: ['smime-recipients', o.from, debounced],
    queryFn: () => api.post<RecipientStates>('/smime/recipients', { addresses, ...(o.from ? { from: o.from } : {}) }),
    enabled: needed && addresses.length > 0,
    staleTime: 60_000,
    retry: false,
  });
  // answers for another recipient list are never used
  const current = debounced === key && needed ? states : undefined;
  const shown = chosen ?? presetMode({
    replyToEncrypted: o.originalEncrypted, settings, addresses, states: current,
    noAutoEncrypt: o.bcc.length > 0 || o.entries.length > MAX_STATE_ADDRESSES,
  });

  const marks: Record<string, RecipientMark> = {};
  if (shown === 'encrypt') {
    for (const r of current?.recipients ?? []) {
      const mark = recipientMark(r.state);
      if (mark) marks[r.address.toLowerCase()] = mark;
    }
  }

  return {
    chosen, shown, marks, choose,
    /** Stored in the draft: the choice, or encryption required by the answered mail. */
    forDraft: (): SmimeMode | undefined => chosenRef.current ?? (o.originalEncrypted ? 'encrypt' : undefined),
    /** Sent with the send request. */
    forSend: (): SmimeMode | undefined => modeToSend(chosenRef.current, shown),
  };
}
