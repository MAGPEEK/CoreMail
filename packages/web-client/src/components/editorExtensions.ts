import { Extension, Mark, Node, mergeAttributes, type Editor } from '@tiptap/react';
import ImageExt, { type ImageOptions } from '@tiptap/extension-image';
import { isExternalImageSrc, MAX_PROXIED_IMAGES } from '../lib/imageTypes.js';
import { loadProxiedImage } from '../hooks/useExternalImages.js';
import { SIGNATURE_BLOCK_ATTR, signatureBlockHtml } from '../lib/signaturePick.js';
import { QUOTE_ATTR } from '../lib/composeQuote.js';

/**
 * Custom font-size extension (TipTap has no standard extension for this):
 * the inline `style="font-size: …"` attribute on the textStyle mark.
 * We define NO global module augmentation for Commands<> (avoids ChainedCommands
 * conflicts); callers set the mark directly via setMark/unsetMark.
 * Shared by the signature editor and the compose editor, so signatures with
 * font sizes survive being inserted into a new mail.
 */
export const FontSizeExt = Extension.create({
  name: 'fontSize',
  addOptions() {
    return { types: ['textStyle'] as string[] };
  },
  addGlobalAttributes() {
    return [{
      types: this.options.types,
      attributes: {
        fontSize: {
          default: null,
          parseHTML: (el: HTMLElement) => el.style.fontSize || null,
          renderHTML: (attrs: Record<string, unknown>) => attrs['fontSize']
            ? { style: `font-size: ${attrs['fontSize']}` }
            : {},
        },
      },
    }];
  },
});

/**
 * 9.4: superscript / subscript (`<sup>` / `<sub>`), mutually exclusive. No
 * command augmentation (see FontSizeExt): callers use toggleMark / unsetMark.
 */
export const SuperscriptExt = Mark.create({
  name: 'superscript',
  excludes: 'subscript',
  parseHTML: () => [{ tag: 'sup' }, { style: 'vertical-align=super' }],
  renderHTML: ({ HTMLAttributes }) => ['sup', mergeAttributes(HTMLAttributes), 0],
});

export const SubscriptExt = Mark.create({
  name: 'subscript',
  excludes: 'superscript',
  parseHTML: () => [{ tag: 'sub' }, { style: 'vertical-align=sub' }],
  renderHTML: ({ HTMLAttributes }) => ['sub', mergeAttributes(HTMLAttributes), 0],
});

/** Text blocks that carry a text direction. */
export const TEXT_DIRECTION_TYPES = ['paragraph', 'heading'] as const;

/**
 * 9.4: text direction of a block (`dir="rtl"`; left to right is the default and
 * writes nothing). Set with updateAttributes(type, { dir }).
 */
export const TextDirectionExt = Extension.create({
  name: 'textDirection',
  addGlobalAttributes() {
    return [{
      types: [...TEXT_DIRECTION_TYPES],
      attributes: {
        dir: {
          default: null,
          parseHTML: (el: HTMLElement) => (el.getAttribute('dir') === 'rtl' ? 'rtl' : null),
          renderHTML: (attrs: Record<string, unknown>) => (attrs['dir'] === 'rtl' ? { dir: 'rtl' } : {}),
        },
      },
    }];
  },
});

/** Inline images (signature logos, quoted images) incl. data: URIs. */
const INLINE_IMAGE_OPTIONS = {
  inline: true,
  allowBase64: true,
  HTMLAttributes: { class: 'inline-block max-w-full h-auto' },
};
export const InlineImageExt = ImageExt.configure(INLINE_IMAGE_OPTIONS);

/**
 * Compose: like InlineImageExt, but external http(s) images (blocked by the CSP
 * img-src) are shown through the authenticated image proxy as blob: URLs, and only
 * when `showExternal()` says the user allowed images of that mail (the proxy fetch
 * tells the sender the mail was opened). The node's `src` keeps the original URL,
 * so the sent mail is unchanged. cid:/data: images render as before.
 */
export const ComposeImageExt = ImageExt.extend<
  ImageOptions & { showExternal: () => boolean },
  { urls: Map<string, Promise<string | null>> }
>({
  addOptions() {
    return { ...INLINE_IMAGE_OPTIONS, showExternal: () => false };
  },
  addStorage() {
    return { urls: new Map() };
  },
  onDestroy() {
    for (const p of this.storage.urls.values()) void p.then((u) => { if (u) URL.revokeObjectURL(u); });
  },
  addNodeView() {
    return ({ node, HTMLAttributes }) => {
      const img = document.createElement('img');
      for (const [k, v] of Object.entries(mergeAttributes(this.options.HTMLAttributes, HTMLAttributes))) {
        if (k !== 'src' && v !== null && v !== undefined) img.setAttribute(k, String(v));
      }
      const src: unknown = node.attrs['src'];
      if (!isExternalImageSrc(src)) {
        if (typeof src === 'string') img.setAttribute('src', src);
      } else if (this.options.showExternal()) {
        const urls = this.storage.urls;
        let loaded = urls.get(src);
        if (!loaded && urls.size < MAX_PROXIED_IMAGES) {
          loaded = loadProxiedImage(src);
          urls.set(src, loaded);
        }
        void loaded?.then((u) => { if (u) img.src = u; });
      }
      return { dom: img };
    };
  },
});

/**
 * 9.4: the signature inside a compose body — a block wrapper
 * (`<div data-cm-signature>`), so a sender change or the signature picker can
 * replace exactly the signature and nothing the user wrote.
 */
export const SignatureBlockExt = Node.create({
  name: 'signatureBlock',
  group: 'block',
  content: 'block+',
  defining: true,
  parseHTML() {
    return [{ tag: `div[${SIGNATURE_BLOCK_ATTR}]` }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { [SIGNATURE_BLOCK_ATTR]: '' }), 0];
  },
});

/**
 * 9.4: marks the quoted original of a reply / forward (`<blockquote data-cm-quote>`,
 * lib/composeQuote.ts) so it survives editing and reopened drafts — the compose
 * area folds a long quote by this marker.
 */
export const QuoteMarkerExt = Extension.create({
  name: 'quoteMarker',
  addGlobalAttributes() {
    return [{
      types: ['blockquote'],
      attributes: {
        quote: {
          default: null,
          parseHTML: (el: HTMLElement) => (el.hasAttribute(QUOTE_ATTR) ? '' : null),
          renderHTML: (attrs: Record<string, unknown>) => (attrs['quote'] === '' ? { [QUOTE_ATTR]: '' } : {}),
        },
      },
    }];
  },
});

type Doc = Editor['state']['doc'];

/** The body has the marked quote of a reply / forward (top level). */
export function hasQuotedOriginal(editor: Editor | null): boolean {
  const doc = editor?.state.doc;
  if (!doc) return false;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    if (child.type.name === 'blockquote' && child.attrs['quote'] === '') return true;
  }
  return false;
}

/** The own signature: a top-level block (a quoted original's signature sits inside its blockquote). */
function findSignatureBlock(doc: Doc): { pos: number; size: number; json: string } | null {
  let offset = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    if (child.type.name === 'signatureBlock') return { pos: offset, size: child.nodeSize, json: JSON.stringify(child.toJSON()) };
    offset += child.nodeSize;
  }
  return null;
}

/** Content of the signature block as JSON (compare with what was inserted), null = none. */
export function signatureBlockState(editor: Editor): string | null {
  return findSignatureBlock(editor.state.doc)?.json ?? null;
}

/** Where a new signature goes: before the quoted original, else at the end. */
function signatureInsertPos(doc: Doc): number {
  let pos = doc.content.size;
  let offset = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    if (child.type.name === 'blockquote') { pos = offset; break; }
    offset += child.nodeSize;
  }
  return pos;
}

/** Replaces (or inserts / removes, html '') the signature of the compose body. */
export function replaceSignatureBlock(editor: Editor, html: string): void {
  const block = findSignatureBlock(editor.state.doc);
  const content = signatureBlockHtml(html);
  if (block) {
    const range = { from: block.pos, to: block.pos + block.size };
    if (content) editor.chain().insertContentAt(range, content).run();
    else editor.chain().deleteRange(range).run();
  } else if (content) {
    editor.chain().insertContentAt(signatureInsertPos(editor.state.doc), content).run();
  }
}
