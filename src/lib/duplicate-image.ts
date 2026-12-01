/**
 * Duplicate a photo: a real copy of the file (so editing one never changes the
 * other), inserted straight after the original in the same product.
 */
import { supabase } from '@/integrations/supabase/client';
import { resolveImageUrl, storagePathFromUrl } from '@/lib/storage-url';

const BUCKET = 'product-images';

export async function copyStoredImage(url: string, userId: string, batchId: string): Promise<string> {
  const src = storagePathFromUrl(url);
  const ext = (src?.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
  const dest = `${userId}/${batchId || 'edits'}/dup-${crypto.randomUUID()}.${ext}`;

  if (src) {
    const { error } = await supabase.storage.from(BUCKET).copy(src, dest);
    if (!error) return supabase.storage.from(BUCKET).getPublicUrl(dest).data.publicUrl;
    console.warn('[duplicate] storage copy failed, falling back to download/upload', error);
  }
  // Fallback: download and upload again
  const res = await fetch(await resolveImageUrl(url));
  if (!res.ok) throw new Error(`Could not read the photo (${res.status})`);
  const blob = await res.blob();
  const { error: upErr } = await supabase.storage
    .from(BUCKET)
    .upload(dest, blob, { contentType: blob.type || 'image/jpeg', upsert: false });
  if (upErr) throw new Error(`Upload failed: ${upErr.message}`);
  return supabase.storage.from(BUCKET).getPublicUrl(dest).data.publicUrl;
}

/** Returns the new image row id. */
export async function duplicateImage(imageId: string): Promise<string> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error('You must be logged in');

  const { data: orig, error: readErr } = await supabase
    .from('images')
    .select('id, url, product_id, batch_id, position, include_in_shopify, source')
    .eq('id', imageId)
    .single();
  if (readErr || !orig) throw new Error('Photo not found');

  const newUrl = await copyStoredImage(orig.url, user.id, orig.batch_id || '');

  // Make room straight after the original
  if (orig.product_id) {
    const { data: later } = await supabase
      .from('images')
      .select('id, position')
      .eq('product_id', orig.product_id)
      .is('deleted_at', null)
      .gt('position', orig.position);
    for (const img of later || []) {
      await supabase.from('images').update({ position: img.position + 1 }).eq('id', img.id);
    }
  }

  const { data: inserted, error: insErr } = await supabase
    .from('images')
    .insert({
      url: newUrl,
      product_id: orig.product_id,
      batch_id: orig.batch_id,
      position: orig.position + 1,
      include_in_shopify: orig.include_in_shopify,
      source: orig.source,
      user_id: user.id,
    })
    .select('id')
    .single();
  if (insErr || !inserted) throw new Error(`Could not save the copy: ${insErr?.message || 'unknown error'}`);
  return inserted.id;
}
