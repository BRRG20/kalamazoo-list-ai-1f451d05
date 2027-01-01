import { describe, expect, test } from 'bun:test';
import { assertItemFound, assertPlainBackdrop, backdropStats, carefulKeep, dropShadow, sharpEdges, type BackdropStats } from '../../../src/lib/cutout';

/** A 64x64 photo: a dark item (columns and rows 20-43) on a light wall. */
function photo(paint?: (x: number, y: number) => [number, number, number] | null) {
  const size = 64;
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const item = x >= 20 && x < 44 && y >= 20 && y < 44;
      const colour = paint?.(x, y) ?? (item ? [40, 40, 60] : [235, 232, 228]);
      pixels.set([...colour, 255], (y * size + x) * 4);
    }
  }
  return { pixels, size };
}
const at = (x: number, y: number) => y * 64 + x;

describe('cutting an item out of its own photo', () => {
  test('a soft, slightly misplaced mask is snapped onto the real edge of the item', () => {
    const { pixels, size } = photo();
    const mask = new Float32Array(size * size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        // the model's blurry guess, one pixel too far right
        const distance = Math.max(Math.abs(x - 33), Math.abs(y - 32));
        mask[at(x, y)] = Math.min(1, Math.max(0, (15 - distance) / 6));
      }
    }
    const keep = sharpEdges(pixels, mask, size, size);
    const partKept = (values: Float32Array) => Array.from({ length: size }, (_, x) => values[at(x, 32)]).filter(v => v > 0.1 && v < 0.9).length;
    expect(keep[at(32, 32)]).toBe(1); // middle of the item: original pixel kept
    expect(keep[at(5, 5)]).toBe(0); // wall: white
    expect(keep[at(23, 32)]).toBeGreaterThan(0.9); // just inside the real edge
    expect(keep[at(16, 32)]).toBeLessThan(0.1); // just outside it
    expect(keep[at(46, 32)]).toBeLessThan(0.1); // wall the guess had wrongly included
    expect(partKept(keep)).toBeLessThan(partKept(mask)); // the edge is crisper than the guess
  });

  test('a photo where nothing is found is refused, not saved as a blank white image', () => {
    expect(() => assertItemFound(new Float32Array(100))).toThrow('left unchanged');
    expect(() => assertItemFound(new Float32Array(100).fill(1))).not.toThrow();
  });

  const good: BackdropStats = { item: 0.4, removed: 0.6, otherColour: 0, detailed: 0, edgeWidth: 2 };
  test('a garment on a plain wall is accepted', () => {
    expect(() => assertPlainBackdrop(good)).not.toThrow();
  });
  test('a label close-up is refused so the garment around the label is not wiped white', () => {
    expect(() => assertPlainBackdrop({ ...good, item: 0.03, removed: 0.97 })).toThrow('close-up');
    expect(() => assertPlainBackdrop({ ...good, otherColour: 0.4 })).toThrow('close-up');
    expect(() => assertPlainBackdrop({ ...good, detailed: 0.05 })).toThrow('close-up');
    expect(() => assertPlainBackdrop({ ...good, item: 0.99, removed: 0.01 })).toThrow('close-up');
  });
  test('a cut that runs through the middle of a garment is refused', () => {
    expect(() => assertPlainBackdrop({ ...good, edgeWidth: 11 })).toThrow('left unchanged');
  });

  test('a plain wall measures as plain; lace or print in the removed area measures as detailed', () => {
    const keep = new Float32Array(64 * 64);
    for (let y = 20; y < 44; y++) for (let x = 20; x < 44; x++) keep[at(x, y)] = 1;
    const wall = photo();
    const plain = backdropStats(wall.pixels, keep, 64, 64);
    expect(plain.detailed).toBe(0);
    expect(plain.otherColour).toBe(0);
    expect(plain.item).toBeCloseTo(0.14, 2);
    expect(() => assertPlainBackdrop(plain)).not.toThrow();

    const lace = photo((x, y) => (x >= 20 && x < 44 && y >= 20 && y < 44) ? null : ((Math.floor(x / 6) + Math.floor(y / 6)) % 2 ? [250, 250, 250] : [150, 150, 150]));
    expect(backdropStats(lace.pixels, keep, 64, 64).detailed).toBeGreaterThan(0.2);
    const print = photo((x, y) => (x >= 20 && x < 44 && y >= 20 && y < 44) ? null : (x < 32 ? [235, 120, 110] : [250, 240, 235]));
    expect(backdropStats(print.pixels, keep, 64, 64).otherColour).toBeGreaterThan(0.3);
  });

  test('a black garment about to be wiped along with a white wall is measured as not plain, so it is not removed', () => {
    const keep = new Float32Array(64 * 64);
    for (let y = 20; y < 30; y++) for (let x = 20; x < 44; x++) keep[at(x, y)] = 1; // the model kept only the collar
    const tee = photo((x, y) => (y >= 30 ? [20, 20, 22] : null));
    const stats = backdropStats(tee.pixels, keep, 64, 64);
    expect(stats.otherColour).toBeGreaterThan(0.3);
    expect(() => assertPlainBackdrop(stats)).toThrow();
    const careful = carefulKeep(tee.pixels, keep, 64, 64);
    expect(careful[at(32, 50)]).toBe(1);
    expect(careful[at(2, 2)]).toBe(0);
  });
  test('careful mode whitens plain wall joined to the edge and never the item, even where the model got the item wrong', () => {
    const wall = photo();
    const wrong = new Float32Array(64 * 64); // the model found nothing: it would wipe the whole photo
    const keep = carefulKeep(wall.pixels, wrong, 64, 64);
    expect(keep[at(2, 2)]).toBe(0);
    expect(keep[at(60, 30)]).toBe(0);
    expect(keep[at(32, 32)]).toBe(1);
  });
  test('careful mode finds nothing to whiten on a close-up: no plain backdrop at the edge, or a dark surround around a label', () => {
    const busy = photo(x => (x % 4 < 2 ? [250, 250, 250] : [60, 60, 60]));
    expect(() => carefulKeep(busy.pixels, new Float32Array(64 * 64), 64, 64)).toThrow('nothing to whiten');
    const dark = photo((x, y) => (x >= 20 && x < 44 && y >= 20 && y < 44) ? [240, 240, 240] : [25, 25, 25]);
    expect(() => carefulKeep(dark.pixels, new Float32Array(64 * 64), 64, 64)).toThrow('nothing to whiten');
  });

  test('a shadow is only added when asked for, below the item', () => {
    const keep = new Float32Array(64 * 64);
    for (let y = 20; y < 44; y++) for (let x = 20; x < 44; x++) keep[at(x, y)] = 1;
    expect(dropShadow(keep, 64, 64, 'none')).toBeNull();
    const shade = dropShadow(keep, 64, 64, 'medium')!;
    expect(shade[at(32, 44)]).toBeGreaterThan(0.1); // just under the item
    expect(shade[at(32, 5)]).toBe(0); // nowhere near it
  });
});
