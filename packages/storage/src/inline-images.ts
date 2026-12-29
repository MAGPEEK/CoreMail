/**
 * 10.23: the webmail editor keeps a pasted or inserted image as a `data:image/…;base64` source.
 * Many receiving systems treat a data URI in a mail body as a spam signal or drop it, so
 * whoever builds the mail that leaves (smtp-server outbound, api-gateway for S/MIME) turns every such image into an inline MIME part (RFC 2392 `cid:` reference,
 * multipart/related) before sending. Pure — unit-tested.
 */
import { randomBytes } from 'node:crypto';

export interface InlineImagePart {
  cid: string;
  filename: string;
  contentType: string;
  content: Buffer;
}

const EXT: Record<string, string> = { png: 'png', jpeg: 'jpg', jpg: 'jpg', gif: 'gif', webp: 'webp' };
// src="data:image/png;base64,…" in double or single quotes; base64 may carry whitespace
const DATA_SRC = /(\ssrc\s*=\s*)(["'])data:image\/(png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=\s]+)\2/gi;
/** Most images turned into parts per message; later ones stay as they are. */
export const MAX_INLINE_IMAGES = 50;

export function inlineDataImages(html: string, cidSuffix = 'coremail.inline'): { html: string; parts: InlineImagePart[] } {
  const parts: InlineImagePart[] = [];
  const out = html.replace(DATA_SRC, (whole, pre: string, quote: string, type: string, data: string) => {
    if (parts.length >= MAX_INLINE_IMAGES) return whole;
    const content = Buffer.from(data.replace(/\s+/g, ''), 'base64');
    if (content.length === 0) return whole;
    const sub = type.toLowerCase() === 'jpg' ? 'jpeg' : type.toLowerCase();
    const cid = `img${parts.length + 1}.${randomBytes(8).toString('hex')}@${cidSuffix}`;
    parts.push({ cid, filename: `image${parts.length + 1}.${EXT[sub] ?? 'png'}`, contentType: `image/${sub}`, content });
    return `${pre}${quote}cid:${cid}${quote}`;
  });
  return { html: out, parts };
}
