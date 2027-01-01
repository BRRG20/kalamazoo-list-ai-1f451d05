import { fillFromSurroundings } from './inpaint';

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

  return keepProtected(mask, width, height, protect);
}

/** Labels, logos and text inside "protect" boxes always keep the original pixels: the mask is taken to 0 there. */
export function keepProtected(
  mask: Float32Array, width: number, height: number, protect: GridBox[], feather = Math.max(1, Math.round(Math.max(width, height) * 0.03)),
): Float32Array {
  for (const box of protect) {
    const x0 = Math.floor(box.left / 1000 * width), x1 = Math.ceil(box.right / 1000 * width);
    const y0 = Math.floor(box.top / 1000 * height), y1 = Math.ceil(box.bottom / 1000 * height);
    for (let y = Math.max(0, y0 - feather); y < Math.min(height, y1 + feather); y++) {
      for (let x = Math.max(0, x0 - feather); x < Math.min(width, x1 + feather); x++) {
        const outside = Math.max(x0 - x, x - (x1 - 1), y0 - y, y - (y1 - 1), 0);
        mask[y * width + x] *= Math.min(1, outside / feather);
      }
    }
  }
  return mask;
}

/** The colour the AI is asked to paint the hanger in (it comes back as a strong pink, not exact magenta). */
const isMarker = (r: number, g: number, b: number) => r > 140 && b > 90 && g < 120 && r - g > 70 && b - g > 30;

/** Grow a yes/no map by `radius` pixels in every direction. */
function grow(map: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const across = new Uint8Array(map.length), out = new Uint8Array(map.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!map[y * width + x]) continue;
    for (let i = Math.max(0, x - radius); i <= Math.min(width - 1, x + radius); i++) across[y * width + i] = 1;
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!across[y * width + x]) continue;
    for (let j = Math.max(0, y - radius); j <= Math.min(height - 1, y + radius); j++) out[j * width + x] = 1;
  }
  return out;
}

export interface HangerShape { width: number; height: number; /** 1 = blanked out for the AI to fill. */ blank: Uint8Array; /** How much of the fill to use per pixel. */ blend: Float32Array }

/**
 * The hanger's own outline, from a copy of the photo on which the AI painted the
 * hanger pink. Only pixels that turned pink inside the located boxes count, so
 * pink clothing and stray paint elsewhere are ignored. Nothing outside this
 * outline (plus a hair's width) is ever replaced, which is what keeps the AI from
 * redrawing fabric, stripes or labels next to the hanger.
 * Returns null when the outline is missing or implausibly large.
 */
export function hangerShape(
  original: Uint8ClampedArray, marked: Uint8ClampedArray, allowed: Float32Array, width: number, height: number,
): HangerShape | null {
  const hit = new Uint8Array(width * height);
  let count = 0;
  for (let p = 0; p < hit.length; p++) {
    const i = p * 4;
    if (allowed[p] > 0 && isMarker(marked[i], marked[i + 1], marked[i + 2]) && !isMarker(original[i], original[i + 1], original[i + 2])) {
      hit[p] = 1;
      count++;
    }
  }
  if (count < Math.max(12, hit.length * 0.0004) || count > hit.length * 0.25) return null;
  // A little wider than the paint, to take the hanger's edge and its shadow line with it
  return softShape(grow(hit, width, height, Math.max(2, Math.round(Math.max(width, height) * 0.01))), width, height);
}

/** A blanked-out area with a soft edge, so what is put there meets the photo without a visible seam. */
export function softShape(blank: Uint8Array, width: number, height: number): HangerShape {
  const soft = Math.max(1, Math.round(Math.max(width, height) * 0.004));
  const wide = grow(blank, width, height, soft);
  const sums = new Float32Array(wide.length), blend = new Float32Array(wide.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let i = x - soft; i <= x + soft; i++) sum += wide[y * width + Math.min(width - 1, Math.max(0, i))];
    sums[y * width + x] = sum / (soft * 2 + 1);
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let j = y - soft; j <= y + soft; j++) sum += sums[Math.min(height - 1, Math.max(0, j)) * width + x];
    blend[y * width + x] = blank[y * width + x] ? 1 : sum / (soft * 2 + 1);
  }
  return { width, height, blank, blend };
}

/**
 * The part of the blanked-out hanger that sits over something plain (a wall, a
 * plain backdrop): everything the camera saw around it is one even tone. That
 * part is closed with the photo's own pixels and never goes to the AI. Hanger
 * that crosses a pattern, a seam, a trim or a label is not plain.
 */
export function plainPart(pixels: Uint8ClampedArray, blank: Uint8Array, width: number, height: number): Uint8Array {
  const stride = width + 1;
  const sum = new Float64Array(stride * (height + 1)), squares = new Float64Array(sum.length), known = new Float64Array(sum.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x, i = (y + 1) * stride + x + 1;
    const seen = blank[p] ? 0 : 1;
    const grey = seen * (pixels[p * 4] * 0.299 + pixels[p * 4 + 1] * 0.587 + pixels[p * 4 + 2] * 0.114);
    sum[i] = grey + sum[i - 1] + sum[i - stride] - sum[i - stride - 1];
    squares[i] = grey * grey + squares[i - 1] + squares[i - stride] - squares[i - stride - 1];
    known[i] = seen + known[i - 1] + known[i - stride] - known[i - stride - 1];
  }
  const reach = Math.max(6, Math.round(Math.max(width, height) * 0.03));
  const plain = new Uint8Array(blank.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x;
    if (!blank[p]) continue;
    const x0 = Math.max(0, x - reach), x1 = Math.min(width, x + reach + 1), y0 = Math.max(0, y - reach), y1 = Math.min(height, y + reach + 1);
    const box = (table: Float64Array) => table[y1 * stride + x1] - table[y0 * stride + x1] - table[y1 * stride + x0] + table[y0 * stride + x0];
    const seen = box(known);
    if (seen < 12) continue;
    const mean = box(sum) / seen;
    if (Math.sqrt(Math.max(0, box(squares) / seen - mean * mean)) < 9) plain[p] = 1;
  }
  return plain;
}

const sameTone = (pixels: Uint8ClampedArray, p: number, tone: number[]) =>
  Math.abs(pixels[p * 4] - tone[0]) <= 18 && Math.abs(pixels[p * 4 + 1] - tone[1]) <= 18 && Math.abs(pixels[p * 4 + 2] - tone[2]) <= 18;

/**
 * Hanger that sticks out next to the garment's edge: most of what the camera saw
 * around it is the wall (`tone`), so the wall is what is behind it. `blank` is the
 * whole hanger, `todo` the part still to close.
 */
export function wallSide(
  pixels: Uint8ClampedArray, blank: Uint8Array, todo: Uint8Array, tone: number[], width: number, height: number,
): Uint8Array {
  const stride = width + 1;
  const known = new Int32Array(stride * (height + 1)), wall = new Int32Array(known.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x, i = (y + 1) * stride + x + 1;
    const seen = blank[p] ? 0 : 1;
    known[i] = seen + known[i - 1] + known[i - stride] - known[i - stride - 1];
    wall[i] = (seen && sameTone(pixels, p, tone) ? 1 : 0) + wall[i - 1] + wall[i - stride] - wall[i - stride - 1];
  }
  const reach = Math.max(6, Math.round(Math.max(width, height) * 0.05));
  const side = new Uint8Array(blank.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x;
    if (!todo[p]) continue;
    const x0 = Math.max(0, x - reach), x1 = Math.min(width, x + reach + 1), y0 = Math.max(0, y - reach), y1 = Math.min(height, y + reach + 1);
    const box = (table: Int32Array) => table[y1 * stride + x1] - table[y0 * stride + x1] - table[y1 * stride + x0] + table[y0 * stride + x0];
    const seen = box(known);
    if (seen >= 12 && box(wall) / seen >= 0.6) side[p] = 1;
  }
  return side;
}

/** A shape's blend amounts at another size. */
export function shapeMask(shape: HangerShape, width: number, height: number): Float32Array {
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const v = Math.min(shape.height - 1, Math.max(0, (y + 0.5) / height * shape.height - 0.5));
    const y0 = Math.min(shape.height - 2, Math.floor(v)), fy = v - y0;
    for (let x = 0; x < width; x++) {
      const u = Math.min(shape.width - 1, Math.max(0, (x + 0.5) / width * shape.width - 0.5));
      const x0 = Math.min(shape.width - 2, Math.floor(u)), fx = u - x0;
      const i = y0 * shape.width + x0;
      out[y * width + x] = (shape.blend[i] * (1 - fx) + shape.blend[i + 1] * fx) * (1 - fy)
        + (shape.blend[i + shape.width] * (1 - fx) + shape.blend[i + shape.width + 1] * fx) * fy;
    }
  }
  return out;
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
export function fitEdit(original: Uint8ClampedArray, edited: Uint8ClampedArray, size: number, hanger: Float32Array, only?: Uint8Array): EditFit {
  const grey = (pixels: Uint8ClampedArray) => {
    const out = new Float32Array(size * size);
    for (let p = 0; p < out.length; p++) out[p] = pixels[p * 4] * 0.299 + pixels[p * 4 + 1] * 0.587 + pixels[p * 4 + 2] * 0.114;
    return out;
  };
  const a = grey(original), b = grey(edited);
  // With `only`, the edit is judged just there (the real photo right around the changed strip)
  let judged = size * size;
  if (only) {
    judged = 0;
    for (let p = 0; p < only.length; p++) if (only[p] && !(hanger[p] > 0)) judged++;
  }
  const enough = only ? judged * 0.5 : size * size * 0.2;
  const score = (scaleX: number, scaleY: number, shiftX: number, shiftY: number) => {
    let sum = 0, count = 0;
    for (let y = 0; y < size; y++) {
      const v = (0.5 + ((y + 0.5) / size - 0.5 - shiftY) * scaleY) * size - 0.5;
      const y0 = Math.floor(v), fy = v - y0;
      if (y0 < 0 || y0 >= size - 1) continue;
      for (let x = 0; x < size; x++) {
        if (hanger[y * size + x] > 0 || (only && !only[y * size + x])) continue;
        const u = (0.5 + ((x + 0.5) / size - 0.5 - shiftX) * scaleX) * size - 0.5;
        const x0 = Math.floor(u), fx = u - x0;
        if (x0 < 0 || x0 >= size - 1) continue;
        const i = y0 * size + x0;
        const sample = (b[i] * (1 - fx) + b[i + 1] * fx) * (1 - fy) + (b[i + size] * (1 - fx) + b[i + size + 1] * fx) * fy;
        sum += Math.abs(sample - a[y * size + x]);
        count++;
      }
    }
    return count < enough ? Infinity : sum / count;
  };
  let best: EditFit = { scaleX: 1, scaleY: 1, shiftX: 0, shiftY: 0, mismatch: score(1, 1, 0, 0) };
  // Coarse search first, then finer steps around the best match so far
  for (const step of only ? [0.04, 0.02, 0.01, 0.005, 0.0025] : [0.02, 0.01, 0.005]) {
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
const UNMARKED = 'The hanger\'s outline could not be traced, so your photo was left unchanged. Please try again.';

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
  /** Small areas are shown to the AI enlarged to at least this size (longest side). */
  minSent?: number;
  /** Where the edit must match the photo (at size x size); without it the whole area outside the mask is judged. */
  band?(size: number): Uint8Array;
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
  let [sentWidth, sentHeight] = shrink(area.width, area.height, 1024);
  const enlarge = (edit.minSent ?? 0) / Math.max(sentWidth, sentHeight);
  if (enlarge > 1) [sentWidth, sentHeight] = [Math.round(sentWidth * enlarge), Math.round(sentHeight * enlarge)];
  const fitSize = edit.band ? 256 : FIT_SIZE;
  draw(source, area, sentWidth, sentHeight);
  edit.prepare?.(context, sentWidth, sentHeight);
  const edited = await createImageBitmap(await edit.fill(canvas.toDataURL('image/jpeg', 0.92), area.aspectRatio, sentWidth, sentHeight));
  try {
    draw(source, area, fitSize, fitSize);
    const before = context.getImageData(0, 0, fitSize, fitSize).data;
    draw(edited, { x: 0, y: 0, width: edited.width, height: edited.height }, fitSize, fitSize);
    const after = context.getImageData(0, 0, fitSize, fitSize).data;
    const fit = fitEdit(before, after, fitSize, edit.mask(fitSize, fitSize, true), edit.band?.(fitSize));
    console.debug('hanger: fill line-up', fit.mismatch.toFixed(1));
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

/**
 * Asks for the area with the hanger painted pink, lines that picture up with the
 * photo and reads the hanger's outline off it. The painted picture is never used
 * for anything else.
 */
async function tracedHanger(
  source: Source, area: PhotoArea, boxes: GridBox[], mark: (areaDataUrl: string, aspectRatio: AspectRatio) => Promise<Blob>,
): Promise<HangerShape> {
  const [w, h] = shrink(area.width, area.height, 1024);
  const { canvas, context } = canvasOf();
  const draw = (image: Source, from: { x: number; y: number; width: number; height: number }, cw: number, ch: number) => {
    canvas.width = cw;
    canvas.height = ch;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, from.x, from.y, from.width, from.height, 0, 0, cw, ch);
  };
  draw(source, area, w, h);
  const before = context.getImageData(0, 0, w, h).data;
  const marked = await createImageBitmap(await mark(canvas.toDataURL('image/jpeg', 0.92), area.aspectRatio));
  try {
    draw(source, area, FIT_SIZE, FIT_SIZE);
    const small = context.getImageData(0, 0, FIT_SIZE, FIT_SIZE).data;
    draw(marked, { x: 0, y: 0, width: marked.width, height: marked.height }, FIT_SIZE, FIT_SIZE);
    const fit = fitEdit(small, context.getImageData(0, 0, FIT_SIZE, FIT_SIZE).data, FIT_SIZE, hangerMask(FIT_SIZE, FIT_SIZE, boxes, []));
    console.debug('hanger: outline line-up', fit.mismatch.toFixed(1));
    if (!(fit.mismatch <= MAX_MISMATCH)) throw new Error(MISALIGNED);
    canvas.width = w;
    canvas.height = h;
    context.imageSmoothingQuality = 'high';
    context.drawImage(marked, (0.5 + fit.shiftX - 0.5 / fit.scaleX) * w, (0.5 + fit.shiftY - 0.5 / fit.scaleY) * h, w / fit.scaleX, h / fit.scaleY);
    const shape = hangerShape(before, context.getImageData(0, 0, w, h).data, hangerMask(w, h, boxes, []), w, h);
    if (!shape) throw new Error(UNMARKED);
    return shape;
  } finally {
    marked.close();
  }
}

/**
 * Like editAreaOnly, but each separate piece of the blanked-out strip is judged on
 * its own: a piece is only used when the AI really filled it and the real photo
 * right around that piece came back unchanged. `used` says what was put in.
 */
async function editPieces(source: Source, edit: AreaEdit): Promise<{ patch: ImageData; used: Float32Array }> {
  const { area } = edit;
  const { canvas, context } = canvasOf();
  const draw = (image: Source, from: { x: number; y: number; width: number; height: number }, w: number, h: number) => {
    canvas.width = w;
    canvas.height = h;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, from.x, from.y, from.width, from.height, 0, 0, w, h);
  };
  let [sentWidth, sentHeight] = shrink(area.width, area.height, 1024);
  const enlarge = (edit.minSent ?? 0) / Math.max(sentWidth, sentHeight);
  if (enlarge > 1) [sentWidth, sentHeight] = [Math.round(sentWidth * enlarge), Math.round(sentHeight * enlarge)];
  draw(source, area, sentWidth, sentHeight);
  edit.prepare?.(context, sentWidth, sentHeight);
  const edited = await createImageBitmap(await edit.fill(canvas.toDataURL('image/jpeg', 0.92), area.aspectRatio, sentWidth, sentHeight));
  try {
    const size = 256;
    draw(source, area, size, size);
    const before = context.getImageData(0, 0, size, size).data;
    draw(edited, { x: 0, y: 0, width: edited.width, height: edited.height }, size, size);
    const after = context.getImageData(0, 0, size, size).data;
    const small = edit.mask(size, size, true);
    // Number the separate pieces
    const piece = new Int32Array(size * size);
    let pieces = 0;
    for (let start = 0; start < piece.length; start++) {
      if (!(small[start] > 0) || piece[start]) continue;
      pieces++;
      const stack = [start];
      piece[start] = pieces;
      while (stack.length) {
        const p = stack.pop()!;
        const px = p % size, py = (p - px) / size;
        for (let y = Math.max(0, py - 1); y <= Math.min(size - 1, py + 1); y++) for (let x = Math.max(0, px - 1); x <= Math.min(size - 1, px + 1); x++) {
          const q = y * size + x;
          if (small[q] > 0 && !piece[q]) { piece[q] = pieces; stack.push(q); }
        }
      }
    }
    // The soft rim just outside a piece belongs to it too
    let owner = piece;
    for (let round = 0; round < 2; round++) {
      const wider = Int32Array.from(owner);
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        if (owner[y * size + x]) continue;
        for (let j = Math.max(0, y - 1); j <= Math.min(size - 1, y + 1); j++) for (let i = Math.max(0, x - 1); i <= Math.min(size - 1, x + 1); i++) {
          if (owner[j * size + i]) wider[y * size + x] = owner[j * size + i];
        }
      }
      owner = wider;
    }

    draw(source, area, area.width, area.height);
    const patch = context.getImageData(0, 0, area.width, area.height);
    const real = Uint8ClampedArray.from(patch.data);
    const mask = edit.mask(area.width, area.height, false);
    const used = new Float32Array(mask.length);
    let accepted = 0;
    for (let number = 1; number <= pieces; number++) {
      const on = new Uint8Array(size * size);
      for (let p = 0; p < on.length; p++) if (piece[p] === number) on[p] = 1;
      const fit = fitEdit(before, after, size, small, grow(on, size, size, Math.round(size * 0.06)));
      console.debug('hanger: piece', number, 'of', pieces, 'line-up', fit.mismatch.toFixed(1));
      if (!(fit.mismatch <= MAX_MISMATCH)) continue;
      canvas.width = area.width;
      canvas.height = area.height;
      context.imageSmoothingQuality = 'high';
      context.drawImage(
        edited,
        (0.5 + fit.shiftX - 0.5 / fit.scaleX) * area.width, (0.5 + fit.shiftY - 0.5 / fit.scaleY) * area.height,
        area.width / fit.scaleX, area.height / fit.scaleY,
      );
      const editedPixels = context.getImageData(0, 0, area.width, area.height).data;
      const own = new Float32Array(mask.length);
      for (let y = 0; y < area.height; y++) {
        const row = Math.min(size - 1, Math.floor(y / area.height * size)) * size;
        for (let x = 0; x < area.width; x++) {
          if (owner[row + Math.min(size - 1, Math.floor(x / area.width * size))] === number) own[y * area.width + x] = mask[y * area.width + x];
        }
      }
      if (unfilledShare(editedPixels, own) > 0.005) { console.debug('hanger: piece', number, 'left unfilled'); continue; }
      matchColour(editedPixels, real, own, area.width);
      blendHangerPixels(patch.data, editedPixels, own);
      for (let p = 0; p < own.length; p++) if (own[p] > used[p]) used[p] = own[p];
      accepted++;
    }
    if (accepted === 0) throw new Error(MISALIGNED);
    return { patch, used };
  } finally {
    edited.close();
  }
}

export interface HangerSteps {
  /** Where the hanger is, and which labels/logos must stay original (boxes on the picture it is given). */
  locate(photoDataUrl: string): Promise<{ hanger: GridBox[]; protect: GridBox[]; garment?: string }>;
  /** The given area with the hanger painted flat pink and nothing else changed (used only to trace the hanger's outline). */
  mark(areaDataUrl: string, aspectRatio: AspectRatio): Promise<Blob>;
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

    const fillHanger = async (hanger: GridBox[], protect: GridBox[]) => {
      const area = hangerArea(width, height, hanger);
      const local = (boxes: GridBox[]) => boxes.map(box => boxInArea(box, area, width, height));
      // The AI sometimes hands back a picture that does not line up or has no outline: never
      // use that, but keep asking for a usable one rather than giving the photo up
      const keepAsking = async <T>(ask: () => Promise<T>): Promise<T> => {
        let refused: unknown;
        for (let attempt = 0; attempt < FILL_ATTEMPTS; attempt++) {
          try {
            return await ask();
          } catch (error) {
            if (!(error instanceof Error) || ![UNFILLED, MISALIGNED, UNMARKED].includes(error.message)) throw error;
            refused = error;
          }
        }
        throw refused;
      };
      const shape = await keepAsking(() => tracedHanger(result, area, local(hanger), steps.mark));
      const { width: w, height: h } = shape;
      const labels = (mask: Float32Array, mw: number, mh: number) =>
        keepProtected(mask, mw, mh, local(protect), Math.max(1, Math.round(Math.max(mw, mh) * 0.005)));

      // 1. Hanger over a plain wall or backdrop: closed with the photo's own pixels, no AI
      const { canvas: small, context: smallContext } = canvasOf(w, h);
      smallContext.imageSmoothingQuality = 'high';
      smallContext.drawImage(result, area.x, area.y, area.width, area.height, 0, 0, w, h);
      const smallPixels = smallContext.getImageData(0, 0, w, h);
      const noCopy = new Uint8Array(w * h);
      for (const box of local(protect)) {
        for (let y = Math.max(0, Math.floor(box.top / 1000 * h)); y < Math.min(h, Math.ceil(box.bottom / 1000 * h)); y++) {
          noCopy.fill(1, y * w + Math.max(0, Math.floor(box.left / 1000 * w)), y * w + Math.min(w, Math.ceil(box.right / 1000 * w)));
        }
      }
      const total = (map: Uint8Array) => map.reduce((sum, value) => sum + value, 0);
      let left: Uint8Array = shape.blank;
      // A thick hanger is closed from its rim inwards: what was just closed counts as wall for the next look
      for (let round = 0; round < 6; round++) {
        const plain = plainPart(smallPixels.data, left, w, h);
        const after = fillFromSurroundings(smallPixels.data, left, w, h, plain, noCopy);
        if (total(after) === total(left)) break;
        left = after;
      }
      // Hanger sticking out beside the garment's edge has the same wall behind it
      const tone = [0, 0, 0];
      let walled = 0;
      for (let p = 0; p < left.length; p++) {
        if (!shape.blank[p] || left[p]) continue;
        for (let channel = 0; channel < 3; channel++) tone[channel] += smallPixels.data[p * 4 + channel];
        walled++;
      }
      if (walled >= 50) {
        for (let channel = 0; channel < 3; channel++) tone[channel] /= walled;
        const notWall = noCopy.map((value, p) => value || !sameTone(smallPixels.data, p, tone) ? 1 : 0);
        left = fillFromSurroundings(smallPixels.data, left, w, h, wallSide(smallPixels.data, shape.blank, left, tone, w, h), notWall);
      }
      const closed = shape.blank.map((value, p) => value && !left[p] ? 1 : 0);
      if (total(closed) > 0) {
        smallContext.putImageData(smallPixels, 0, 0);
        const { context: bigContext } = canvasOf(area.width, area.height);
        bigContext.imageSmoothingQuality = 'high';
        bigContext.drawImage(small, 0, 0, area.width, area.height);
        const patch = resultContext.getImageData(area.x, area.y, area.width, area.height);
        blendHangerPixels(patch.data, bigContext.getImageData(0, 0, area.width, area.height).data,
          labels(shapeMask(softShape(closed, w, h), area.width, area.height), area.width, area.height));
        resultContext.putImageData(patch, area.x, area.y);
      }

      // 2. Hanger crossing the garment itself: only that thin strip goes to the AI, shown close up
      for (let attempt = 0; attempt < FILL_ATTEMPTS && total(left) >= 12; attempt++) {
      let lx0 = w, ly0 = h, lx1 = -1, ly1 = -1;
      for (let p = 0; p < left.length; p++) {
        if (!left[p]) continue;
        const x = p % w, y = (p - x) / w;
        if (x < lx0) lx0 = x; if (x > lx1) lx1 = x; if (y < ly0) ly0 = y; if (y > ly1) ly1 = y;
      }
      const close = hangerArea(width, height, [{
        left: (area.x + lx0 / w * area.width) / width * 1000, right: (area.x + (lx1 + 1) / w * area.width) / width * 1000,
        top: (area.y + ly0 / h * area.height) / height * 1000, bottom: (area.y + (ly1 + 1) / h * area.height) / height * 1000,
      }]);
      const [cw, ch] = shrink(close.width, close.height, 1024);
      const stripBlank = new Uint8Array(cw * ch);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
        const ax = Math.floor((close.x + (x + 0.5) / cw * close.width - area.x) / area.width * w);
        const ay = Math.floor((close.y + (y + 0.5) / ch * close.height - area.y) / area.height * h);
        if (ax >= 0 && ay >= 0 && ax < w && ay < h && left[ay * w + ax]) stripBlank[y * cw + x] = 1;
      }
      const strip = softShape(stripBlank, cw, ch);
      const closeLocal = (boxes: GridBox[]) => boxes.map(box => boxInArea(box, close, width, height));
      const closeLabels = (mask: Float32Array, mw: number, mh: number) =>
        keepProtected(mask, mw, mh, closeLocal(protect), Math.max(1, Math.round(Math.max(mw, mh) * 0.005)));
      const edit: AreaEdit = {
        area: close,
        blanked: true,
        minSent: 768,
        mask: (mw, mh, forFit) => forFit ? shapeMask(strip, mw, mh) : closeLabels(shapeMask(strip, mw, mh), mw, mh),
        // The fill is only used when the real photo right around the strip comes back unchanged
        band: size => {
          const mask = shapeMask(strip, size, size);
          const on = new Uint8Array(mask.length);
          for (let p = 0; p < on.length; p++) if (mask[p] > 0) on[p] = 1;
          return grow(on, size, size, Math.round(size * 0.08));
        },
        // Blank the strip out before the AI sees the photo: it can only fill that thin gap,
        // so it has no room to redraw the fabric, stripes or label around it.
        prepare: (context, pw, ph) => {
          const pixels = context.getImageData(0, 0, pw, ph);
          for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
            const from = Math.min(ch - 1, Math.floor(y / ph * ch)) * cw + Math.min(cw - 1, Math.floor(x / pw * cw));
            if (!strip.blank[from]) continue;
            pixels.data.set([255, 0, 255, 255], (y * pw + x) * 4);
          }
          context.putImageData(pixels, 0, 0);
          // Labels and logos stay visible so the fill is drawn around them, not over them
          for (const box of closeLocal(protect)) {
            const x = box.left / 1000 * pw, y = box.top / 1000 * ph;
            const bw = (box.right - box.left) / 1000 * pw, bh = (box.bottom - box.top) / 1000 * ph;
            context.drawImage(result, close.x + x / pw * close.width, close.y + y / ph * close.height,
              bw / pw * close.width, bh / ph * close.height, x, y, bw, bh);
          }
        },
        // The whole-photo look says what the item is, so a skirt's waistband is not filled in as a neckline
        fill: (areaDataUrl, aspectRatio) => steps.erase(areaDataUrl, aspectRatio, garment),
      };
      try {
        const { patch, used } = await editPieces(result, edit);
        resultContext.putImageData(patch, close.x, close.y);
        // What was put in is no longer to do
        left = left.map((value, p) => {
          if (!value) return 0;
          const cx = Math.floor(area.x + (p % w + 0.5) / w * area.width - close.x);
          const cy = Math.floor(area.y + (Math.floor(p / w) + 0.5) / h * area.height - close.y);
          return cx >= 0 && cy >= 0 && cx < close.width && cy < close.height && used[cy * close.width + cx] > 0.5 ? 0 : 1;
        });
      } catch (error) {
        if (!(error instanceof Error) || ![UNFILLED, MISALIGNED].includes(error.message)) throw error;
      }
      }
      // A piece the AI could not fill truthfully stays in the photo rather than being made up
      if (total(left) >= 12) throw new Error(MISALIGNED);
      return area;
    };

    const area = await fillHanger(found.hanger, found.protect);
    try {
      const again = await steps.locate(look(area, 1024));
      const onPhoto = (boxes: GridBox[]) => boxes.map(box => boxFromArea(box, area, width, height));
      const left = onPhoto(again.hanger);
      // Only a leftover piece: anything bigger than the hanger itself is a misreading of the result
      if (left.length > 0 && boxesSize(left) <= boxesSize(found.hanger)) {
        await fillHanger(left, [...found.protect, ...onPhoto(again.protect)]);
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
