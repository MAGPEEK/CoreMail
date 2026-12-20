import { fitWithin, IMAGE_MAX_DATA_URL } from './noteItems.js';

export class ImageTooLargeError extends Error {}

/**
 * 10.20: a picked, pasted or dropped image as a downscaled data: URL for a note
 * (longest edge 1600 px; PNG stays PNG, JPEG and WebP become JPEG on white).
 * Throws ImageTooLargeError when even the second try is above the size cap.
 */
export async function imageToDataUrl(file: Blob): Promise<string> {
  const bmp = await createImageBitmap(file);
  try {
    const { width, height } = fitWithin(bmp.width, bmp.height);
    const draw = (white: boolean): HTMLCanvasElement => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas unavailable');
      if (white) { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, width, height); }
      ctx.drawImage(bmp, 0, 0, width, height);
      return canvas;
    };
    let url = file.type === 'image/png' ? draw(false).toDataURL('image/png') : draw(true).toDataURL('image/jpeg', 0.85);
    if (url.length > IMAGE_MAX_DATA_URL) url = draw(true).toDataURL('image/jpeg', 0.7);
    if (url.length > IMAGE_MAX_DATA_URL) throw new ImageTooLargeError();
    return url;
  } finally {
    bmp.close();
  }
}
