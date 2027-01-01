import modelFile from '@/assets/u2netp.onnx.asset.json';
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import { MODEL_SIZE } from '@/lib/cutout';

/**
 * The cut-out model (U-2-Netp, Apache-2.0, 4.5 MB) runs inside the browser, so
 * photos are never sent anywhere to be cut out. It is downloaded once, kept in
 * the browser's cache for later visits, and kept loaded between photos.
 */
const MODEL_CACHE = 'cutout-model-v1';

async function modelBytes(): Promise<ArrayBuffer> {
  const cache = typeof caches === 'undefined' ? null : await caches.open(MODEL_CACHE).catch(() => null);
  const saved = await cache?.match(modelFile.url);
  if (saved) return saved.arrayBuffer();
  const response = await fetch(modelFile.url);
  if (!response.ok) throw new Error(`Cut-out model download failed (${response.status})`);
  await cache?.put(modelFile.url, response.clone()).catch(() => undefined);
  return response.arrayBuffer();
}

async function load() {
  const [ort, bytes] = await Promise.all([import('onnxruntime-web/wasm'), modelBytes()]);
  ort.env.wasm.wasmPaths = { wasm: wasmUrl };
  ort.env.wasm.numThreads = 1;
  const session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
  return { ort, session };
}

let loaded: ReturnType<typeof load> | null = null;

/** Where the item is in a 320x320 picture prepared by modelInput(). */
export async function runCutoutModel(input: Float32Array): Promise<Float32Array> {
  loaded ??= load();
  let ready: Awaited<ReturnType<typeof load>>;
  try {
    ready = await loaded;
  } catch (error) {
    loaded = null; // let the next photo try again
    console.error('Cut-out model failed to load:', error);
    throw new Error('The white-background tool could not be loaded. Check your connection and try again.');
  }
  const { ort, session } = ready;
  const result = await session.run({
    [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, MODEL_SIZE, MODEL_SIZE]),
  });
  return result[session.outputNames[0]].data as Float32Array;
}
