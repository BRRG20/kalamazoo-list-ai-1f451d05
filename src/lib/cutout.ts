/**
 * Maths for cutting an item out of its own photo. Nothing here draws or invents
 * pixels: it only decides, per pixel, how much of the original photo to keep.
 */
export type Shadow = 'none' | 'light' | 'medium' | 'harsh';

/** The cut-out model looks at a 320x320 picture. */
export const MODEL_SIZE = 320;
/** Edges are worked out on a copy this many pixels long, then scaled to the full photo. */
export const WORK_SIZE = 1024;
/** Below this share of the photo, nothing worth keeping was found. */
export const MIN_ITEM_SHARE = 0.01;

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

/** RGBA pixels no larger than the model's square -> the numbers the model reads (unused area stays zero). */
export function modelInput(pixels: Uint8ClampedArray, width: number, height: number): Float32Array {
  const plane = MODEL_SIZE * MODEL_SIZE;
  const input = new Float32Array(3 * plane);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from = (y * width + x) * 4;
      const to = y * MODEL_SIZE + x;
      for (let c = 0; c < 3; c++) input[c * plane + to] = (pixels[from + c] / 255 - MEAN[c]) / STD[c];
    }
  }
  return input;
}

/** The model's answer -> "how much item is here", 0 to 1, for the used width x height corner. */
export function roughMask(output: ArrayLike<number>, width: number, height: number): Float32Array {
  let low = Infinity;
  let high = -Infinity;
  for (let i = 0; i < output.length; i++) {
    if (output[i] < low) low = output[i];
    if (output[i] > high) high = output[i];
  }
  const range = high - low || 1;
  const mask = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) mask[y * width + x] = (output[y * MODEL_SIZE + x] - low) / range;
  }
  return mask;
}

/** Average of the square of pixels within `radius` of each pixel. */
export function boxMean(source: ArrayLike<number>, width: number, height: number, radius: number): Float64Array {
  const rows = new Float64Array(width * height);
  const sums = new Float64Array(Math.max(width, height) + 1);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) sums[x + 1] = sums[x] + source[row + x];
    for (let x = 0; x < width; x++) {
      const from = Math.max(0, x - radius);
      const to = Math.min(width, x + radius + 1);
      rows[row + x] = (sums[to] - sums[from]) / (to - from);
    }
  }
  const result = new Float64Array(width * height);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) sums[y + 1] = sums[y] + rows[y * width + x];
    for (let y = 0; y < height; y++) {
      const from = Math.max(0, y - radius);
      const to = Math.min(height, y + radius + 1);
      result[y * width + x] = (sums[to] - sums[from]) / (to - from);
    }
  }
  return result;
}

/**
 * Snap the model's soft, low-detail mask onto the real edges in the photo
 * (a colour guided filter), so the cut follows the item and leaves no rim of wall.
 * Returns 0 (background) to 1 (keep the original pixel).
 */
export function sharpEdges(pixels: Uint8ClampedArray, mask: Float32Array, width: number, height: number): Float32Array {
  const count = width * height;
  const radius = Math.max(2, Math.round(Math.max(width, height) / 128));
  const eps = 1e-3;
  const channel = [new Float64Array(count), new Float64Array(count), new Float64Array(count)];
  for (let i = 0; i < count; i++) {
    channel[0][i] = pixels[i * 4] / 255;
    channel[1][i] = pixels[i * 4 + 1] / 255;
    channel[2][i] = pixels[i * 4 + 2] / 255;
  }
  const mean = (values: ArrayLike<number>) => boxMean(values, width, height, radius);
  const product = (a: ArrayLike<number>, b: ArrayLike<number>) => {
    const out = new Float64Array(count);
    for (let i = 0; i < count; i++) out[i] = a[i] * b[i];
    return out;
  };
  const meanI = channel.map(mean);
  const meanP = mean(mask);
  const cov = channel.map((values, c) => {
    const out = mean(product(values, mask));
    for (let i = 0; i < count; i++) out[i] -= meanI[c][i] * meanP[i];
    return out;
  });
  const variance = (a: number, b: number) => {
    const out = mean(product(channel[a], channel[b]));
    for (let i = 0; i < count; i++) out[i] -= meanI[a][i] * meanI[b][i];
    return out;
  };
  const rr = variance(0, 0), rg = variance(0, 1), rb = variance(0, 2);
  const gg = variance(1, 1), gb = variance(1, 2), bb = variance(2, 2);
  const a0 = new Float64Array(count), a1 = new Float64Array(count), a2 = new Float64Array(count), b = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const r = rr[i] + eps, g = gg[i] + eps, bl = bb[i] + eps;
    const i00 = g * bl - gb[i] * gb[i];
    const i01 = gb[i] * rb[i] - rg[i] * bl;
    const i02 = rg[i] * gb[i] - g * rb[i];
    const i11 = r * bl - rb[i] * rb[i];
    const i12 = rb[i] * rg[i] - r * gb[i];
    const i22 = r * g - rg[i] * rg[i];
    const det = r * i00 + rg[i] * i01 + rb[i] * i02;
    a0[i] = (i00 * cov[0][i] + i01 * cov[1][i] + i02 * cov[2][i]) / det;
    a1[i] = (i01 * cov[0][i] + i11 * cov[1][i] + i12 * cov[2][i]) / det;
    a2[i] = (i02 * cov[0][i] + i12 * cov[1][i] + i22 * cov[2][i]) / det;
    b[i] = meanP[i] - a0[i] * meanI[0][i] - a1[i] * meanI[1][i] - a2[i] * meanI[2][i];
  }
  const m0 = mean(a0), m1 = mean(a1), m2 = mean(a2), mb = mean(b);
  const keep = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const value = m0[i] * channel[0][i] + m1[i] * channel[1][i] + m2[i] * channel[2][i] + mb[i];
    // A narrow band around "half item" becomes the edge; everything else is fully kept or fully white.
    keep[i] = Math.min(1, Math.max(0, (value - 0.35) / 0.3));
  }
  return keep;
}

/** Share of the photo that is kept as the item. */
export function itemShare(keep: Float32Array): number {
  let total = 0;
  for (let i = 0; i < keep.length; i++) total += keep[i];
  return keep.length ? total / keep.length : 0;
}

/** Refuse a cut-out that found nothing, rather than saving a blank white photo. */
export function assertItemFound(keep: Float32Array): void {
  if (itemShare(keep) < MIN_ITEM_SHARE) {
    throw new Error('No item was found in this photo, so it was left unchanged.');
  }
}

const CLOSE_UP = 'This photo looks like a close-up with no plain background to remove, so it was left unchanged.';

const UNCLEAR_EDGE = 'The item could not be separated cleanly from its background, so this photo was left unchanged.';

function median(histogram: Uint32Array, total: number): number {
  let seen = 0;
  for (let i = 0; i < histogram.length; i++) {
    seen += histogram[i];
    if (seen * 2 >= total) return i / (histogram.length - 1);
  }
  return 0;
}

export interface BackdropStats {
  /** Share of the photo kept as the item. */
  item: number;
  /** Share of the photo that would be turned white. */
  removed: number;
  /** Share of the removed area whose colour differs from the rest of it. */
  otherColour: number;
  /** Average width, in working pixels, of the part-kept band along the cut: wide means the cut follows no real edge. */
  edgeWidth: number;
  /** Share of the removed area (away from the item) that has detail in it: seams, lace, print, outlines. */
  detailed: number;
}

/** What the area about to be turned white looks like. */
export function backdropStats(pixels: Uint8ClampedArray, keep: Float32Array, width: number, height: number): BackdropStats {
  const BINS = 256;
  const redBins = new Uint32Array(BINS), greenBins = new Uint32Array(BINS);
  const count = width * height;
  const brightness = new Float32Array(count);
  let total = 0;
  for (let i = 0; i < count; i++) {
    const r = pixels[i * 4], g = pixels[i * 4 + 1], b = pixels[i * 4 + 2];
    const sum = r + g + b + 1e-6;
    brightness[i] = sum / 765;
    if (keep[i] >= 0.05) continue;
    total++;
    redBins[Math.round((r / sum) * (BINS - 1))]++;
    greenBins[Math.round((g / sum) * (BINS - 1))]++;
  }
  const red = median(redBins, total), green = median(greenBins, total);
  const shadeBins = new Uint32Array(BINS);
  for (let i = 0; i < count; i++) if (keep[i] < 0.05) shadeBins[Math.round(Math.min(1, brightness[i]) * (BINS - 1))]++;
  const shade = median(shadeBins, total);
  let otherColour = 0;
  for (let i = 0; i < count; i++) {
    if (keep[i] >= 0.05) continue;
    // Much darker or lighter than the backdrop: a black garment on a white wall must not count as wall
    if (Math.abs(brightness[i] - shade) > 0.3) { otherColour++; continue; }
    if (brightness[i] <= 0.15) continue; // hue is unreliable in near-black
    const sum = brightness[i] * 765;
    if (Math.max(Math.abs(pixels[i * 4] / sum - red), Math.abs(pixels[i * 4 + 1] / sum - green)) > 0.08) otherColour++;
  }
  // Detail = brightness changing quickly, looked for away from the item's own edge
  const smooth = boxMean(brightness, width, height, 1);
  const nearItem = boxMean(keep, width, height, Math.max(2, Math.round(Math.max(width, height) / 80)));
  let interior = 0, detailed = 0, soft = 0, crossings = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      if (keep[i] > 0.1 && keep[i] < 0.9) soft++;
      if ((keep[i] >= 0.5) !== (keep[i + 1] >= 0.5) || (keep[i] >= 0.5) !== (keep[i + width] >= 0.5)) crossings++;
      if (nearItem[i] >= 0.002) continue;
      interior++;
      const dx = (smooth[i + 1] - smooth[i - 1]) / 2, dy = (smooth[i + width] - smooth[i - width]) / 2;
      if (dx * dx + dy * dy > 0.04 * 0.04) detailed++;
    }
  }
  return {
    item: itemShare(keep),
    removed: total / count,
    otherColour: total ? otherColour / total : 0,
    edgeWidth: crossings ? soft / crossings : 0,
    detailed: interior ? detailed / interior : 0,
  };
}

/**
 * The cut-out model picks "the thing that stands out". On a close-up that is
 * the label, and on white lace against a white wall it is the hanger: the
 * garment itself would be wiped white. A real backdrop (wall, sheet) is plain,
 * so refuse when the item found is tiny or what would be removed is patterned
 * or has detail in it. Refusing keeps the seller's original photo.
 */
export function assertPlainBackdrop(stats: BackdropStats): void {
  if (stats.removed < 0.02 || stats.item < 0.08 || stats.otherColour > 0.08 || stats.detailed > 0.018) {
    throw new Error(CLOSE_UP);
  }
  // Real photos measured 1 to 4; a cut through the middle of a garment measured 11
  if (stats.edgeWidth > 6) throw new Error(UNCLEAR_EDGE);
}

/** Thrown when a photo shows no background at all (a label or fabric close-up): there is nothing to whiten. */
export class NoBackgroundError extends Error {
  constructor() {
    super('This photo has no plain light background showing, so there was nothing to whiten.');
    this.name = 'NoBackgroundError';
  }
}

/**
 * Careful mode, for a photo the normal cut-out is unsafe on. Instead of
 * trusting the model's outline, only whiten area that is all of: called
 * background by the model, plain (no seams, lace or print), the colour of the
 * backdrop at the photo's edge, and joined to that edge. Anything else keeps
 * its original pixels, so the worst case is a patch of backdrop left as it was.
 * The backdrop must be a light wall, so a dark garment that fills the edge of
 * a close-up is never mistaken for it.
 * Throws NoBackgroundError when nothing qualifies.
 */
export function carefulKeep(pixels: Uint8ClampedArray, keep: Float32Array, width: number, height: number): Float32Array {
  const count = width * height;
  const brightness = new Float32Array(count);
  for (let i = 0; i < count; i++) brightness[i] = (pixels[i * 4] + pixels[i * 4 + 1] + pixels[i * 4 + 2]) / 765;
  const smooth = boxMean(brightness, width, height, 1);
  const flat = new Uint8Array(count);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const dx = (smooth[i + (x < width - 1 ? 1 : 0)] - smooth[i - (x > 0 ? 1 : 0)]) / 2;
      const dy = (smooth[i + (y < height - 1 ? width : 0)] - smooth[i - (y > 0 ? width : 0)]) / 2;
      if (keep[i] < 0.5 && dx * dx + dy * dy <= 0.015 * 0.015) flat[i] = 1;
    }
  }
  // Fabric has weave and folds, a wall does not: only count a pixel as plain when everything around it is flat too
  const REACH = Math.max(2, Math.round(Math.max(width, height) / 250));
  const calm = boxMean(flat, width, height, REACH);
  const plain = new Uint8Array(count);
  for (let i = 0; i < count; i++) if (flat[i] && calm[i] > 0.97) plain[i] = 1;
  // The backdrop's colour, measured in a band along the photo's edge
  const band = Math.max(2, Math.round(Math.min(width, height) * 0.03));
  const bins = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  let inBand = 0, plainInBand = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x >= band && x < width - band && y >= band && y < height - band) continue;
      inBand++;
      const i = y * width + x;
      const r = pixels[i * 4], g = pixels[i * 4 + 1], b = pixels[i * 4 + 2];
      // Sellers shoot against a light wall: a dark or coloured area at the edge is garment, not backdrop
      if (!plain[i] || Math.min(r, g, b) < 150 || Math.max(r, g, b) - Math.min(r, g, b) > 40) continue;
      plainInBand++;
      for (let c = 0; c < 3; c++) bins[c][pixels[i * 4 + c]]++;
    }
  }
  if (plainInBand < inBand * 0.15) throw new NoBackgroundError();
  const wall = bins.map(bin => Math.round(median(bin, plainInBand) * 255));

  // Spread inwards from the edge through plain, backdrop-coloured pixels only
  const TOLERANCE = 18;
  const sameColour = (i: number) => keep[i] < 0.5
    && Math.abs(pixels[i * 4] - wall[0]) <= TOLERANCE
    && Math.abs(pixels[i * 4 + 1] - wall[1]) <= TOLERANCE
    && Math.abs(pixels[i * 4 + 2] - wall[2]) <= TOLERANCE;
  const matches = (i: number) => plain[i] === 1 && sameColour(i);
  const removed = new Uint8Array(count);
  const queue = new Int32Array(count);
  let head = 0, tail = 0;
  const visit = (i: number) => { if (!removed[i] && matches(i)) { removed[i] = 1; queue[tail++] = i; } };
  for (let x = 1; x < width - 1; x++) { visit(width + x); visit((height - 2) * width + x); }
  for (let y = 1; y < height - 1; y++) { visit(y * width + 1); visit(y * width + width - 2); }
  while (head < tail) {
    const i = queue[head++];
    const x = i % width, y = (i - x) / width;
    if (x > 1) visit(i - 1);
    if (x < width - 2) visit(i + 1);
    if (y > 1) visit(i - width);
    if (y < height - 2) visit(i + width);
  }
  // The outermost row and column take their neighbour's answer
  for (let x = 0; x < width; x++) { removed[x] = removed[width + Math.min(Math.max(x, 1), width - 2)]; removed[(height - 1) * width + x] = removed[(height - 2) * width + Math.min(Math.max(x, 1), width - 2)]; }
  for (let y = 0; y < height; y++) { removed[y * width] = removed[y * width + 1]; removed[y * width + width - 1] = removed[y * width + width - 2]; }
  if (tail < count * 0.005) throw new NoBackgroundError();
  // "Plain" stops a few pixels short of the item: take the cut up to it through backdrop-coloured pixels
  const near = boxMean(removed, width, height, REACH);
  for (let i = 0; i < count; i++) if (!removed[i] && near[i] > 0 && sameColour(i)) removed[i] = 1;

  const soft = boxMean(removed, width, height, 1); // one-pixel soft edge, no hard steps
  const result = new Float32Array(count);
  for (let i = 0; i < count; i++) result[i] = 1 - Math.min(1, soft[i]);
  return result;
}

const SHADOW_STRENGTH: Record<Shadow, number> = { none: 0, light: 0.14, medium: 0.26, harsh: 0.4 };

/** A soft grey shadow just below the item, as darkness 0 to 1; null when no shadow was asked for. */
export function dropShadow(keep: Float32Array, width: number, height: number, shadow: Shadow): Float32Array | null {
  const strength = SHADOW_STRENGTH[shadow];
  if (!strength) return null;
  const drop = Math.max(1, Math.round(height * 0.012));
  const shifted = new Float32Array(width * height);
  for (let y = drop; y < height; y++) shifted.set(keep.subarray((y - drop) * width, (y - drop + 1) * width), y * width);
  const radius = Math.max(1, Math.round(height * 0.012));
  const soft = boxMean(boxMean(shifted, width, height, radius), width, height, radius);
  const result = new Float32Array(width * height);
  for (let i = 0; i < result.length; i++) result[i] = soft[i] * strength;
  return result;
}
