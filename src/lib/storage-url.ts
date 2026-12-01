import { useEffect, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';

/**
 * The product-images bucket is private. Image rows still store the old
 * "public" URL form (used as an ID all over the app), so we only convert to a
 * signed URL at the moment an image is shown or fetched in the browser.
 */
const BUCKET = 'product-images';
const PUBLIC_MARKER = `/storage/v1/object/public/${BUCKET}/`;
const SIGN_SECONDS = 6 * 60 * 60; // 6 hours
const REFRESH_MARGIN_MS = 10 * 60 * 1000; // re-sign when <10 min left

type CacheEntry = { url: string; expiresAt: number };
const cache = new Map<string, CacheEntry>();
// path -> waiting resolvers, plus the original URL to fall back to
let queue = new Map<string, { original: string; resolvers: ((url: string) => void)[] }>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** Storage path inside the bucket, or null if this isn't one of our files. */
export function storagePathFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const i = url.indexOf(PUBLIC_MARKER);
  if (i === -1) return null;
  const path = url.slice(i + PUBLIC_MARKER.length).split('?')[0];
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function cached(path: string): string | null {
  const hit = cache.get(path);
  if (hit && hit.expiresAt - Date.now() > REFRESH_MARGIN_MS) return hit.url;
  return null;
}

/** Synchronous best effort: a signed URL if we already have one, else null. */
export function getCachedSignedUrl(url: string | null | undefined): string | null {
  const path = storagePathFromUrl(url);
  if (!path) return url ?? null; // not a bucket file (blob:, data:, external) - use as-is
  return cached(path);
}

/** Milliseconds until this URL's signed link should be refreshed (null if n/a). */
export function msUntilRefresh(url: string | null | undefined): number | null {
  const path = storagePathFromUrl(url);
  if (!path) return null;
  const hit = cache.get(path);
  if (!hit) return null;
  return Math.max(0, hit.expiresAt - Date.now() - REFRESH_MARGIN_MS);
}

/** Forget a signed link (e.g. it failed to load) so the next request re-signs. */
export function invalidateSignedUrl(url: string | null | undefined): void {
  const path = storagePathFromUrl(url);
  if (path) cache.delete(path);
}

async function flush() {
  flushTimer = null;
  const batch = queue;
  queue = new Map();
  const paths = [...batch.keys()];
  // createSignedUrls accepts many paths per request; keep requests modest
  for (let i = 0; i < paths.length; i += 200) {
    const chunk = paths.slice(i, i + 200);
    let byPath = new Map<string, string>();
    try {
      const { data, error } = await supabase.storage.from(BUCKET).createSignedUrls(chunk, SIGN_SECONDS);
      if (error) throw error;
      for (const row of data || []) {
        if (row.signedUrl && row.path) byPath.set(row.path, row.signedUrl);
      }
    } catch (error) {
      console.error('[storage-url] Failed to sign image URLs:', error);
      byPath = new Map();
    }
    const expiresAt = Date.now() + SIGN_SECONDS * 1000;
    for (const path of chunk) {
      const entry = batch.get(path)!;
      const signed = byPath.get(path);
      if (signed) cache.set(path, { url: signed, expiresAt });
      // If signing failed, hand back the original URL: the image will fail to
      // load, and StorageImg will retry signing once.
      for (const resolve of entry.resolvers) resolve(signed ?? entry.original);
    }
  }
}

/** Resolve any image URL to one the browser can load. */
export function resolveImageUrl(url: string | null | undefined): Promise<string> {
  if (!url) return Promise.resolve('');
  const path = storagePathFromUrl(url);
  if (!path) return Promise.resolve(url);
  const hit = cached(path);
  if (hit) return Promise.resolve(hit);
  return new Promise(resolve => {
    const entry = queue.get(path) || { original: url, resolvers: [] };
    entry.resolvers.push(resolve);
    queue.set(path, entry);
    // Collect requests for a moment so a whole grid is signed in one call
    if (!flushTimer) flushTimer = setTimeout(flush, 25);
  });
}

/** Pre-sign many URLs at once (e.g. a whole batch) so the grid paints faster. */
export function prefetchImageUrls(urls: (string | null | undefined)[]): Promise<string[]> {
  return Promise.all(urls.map(u => resolveImageUrl(u)));
}

/**
 * React hook: returns a loadable URL for an image, or undefined while signing.
 * Re-signs automatically before the link expires, so photos keep working on a
 * page left open for hours. Bump `retryKey` to force a fresh link.
 */
export function useStorageUrl(url: string | null | undefined, retryKey = 0): string | undefined {
  const [resolved, setResolved] = useState<string | undefined>(() => getCachedSignedUrl(url) ?? undefined);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleRefresh = () => {
      const ms = msUntilRefresh(url);
      if (ms !== null) {
        // setTimeout caps at ~24.8 days; our links last hours, so this is safe
        timer = setTimeout(() => alive && setRefreshTick(t => t + 1), ms + 1000);
      }
    };

    const now = getCachedSignedUrl(url);
    if (now) {
      setResolved(now);
      scheduleRefresh();
    } else {
      setResolved(undefined);
      resolveImageUrl(url).then(u => {
        if (!alive) return;
        setResolved(u || undefined);
        scheduleRefresh();
      });
    }
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [url, retryKey, refreshTick]);

  return resolved;
}
