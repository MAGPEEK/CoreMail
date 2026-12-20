import { useEffect, useState, type InputHTMLAttributes } from 'react';
import { clampToRange, parseNumberText, syncNumberText } from '../lib/numberText.js';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> & {
  value: number;
  onValueChange: (n: number) => void;
};

/** Number field that may be empty while typing; onValueChange only fires for a valid number. */
export function NumberInput({ value, onValueChange, onFocus, onBlur, ...rest }: Props) {
  const { min, max } = rest;
  const [text, setText] = useState(String(value));
  useEffect(() => { setText((t) => syncNumberText(t, value)); }, [value]);
  return (
    <input
      {...rest}
      type="number"
      value={text}
      onFocus={(e) => { e.currentTarget.select(); onFocus?.(e); }}
      onChange={(e) => {
        setText(e.target.value);
        const n = parseNumberText(e.target.value);
        if (n !== null) onValueChange(n);
      }}
      onBlur={(e) => {
        // min/max are enforced here, not per keystroke, so "15" stays typeable with min 10.
        const n = parseNumberText(text);
        const c = n === null ? value : clampToRange(n, min === undefined ? undefined : Number(min), max === undefined ? undefined : Number(max));
        setText(String(c));
        if (c !== value) onValueChange(c);
        onBlur?.(e);
      }}
    />
  );
}
