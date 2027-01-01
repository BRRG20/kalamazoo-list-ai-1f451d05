/** A box on a 0-1000 grid across the image (left/right = width, top/bottom = height). */
export interface GridBox { left: number; top: number; right: number; bottom: number }

/** Extra margin around each hanger box, as a share of the longest side. */
export const HANGER_PAD = 0.045;

/**
 * How much of the AI edit to use at each pixel (0 = keep the original photo).
 * Only the hanger boxes (plus a small soft margin) ever use the edit; labels,
 * logos and text inside "protect" boxes always keep the original pixels.
 */
export function hangerMask(width: number, height: number, hanger: GridBox[], protect: GridBox[]): Float32Array {
  const mask = new Float32Array(width * height);
  const longest = Math.max(width, height);
  const pad = Math.max(1, Math.round(longest * HANGER_PAD));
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
    const i = p * 4;
    if (amount === 0 || edited[i + 3] === 0) continue; // nothing to copy here
    for (let channel = 0; channel < 4; channel++) {
      original[i + channel] = Math.round(edited[i + channel] * amount + original[i + channel] * (1 - amount));
    }
  }
}

/** Painted erase mask (white = area the user marked) as blend amounts; black stays 0 = original photo. */
export function paintedMask(maskPixels: Uint8ClampedArray): Float32Array {
  const mask = new Float32Array(maskPixels.length / 4);
  for (let p = 0; p < mask.length; p++) {
    const value = maskPixels[p * 4] / 255;
    mask[p] = value < 0.02 ? 0 : value;
  }
  return mask;
}

type ReadImage = (image: ImageBitmap, filter?: string) => ImageData;

/** The original photo, with the AI edit copied in only where makeMask allows. */
async function patchOriginal(
  originalBlob: Blob,
  editedBlob: Blob,
  makeMask: (width: number, height: number, read: ReadImage) => Float32Array,
): Promise<Blob> {
  const [original, edited] = await Promise.all([createImageBitmap(originalBlob), createImageBitmap(editedBlob)]);
  try {
    const { width, height } = original;
    const originalRatio = width / height;
    if (Math.abs(edited.width / edited.height - originalRatio) / originalRatio > 0.03) {
      throw new Error('The edit did not line up with your photo, so it was left unchanged. Please try again.');
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Could not prepare the photo');
    context.imageSmoothingQuality = 'high';
    const read: ReadImage = (image, filter = 'none') => {
      context.clearRect(0, 0, width, height);
      context.filter = filter;
      context.drawImage(image, 0, 0, width, height);
      context.filter = 'none';
      return context.getImageData(0, 0, width, height);
    };
    const mask = makeMask(width, height, read);
    const editedPixels = read(edited).data;
    const base = read(original);
    blendHangerPixels(base.data, editedPixels, mask);
    context.putImageData(base, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(result => result ? resolve(result) : reject(new Error('Could not save the photo')), 'image/png');
    });
  } finally {
    original.close();
    edited.close();
  }
}

const RATIOS = ['1:1', '3:4', '4:3', '2:3', '3:2', '4:5', '5:4', '9:16', '16:9'] as const;
export type AspectRatio = typeof RATIOS[number];
/** A pixel rectangle of the photo, and the proportions the AI is asked to keep for it. */
export interface PhotoArea { x: number; y: number; width: number; height: number; aspectRatio: AspectRatio }

/**
 * The part of the photo the AI is shown: a square around the hanger with some
 * garment around it for context, or the whole photo when the hanger spans it.
 * A small area keeps the AI from re-imagining the garment and keeps the detail sharp.
 */
export function hangerArea(width: number, height: number, hanger: GridBox[]): PhotoArea {
  const left = Math.min(...hanger.map(b => b.left)) / 1000 * width;
  const right = Math.max(...hanger.map(b => b.right)) / 1000 * width;
  const top = Math.min(...hanger.map(b => b.top)) / 1000 * height;
  const bottom = Math.max(...hanger.map(b => b.bottom)) / 1000 * height;
  const shortest = Math.min(width, height);
  const side = Math.round(Math.max(right - left, bottom - top, shortest * 0.1) * 1.6);
  if (side >= shortest) {
    const value = (ratio: string) => Number(ratio.split(':')[0]) / Number(ratio.split(':')[1]);
    const distance = (ratio: string) => Math.abs(Math.log(value(ratio) / (width / height)));
    return { x: 0, y: 0, width, height, aspectRatio: [...RATIOS].sort((a, b) => distance(a) - distance(b))[0] };
  }
  const start = (centre: number, size: number) => Math.round(Math.min(Math.max(centre - side / 2, 0), size - side));
  return { x: start((left + right) / 2, width), y: start((top + bottom) / 2, height), width: side, height: side, aspectRatio: '1:1' };
}

/** The same box measured on the 0-1000 grid of an area instead of the whole photo. */
export function boxInArea(box: GridBox, area: PhotoArea, width: number, height: number): GridBox {
  const x = (value: number) => (value / 1000 * width - area.x) / area.width * 1000;
  const y = (value: number) => (value / 1000 * height - area.y) / area.height * 1000;
  return { left: x(box.left), right: x(box.right), top: y(box.top), bottom: y(box.bottom) };
}

export interface EditFit { scaleX: number; scaleY: number; shiftX: number; shiftY: number; mismatch: number }

/**
 * The AI often returns the edit slightly zoomed or shifted. Find the small stretch
 * and shift that lines it up with the photo again, judged only outside the hanger
 * (where nothing should have changed). `mismatch` is the average brightness
 * difference (0-255) that is left: high means the AI redrew or moved the garment.
 * Both images are size x size RGBA; `hanger` > 0 marks pixels to leave out.
 */
export function fitEdit(original: Uint8ClampedArray, edited: Uint8ClampedArray, size: number, hanger: Float32Array): EditFit {
  const grey = (pixels: Uint8ClampedArray) => {
    const out = new Float32Array(size * size);
    for (let p = 0; p < out.length; p++) out[p] = pixels[p * 4] * 0.299 + pixels[p * 4 + 1] * 0.587 + pixels[p * 4 + 2] * 0.114;
    return out;
  };
  const a = grey(original), b = grey(edited);
  const score = (scaleX: number, scaleY: number, shiftX: number, shiftY: number) => {
    let sum = 0, count = 0;
    for (let y = 0; y < size; y++) {
      const v = (0.5 + ((y + 0.5) / size - 0.5 - shiftY) * scaleY) * size - 0.5;
      const y0 = Math.floor(v), fy = v - y0;
      if (y0 < 0 || y0 >= size - 1) continue;
      for (let x = 0; x < size; x++) {
        if (hanger[y * size + x] > 0) continue;
        const u = (0.5 + ((x + 0.5) / size - 0.5 - shiftX) * scaleX) * size - 0.5;
        const x0 = Math.floor(u), fx = u - x0;
        if (x0 < 0 || x0 >= size - 1) continue;
        const i = y0 * size + x0;
        const sample = (b[i] * (1 - fx) + b[i + 1] * fx) * (1 - fy) + (b[i + size] * (1 - fx) + b[i + size + 1] * fx) * fy;
        sum += Math.abs(sample - a[y * size + x]);
        count++;
      }
    }
    return count < size * size * 0.2 ? Infinity : sum / count;
  };
  let best: EditFit = { scaleX: 1, scaleY: 1, shiftX: 0, shiftY: 0, mismatch: score(1, 1, 0, 0) };
  // Coarse search first, then finer steps around the best match so far
  for (const step of [0.02, 0.01, 0.005]) {
    const centre = best;
    const reach = 1; // at most about 3.5% in total: more than that is a different picture
    for (let i = -reach; i <= reach; i++) for (let j = -reach; j <= reach; j++) {
      for (let k = -reach; k <= reach; k++) for (let l = -reach; l <= reach; l++) {
        const scaleX = centre.scaleX + i * step, scaleY = centre.scaleY + j * step;
        const shiftX = centre.shiftX + k * step, shiftY = centre.shiftY + l * step;
        const mismatch = score(scaleX, scaleY, shiftX, shiftY);
        if (mismatch < best.mismatch) best = { scaleX, scaleY, shiftX, shiftY, mismatch };
      }
    }
  }
  return best;
}

/** Above this the edit no longer matches the photo around the hanger, so it is thrown away. */
export const MAX_MISMATCH = 10;
const FIT_SIZE = 128;

export interface HangerSteps {
  /** Where the hanger is, and which labels/logos must stay original (boxes on the whole photo). */
  locate(photoDataUrl: string): Promise<{ hanger: GridBox[]; protect: GridBox[] }>;
  /** The given area, which has the hanger blanked out, with those gaps filled in. */
  erase(areaDataUrl: string, aspectRatio: AspectRatio): Promise<Blob>;
}

/**
 * Ghost mannequin: the original photo at full size, with only the hanger area
 * taken from the AI edit. The AI is only ever shown the area around the hanger.
 */
export async function removeHangerOnly(originalBlob: Blob, steps: HangerSteps): Promise<Blob> {
  // Decoded the way the browser shows it, so phone photos saved sideways are upright here
  const original = await createImageBitmap(originalBlob);
  let edited: ImageBitmap | undefined;
  try {
    const { width, height } = original;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Could not prepare the photo');
    const draw = (image: ImageBitmap, from: { x: number; y: number; width: number; height: number }, w: number, h: number) => {
      canvas.width = w;
      canvas.height = h;
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, from.x, from.y, from.width, from.height, 0, 0, w, h);
    };
    const shrink = (w: number, h: number, longest: number) => {
      const factor = Math.min(1, longest / Math.max(w, h));
      return [Math.round(w * factor), Math.round(h * factor)] as const;
    };
    const jpeg = () => canvas.toDataURL('image/jpeg', 0.92);
    const whole = { x: 0, y: 0, width, height };

    draw(original, whole, ...shrink(width, height, 1536));
    const { hanger, protect } = await steps.locate(jpeg());
    if (hanger.length === 0) throw new Error('No hanger was found in this photo, so it was left unchanged.');

    const area = hangerArea(width, height, hanger);
    const local = (boxes: GridBox[]) => boxes.map(box => boxInArea(box, area, width, height));
    const [sentWidth, sentHeight] = shrink(area.width, area.height, 1024);
    draw(original, area, sentWidth, sentHeight);
    // Blank the hanger out before the AI sees the photo: it can only fill the gaps,
    // so it has nothing to "remove" and no reason to move or redraw the garment.
    const pad = Math.round(Math.max(sentWidth, sentHeight) * HANGER_PAD);
    const sent = (box: GridBox, margin: number) => [
      box.left / 1000 * sentWidth - margin, box.top / 1000 * sentHeight - margin,
      (box.right - box.left) / 1000 * sentWidth + margin * 2, (box.bottom - box.top) / 1000 * sentHeight + margin * 2,
    ] as const;
    context.fillStyle = '#ff00ff';
    for (const box of local(hanger)) context.fillRect(...sent(box, pad));
    // Labels and logos stay visible so the fill is drawn around them, not over them
    for (const box of local(protect)) {
      const [x, y, w, h] = sent(box, 0);
      context.drawImage(original, area.x + x / sentWidth * area.width, area.y + y / sentHeight * area.height,
        w / sentWidth * area.width, h / sentHeight * area.height, x, y, w, h);
    }
    edited = await createImageBitmap(await steps.erase(jpeg(), area.aspectRatio));

    draw(original, area, FIT_SIZE, FIT_SIZE);
    const before = context.getImageData(0, 0, FIT_SIZE, FIT_SIZE).data;
    draw(edited, { x: 0, y: 0, width: edited.width, height: edited.height }, FIT_SIZE, FIT_SIZE);
    const after = context.getImageData(0, 0, FIT_SIZE, FIT_SIZE).data;
    const fit = fitEdit(before, after, FIT_SIZE, hangerMask(FIT_SIZE, FIT_SIZE, local(hanger), []));
    if (fit.mismatch > MAX_MISMATCH) {
      throw new Error('The edit did not line up with your photo, so it was left unchanged. Please try again.');
    }

    // The edit, stretched back over the area exactly where it belongs
    canvas.width = area.width;
    canvas.height = area.height;
    context.imageSmoothingQuality = 'high';
    context.drawImage(
      edited,
      (0.5 + fit.shiftX - 0.5 / fit.scaleX) * area.width, (0.5 + fit.shiftY - 0.5 / fit.scaleY) * area.height,
      area.width / fit.scaleX, area.height / fit.scaleY,
    );
    const editedPixels = context.getImageData(0, 0, area.width, area.height).data;
    draw(original, area, area.width, area.height);
    const patch = context.getImageData(0, 0, area.width, area.height);
    blendHangerPixels(patch.data, editedPixels, hangerMask(area.width, area.height, local(hanger), local(protect)));

    draw(original, whole, width, height);
    context.putImageData(patch, area.x, area.y);
    // Photos stay photos (a full-size phone picture as PNG would be tens of MB)
    const type = originalBlob.type === 'image/png' ? 'image/png' : 'image/jpeg';
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(result => result ? resolve(result) : reject(new Error('Could not save the photo')), type, 0.95);
    });
  } finally {
    original.close();
    edited?.close();
  }
}

/** Erase/smooth tool: the original photo, with only the area the user painted taken from the AI edit. */
export async function patchPaintedAreaOnly(originalBlob: Blob, editedBlob: Blob, maskBlob: Blob): Promise<Blob> {
  const painted = await createImageBitmap(maskBlob);
  try {
    return await patchOriginal(originalBlob, editedBlob, (width, height, read) => {
      // A slight blur softens the brush edge so the repair blends into the real photo
      const soften = Math.max(1, Math.round(Math.max(width, height) * 0.004));
      return paintedMask(read(painted, `blur(${soften}px)`).data);
    });
  } finally {
    painted.close();
  }
}
