/**
 * Fills a blanked-out part of a photo using only the photo's own pixels: each
 * gap is closed, from its edge inwards, with small pieces copied from the real
 * photo right next to it (lines and stripes that run into the gap are continued
 * first). Nothing is generated, so nothing can be invented.
 * `pixels` is RGBA and is changed in place; `blank` is 1 where the photo is not to be trusted.
 * With `only`, just that part of the blank area is filled; the rest of it is left alone
 * and never copied from. `noSource` marks more places never to copy from (labels, logos).
 * Returns what is still blank afterwards (1 = not filled).
 */
export function fillFromSurroundings(
  pixels: Uint8ClampedArray, blank: Uint8Array, width: number, height: number,
  only?: Uint8Array, noSource?: Uint8Array, half = 4, reach = 48,
): Uint8Array {
  const count = width * height;
  const unknown = Uint8Array.from(blank);
  const confidence = new Float32Array(count);
  const grey = new Float32Array(count);
  for (let p = 0; p < count; p++) {
    confidence[p] = unknown[p] ? 0 : 1;
    grey[p] = pixels[p * 4] * 0.299 + pixels[p * 4 + 1] * 0.587 + pixels[p * 4 + 2] * 0.114;
  }
  // Pieces are only ever copied from places the camera really saw: a piece that
  // touches the blanked area or a label (or leaves the picture) is not a source
  const stride = width + 1;
  const barred = new Int32Array(stride * (height + 1));
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * width + x, i = (y + 1) * stride + x + 1;
    barred[i] = (blank[p] || noSource?.[p] ? 1 : 0) + barred[i - 1] + barred[i - stride] - barred[i - stride - 1];
  }
  const isSource = (x: number, y: number) => {
    const x0 = x - half, y0 = y - half, x1 = x + half + 1, y1 = y + half + 1;
    if (x0 < 0 || y0 < 0 || x1 > width || y1 > height) return false;
    return barred[y1 * stride + x1] - barred[y0 * stride + x1] - barred[y1 * stride + x0] + barred[y0 * stride + x0] === 0;
  };
  // How different the real pixels around (px, py) are from the piece around (sx, sy)
  const difference = (px: number, py: number, sx: number, sy: number, limit: number) => {
    let score = 0;
    for (let dy = -half; dy <= half && score < limit; dy++) {
      const ty = py + dy;
      if (ty < 0 || ty >= height) continue;
      for (let dx = -half; dx <= half; dx++) {
        const tx = px + dx;
        if (tx < 0 || tx >= width || unknown[ty * width + tx]) continue;
        const t = (ty * width + tx) * 4, s = ((sy + dy) * width + sx + dx) * 4;
        const r = pixels[t] - pixels[s], g = pixels[t + 1] - pixels[s + 1], b = pixels[t + 2] - pixels[s + 2];
        score += r * r + g * g + b * b;
      }
    }
    return score;
  };
  const bestSource = (px: number, py: number, range: number): number => {
    let best = -1, bestScore = Infinity;
    const tryAt = (sx: number, sy: number) => {
      if (!isSource(sx, sy)) return;
      const score = difference(px, py, sx, sy, bestScore);
      if (score < bestScore) { bestScore = score; best = sy * width + sx; }
    };
    for (let sy = Math.max(half, py - range); sy <= Math.min(height - half - 1, py + range); sy += 2) {
      for (let sx = Math.max(half, px - range); sx <= Math.min(width - half - 1, px + range); sx += 2) tryAt(sx, sy);
    }
    if (best >= 0) {
      const cx = best % width, cy = (best - cx) / width;
      for (let sy = cy - 1; sy <= cy + 1; sy++) for (let sx = cx - 1; sx <= cx + 1; sx++) tryAt(sx, sy);
    }
    return best;
  };

  const wanted = (p: number) => unknown[p] === 1 && (!only || only[p] === 1);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let p = 0; p < count; p++) {
    if (!wanted(p)) continue;
    const x = p % width, y = (p - x) / width;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  // Worked out once per place on the gap's edge, and again only where a piece was just put in
  const priority = new Float32Array(count).fill(-1);
  const trust = new Float32Array(count);
  const measure = (p: number) => {
    const px = p % width, py = (p - px) / width;
    let sum = 0, area = 0, strongest = 0, isoX = 0, isoY = 0;
    for (let y = Math.max(0, py - half); y <= Math.min(height - 1, py + half); y++) {
      for (let x = Math.max(0, px - half); x <= Math.min(width - 1, px + half); x++) {
        const q = y * width + x;
        area++;
        sum += confidence[q];
        if (unknown[q] || x === 0 || y === 0 || x === width - 1 || y === height - 1) continue;
        if (unknown[q - 1] || unknown[q + 1] || unknown[q - width] || unknown[q + width]) continue;
        const gx = (grey[q + 1] - grey[q - 1]) / 2, gy = (grey[q + width] - grey[q - width]) / 2;
        const strength = gx * gx + gy * gy;
        if (strength > strongest) { strongest = strength; isoX = -gy; isoY = gx; }
      }
    }
    // Which way the gap's edge faces here
    const at = (x: number, y: number) => unknown[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))];
    let nx = at(px + 1, py) - at(px - 1, py), ny = at(px, py + 1) - at(px, py - 1);
    const length = Math.hypot(nx, ny) || 1;
    nx /= length; ny /= length;
    trust[p] = sum / area;
    // A line running into the gap here is continued before plain areas are filled
    priority[p] = trust[p] * (Math.abs(isoX * nx + isoY * ny) / 255 + 0.001);
  };

  for (;;) {
    let next = -1;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const p = y * width + x;
      if (!wanted(p)) continue;
      if (!((x > 0 && !unknown[p - 1]) || (x < width - 1 && !unknown[p + 1]) || (y > 0 && !unknown[p - width]) || (y < height - 1 && !unknown[p + width]))) continue;
      if (priority[p] < 0) measure(p);
      if (next < 0 || priority[p] > priority[next]) next = p;
    }
    if (next < 0) return unknown;
    const px = next % width, py = (next - px) / width;
    let source = bestSource(px, py, reach);
    for (let range = reach * 2; source < 0 && range < Math.max(width, height) * 2; range *= 2) source = bestSource(px, py, range);
    const sx = source % width, sy = (source - sx) / width;
    for (let dy = -half; dy <= half; dy++) {
      const ty = py + dy;
      if (ty < 0 || ty >= height) continue;
      for (let dx = -half; dx <= half; dx++) {
        const tx = px + dx;
        if (tx < 0 || tx >= width) continue;
        const t = ty * width + tx;
        if (!wanted(t)) continue;
        if (source >= 0) {
          const s = ((sy + dy) * width + sx + dx) * 4;
          pixels[t * 4] = pixels[s]; pixels[t * 4 + 1] = pixels[s + 1]; pixels[t * 4 + 2] = pixels[s + 2];
        }
        pixels[t * 4 + 3] = 255;
        grey[t] = pixels[t * 4] * 0.299 + pixels[t * 4 + 1] * 0.587 + pixels[t * 4 + 2] * 0.114;
        unknown[t] = 0;
        confidence[t] = trust[next];
      }
    }
    // What was measured near this piece is out of date now
    for (let y = Math.max(0, py - half * 2 - 1); y <= Math.min(height - 1, py + half * 2 + 1); y++) {
      priority.fill(-1, y * width + Math.max(0, px - half * 2 - 1), y * width + Math.min(width - 1, px + half * 2 + 1) + 1);
    }
  }
}
