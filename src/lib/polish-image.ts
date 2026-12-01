/**
 * "Polish": a realistic, non-AI photo enhancement.
 *
 * Works directly on the photo's pixels, so fabric texture, prints, labels and
 * flaws are kept exactly as they are; nothing is redrawn. Steps:
 *   1. Auto levels  - stretch the tonal range from the photo's own darkest and
 *                     brightest points (gentle, capped)
 *   2. Brighten     - lift the midtones if the photo is on the dark side
 *   3. Clean background - push near-white / light grey, low-colour areas
 *                     towards bright white (the product's mid-tones are untouched)
 *   4. Vibrance     - boost muted colours more than already-strong ones,
 *                     so colour pops without looking fake
 */
import { supabase } from '@/integrations/supabase/client';
import { resolveImageUrl } from '@/lib/storage-url';

const MAX_EDGE = 4096; // plenty for Shopify; keeps memory sane on phones

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/** Enhance pixels in place. */
export function polishPixels(data: Uint8ClampedArray): void {
  const n = data.length / 4;

  // --- Measure: luminance histogram (sample for speed on big photos)
  const hist = new Uint32Array(256);
  const step = Math.max(1, Math.floor(n / 400000));
  let samples = 0;
  let lumSum = 0;
  for (let p = 0; p < n; p += step) {
    const i = p * 4;
    if (data[i + 3] < 16) continue; // ignore transparent pixels (cut-outs)
    const l = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) | 0;
    hist[l]++;
    lumSum += l;
    samples++;
  }
  if (samples === 0) return;

  const percentile = (q: number) => {
    const target = samples * q;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= target) return v;
    }
    return 255;
  };
  // Gentle, capped stretch so it never looks over-processed
  const lo = Math.min(percentile(0.005), 35);
  const hi = Math.max(percentile(0.995), 215);
  const range = Math.max(1, hi - lo);

  // Brighten: aim the average towards a bright, product-photo level (only ever lifts)
  const meanAfterLevels = Math.min(0.99, Math.max(0.01, ((lumSum / samples) - lo) / range));
  const targetMean = 0.58;
  let gamma = 1;
  if (meanAfterLevels < targetMean) {
    gamma = Math.log(targetMean) / Math.log(meanAfterLevels);
    gamma = Math.max(0.72, Math.min(1, gamma));
  }

  // Tone curve lookup: levels + brighten
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    const x = Math.min(1, Math.max(0, (v - lo) / range));
    lut[v] = Math.round(Math.pow(x, gamma) * 255);
  }

  const VIBRANCE = 0.28; // max extra saturation for the most muted colours
  const BG_START = 0.72; // brightness where background clean-up begins
  const BG_STRENGTH = 0.6;

  for (let p = 0; p < n; p++) {
    const i = p * 4;
    if (data[i + 3] === 0) continue;
    let r = lut[data[i]];
    let g = lut[data[i + 1]];
    let b = lut[data[i + 2]];

    const max = r > g ? (r > b ? r : b) : g > b ? g : b;
    const min = r < g ? (r < b ? r : b) : g < b ? g : b;
    const sat = max === 0 ? 0 : (max - min) / max;
    const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;

    // Clean, bright background: only light, low-colour pixels
    if (lum > BG_START && sat < 0.18) {
      const t = ((lum - BG_START) / (1 - BG_START)) * (1 - sat / 0.18) * BG_STRENGTH;
      r += (255 - r) * t;
      g += (255 - g) * t;
      b += (255 - b) * t;
    }

    // Vibrance: lift muted colours more than vivid ones; skip near-neutral greys
    if (sat > 0.06) {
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
export async function polishStoredImage(imageUrl: string, batchId: string): Promise<string> {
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
  polishPixels(imageData.data);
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
export async function polishImageRow(imageId: string, imageUrl: string, batchId: string): Promise<string> {
  const newUrl = await polishStoredImage(imageUrl, batchId);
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
  onEach?: (done: number, total: number, item: { id: string; originalUrl: string; newUrl: string } | null) => void
): Promise<{ changed: { id: string; originalUrl: string; newUrl: string }[]; failed: number }> {
  const changed: { id: string; originalUrl: string; newUrl: string }[] = [];
  let failed = 0;
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    try {
      const newUrl = await polishImageRow(it.id, it.url, batchId);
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
