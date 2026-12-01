/**
 * Duplicate a whole product: listing text, price, tags, measurements and a
 * real copy of every photo (same order). Marketplace links are not copied and
 * the SKU is left blank (a new one is made on Generate), so the copy can be
 * listed as its own item without being mistaken for the original.
 */
import { supabase } from '@/integrations/supabase/client';
import { copyStoredImage } from '@/lib/duplicate-image';
import { hasGeneratedContent } from '@/lib/product-status';

const NOT_COPIED = new Set([
  'id', 'created_at', 'updated_at', 'user_id', 'sku',
  'shopify_product_id', 'shopify_handle', 'uploaded_at', 'upload_error',
  'etsy_listing_id', 'etsy_listing_state', 'ebay_listing_id', 'ebay_listing_state',
  'run_id', 'qc_status', 'deleted_at', 'is_hidden', 'batch_number', 'status',
]);

/** Returns the new product's id. */
export async function duplicateProduct(productId: string): Promise<string> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error('You must be logged in');

  const { data: orig, error } = await supabase.from('products').select('*').eq('id', productId).single();
  if (error || !orig) throw new Error('Product not found');

  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(orig)) if (!NOT_COPIED.has(k)) copy[k] = v;
  copy.user_id = user.id;
  copy.sku = null;
  copy.is_hidden = false;
  copy.status = hasGeneratedContent(orig) ? 'generated' : 'new';
  if (typeof orig.title === 'string' && orig.title.trim()) copy.title = `${orig.title} (copy)`;

  const { data: created, error: insErr } = await supabase
    .from('products')
    .insert(copy as never)
    .select('id')
    .single();
  if (insErr || !created) throw new Error(`Could not create the copy: ${insErr?.message || 'unknown error'}`);

  const { data: images } = await supabase
    .from('images')
    .select('url, position, include_in_shopify, source, batch_id')
    .eq('product_id', productId)
    .is('deleted_at', null)
    .order('position', { ascending: true });

  let failed = 0;
  for (const img of images || []) {
    try {
      const url = await copyStoredImage(img.url, user.id, img.batch_id || orig.batch_id || '');
      const { error: imgErr } = await supabase.from('images').insert({
        url,
        product_id: created.id,
        batch_id: img.batch_id || orig.batch_id,
        position: img.position,
        include_in_shopify: img.include_in_shopify,
        source: img.source,
        user_id: user.id,
      });
      if (imgErr) failed++;
    } catch {
      failed++;
    }
  }
  if (failed > 0) console.warn(`[duplicate product] ${failed} photo(s) could not be copied`);
  return created.id;
}
