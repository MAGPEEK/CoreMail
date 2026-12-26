import type { Config } from 'tailwindcss';
import { themeColors } from './src/theme/tailwind-colors';

export default {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      // Semantic, WCAG-checked tokens (src/theme/tokens.css).
      colors: themeColors,
      // Small text stays readable at the 14 px root: 12 / 13 px instead of 10.5 / 12.25 px.
      fontSize: { xs: ['0.857rem', { lineHeight: '1.143rem' }], sm: ['0.929rem', { lineHeight: '1.286rem' }] },
    },
  },
  plugins: [],
} satisfies Config;
