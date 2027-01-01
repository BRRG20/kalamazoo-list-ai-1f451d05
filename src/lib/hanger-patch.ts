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
  const feather = Math.max(1, Math.round(longest * 0.03));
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

/** A box measured on an area's 0-1000 grid, measured on the whole photo's grid instead. */
export function boxFromArea(box: GridBox, area: PhotoArea, width: number, height: number): GridBox {
  const x = (value: number) => (value / 1000 * area.width + area.x) / width * 1000;
  const y = (value: number) => (value / 1000 * area.height + area.y) / height * 1000;
  return { left: x(box.left), right: x(box.right), top: y(box.top), bottom: y(box.bottom) };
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

/**
 * The AI's fill is often a shade lighter, darker or warmer than the photo, which
 * shows as a faint line around it. Measure that shade difference on the real
 * pixels right around the filled area and take it out of the fill.
 */
export function matchColour(edited: Uint8ClampedArray, original: Uint8ClampedArray, mask: Float32Array, width: number): void {
  const height = mask.length / width;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let p = 0; p < mask.length; p++) {
    if (mask[p] === 0) continue;
    const x = p % width, y = (p - x) / width;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return;
  const near = Math.round(Math.max(width, height) * 0.08);
  const step = Math.max(1, Math.round(Math.max(width, height) / 400));
  const sum = [0, 0, 0];
  let count = 0;
  for (let y = Math.max(0, y0 - near); y <= Math.min(height - 1, y1 + near); y += step) {
    for (let x = Math.max(0, x0 - near); x <= Math.min(width - 1, x1 + near); x += step) {
      const p = y * width + x, i = p * 4;
      if (mask[p] > 0 || edited[i + 3] === 0) continue;
      for (let channel = 0; channel < 3; channel++) sum[channel] += original[i + channel] - edited[i + channel];
      count++;
    }
  }
  if (count === 0) return;
  // A big difference is not a shade: leave it to the line-up check rather than hide it
  const shift = sum.map(total => Math.max(-24, Math.min(24, total / count)));
  for (let p = 0; p < mask.length; p++) {
    if (mask[p] === 0) continue;
    for (let channel = 0; channel < 3; channel++) edited[p * 4 + channel] += shift[channel];
  }
}

/** Above this the edit no longer matches the photo around the changed area, so it is thrown away. */
export const MAX_MISMATCH = 10;
const FIT_SIZE = 128;
const MISALIGNED = 'The edit did not line up with your photo, so it was left unchanged. Please try again.';

const UNFILLED = 'The hanger area could not be filled in, so your photo was left unchanged. Please try again.';

/** Share of the area to be replaced where the AI left the magenta blank instead of filling it. */
export function unfilledShare(edited: Uint8ClampedArray, mask: Float32Array): number {
  let blank = 0, total = 0;
  for (let p = 0; p < mask.length; p++) {
    if (mask[p] === 0) continue;
    total++;
    const i = p * 4;
    if (edited[i] > 215 && edited[i + 1] < 80 && edited[i + 2] > 215) blank++;
  }
  return total ? blank / total : 0;
}

type Source = ImageBitmap | HTMLCanvasElement;
const shrink = (w: number, h: number, longest: number) => {
  const factor = Math.min(1, longest / Math.max(w, h));
  return [Math.round(w * factor), Math.round(h * factor)] as const;
};
const canvasOf = (width = 1, height = 1) => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Could not prepare the photo');
  return { canvas, context };
};
/** Photos stay photos (a full-size phone picture as PNG would be tens of MB); top quality so the untouched parts keep their detail. */
const savePhoto = (canvas: HTMLCanvasElement, originalType: string) => new Promise<Blob>((resolve, reject) => {
  canvas.toBlob(result => result ? resolve(result) : reject(new Error('Could not save the photo')),
    originalType === 'image/png' ? 'image/png' : 'image/jpeg', 1);
});

interface AreaEdit {
  area: PhotoArea;
  /** How much of the AI edit to use per pixel with the area drawn at w x h (0 = keep the photo). */
  mask(w: number, h: number, forFit: boolean): Float32Array;
  /** True when prepare blanks parts out in magenta: an edit that leaves the blanks in is refused. */
  blanked?: boolean;
  /** Marks drawn on the copy of the area the AI is shown. */
  prepare?(context: CanvasRenderingContext2D, w: number, h: number): void;
  /** The AI's edit of the area (sent at w x h). */
  fill(areaDataUrl: string, aspectRatio: AspectRatio, w: number, h: number): Promise<Blob>;
}

/**
 * Shows the AI one area of the photo and returns that area at full size with the
 * AI edit lined up, shade-matched and copied in only where the mask allows.
 * A small area keeps the AI from re-imagining the rest and keeps the detail sharp.
 */
async function editAreaOnly(source: Source, edit: AreaEdit): Promise<ImageData> {
  const { area } = edit;
  const { canvas, context } = canvasOf();
  const draw = (image: Source, from: { x: number; y: number; width: number; height: number }, w: number, h: number) => {
    canvas.width = w;
    canvas.height = h;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, from.x, from.y, from.width, from.height, 0, 0, w, h);
  };
  const [sentWidth, sentHeight] = shrink(area.width, area.height, 1024);
  draw(source, area, sentWidth, sentHeight);
  edit.prepare?.(context, sentWidth, sentHeight);
  const edited = await createImageBitmap(await edit.fill(canvas.toDataURL('image/jpeg', 0.92), area.aspectRatio, sentWidth, sentHeight));
  try {
    draw(source, area, FIT_SIZE, FIT_SIZE);
    const before = context.getImageData(0, 0, FIT_SIZE, FIT_SIZE).data;
    draw(edited, { x: 0, y: 0, width: edited.width, height: edited.height }, FIT_SIZE, FIT_SIZE);
    const after = context.getImageData(0, 0, FIT_SIZE, FIT_SIZE).data;
    const fit = fitEdit(before, after, FIT_SIZE, edit.mask(FIT_SIZE, FIT_SIZE, true));
    if (!(fit.mismatch <= MAX_MISMATCH)) throw new Error(MISALIGNED);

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
    draw(source, area, area.width, area.height);
    const patch = context.getImageData(0, 0, area.width, area.height);
    const mask = edit.mask(area.width, area.height, false);
    if (edit.blanked && unfilledShare(editedPixels, mask) > 0.005) throw new Error(UNFILLED);
    matchColour(editedPixels, patch.data, mask, area.width);
    blendHangerPixels(patch.data, editedPixels, mask);
    return patch;
  } finally {
    edited.close();
  }
}

export interface HangerSteps {
  /** Where the hanger is, and which labels/logos must stay original (boxes on the picture it is given). */
  locate(photoDataUrl: string): Promise<{ hanger: GridBox[]; protect: GridBox[]; garment?: string }>;
  /** The given area, which has the hanger blanked out, with those gaps filled in. */
  erase(areaDataUrl: string, aspectRatio: AspectRatio, garment?: string): Promise<Blob>;
}

/** How many times a fill is asked for before a photo is given up on. */
export const FILL_ATTEMPTS = 4;

/** Thrown when a photo shows no hanger: there is nothing to remove, which is not a failure. */
export class NoHangerError extends Error {
  constructor() {
    super('No hanger was found in this photo, so there was nothing to remove.');
    this.name = 'NoHangerError';
  }
}

const boxesSize = (boxes: GridBox[]) => boxes.reduce((sum, b) => sum + (b.right - b.left) * (b.bottom - b.top), 0);

/**
 * Ghost mannequin: the original photo at full size, with only the hanger area
 * taken from the AI edit. The AI is only ever shown the area around the hanger.
 * The result is looked at once more, and a piece of hanger that is still there
 * gets one more fill.
 */
export async function removeHangerOnly(originalBlob: Blob, steps: HangerSteps): Promise<Blob> {
  // Decoded the way the browser shows it, so phone photos saved sideways are upright here
  const original = await createImageBitmap(originalBlob);
  try {
    const { width, height } = original;
    const { canvas: result, context: resultContext } = canvasOf(width, height);
    resultContext.drawImage(original, 0, 0);
    const { canvas: view, context: viewContext } = canvasOf();
    const look = (from: { x: number; y: number; width: number; height: number }, longest: number) => {
      [view.width, view.height] = shrink(from.width, from.height, longest);
      viewContext.imageSmoothingQuality = 'high';
      viewContext.drawImage(result, from.x, from.y, from.width, from.height, 0, 0, view.width, view.height);
      return view.toDataURL('image/jpeg', 0.92);
    };

    let found = await steps.locate(look({ x: 0, y: 0, width, height }, 1536));
    // Look twice before deciding a photo has no hanger
    if (found.hanger.length === 0) found = await steps.locate(look({ x: 0, y: 0, width, height }, 1536));
    if (found.hanger.length === 0) throw new NoHangerError();
    const garment = found.garment;

    const fillHanger = async (source: Source, hanger: GridBox[], protect: GridBox[]) => {
      const area = hangerArea(width, height, hanger);
      const local = (boxes: GridBox[]) => boxes.map(box => boxInArea(box, area, width, height));
      const edit: AreaEdit = {
        area,
        blanked: true,
        mask: (w, h, forFit) => hangerMask(w, h, local(hanger), forFit ? [] : local(protect)),
        // Blank the hanger out before the AI sees the photo: it can only fill the gaps,
        // so it has nothing to "remove" and no reason to move or redraw the garment.
        prepare: (context, w, h) => {
          const pad = Math.round(Math.max(w, h) * HANGER_PAD);
          const sent = (box: GridBox, margin: number) => [
            box.left / 1000 * w - margin, box.top / 1000 * h - margin,
            (box.right - box.left) / 1000 * w + margin * 2, (box.bottom - box.top) / 1000 * h + margin * 2,
          ] as const;
          context.fillStyle = '#ff00ff';
          for (const box of local(hanger)) context.fillRect(...sent(box, pad));
          // Labels and logos stay visible so the fill is drawn around them, not over them
          for (const box of local(protect)) {
            const [x, y, bw, bh] = sent(box, 0);
            context.drawImage(source, area.x + x / w * area.width, area.y + y / h * area.height,
              bw / w * area.width, bh / h * area.height, x, y, bw, bh);
          }
        },
        // The whole-photo look says what the item is, so a skirt's waistband is not filled in as a neckline
        fill: (areaDataUrl, aspectRatio) => steps.erase(areaDataUrl, aspectRatio, garment),
      };
      // The AI sometimes hands back a fill that is blank or does not line up: never paste
      // that in, but keep asking for a usable one rather than giving the photo up
      let patch: ImageData | undefined;
      let refused: unknown;
      for (let attempt = 0; attempt < FILL_ATTEMPTS && !patch; attempt++) {
        try {
          patch = await editAreaOnly(source, edit);
        } catch (error) {
          if (!(error instanceof Error) || (error.message !== UNFILLED && error.message !== MISALIGNED)) throw error;
          refused = error;
        }
      }
      if (!patch) throw refused;
      resultContext.putImageData(patch, area.x, area.y);
      return area;
    };

    const area = await fillHanger(original, found.hanger, found.protect);
    try {
      const again = await steps.locate(look(area, 1024));
      const onPhoto = (boxes: GridBox[]) => boxes.map(box => boxFromArea(box, area, width, height));
      const left = onPhoto(again.hanger);
      // Only a leftover piece: anything bigger than the hanger itself is a misreading of the result
      if (left.length > 0 && boxesSize(left) <= boxesSize(found.hanger)) {
        await fillHanger(result, left, [...found.protect, ...onPhoto(again.protect)]);
      }
    } catch (error) {
      console.warn('Second hanger check did not finish; keeping the first result:', error);
    }
    return await savePhoto(result, originalBlob.type);
  } finally {
    original.close();
  }
}

/**
 * Erase/smooth tool: the original photo at full size, with only the area the user
 * painted taken from the AI edit. The AI is only shown the area around the paint.
 * `repair` gets that area and its mask (white = painted) and returns the edit.
 */
export async function erasePaintedAreaOnly(
  originalBlob: Blob,
  maskBlob: Blob,
  repair: (areaDataUrl: string, maskDataUrl: string) => Promise<Blob>,
): Promise<Blob> {
  // Both are decoded the way the browser shows them, so a phone photo saved sideways lines up with the paint
  const [original, painted] = await Promise.all([createImageBitmap(originalBlob), createImageBitmap(maskBlob)]);
  try {
    const { width, height } = original;
    const scaleX = painted.width / width, scaleY = painted.height / height;
    const { canvas: maskCanvas, context: maskContext } = canvasOf();
    const paintAt = (from: { x: number; y: number; width: number; height: number }, w: number, h: number, blur = 0) => {
      maskCanvas.width = w;
      maskCanvas.height = h;
      maskContext.fillStyle = 'black';
      maskContext.fillRect(0, 0, w, h);
      maskContext.filter = blur ? `blur(${blur}px)` : 'none';
      maskContext.drawImage(painted, from.x * scaleX, from.y * scaleY, from.width * scaleX, from.height * scaleY, 0, 0, w, h);
      maskContext.filter = 'none';
      return paintedMask(maskContext.getImageData(0, 0, w, h).data);
    };

    const size = 256;
    const small = paintAt({ x: 0, y: 0, width, height }, size, size);
    let left = size, top = size, right = -1, bottom = -1;
    for (let p = 0; p < small.length; p++) {
      if (small[p] === 0) continue;
      const x = p % size, y = (p - x) / size;
      if (x < left) left = x; if (x > right) right = x; if (y < top) top = y; if (y > bottom) bottom = y;
    }
    if (right < 0) throw new Error('Paint over the part you want to change first.');
    const box = { left: left / size * 1000, top: top / size * 1000, right: (right + 1) / size * 1000, bottom: (bottom + 1) / size * 1000 };
    const area = hangerArea(width, height, [box]);

    const patch = await editAreaOnly(original, {
      area,
      // A slight blur softens the brush edge so the repair blends into the real photo
      mask: (w, h, forFit) => paintAt(area, w, h, forFit ? 0 : Math.max(1, Math.round(Math.max(w, h) * 0.006))),
      fill: (areaDataUrl, _ratio, w, h) => {
        paintAt(area, w, h);
        return repair(areaDataUrl, maskCanvas.toDataURL('image/png'));
      },
    });
    const { canvas: result, context: resultContext } = canvasOf(width, height);
    resultContext.drawImage(original, 0, 0);
    resultContext.putImageData(patch, area.x, area.y);
    return await savePhoto(result, originalBlob.type);
  } finally {
    original.close();
    painted.close();
  }
}
