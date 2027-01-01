import { afterEach, describe, expect, mock, test } from 'bun:test';

const success = mock(() => {});
const failure = mock(() => {});
const React = await import('react');
mock.module('react', () => ({ ...React, useState: (value: unknown) => [value, () => {}], useCallback: (fn: unknown) => fn, useRef: (value: unknown) => ({ current: value }) }));
mock.module('sonner', () => ({ toast: { success, error: failure } }));
mock.module('@/integrations/supabase/client', () => ({ supabase: {
  auth: { getUser: async () => ({ data: { user: { id: 'seller' } } }), getSession: async () => ({ data: { session: { access_token: 'test-only' } } }) },
  storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: (path: string) => ({ data: { publicUrl: `https://test.invalid/${path}` } }) }) },
} }));
const cutout = mock(async (_photo: Blob, _shadow?: string) => new Blob(['white'], { type: 'image/jpeg' }));
mock.module('@/lib/white-background', () => ({ opaqueWhitePng: async (blob: Blob) => blob, whiteBackgroundPhoto: cutout }));
const hanger = mock(async (_photo: Blob, _steps?: unknown) => new Blob(['no hanger'], { type: 'image/jpeg' }));
mock.module('@/lib/hanger-patch', () => ({ FILL_ATTEMPTS: 4, removeHangerOnly: hanger }));
mock.module('@/lib/storage-url', () => ({ resolveImageUrl: async (url: string) => url }));
const photo = () => mock(async () => new Response(new Blob(['photo'], { type: 'image/jpeg' }))) as unknown as typeof fetch;
mock.module('@/lib/upright-photo', () => ({ uprightPhotoDataUrl: async () => 'data:image/jpeg;base64,YQ==' }));
const { useBackgroundRemoval } = await import('../../../src/hooks/use-background-removal');
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; success.mockClear(); failure.mockClear(); cutout.mockClear(); });
const edit = { success: true, processedImageUrl: 'data:image/png;base64,YQ==' };
const streamResponse = mock(async () => (async function* () {
  yield { type: 'response.output_text.delta', delta: JSON.stringify({ backgroundWhite: true, subjectPreserved: true, reason: '' }) };
  yield { type: 'response.completed' };
})());
mock.module('npm:@lovable.dev/ai-gateway@0.4.1', () => ({ streamResponse }));
const zod = await import('zod');
mock.module('npm:zod@3', () => zod);
const { verifyWhiteBackground } = await import('./verification');

describe('white-background quality gate', () => {
  test('accepts a completed white background with the subject preserved', async () => {
    await expect(verifyWhiteBackground('original', 'edited', 'none')).resolves.toBeUndefined();
  });
  test('rejects background remnants or changes to the garment', async () => {
    for (const result of [{ backgroundWhite: false, subjectPreserved: true }, { backgroundWhite: true, subjectPreserved: false }]) {
      streamResponse.mockImplementationOnce(async () => (async function* () {
        yield { type: 'response.output_text.delta', delta: JSON.stringify({ ...result, reason: 'Failed quality check' }) };
        yield { type: 'response.completed' };
      })());
      await expect(verifyWhiteBackground('original', 'edited', 'none')).rejects.toThrow('Your original photo is unchanged');
    }
  });
  test('an unfinished verification stream cannot report success', async () => {
    streamResponse.mockImplementationOnce(async () => (async function* () {
      yield { type: 'response.output_text.delta', delta: '{}' };
    })());
    await expect(verifyWhiteBackground('original', 'edited', 'none')).rejects.toThrow('could not be checked');
  });
});

describe('background-removal completion reporting', () => {
  test('waits for all four selected photos to save before reporting four successes', async () => {
    globalThis.fetch = photo();
    let finish!: () => void;
    const saving = new Promise<void>(resolve => { finish = resolve; });
    const saved: number[] = [];
    const operation = useBackgroundRemoval().removeBackgroundBulk(['a', 'b', 'c', 'd'], 'batch', async (_old, _new, index) => {
      if (index === 0) { expect(success).not.toHaveBeenCalled(); await saving; }
      saved.push(index);
    });
    expect(success).not.toHaveBeenCalled();
    finish();
    await operation;
    expect(saved.sort()).toEqual([0, 1, 2, 3]);
    expect(cutout).toHaveBeenCalledTimes(4);
    expect(success).toHaveBeenCalledWith('White backgrounds saved for 4 of 4 photos');
  });
  test('a failed save is not counted and identifies the unchanged photo', async () => {
    globalThis.fetch = photo();
    const results = await useBackgroundRemoval().removeBackgroundBulk(['a', 'b', 'c', 'd', 'e'], 'batch', async (_old, _new, index) => {
      if (index === 3) throw new Error('Save denied');
    });
    expect(results.size).toBe(4);
    expect(results.has('d')).toBe(false);
    expect(success).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalledWith('White backgrounds saved for 4 of 5 photos', { description: 'Not completed: photos 4 in this selection. Their originals were kept. Save denied', duration: 20000 });
  });
  test('a close-up with no background is not re-saved, and is reported as needing nothing, not as a failure', async () => {
    globalThis.fetch = photo();
    cutout.mockImplementationOnce(async () => { throw Object.assign(new Error('nothing to whiten'), { name: 'NoBackgroundError' }); });
    const save = mock(async () => {});
    const results = await useBackgroundRemoval().removeBackgroundBulk(['a', 'b'], 'batch', save);
    expect(results.has('a')).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(failure).not.toHaveBeenCalled();
    expect(success).toHaveBeenCalledWith('White backgrounds saved for 1 of 2 photos', { description: 'Photos 1 in this selection have no plain light background showing, so nothing needed whitening.', duration: 20000 });
  });
  test('hanger removal: a photo with no hanger is reported as needing nothing, and a photo still refused after every try is named', async () => {
    globalThis.fetch = photo();
    hanger.mockImplementationOnce(async () => { throw Object.assign(new Error('no hanger'), { name: 'NoHangerError' }); });
    const save = mock(async () => {});
    await useBackgroundRemoval().applyGhostMannequinBulk(['a', 'b'], 'batch', save);
    expect(save).toHaveBeenCalledTimes(1);
    expect(failure).not.toHaveBeenCalled();
    expect(success).toHaveBeenCalledWith('Hanger removed from 1 of 2 photos', { description: 'Photos 1 in this selection show no hanger, so nothing needed removing.', duration: 20000 });
    hanger.mockImplementationOnce(async () => { throw new Error('did not line up'); });
    await useBackgroundRemoval().applyGhostMannequinBulk(['a', 'b'], 'batch', save);
    expect(failure).toHaveBeenCalledWith('Hanger removed from 1 of 2 photos', { description: 'Not completed after 4 tries: photos 1 in this selection. Their originals were kept.', duration: 20000 });
  });
  test('any number of selected photos is attempted, and the chosen shadow is applied', async () => {
    globalThis.fetch = photo();
    const urls = Array.from({ length: 40 }, (_, i) => `photo-${i}`);
    const results = await useBackgroundRemoval().removeBackgroundBulk(urls, 'batch', async () => {}, { shadow: 'light' });
    expect(results.size).toBe(40);
    expect(cutout).toHaveBeenCalledTimes(40);
    expect(cutout.mock.calls[0][1]).toBe('light');
    expect(success).toHaveBeenCalledWith('White backgrounds saved for 40 of 40 photos');
  });
  test('duplicate source URLs still save each selected image by its own index', async () => {
    globalThis.fetch = photo();
    const saved: number[] = [];
    await useBackgroundRemoval().removeBackgroundBulk(['same', 'same'], 'batch', async (_old, _new, index) => { saved.push(index); });
    expect(saved).toEqual([0, 1]);
    expect(success).toHaveBeenCalledWith('White backgrounds saved for 2 of 2 photos');
  });
  test('single-photo save failure cannot show a success message', async () => {
    globalThis.fetch = photo();
    const result = await useBackgroundRemoval().removeBackgroundSingle('a', 'batch', {}, async () => { throw new Error('Photo was not saved'); });
    expect(result).toBeNull();
    expect(success).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalledWith('Photo was not saved');
  });
});