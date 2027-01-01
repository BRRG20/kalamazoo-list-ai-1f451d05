import { describe, expect, test } from 'bun:test';
import { blendHangerPixels, fitEdit, hangerArea, hangerMask, MAX_MISMATCH, paintedMask } from '../../../src/lib/hanger-patch';
import { cleanBoxes, HANGER_FILL_PROMPT } from './prompts';

const W = 200, H = 200;
const photo = (value: number) => new Uint8ClampedArray(W * H * 4).fill(value);
const at = (pixels: Uint8ClampedArray, x: number, y: number) => pixels[(y * W + x) * 4];

describe('ghost mannequin only changes the hanger area', () => {
  const hanger = [{ left: 400, top: 0, right: 600, bottom: 300 }];

  test('pixels outside the hanger area stay exactly as photographed', () => {
    const original = photo(40), edited = photo(200);
    blendHangerPixels(original, edited, hangerMask(W, H, hanger, []));
    expect(at(original, 100, 30)).toBe(200); // hanger area uses the edit
    expect(at(original, 20, 30)).toBe(40);   // left of the hanger
    expect(at(original, 100, 150)).toBe(40); // garment body below
    expect(at(original, 180, 190)).toBe(40);
  });

  test('labels, logos and text keep original pixels even inside the hanger area', () => {
    const original = photo(40), edited = photo(200);
    const label = [{ left: 450, top: 150, right: 550, bottom: 250 }];
    blendHangerPixels(original, edited, hangerMask(W, H, hanger, label));
    for (const [x, y] of [[90, 30], [100, 40], [109, 49]]) expect(at(original, x, y)).toBe(40);
    expect(at(original, 100, 10)).toBe(200); // hanger above the label is still removed
  });

  test('no hanger found means nothing changes', () => {
    const original = photo(40);
    blendHangerPixels(original, photo(200), hangerMask(W, H, [], []));
    expect(original.every(v => v === 40)).toBe(true);
  });

  test('malformed boxes are dropped', () => {
    expect(cleanBoxes([{ left: 10, top: 10, right: 5, bottom: 50 }, { left: -5, top: 0, right: 2000, bottom: 10 }, null]))
      .toEqual([{ left: 0, top: 0, right: 1000, bottom: 10 }]);
  });

  test('the AI is only asked to fill the blanked-out hanger gaps, never to reframe or rewrite text', () => {
    expect(HANGER_FILL_PROMPT).toContain('Fill ONLY the magenta blocks');
    expect(HANGER_FILL_PROMPT).toContain('Do not move, lift, lower, crop, zoom, rotate, shift');
    expect(HANGER_FILL_PROMPT).toContain('Never rewrite lettering');
  });

  test('the AI is shown only a square around the hanger, not the whole garment', () => {
    // Phone photo, hanger at the top centre
    const area = hangerArea(3024, 4032, [{ left: 375, top: 147, right: 625, bottom: 309 }]);
    expect(area.aspectRatio).toBe('1:1');
    expect(area.width).toBe(area.height);
    expect(area.width).toBeLessThan(3024 / 2);
    expect(area.x).toBeLessThan(0.375 * 3024);
    expect(area.x + area.width).toBeGreaterThan(0.625 * 3024);
    expect(area.y + area.height).toBeLessThan(4032 / 2); // the garment body is never sent
  });

  test('a hanger that spans the photo uses the whole photo at its own proportions', () => {
    expect(hangerArea(3024, 4032, [{ left: 0, top: 760, right: 960, bottom: 850 }]))
      .toEqual({ x: 0, y: 0, width: 3024, height: 4032, aspectRatio: '3:4' });
  });
});

describe('an edit that does not line up with the photo is thrown away', () => {
  const S = 64;
  // A textured test picture: value depends on position, optionally moved by (dx, dy)
  const picture = (dx = 0, dy = 0) => {
    const pixels = new Uint8ClampedArray(S * S * 4);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const value = 128 + 100 * Math.sin((x + dx) / 3) * Math.cos((y + dy) / 4);
      pixels.set([value, value, value, 255], (y * S + x) * 4);
    }
    return pixels;
  };
  const nothingHidden = new Float32Array(S * S);

  test('an edit that matches the photo is accepted as it is', () => {
    const fit = fitEdit(picture(), picture(), S, nothingHidden);
    expect(fit.mismatch).toBeLessThan(1);
    expect(fit).toMatchObject({ scaleX: 1, scaleY: 1, shiftX: 0, shiftY: 0 });
  });

  test('a slightly shifted edit is lined up again', () => {
    const fit = fitEdit(picture(), picture(1, 0), S, nothingHidden); // 1px of 64 = about 1.5%
    expect(fit.mismatch).toBeLessThan(MAX_MISMATCH);
    expect(Math.abs(fit.shiftX)).toBeGreaterThan(0.005);
  });

  test('an edit where the garment was moved or redrawn is rejected', () => {
    expect(fitEdit(picture(), picture(9, 7), S, nothingHidden).mismatch).toBeGreaterThan(MAX_MISMATCH);
  });
});

describe('erase tool only changes the painted area', () => {
  test('unpainted (black) pixels stay exactly as photographed; painted (white) pixels use the repair', () => {
    const original = new Uint8ClampedArray([40, 40, 40, 255, 40, 40, 40, 255]);
    const edited = new Uint8ClampedArray([200, 200, 200, 255, 200, 200, 200, 255]);
    const mask = new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]);
    blendHangerPixels(original, edited, paintedMask(mask));
    expect([...original]).toEqual([40, 40, 40, 255, 200, 200, 200, 255]);
  });
});
