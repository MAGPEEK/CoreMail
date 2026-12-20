import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'index.css'), 'utf8');

test('webmail base font is 100% (16 px, follows the browser setting)', () => {
  assert.match(css, /html \{ font-size: 100%; \}/);
});
