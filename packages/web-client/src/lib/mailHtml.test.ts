import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// mailHtml.ts reads window/Element at import time → provide a DOM first
type Render = typeof import('./mailHtml.ts').renderMailHtml;
let render: Render;
before(async () => {
  const { window } = new JSDOM('');
  Object.assign(globalThis, { window, Element: window.Element, document: window.document, Node: window.Node });
  render = (await import('./mailHtml.ts')).renderMailHtml;
});

const html = (input: string, opts?: Parameters<Render>[1]) => render(input, opts).html;

test('quote of a decrypted mail carries no remote reference', async () => {
  const { quoteWithoutRemote } = await import('./mailHtml.ts');
  const out = quoteWithoutRemote('<p style="background:url(https://t.test/b.png)">hi<img src="https://t.test/a.png"><video poster="https://t.test/p.png"></video></p>');
  assert.doesNotMatch(out, /t\.test/);
  assert.match(out, /hi/);
});

test('script tags and their content are removed', () => {
  const out = html('<p>hi</p><script>alert(1)</script><SCRIPT src="//evil.test/x.js"></SCRIPT>');
  assert.doesNotMatch(out, /script|alert|evil/i);
  assert.match(out, /<p>hi<\/p>/);
});

test('event handler attributes are removed (known and unlisted ones)', () => {
  const out = html('<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" onerror="alert(1)" onload="x()"><div onpointerdown="x()" onanimationstart="y()" onclick="z()">t</div><body onload="q()">');
  assert.doesNotMatch(out, /\bon[a-z]+\s*=/i);
});

test('javascript: / vbscript: / data:text/html links lose their href', () => {
  for (const href of ['javascript:alert(1)', ' JaVa\tScRiPt:alert(1)', '&#106;avascript:alert(1)', 'vbscript:msgbox(1)', 'data:text/html,<script>alert(1)</script>']) {
    const out = html(`<a href="${href}">x</a>`);
    assert.doesNotMatch(out, /javascript|vbscript|data:text/i, href);
  }
});

test('safe links stay and open in a new tab without opener/referrer', () => {
  const out = html('<a href="https://example.test/a">x</a><a href="mailto:a@example.test">m</a>');
  assert.match(out, /href="https:\/\/example\.test\/a"/);
  assert.match(out, /href="mailto:a@example\.test"/);
  assert.match(out, /target="_blank"/);
  assert.match(out, /rel="noopener noreferrer"/);
});

test('srcset tracker is blocked and counted', () => {
  const r = render('<img srcset="https://track.test/p.gif 1x, https://track.test/q.gif 2x">');
  assert.doesNotMatch(r.html, /track\.test\/[pq]\.gif"/);
  assert.ok(r.blockedCount >= 1);
});

test('external <img src> tracking pixel is replaced by the placeholder', () => {
  const r = render('<img src="https://track.test/pixel.gif" width="1" height="1">');
  assert.doesNotMatch(r.html, /(?<![-\w])src="https:\/\/track\.test/);
  assert.match(r.html, /data-coremail-blocked="1"/);
  assert.equal(r.blockedCount, 1);
  assert.deepEqual(r.externalUrls, ['https://track.test/pixel.gif']);
});

test('background / poster attributes and CSS url() are blocked', () => {
  const out = html('<table background="https://track.test/bg.gif"><tr><td style="background:url(https://track.test/css.gif)">x</td></tr></table><video poster="https://track.test/poster.jpg"></video><div style="background-image:url(&quot;https://track.test/q.gif&quot;)">y</div>');
  assert.doesNotMatch(out, /(?<![-\w])(src|background|poster)="https|url\(\s*["']?https/i);
});

test('allowExternalImages leaves external images in place (but scripts stay out)', () => {
  const out = html('<img src="https://img.test/a.png" onerror="x()"><script>1</script>', { allowExternalImages: true });
  assert.match(out, /src="https:\/\/img\.test\/a\.png"/);
  assert.doesNotMatch(out, /onerror|script/i);
});

test('iframe / object / embed / form / meta refresh / base are dropped', () => {
  const out = html('<iframe src="https://evil.test"></iframe><object data="x"></object><embed src="x"><form action="https://evil.test"><input name="p"><button>go</button></form><meta http-equiv="refresh" content="0;url=https://evil.test"><base href="https://evil.test/">');
  assert.doesNotMatch(out, /<(iframe|object|embed|form|meta|base)\b/i);
});

test('SVG: script, onload and external <image>/<use> references do not survive', () => {
  const out = html('<svg onload="alert(1)"><script>alert(2)</script><image href="https://track.test/i.png"/><use xlink:href="https://evil.test/x.svg#a"/><a xlink:href="javascript:alert(3)"><text>t</text></a></svg>');
  assert.doesNotMatch(out, /alert|onload|<script|(?<![-\w])href="https:\/\/(track|evil)|javascript:/i);
});

test('data: images stay inline; data:text/html in a frame or link is dropped', () => {
  assert.match(html('<img src="data:image/png;base64,iVBORw0KGgo=">'), /src="data:image\/png/);
  assert.doesNotMatch(html('<iframe src="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="></iframe>'), /iframe|data:text/i);
});

test('12.7.1: the formatted text of an event is untrusted like a mail: no script, no remote content, no overlay; its look stays', () => {
  const out = html('<div style="position:fixed;inset:0;z-index:99"><script>x()</script><style>*{display:none}</style><iframe src="https://t.example.test"></iframe>'
    + '<img src="https://t.example.test/p.gif" onerror="x()"><img src="cid:logo"><a href="javascript:x()" onclick="x()">a</a><form action="https://t.example.test"><input></form></div>'
    + '<div style="font-size:20px; font-weight:700; color:#616161; max-width:1024px">Besprechung</div><a href="https://m.example.test/j" style="color:#5B5FC7">Teilnehmen</a>');
  assert.doesNotMatch(out, /<script|<style|<iframe|<form|onerror|onclick|javascript:|position:\s*fixed/i);
  assert.doesNotMatch(out, /\ssrc="(?:https?|cid):/i);
  assert.match(out, /font-size:\s*20px/);
  assert.match(out, /color:\s*#616161/);
  assert.match(out, /href="https:\/\/m\.example\.test\/j"[^>]*rel="noopener noreferrer"|rel="noopener noreferrer"[^>]*href=/);
});
