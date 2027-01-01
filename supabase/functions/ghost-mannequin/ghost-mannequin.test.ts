import { describe, expect, test } from 'bun:test';
import { blendHangerPixels, hangerMask, paintedMask } from '../../../src/lib/hanger-patch';
import { cleanBoxes, HANGER_EDIT_PROMPT } from './prompts';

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

  test('the edit request forbids reframing and rewriting text', () => {
    expect(HANGER_EDIT_PROMPT).toContain('Remove ONLY the clothes hanger');
    expect(HANGER_EDIT_PROMPT).toContain('Do not crop, zoom, rotate, shift');
    expect(HANGER_EDIT_PROMPT).toContain('Never rewrite lettering');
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
