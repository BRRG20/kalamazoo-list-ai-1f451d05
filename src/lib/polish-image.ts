/**
 * "Polish": a realistic, non-AI photo enhancement.
 *
 * Works directly on the photo's pixels, so fabric texture, prints, labels and
 * flaws are kept exactly as they are; nothing is redrawn. It evens out uneven
 * lighting (dark corners, gloomy shots) so the background comes up near white,
 * gives coloured fabric a gentler lift, cleans grey casts off the background,
 * and adds a little vibrance. It never makes any part of the photo darker.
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
 * How the light falls across the photo, as a smooth map (bright where the
 * light hits, darker towards the corners). Built from the background only:
 * the wall around the edges is found and followed inwards while it changes
 * smoothly; the garment (sharp change, colour, texture) is left out and its
 * lighting is filled in from the wall around it.
 */
function estimateLighting(data: Uint8ClampedArray, width: number, height: number) {
  const CELLS = 28;
  const cell = Math.max(4, Math.ceil(Math.max(width, height) / CELLS));
  const gw = Math.ceil(width / cell);
  const gh = Math.ceil(height / cell);
  const N = gw * gh;
  const val = new Float32Array(N); // 90th percentile brightness
  const sat = new Float32Array(N);
  const spread = new Float32Array(N); // texture/variation
  const valid = new Uint8Array(N);
  const hist = new Uint32Array(256);
  const stride = Math.max(1, Math.floor(cell / 10));

  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      hist.fill(0);
      let count = 0, sSum = 0, lSum = 0, l2Sum = 0;
      const x1 = Math.min(width, (gx + 1) * cell);
      const y1 = Math.min(height, (gy + 1) * cell);
      for (let y = gy * cell; y < y1; y += stride) {
        for (let x = gx * cell; x < x1; x += stride) {
          const i = (y * width + x) * 4;
          if (data[i + 3] < 16) continue;
          const r = data[i], g = data[i + 1], b = data[i + 2];
          const l = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
          hist[(l * 255) | 0]++;
          sSum += mx === 0 ? 0 : (mx - mn) / mx;
          lSum += l;
          l2Sum += l * l;
          count++;
        }
      }
      const k = gy * gw + gx;
      if (count < 6) continue;
      let acc = 0, v90 = 255;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc >= count * 0.9) { v90 = v; break; }
      }
      const mean = lSum / count;
      val[k] = v90 / 255;
      sat[k] = sSum / count;
      spread[k] = Math.sqrt(Math.max(0, l2Sum / count - mean * mean));
      valid[k] = 1;
    }
  }

  // Background-like: plain (little texture) and not strongly coloured
  const plain = (k: number) => valid[k] === 1 && sat[k] < 0.2 && spread[k] < 0.1;

  // Seeds: plain cells on the border, not much darker than the brightest of them
  let borderMax = 0;
  const isBorder = (gx: number, gy: number) => gx === 0 || gy === 0 || gx === gw - 1 || gy === gh - 1;
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    const k = gy * gw + gx;
    if (isBorder(gx, gy) && plain(k)) borderMax = Math.max(borderMax, val[k]);
  }
  const isBg = new Uint8Array(N);
  const queue: number[] = [];
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    const k = gy * gw + gx;
    if (isBorder(gx, gy) && plain(k) && val[k] >= borderMax * 0.5) {
      isBg[k] = 1;
      queue.push(k);
    }
  }
  // Follow the wall while brightness changes smoothly (lighting falloff);
  // the jump at a garment's edge stops it
  while (queue.length) {
    const k = queue.pop()!;
    const gx = k % gw, gy = (k / gw) | 0;
    const nbrs = [[gx - 1, gy], [gx + 1, gy], [gx, gy - 1], [gx, gy + 1]];
    for (const [nx, ny] of nbrs) {
      if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
      const n = ny * gw + nx;
      if (isBg[n] || !plain(n)) continue;
      if (Math.abs(val[n] - val[k]) > 0.1) continue;
      isBg[n] = 1;
      queue.push(n);
    }
  }

  let bgCount = 0;
  for (let k = 0; k < N; k++) bgCount += isBg[k];
  if (bgCount < Math.max(4, N * 0.05)) {
    // No clear background (busy scene): use a gentle overall estimate
    const vals = Array.from(val).filter((_, k) => valid[k]).sort((a, b) => a - b);
    const m = vals.length ? vals[Math.floor(vals.length * 0.75)] : 0.8;
    return () => Math.max(0.15, m);
  }

  // Fill the garment's area from the surrounding wall (smooth diffusion)
  const L = new Float32Array(N);
  let bgSum = 0;
  for (let k = 0; k < N; k++) if (isBg[k]) bgSum += val[k];
  const bgMean = bgSum / bgCount;
  for (let k = 0; k < N; k++) L[k] = isBg[k] ? val[k] : bgMean;
  const tmp = new Float32Array(N);
  for (let it = 0; it < 300; it++) {
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      const k = gy * gw + gx;
      if (isBg[k]) { tmp[k] = L[k]; continue; }
      let sum = 0, c = 0;
      if (gx > 0) { sum += L[k - 1]; c++; }
      if (gx < gw - 1) { sum += L[k + 1]; c++; }
      if (gy > 0) { sum += L[k - gw]; c++; }
      if (gy < gh - 1) { sum += L[k + gw]; c++; }
      tmp[k] = sum / c;
    }
    L.set(tmp);
  }
  // Light smoothing so cell edges never show
  for (let pass = 0; pass < 2; pass++) {
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      let sum = 0, c = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = gx + dx, ny = gy + dy;
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        sum += L[ny * gw + nx]; c++;
      }
      tmp[gy * gw + gx] = sum / c;
    }
    L.set(tmp);
  }

  // Smooth lookup between cell centres
  return (x: number, y: number) => {
    const fx = Math.min(gw - 1, Math.max(0, x / cell - 0.5));
    const fy = Math.min(gh - 1, Math.max(0, y / cell - 0.5));
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1);
    const tx = fx - x0, ty = fy - y0;
    const a = L[y0 * gw + x0] * (1 - tx) + L[y0 * gw + x1] * tx;
    const b = L[y1 * gw + x0] * (1 - tx) + L[y1 * gw + x1] * tx;
    return Math.min(1, Math.max(0.12, a * (1 - ty) + b * ty));
  };
}

/**
 * Enhance pixels in place. Never makes any part of the photo darker.
 *   1. Even out the lighting: brighten each area by what it needs to bring
 *      the background up to near white (dark corners get more, the already
 *      bright middle gets little or nothing)
 *   2. Coloured areas (the garment) get a softer lift so they keep depth
 *   3. Clean background: grey/near-white areas lose colour cast, go whiter
 *   4. Gentle vibrance on muted colours
 */
export function polishPixels(data: Uint8ClampedArray, width: number, height: number, opts: PolishOptions = {}): void {
  const level = Math.max(0, Math.min(100, opts.level ?? DEFAULT_POLISH_LEVEL)) / 100;
  const lighting = estimateLighting(data, width, height);

  const targetBg = 0.8 + 0.17 * level; // 0.80 .. 0.97
  const maxGain = 1.3 + 2.7 * level; // 1.3 .. 4 (very dark corners need a lot)

  // Soft top end so bright areas roll off instead of clipping flat white.
  // max(x, ...) guarantees nothing ever gets darker.
  const KNEE = 0.85;
  const shoulder = (y: number) => (y <= KNEE ? y : KNEE + (1 - KNEE) * (1 - Math.exp(-(y - KNEE) / (1 - KNEE))));

  const VIBRANCE = 0.08 + 0.08 * level;
  const NEUTRAL_CLEAN = 0.6 * level;
  const BG_START = 0.74 - 0.1 * level;
  const BG_STRENGTH = 0.35 + 0.4 * level;
  const BG_SAT = 0.2;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (data[i + 3] === 0) continue;
      const r0 = data[i] / 255, g0 = data[i + 1] / 255, b0 = data[i + 2] / 255;
      const max0 = Math.max(r0, g0, b0);
      const min0 = Math.min(r0, g0, b0);
      const sat0 = max0 === 0 ? 0 : (max0 - min0) / max0;
      // Strong colour = garment: softer lift
      const w = Math.min(1, sat0 / 0.45);
      const g0Gain = Math.max(1, Math.min(maxGain, targetBg / lighting(x, y)));
      const gain = 1 + (g0Gain - 1) * (1 - 0.55 * w);

      let r = Math.max(r0, shoulder(r0 * gain));
      let g = Math.max(g0, shoulder(g0 * gain));
      let b = Math.max(b0, shoulder(b0 * gain));

      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = max === 0 ? 0 : (max - min) / max;
      const lum = r * 0.299 + g * 0.587 + b * 0.114;

      // Neutral light areas (walls): remove colour cast
      if (sat < 0.12 && lum > 0.5 && NEUTRAL_CLEAN > 0) {
        const t = NEUTRAL_CLEAN * (1 - sat / 0.12) * Math.min(1, (lum - 0.5) / 0.25);
        r += (lum - r) * t;
        g += (lum - g) * t;
        b += (lum - b) * t;
      }
      // Light, low-colour areas: push towards clean white
      if (lum > BG_START && sat < BG_SAT) {
        const t = Math.min(1, ((lum - BG_START) / (1 - BG_START)) * (1 - sat / BG_SAT) * BG_STRENGTH);
        r += (1 - r) * t;
        g += (1 - g) * t;
        b += (1 - b) * t;
      }
      // Gentle vibrance for muted colours (skip near-greys)
      if (sat > 0.14) {
        const f = 1 + VIBRANCE * (1 - sat);
        const grey = r * 0.299 + g * 0.587 + b * 0.114;
        r = grey + (r - grey) * f;
        g = grey + (g - grey) * f;
        b = grey + (b - grey) * f;
      }

      data[i] = clamp255(Math.round(Math.max(r, r0) * 255));
      data[i + 1] = clamp255(Math.round(Math.max(g, g0) * 255));
      data[i + 2] = clamp255(Math.round(Math.max(b, b0) * 255));
    }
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
