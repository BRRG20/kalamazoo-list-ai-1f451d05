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
mock.module('@/lib/white-background', () => ({ opaqueWhitePng: async (blob: Blob) => blob }));
mock.module('@/lib/upright-photo', () => ({ uprightPhotoDataUrl: async () => 'data:image/jpeg;base64,YQ==' }));
const { useBackgroundRemoval } = await import('../../../src/hooks/use-background-removal');
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; success.mockClear(); failure.mockClear(); });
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
    globalThis.fetch = mock(async () => Response.json(edit)) as typeof fetch;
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
    expect(saved).toEqual([0, 1, 2, 3]);
    expect(success).toHaveBeenCalledWith('White backgrounds saved for 4 of 4 photos');
  });
  test('a failed save is not counted and identifies the unchanged photo', async () => {
    globalThis.fetch = mock(async () => Response.json(edit)) as typeof fetch;
    const results = await useBackgroundRemoval().removeBackgroundBulk(['a', 'b', 'c', 'd', 'e'], 'batch', async (_old, _new, index) => {
      if (index === 3) throw new Error('Save denied');
    });
    expect(results.size).toBe(4);
    expect(results.has('d')).toBe(false);
    expect(success).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalledWith('White backgrounds saved for 4 of 5 photos', { description: 'Not completed: photos 4 in this selection. Their originals were kept; please retry these photos.' });
  });
  test('an incomplete background edit is not uploaded, saved, or counted', async () => {
    globalThis.fetch = mock(async () => Response.json({ success: false, fallback: true, error: 'White background check failed' })) as typeof fetch;
    const save = mock(async () => {});
    const results = await useBackgroundRemoval().removeBackgroundBulk(['a'], 'batch', save);
    expect(results.size).toBe(0);
    expect(save).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });
  test('duplicate source URLs still save each selected image by its own index', async () => {
    globalThis.fetch = mock(async () => Response.json(edit)) as typeof fetch;
    const saved: number[] = [];
    await useBackgroundRemoval().removeBackgroundBulk(['same', 'same'], 'batch', async (_old, _new, index) => { saved.push(index); });
    expect(saved).toEqual([0, 1]);
    expect(success).toHaveBeenCalledWith('White backgrounds saved for 2 of 2 photos');
  });
  test('single-photo save failure cannot show a success message', async () => {
    globalThis.fetch = mock(async () => Response.json(edit)) as typeof fetch;
    const result = await useBackgroundRemoval().removeBackgroundSingle('a', 'batch', {}, async () => { throw new Error('Photo was not saved'); });
    expect(result).toBeNull();
    expect(success).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalledWith('Photo was not saved');
  });
});