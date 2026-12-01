/**
 * Crash-proof camera saving.
 *
 * Every photo taken in the camera sheet is written to IndexedDB on the device
 * the moment it's captured, then uploaded in the background (storage file +
 * images row). If the app freezes, the tab reloads or the phone kills the page
 * while the camera is open, anything not yet uploaded is still on the device
 * and is finished automatically the next time the Lister opens.
 *
 * Photos are also grouped: pressing "Next item" closes the current group, and
 * a closed group becomes a product (with its photos attached) as soon as all
 * of its photos have uploaded. Groups that are never closed stay as
 * unassigned photos in the batch, ready for grouping.
 */
import { supabase } from '@/integrations/supabase/client';
import { measurementDescriptionUpdates } from '@/lib/measurements';

const DB_NAME = 'kalamazoo-capture';
const DB_VERSION = 1;
const BUCKET = 'product-images';
const STALE_SESSION_MS = 12 * 60 * 60 * 1000; // tidy finished-but-unclosed sessions after 12h

export type CaptureMode = 'batch' | 'quick-product' | 'quick-product-batch';

interface ShotRecord {
  id: string;
  sessionId: string;
  batchId: string;
  groupIndex: number;
  mime: string;
  blob?: Blob; // older records / in-memory fallback; dropped once uploaded
  data?: ArrayBuffer; // raw photo bytes (phones store these reliably); dropped once uploaded
  createdAt: number;
  status: 'pending' | 'uploaded';
  removed?: boolean;
  attempts: number;
  imageId?: string;
  url?: string;
}

interface GroupRecord {
  key: string; // `${sessionId}:${groupIndex}`
  sessionId: string;
  batchId: string;
  groupIndex: number;
  closed: boolean;
  productId?: string; // set once the product exists ('none' if the group ended up empty)
  measurements?: Measurements; // typed in the camera screen
  measurementsDirty?: boolean; // true until written to the product
}

/** Measurements typed per item in the camera screen. Blank ones are ignored. */
export interface Measurements {
  pitToPit?: string;
  shoulderToWaist?: string;
  shoulderToCuff?: string;
}

const MEASUREMENT_LINE = /^\s*(pit\s*to\s*pit|shoulder\s*to\s*waist|shoulder\s*to\s*(cuff|arm|sleeve))\s*:.*$/i;

function withUnit(v: string): string {
  const t = v.trim();
  return /^\d+(\.\d+)?$/.test(t) ? `${t} inches` : t;
}

export function hasMeasurements(m?: Measurements): boolean {
  return !!m && !!((m.pitToPit || '').trim() || (m.shoulderToWaist || '').trim() || (m.shoulderToCuff || '').trim());
}

/** Lines written into the product notes, which the listing generator reads. */
function measurementLines(m: Measurements): string[] {
  const lines: string[] = [];
  if ((m.pitToPit || '').trim()) lines.push(`Pit to pit: ${withUnit(m.pitToPit!)}`);
  if ((m.shoulderToWaist || '').trim()) lines.push(`Shoulder to waist: ${withUnit(m.shoulderToWaist!)}`);
  if ((m.shoulderToCuff || '').trim()) lines.push(`Shoulder to cuff: ${withUnit(m.shoulderToCuff!)}`);
  return lines;
}

function sameMeasurements(a?: Measurements, b?: Measurements): boolean {
  return JSON.stringify(a || {}) === JSON.stringify(b || {});
}

interface SessionRecord {
  sessionId: string;
  batchId: string;
  mode: CaptureMode;
  startedAt: number;
  ended: boolean;
}

export interface QueueEvent {
  pending: number;
  batchIds: string[]; // batches whose data changed (uploads / products)
  productsCreated: number;
}

// ---------------------------------------------------------------------------
// Tiny IndexedDB helpers
// ---------------------------------------------------------------------------
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('shots')) {
          const s = db.createObjectStore('shots', { keyPath: 'id' });
          s.createIndex('sessionId', 'sessionId');
          s.createIndex('status', 'status');
        }
        if (!db.objectStoreNames.contains('groups')) {
          const g = db.createObjectStore('groups', { keyPath: 'key' });
          g.createIndex('sessionId', 'sessionId');
        }
        if (!db.objectStoreNames.contains('sessions')) {
          db.createObjectStore('sessions', { keyPath: 'sessionId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error);
      };
    });
  }
  return dbPromise;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Fallback when the browser refuses IndexedDB (common on iPhone Safari, private
// browsing, or some in-app browsers). Records kept here still upload normally;
// they just don't survive a reload. Memory entries take priority over IndexedDB.
type StoreName = 'shots' | 'groups' | 'sessions';
const KEY_OF: Record<StoreName, string> = { shots: 'id', groups: 'key', sessions: 'sessionId' };
const memory: Record<StoreName, Map<string, unknown>> = {
  shots: new Map(),
  groups: new Map(),
  sessions: new Map(),
};

async function idbPut(store: StoreName, value: unknown): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value);
    // Resolve only once the write is durable
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function put(store: StoreName, value: object): Promise<void> {
  const key = (value as Record<string, unknown>)[KEY_OF[store]] as string;
  try {
    await idbPut(store, value);
    memory[store].delete(key);
  } catch (err) {
    console.warn(`[capture-queue] device storage refused a ${store} write; keeping it in memory`, err);
    memory[store].set(key, value);
  }
}

async function get<T>(store: StoreName, key: string): Promise<T | undefined> {
  if (memory[store].has(key)) return memory[store].get(key) as T;
  try {
    const db = await openDb();
    return (await reqToPromise(db.transaction(store).objectStore(store).get(key))) as T | undefined;
  } catch {
    return undefined;
  }
}

async function getAll<T>(store: StoreName): Promise<T[]> {
  let fromDb: T[] = [];
  try {
    const db = await openDb();
    fromDb = (await reqToPromise(db.transaction(store).objectStore(store).getAll())) as T[];
  } catch {
    fromDb = [];
  }
  if (memory[store].size === 0) return fromDb;
  const k = KEY_OF[store];
  const merged = new Map<string, T>();
  for (const r of fromDb) merged.set((r as Record<string, unknown>)[k] as string, r);
  for (const [key, r] of memory[store]) merged.set(key, r as T);
  return [...merged.values()];
}

async function del(store: StoreName, key: string): Promise<void> {
  memory[store].delete(key);
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // nothing stored on the device to remove
  }
}

function withTimeout<T>(p: PromiseLike<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    Promise.resolve(p).then(
      v => { clearTimeout(t); resolve(v); },
      e => { clearTimeout(t); reject(e); }
    );
  });
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
const listeners = new Set<(e: QueueEvent) => void>();

export function subscribeCaptureQueue(fn: (e: QueueEvent) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(e: QueueEvent) {
  for (const fn of listeners) {
    try {
      fn(e);
    } catch (err) {
      console.error('[capture-queue] listener error', err);
    }
  }
}

// ---------------------------------------------------------------------------
// Public API used by the camera sheet
// ---------------------------------------------------------------------------
function newId(): string {
  return (crypto as any).randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export async function startCaptureSession(batchId: string, mode: CaptureMode): Promise<string> {
  const sessionId = newId();
  await put('sessions', { sessionId, batchId, mode, startedAt: Date.now(), ended: false } as SessionRecord);
  return sessionId;
}

/**
 * Save a captured photo on the device. Resolves once it is safely stored in
 * IndexedDB (upload continues in the background).
 */
export async function addCapturedShot(params: {
  id: string;
  sessionId: string;
  batchId: string;
  groupIndex: number;
  file: Blob;
}): Promise<void> {
  const base: ShotRecord = {
    id: params.id,
    sessionId: params.sessionId,
    batchId: params.batchId,
    groupIndex: params.groupIndex,
    mime: params.file.type || 'image/jpeg',
    createdAt: Date.now(),
    status: 'pending',
    attempts: 0,
  };
  // Phones (iPhone Safari especially) often refuse to store camera File/Blob
  // objects in IndexedDB, but accept the raw bytes.
  let data: ArrayBuffer | null = null;
  try {
    data = await params.file.arrayBuffer();
  } catch (err) {
    console.warn('[capture-queue] could not read photo bytes', err);
  }
  try {
    if (!data) throw new Error('no bytes');
    await idbPut('shots', { ...base, data });
  } catch (err) {
    // Device storage unavailable: keep it in memory and upload it right away
    console.warn('[capture-queue] device storage refused the photo; uploading from memory', err);
    memory.shots.set(base.id, { ...base, blob: params.file });
  }
  kickCaptureQueue();
}

/** Remove a photo the user deleted in the camera sheet (local or already uploaded). */
export async function removeCapturedShot(id: string): Promise<void> {
  const shot = await get<ShotRecord>('shots', id);
  if (!shot) return;
  await put('shots', { ...shot, removed: true });
  kickCaptureQueue();
}

/** Mark a group (one item) as finished; it becomes a product once uploaded. */
export async function closeCaptureGroup(sessionId: string, batchId: string, groupIndex: number): Promise<void> {
  const key = `${sessionId}:${groupIndex}`;
  const existing = await get<GroupRecord>('groups', key);
  if (existing?.closed) return;
  await put('groups', { ...(existing || {}), key, sessionId, batchId, groupIndex, closed: true } as GroupRecord);
  kickCaptureQueue();
}

/**
 * Save the measurements typed for one item. Works before or after the item
 * becomes a product: they're written to the product as soon as it exists.
 */
export async function setGroupMeasurements(
  sessionId: string,
  batchId: string,
  groupIndex: number,
  measurements: Measurements
): Promise<void> {
  const key = `${sessionId}:${groupIndex}`;
  const existing = await get<GroupRecord>('groups', key);
  if (sameMeasurements(existing?.measurements, measurements)) return;
  await put('groups', {
    ...(existing || { key, sessionId, batchId, groupIndex, closed: false }),
    measurements,
    measurementsDirty: true,
  } as GroupRecord);
  kickCaptureQueue();
}

async function writeMeasurementsToProduct(productId: string, m: Measurements): Promise<void> {
  const { data: current, error: readErr } = await withTimeout(
    supabase.from('products').select('raw_input_text, pit_to_pit, description, description_style_a, description_style_b').eq('id', productId).single(),
    30000,
    'Reading product notes'
  );
  if (readErr) throw readErr;
  // Replace any earlier measurement lines, keep everything else in the notes
  const kept = ((current?.raw_input_text as string | null) || '')
    .split('\n')
    .filter(l => !MEASUREMENT_LINE.test(l));
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  const lines = measurementLines(m);
  const raw = [...kept, ...lines].join('\n').trim();
  const update: Record<string, string> = { raw_input_text: raw };
  if ((m.pitToPit || '').trim()) update.pit_to_pit = withUnit(m.pitToPit!);
  // Also put them straight into any existing description
  const descUpdates = measurementDescriptionUpdates({
    ...(current || {}),
    raw_input_text: raw,
    pit_to_pit: update.pit_to_pit ?? (current?.pit_to_pit as string | null),
  });
  if (descUpdates) Object.assign(update, descUpdates);
  const { error } = await withTimeout(
    supabase.from('products').update(update).eq('id', productId),
    30000,
    'Saving measurements'
  );
  if (error) throw error;
}

export async function endCaptureSession(sessionId: string): Promise<void> {
  const s = await get<SessionRecord>('sessions', sessionId);
  if (s) await put('sessions', { ...s, ended: true });
  kickCaptureQueue();
}

/** Per-photo upload state for one session (for the "Saved" ticks). */
export async function getSessionShotStatus(sessionId: string): Promise<Map<string, 'pending' | 'uploaded'>> {
  const shots = (await getAll<ShotRecord>('shots')).filter(s => s.sessionId === sessionId);
  return new Map(shots.map(s => [s.id, s.status]));
}

export async function getPendingShotCount(): Promise<number> {
  return (await getAll<ShotRecord>('shots')).filter(s => s.status === 'pending' && !s.removed).length;
}

/**
 * Wait until a session's photos have all uploaded and its closed groups have
 * become products (or until timeout). Photos stay safe on the device either way.
 */
export async function waitForCaptureSession(
  sessionId: string,
  timeoutMs = 120000
): Promise<{ uploaded: number; pending: number; products: number }> {
  const start = Date.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const shots = (await getAll<ShotRecord>('shots')).filter(s => s.sessionId === sessionId && !s.removed);
    const groups = (await getAll<GroupRecord>('groups')).filter(g => g.sessionId === sessionId);
    const pending = shots.filter(s => s.status === 'pending').length;
    const unfinishedGroups = groups.filter(
      g => (g.closed && !g.productId) || (g.measurementsDirty && g.productId && g.productId !== 'none')
    ).length;
    const products = groups.filter(g => g.productId && g.productId !== 'none').length;
    const uploaded = shots.length - pending;
    if ((pending === 0 && unfinishedGroups === 0) || Date.now() - start > timeoutMs) {
      return { uploaded, pending, products };
    }
    kickCaptureQueue();
    await new Promise(r => setTimeout(r, 700));
  }
}

// ---------------------------------------------------------------------------
// Background worker
// ---------------------------------------------------------------------------
let running = false;
let rerun = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

export function kickCaptureQueue(): void {
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  const work = async () => {
    try {
      do {
        rerun = false;
        await processOnce();
      } while (rerun);
    } catch (err) {
      console.error('[capture-queue] worker error', err);
    } finally {
      running = false;
    }
  };
  // Only one tab works the queue at a time (avoids duplicate uploads)
  const locks = (navigator as any).locks;
  if (locks?.request) {
    locks.request('kalamazoo-capture-queue', { ifAvailable: true }, async (lock: unknown) => {
      if (!lock) {
        running = false;
        return;
      }
      await work();
    });
  } else {
    void work();
  }
}

function scheduleRetry(ms: number) {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    kickCaptureQueue();
  }, ms);
}

async function currentUserId(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.user?.id ?? null;
}

async function processOnce(): Promise<void> {
  const userId = await currentUserId();
  if (!userId) {
    scheduleRetry(5000); // signed out / session loading: try again shortly
    return;
  }

  const changedBatches = new Set<string>();
  let productsCreated = 0;

  // 1. Upload pending photos, oldest first
  const shots = (await getAll<ShotRecord>('shots')).sort((a, b) => a.createdAt - b.createdAt);
  for (const shot of shots) {
    if (shot.status !== 'pending') continue;
    if (shot.removed) {
      await del('shots', shot.id); // never uploaded, just forget it
      continue;
    }
    if (!navigator.onLine) {
      break; // the 'online' listener restarts us
    }
    try {
      const done = await uploadShot(shot, userId);
      changedBatches.add(shot.batchId);
      // The user may have deleted it while it was uploading
      const latest = await get<ShotRecord>('shots', shot.id);
      if (latest?.removed) {
        await softDeleteImage(done.imageId);
        await del('shots', shot.id);
      } else {
        await put('shots', { ...(latest || shot), status: 'uploaded', blob: undefined, data: undefined, imageId: done.imageId, url: done.url });
      }
    } catch (err) {
      console.error('[capture-queue] upload failed, will retry', err);
      const attempts = (shot.attempts || 0) + 1;
      await put('shots', { ...shot, attempts });
      scheduleRetry(Math.min(30000, 1000 * 2 ** Math.min(attempts, 5)));
    }
  }

  // 2. Deletions of photos that had already uploaded
  for (const shot of await getAll<ShotRecord>('shots')) {
    if (shot.removed && shot.status === 'uploaded') {
      try {
        if (shot.imageId) await softDeleteImage(shot.imageId);
        await del('shots', shot.id);
        changedBatches.add(shot.batchId);
      } catch (err) {
        console.error('[capture-queue] delete failed, will retry', err);
        scheduleRetry(5000);
      }
    }
  }

  // 3. Closed groups whose photos are all uploaded become products
  const allShots = await getAll<ShotRecord>('shots');
  for (const group of await getAll<GroupRecord>('groups')) {
    if (!group.closed || group.productId) continue;
    const groupShots = allShots
      .filter(s => s.sessionId === group.sessionId && s.groupIndex === group.groupIndex && !s.removed)
      .sort((a, b) => a.createdAt - b.createdAt);
    if (groupShots.some(s => s.status !== 'uploaded')) continue; // still uploading
    if (groupShots.length === 0) {
      const fresh = (await get<GroupRecord>('groups', group.key)) || group;
      await put('groups', { ...fresh, productId: 'none', measurementsDirty: false });
      continue;
    }
    try {
      const productId = await createProductForShots(group.batchId, userId, groupShots.map(s => s.imageId!).filter(Boolean));
      const fresh = (await get<GroupRecord>('groups', group.key)) || group;
      await put('groups', { ...fresh, productId });
      productsCreated++;
      changedBatches.add(group.batchId);
    } catch (err) {
      console.error('[capture-queue] creating product failed, will retry', err);
      scheduleRetry(5000);
    }
  }

  // 3b. Write typed measurements onto products (new or already created)
  for (const group of await getAll<GroupRecord>('groups')) {
    if (!group.measurementsDirty || !group.productId || group.productId === 'none') continue;
    try {
      const m = group.measurements || {};
      await writeMeasurementsToProduct(group.productId, m);
      const fresh = await get<GroupRecord>('groups', group.key);
      // Only mark done if nothing was typed while we were saving
      if (fresh && sameMeasurements(fresh.measurements, m)) {
        await put('groups', { ...fresh, measurementsDirty: false });
      }
      changedBatches.add(group.batchId);
    } catch (err) {
      console.error('[capture-queue] saving measurements failed, will retry', err);
      scheduleRetry(5000);
    }
  }

  // 4. Tidy finished sessions off the device (their photos are safe online)
  await cleanup();

  const pending = await getPendingShotCount();
  if (changedBatches.size > 0 || productsCreated > 0) {
    emit({ pending, batchIds: [...changedBatches], productsCreated });
  } else {
    emit({ pending, batchIds: [], productsCreated: 0 });
  }
}

function extFor(mime: string): string {
  if (mime.includes('png')) return 'png';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('heic')) return 'heic';
  if (mime.includes('heif')) return 'heif';
  return 'jpg';
}

async function uploadShot(shot: ShotRecord, userId: string): Promise<{ imageId: string; url: string }> {
  const body = shot.blob ?? (shot.data ? new Blob([shot.data], { type: shot.mime }) : null);
  if (!body) throw new Error('Photo data missing on device');
  // Deterministic path: retrying after a crash overwrites the same file
  const path = `${userId}/${shot.batchId}/cam-${shot.id}.${extFor(shot.mime)}`;
  const { error: upErr } = await withTimeout(
    supabase.storage.from(BUCKET).upload(path, body, { contentType: shot.mime, upsert: true }),
    90000,
    'Photo upload'
  );
  if (upErr) throw upErr;

  const url = supabase.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;

  // Don't create a second row if a previous attempt already did
  const { data: existing, error: selErr } = await withTimeout(
    supabase.from('images').select('id').eq('url', url).limit(1),
    30000,
    'Photo lookup'
  );
  if (selErr) throw selErr;
  if (existing && existing.length > 0) {
    return { imageId: existing[0].id, url };
  }

  const { data: inserted, error: insErr } = await withTimeout(supabase
    .from('images')
    .insert({
      product_id: null,
      batch_id: shot.batchId,
      url,
      position: 0,
      include_in_shopify: true,
      user_id: userId,
    })
    .select('id')
    .single(), 30000, 'Saving photo record');
  if (insErr || !inserted) throw insErr || new Error('Image row not created');
  return { imageId: inserted.id, url };
}

async function softDeleteImage(imageId: string): Promise<void> {
  const { error } = await supabase
    .from('images')
    .update({ deleted_at: new Date().toISOString() })
    .eq('id', imageId);
  if (error) throw error;
}

async function createProductForShots(batchId: string, userId: string, imageIds: string[]): Promise<string> {
  const { data: product, error } = await supabase
    .from('products')
    .insert({ batch_id: batchId, sku: null, status: 'new', currency: 'GBP', user_id: userId })
    .select('id')
    .single();
  if (error || !product) throw error || new Error('Product not created');

  let linked = 0;
  for (let i = 0; i < imageIds.length; i++) {
    const { error: linkErr } = await supabase
      .from('images')
      .update({ product_id: product.id, position: i })
      .eq('id', imageIds[i]);
    if (!linkErr) linked++;
  }
  if (linked === 0) {
    // Don't leave an empty product behind; the retry will try again
    await supabase.from('products').delete().eq('id', product.id);
    throw new Error('Could not attach photos to the new product');
  }
  return product.id;
}

async function cleanup(): Promise<void> {
  const sessions = await getAll<SessionRecord>('sessions');
  const shots = await getAll<ShotRecord>('shots');
  const groups = await getAll<GroupRecord>('groups');
  for (const s of sessions) {
    const sShots = shots.filter(x => x.sessionId === s.sessionId);
    const sGroups = groups.filter(g => g.sessionId === s.sessionId);
    const allUploaded = sShots.every(x => x.status === 'uploaded' && !x.removed);
    const groupsDone = sGroups.every(g => (!g.closed || !!g.productId) && !(g.measurementsDirty && g.productId && g.productId !== 'none'));
    const finished = s.ended || Date.now() - s.startedAt > STALE_SESSION_MS;
    if (allUploaded && groupsDone && finished) {
      for (const x of sShots) await del('shots', x.id);
      for (const g of sGroups) await del('groups', g.key);
      await del('sessions', s.sessionId);
    }
  }
}

// Resume automatically when the connection comes back
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => kickCaptureQueue());
}
