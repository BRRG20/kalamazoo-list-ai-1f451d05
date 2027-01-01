/** A box on a 0-1000 grid across the image (left/right = width, top/bottom = height). */
export interface GridBox { left: number; top: number; right: number; bottom: number }

/**
 * How much of the AI edit to use at each pixel (0 = keep the original photo).
 * Only the hanger boxes (plus a small soft margin) ever use the edit; labels,
 * logos and text inside "protect" boxes always keep the original pixels.
 */
export function hangerMask(width: number, height: number, hanger: GridBox[], protect: GridBox[]): Float32Array {
  const mask = new Float32Array(width * height);
  const longest = Math.max(width, height);
  const pad = Math.max(1, Math.round(longest * 0.02));
  const feather = Math.max(1, Math.round(longest * 0.02));
  const px = (box: GridBox) => ({
    x0: Math.floor(box.left / 1000 * width), x1: Math.ceil(box.right / 1000 * width),
    y0: Math.floor(box.top / 1000 * height), y1: Math.ceil(box.bottom / 1000 * height),
  });

  for (const box of hanger) {
    const b = px(box);
    const x0 = b.x0 - pad, x1 = b.x1 + pad, y0 = b.y0 - pad, y1 = b.y1 + pad;
    for (let y = Math.max(0, y0); y < Math.min(height, y1); y++) {
      for (let x = Math.max(0, x0); x < Math.min(width, x1); x++) {
        // Soft edge towards the untouched photo; no fade against the image border
        const distance = Math.min(
          x0 <= 0 ? Infinity : x - x0 + 1, x1 >= width ? Infinity : x1 - x,
          y0 <= 0 ? Infinity : y - y0 + 1, y1 >= height ? Infinity : y1 - y,
        );
        const amount = Math.min(1, distance / feather);
        const i = y * width + x;
        if (amount > mask[i]) mask[i] = amount;
      }
    }
  }

  for (const box of protect) {
    const b = px(box);
    for (let y = Math.max(0, b.y0 - feather); y < Math.min(height, b.y1 + feather); y++) {
      for (let x = Math.max(0, b.x0 - feather); x < Math.min(width, b.x1 + feather); x++) {
        const outside = Math.max(b.x0 - x, x - (b.x1 - 1), b.y0 - y, y - (b.y1 - 1), 0);
        mask[y * width + x] *= Math.min(1, outside / feather);
      }
    }
  }
  return mask;
}

/** Copy the edit into the original only where the mask allows; everything else is untouched. */
export function blendHangerPixels(original: Uint8ClampedArray, edited: Uint8ClampedArray, mask: Float32Array): void {
  for (let p = 0; p < mask.length; p++) {
    const amount = mask[p];
    if (amount === 0) continue;
    const i = p * 4;
    for (let channel = 0; channel < 4; channel++) {
      original[i + channel] = Math.round(edited[i + channel] * amount + original[i + channel] * (1 - amount));
    }
  }
}

/** Build the saved photo: the original, with only the hanger area taken from the AI edit. */
export async function patchHangerOnly(originalBlob: Blob, editedBlob: Blob, hanger: GridBox[], protect: GridBox[]): Promise<Blob> {
  const [original, edited] = await Promise.all([createImageBitmap(originalBlob), createImageBitmap(editedBlob)]);
  try {
    const { width, height } = original;
    const originalRatio = width / height;
    if (Math.abs(edited.width / edited.height - originalRatio) / originalRatio > 0.03) {
      throw new Error('The hanger edit did not line up with your photo, so it was left unchanged. Please try again.');
    }
    const read = (image: ImageBitmap) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Could not prepare the photo');
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, 0, 0, width, height);
      return { canvas, context, data: context.getImageData(0, 0, width, height) };
    };
    const base = read(original);
    blendHangerPixels(base.data.data, read(edited).data.data, hangerMask(width, height, hanger, protect));
    base.context.putImageData(base.data, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      base.canvas.toBlob(result => result ? resolve(result) : reject(new Error('Could not save the photo')), 'image/png');
    });
  } finally {
    original.close();
    edited.close();
  }
}
