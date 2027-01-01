import { describe, expect, test } from 'bun:test';
import { backgroundRemovalPrompt, CLEANUP_PROMPT } from './prompts';
import { compositePixelsOnWhite } from '../../../src/lib/white-background';

describe('white background removal', () => {
  test('both passes require opaque pure white in true open spaces and preserve detail', () => {
    for (const prompt of [backgroundRemovalPrompt(), CLEANUP_PROMPT]) {
      expect(prompt).toContain('#FFFFFF, RGB 255,255,255, alpha 255');
      expect(prompt).toContain('inside the hanger opening');
      expect(prompt).toContain('irregular and concave edges');
      expect(prompt).toContain('no blur, pixelation, smoothing');
      expect(prompt).toContain('Do not erase light-coloured fabric');
    }
  });
  test('default has no shadow; requested shadow keeps the rest white', () => {
    expect(backgroundRemovalPrompt()).toContain('Do not add any shadow');
    for (const shadow of ['light', 'medium', 'harsh'] as const) {
      expect(backgroundRemovalPrompt(shadow)).toContain('Keep the rest of the background pure white');
    }
  });
  test('transparent background becomes opaque white even inside enclosed gaps', () => {
    const pixels = new Uint8ClampedArray([0, 0, 0, 0, 12, 30, 40, 255, 180, 12, 30, 0]);
    compositePixelsOnWhite(pixels);
    expect([...pixels]).toEqual([255, 255, 255, 255, 12, 30, 40, 255, 255, 255, 255, 255]);
  });
  test('opaque fabric including white fabric is preserved pixel-for-pixel', () => {
    const pixels = new Uint8ClampedArray([245, 244, 240, 255, 14, 33, 89, 255]);
    const original = [...pixels];
    compositePixelsOnWhite(pixels);
    expect([...pixels]).toEqual(original);
  });
  test('semi-transparent edges blend on white without a dark fringe', () => {
    const pixels = new Uint8ClampedArray([0, 100, 200, 128]);
    compositePixelsOnWhite(pixels);
    expect([...pixels]).toEqual([127, 177, 227, 255]);
  });
});