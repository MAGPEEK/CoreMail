import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inlineDataImages } from './inline-images.js';

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');

test('data URI images become cid parts, other images and text stay', () => {
  const html = `<p>Hallo</p><p><img class="x" src="data:image/png;base64,${png}"></p><img src='data:image/jpg;base64,${png}'><img src="https://example.test/a.png">`;
  const { html: out, parts } = inlineDataImages(html);
  assert.equal(parts.length, 2);
  assert.equal(parts[0]!.contentType, 'image/png');
  assert.equal(parts[1]!.contentType, 'image/jpeg');
  assert.equal(parts[1]!.filename, 'image2.jpg');
  assert.deepEqual(parts[0]!.content, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.ok(out.includes(`src="cid:${parts[0]!.cid}"`));
  assert.ok(out.includes(`src='cid:${parts[1]!.cid}'`));
  assert.ok(!out.includes('data:image'));
  assert.ok(out.includes('https://example.test/a.png') && out.includes('<p>Hallo</p>'));
});

test('a body without data images is returned unchanged', () => {
  const html = '<p>no images</p>';
  assert.deepEqual(inlineDataImages(html), { html, parts: [] });
});
