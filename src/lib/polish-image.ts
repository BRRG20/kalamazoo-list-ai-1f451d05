/**
 * "Polish": a realistic, non-AI photo enhancement.
 *
 * Works directly on the photo's pixels, so fabric texture, prints, labels and
 * flaws are kept exactly as they are; nothing is redrawn. Steps:
 *   1. Auto levels  - stretch the tonal range from the photo's own darkest and
 *                     brightest points (gentle, capped)
 *   2. Exposure     - reads the background from the photo's edges and lifts
 *                     the photo until the background is near white (strength
 *                     set by the 0-100 level; coloured areas get a softer lift)
 *   3. Clean background - push near-white / light grey, low-colour areas
 *                     towards bright white (the product's mid-tones are untouched)
 *   4. Vibrance     - boost muted colours more than already-strong ones,
 *                     so colour pops without looking fake
 */
import { supabase } from '@/integrations/supabase/client';
import { resolveImageUrl } from '@/lib/storage-url';

const MAX_EDGE = 4096; // plenty for Shopify; keeps memory sane on phones

/** 0-100. 50 is the default; higher = brighter background and photo. */
export const DEFAULT_POLISH_LEVEL = 70;

const LEVEL_KEY = 'klmz-polish-level';
/** Last level the user picked (remembered on this device). */
export function getSavedPolishLevel(): number {
  try {
    const v = Number(localStorage.getItem(LEVEL_KEY));
    return Number.isFinite(v) && v >= 0 && v <= 100 && localStorage.getItem(LEVEL_KEY) !== null ? v : DEFAULT_POLISH_LEVEL;
  } catch {
    return DEFAULT_POLISH_LEVEL;
  }
}
export function savePolishLevel(level: number): void {
  try {
    localStorage.setItem(LEVEL_KEY, String(Math.round(level)));
  } catch {
    // storage unavailable: just don't remember it
  }
}

export interface PolishOptions {
  level?: number;
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/**
 * Enhance pixels in place. width/height are used to read the background from
 * the photo's edges (where the background almost always is).
 */
export function polishPixels(data: Uint8ClampedArray, width: number, height: number, opts: PolishOptions = {}): void {
  const level = Math.max(0, Math.min(100, opts.level ?? DEFAULT_POLISH_LEVEL)) / 100;
  const n = data.length / 4;

  // --- Measure the whole photo: luminance histogram (sampled)
  const hist = new Uint32Array(256);
  const step = Math.max(1, Math.floor(n / 400000));
  let samples = 0;
  for (let p = 0; p < n; p += step) {
    const i = p * 4;
    if (data[i + 3] < 16) continue; // ignore transparent pixels (cut-outs)
    const l = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) | 0;
    hist[l]++;
    samples++;
  }
  if (samples === 0) return;
  const percentile = (h: Uint32Array, total: number, q: number) => {
    const target = total * q;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += h[v];
      if (acc >= target) return v;
    }
    return 255;
  };

  // --- Measure the background: a band around the edges (8% of each side)
  const band = Math.max(2, Math.round(Math.min(width, height) * 0.08));
  const bgHist = new Uint32Array(256);
  let bgSamples = 0;
  const bgStep = Math.max(1, Math.floor((2 * band * (width + height)) / 60000));
  let k = 0;
  for (let y = 0; y < height; y++) {
    const edgeRow = y < band || y >= height - band;
    for (let x = 0; x < width; x++) {
      if (!edgeRow && x >= band && x < width - band) {
        x = width - band - 1; // jump to the right edge band
        continue;
      }
      if (k++ % bgStep !== 0) continue;
      const i = (y * width + x) * 4;
      if (data[i + 3] < 16) continue;
      const l = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) | 0;
      bgHist[l]++;
      bgSamples++;
    }
  }

  // 1. Gentle auto levels (capped so it never looks over-processed)
  const lo = Math.min(percentile(hist, samples, 0.005), 35);
  const hi = Math.max(percentile(hist, samples, 0.995), 215);
  const range = Math.max(1, hi - lo);
  const levels = (v: number) => Math.min(1, Math.max(0, (v - lo) / range));

  // 2. Exposure: lift until the background is near white. Typical background
  //    brightness = median of the edge band. Strength set by `level`.
  const bgMedian = bgSamples > 0 ? levels(percentile(bgHist, bgSamples, 0.5)) : levels(percentile(hist, samples, 0.5));
  const targetBg = 0.78 + 0.19 * level; // 0.78 .. 0.97
  const maxGain = 1.15 + 1.45 * level; // 1.15 .. 2.6
  let gain = bgMedian > 0.02 ? targetBg / bgMedian : maxGain;
  gain = Math.max(1, Math.min(maxGain, gain));

  // Soft shoulder so bright areas roll off instead of clipping flat
  const KNEE = 0.82;
  const expose = (x: number) => {
    const y = x * gain;
    if (y <= KNEE) return y;
    return KNEE + (1 - KNEE) * (1 - Math.exp(-(y - KNEE) / (1 - KNEE)));
  };

  // Two curves: full lift (neutral areas, i.e. the background) and a softer
  // lift for strongly coloured areas, so dark coloured fabric keeps its depth
  // instead of turning flat and neon. Pixels blend between them by saturation.
  const lut = new Uint8ClampedArray(256);
  const lutSoft = new Uint8ClampedArray(256);
  const fullGain = gain;
  for (let v = 0; v < 256; v++) lut[v] = Math.round(expose(levels(v)) * 255);
  gain = 1 + (fullGain - 1) * 0.45;
  for (let v = 0; v < 256; v++) lutSoft[v] = Math.round(expose(levels(v)) * 255);
  gain = fullGain;
  const NEUTRAL_CLEAN = 0.65 * level; // remove colour cast from near-grey light areas

  // 3. Background clean-up + 4. vibrance
  const VIBRANCE = 0.1 + 0.08 * level;
  const BG_START = 0.74 - 0.12 * level; // brighter setting cleans greyer backgrounds
  const BG_STRENGTH = 0.45 + 0.4 * level;
  const BG_SAT = 0.24;

  for (let p = 0; p < n; p++) {
    const i = p * 4;
    if (data[i + 3] === 0) continue;
    const r0 = data[i], g0 = data[i + 1], b0 = data[i + 2];
    const max0 = r0 > g0 ? (r0 > b0 ? r0 : b0) : g0 > b0 ? g0 : b0;
    const min0 = r0 < g0 ? (r0 < b0 ? r0 : b0) : g0 < b0 ? g0 : b0;
    const sat0 = max0 === 0 ? 0 : (max0 - min0) / max0;
    const w = Math.min(1, sat0 / 0.45); // 0 = neutral (full lift), 1 = vivid (soft lift)
    let r = lut[r0] * (1 - w) + lutSoft[r0] * w;
    let g = lut[g0] * (1 - w) + lutSoft[g0] * w;
    let b = lut[b0] * (1 - w) + lutSoft[b0] * w;

    const max = r > g ? (r > b ? r : b) : g > b ? g : b;
    const min = r < g ? (r < b ? r : b) : g < b ? g : b;
    const sat = max === 0 ? 0 : (max - min) / max;
    const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;

    // Neutral, light areas (typically the wall/background): remove colour cast
    if (sat < 0.12 && lum > 0.5 && NEUTRAL_CLEAN > 0) {
      const t = NEUTRAL_CLEAN * (1 - sat / 0.12) * Math.min(1, (lum - 0.5) / 0.25);
      const grey = lum * 255;
      r += (grey - r) * t;
      g += (grey - g) * t;
      b += (grey - b) * t;
    }

    if (lum > BG_START && sat < BG_SAT) {
      const t = Math.min(1, ((lum - BG_START) / (1 - BG_START)) * (1 - sat / BG_SAT) * BG_STRENGTH);
      r += (255 - r) * t;
      g += (255 - g) * t;
      b += (255 - b) * t;
    }

    // Skip near-neutral greys/whites so backgrounds don't pick up a colour cast
    if (sat > 0.14) {
      const f = 1 + VIBRANCE * (1 - sat);
      const grey = r * 0.299 + g * 0.587 + b * 0.114;
      r = grey + (r - grey) * f;
      g = grey + (g - grey) * f;
      b = grey + (b - grey) * f;
    }

    data[i] = clamp255(r);
    data[i + 1] = clamp255(g);
    data[i + 2] = clamp255(b);
  }
}

/** Download a stored photo, polish it, upload the result. Returns the new storage URL. */
export async function polishStoredImage(imageUrl: string, batchId: string, level = DEFAULT_POLISH_LEVEL): Promise<string> {
  const signed = await resolveImageUrl(imageUrl);
  const res = await fetch(signed);
  if (!res.ok) throw new Error(`Could not load photo (${res.status})`);
  const blob = await res.blob();
  const isPng = blob.type === 'image/png';

  const bitmap = await createImageBitmap(blob);
  const ratio = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const w = Math.round(bitmap.width * ratio);
  const h = Math.round(bitmap.height * ratio);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas not available');
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();

  const imageData = ctx.getImageData(0, 0, w, h);
  polishPixels(imageData.data, w, h, { level });
  ctx.putImageData(imageData, 0, 0);

  const mime = isPng ? 'image/png' : 'image/jpeg';
  const out = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, mime, 0.92));
  canvas.width = 1;
  canvas.height = 1;
  if (!out) throw new Error('Could not create the polished photo');

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error('You must be logged in');
  const path = `${user.id}/${batchId || 'edits'}/polish-${crypto.randomUUID()}.${isPng ? 'png' : 'jpg'}`;
  const { error } = await supabase.storage
    .from('product-images')
    .upload(path, out, { contentType: mime, upsert: false });
  if (error) throw new Error(`Upload failed: ${error.message}`);
  return supabase.storage.from('product-images').getPublicUrl(path).data.publicUrl;
}

/** Polish one image row: creates the new photo and points the row at it. */
export async function polishImageRow(imageId: string, imageUrl: string, batchId: string, level = DEFAULT_POLISH_LEVEL): Promise<string> {
  const newUrl = await polishStoredImage(imageUrl, batchId, level);
  const { error } = await supabase.from('images').update({ url: newUrl, thumb_url: null }).eq('id', imageId);
  if (error) throw new Error(`Could not save: ${error.message}`);
  return newUrl;
}

/** Put an image row back to an earlier photo (undo). */
export async function restoreImageRow(imageId: string, url: string): Promise<boolean> {
  const { error } = await supabase.from('images').update({ url, thumb_url: null }).eq('id', imageId);
  return !error;
}

/**
 * Polish several photos one after another (keeps the phone responsive).
 * Returns what changed, for undo.
 */
export async function polishMany(
  items: { id: string; url: string }[],
  batchId: string,
  onEach?: (done: number, total: number, item: { id: string; originalUrl: string; newUrl: string } | null) => void,
  level = DEFAULT_POLISH_LEVEL
): Promise<{ changed: { id: string; originalUrl: string; newUrl: string }[]; failed: number }> {
  const changed: { id: string; originalUrl: string; newUrl: string }[] = [];
  let failed = 0;
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    try {
      const newUrl = await polishImageRow(it.id, it.url, batchId, level);
      const entry = { id: it.id, originalUrl: it.url, newUrl };
      changed.push(entry);
      onEach?.(k + 1, items.length, entry);
    } catch (err) {
      console.error('[polish] failed for', it.id, err);
      failed++;
      onEach?.(k + 1, items.length, null);
    }
    // let the page breathe between photos
    await new Promise(r => setTimeout(r, 0));
  }
  return { changed, failed };
}

// ---------------------------------------------------------------------------
// Live preview (small copy, fast enough to follow a slider)
// ---------------------------------------------------------------------------
const previewSourceCache = new Map<string, Promise<ImageBitmap>>();

async function loadPreviewSource(imageUrl: string, maxEdge: number): Promise<ImageBitmap> {
  const key = `${imageUrl}|${maxEdge}`;
  let p = previewSourceCache.get(key);
  if (!p) {
    p = (async () => {
      const signed = await resolveImageUrl(imageUrl);
      const res = await fetch(signed);
      if (!res.ok) throw new Error(`Could not load photo (${res.status})`);
      const full = await createImageBitmap(await res.blob());
      const ratio = Math.min(1, maxEdge / Math.max(full.width, full.height));
      if (ratio === 1) return full;
      const small = await createImageBitmap(full, {
        resizeWidth: Math.round(full.width * ratio),
        resizeHeight: Math.round(full.height * ratio),
        resizeQuality: 'medium',
      });
      full.close?.();
      return small;
    })();
    previewSourceCache.set(key, p);
    p.catch(() => previewSourceCache.delete(key));
    // keep the cache small
    if (previewSourceCache.size > 12) {
      const first = previewSourceCache.keys().next().value;
      if (first) previewSourceCache.delete(first);
    }
  }
  return p;
}

/** Polished preview of a photo at a given level, as a data URL (not saved). */
export async function polishPreview(imageUrl: string, level: number, maxEdge = 1000): Promise<string> {
  const src = await loadPreviewSource(imageUrl, maxEdge);
  const canvas = document.createElement('canvas');
  canvas.width = src.width;
  canvas.height = src.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas not available');
  ctx.drawImage(src, 0, 0);
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  polishPixels(imageData.data, canvas.width, canvas.height, { level });
  ctx.putImageData(imageData, 0, 0);
  return canvas.toDataURL('image/jpeg', 0.85);
}
