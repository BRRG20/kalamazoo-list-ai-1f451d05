/**
 * Shared Shopify upload logic used by every "upload to Shopify" button, so they
 * all follow the same rules: excluded photos stay off Shopify, missing titles
 * and prices are auto-filled, and uploads go in small groups that finish well
 * inside the server time limit.
 *
 * Duplicate protection lives on the server (create-shopify-product): it checks
 * the database and Shopify (by SKU) before creating anything, and records each
 * product the moment it is created.
 */
import { supabase } from '@/integrations/supabase/client';
import { generateAutoTitle, getDefaultPrice } from '@/hooks/use-database';
import type { Product } from '@/types';
import { applyMeasurementsToDescription, readMeasurements } from '@/lib/measurements';

// A product with ~10 photos takes ~15-20s; 3 per call stays well under the time limit
const PRODUCTS_PER_REQUEST = 3;

export interface ShopifyImagePayload {
  url: string;
  position: number;
}

export interface ShopifyUploadResult {
  productId: string;
  success: boolean;
  status?: 'created' | 'already_on_shopify' | 'not_on_shopify' | 'failed';
  shopifyProductId?: string;
  shopifyHandle?: string;
  error?: string;
  warnings?: string[];
}

export interface ShopifyUploadSummary {
  results: ShopifyUploadResult[];
  createdCount: number;
  alreadyCount: number;
  errorCount: number;
  partialCount: number;
}

type ImageLike = {
  url: string;
  position: number;
  include_in_shopify?: boolean | null;
  deleted_at?: string | null;
};

/** Only photos meant for Shopify, in display order. */
export function selectShopifyImages(images: ImageLike[]): ShopifyImagePayload[] {
  return images
    .filter(img => img.include_in_shopify !== false && !img.deleted_at)
    .sort((a, b) => a.position - b.position)
    .map(img => ({ url: img.url, position: img.position }));
}

/** On Shopify, but some photos didn't attach last time: Upload again adds them. */
export function needsPhotoRepair(p: { upload_error?: string | null }): boolean {
  return !!p.upload_error && /photo|image/i.test(p.upload_error);
}

/** A product counts as uploaded if it has a Shopify ID or the uploaded status. */
export function isUploadedToShopify(p: { shopify_product_id?: string | null; status?: string | null }): boolean {
  return !!p.shopify_product_id || p.status === 'created_in_shopify';
}

/** The payload sent to the server, with title and price auto-filled if missing. */
export function buildShopifyProductPayload(p: Product) {
  let title = p.title;
  if (!title || title.trim() === '') {
    title = generateAutoTitle(p);
  }

  let price = p.price;
  if (!price || price <= 0) {
    price = getDefaultPrice(p.garment_type, {
      brand: p.brand,
      material: p.material,
      condition: p.condition,
      collections_tags: p.collections_tags,
      title: p.title,
      style: p.style,
    });
  }

  return {
    id: p.id,
    title,
    // Measurements always included, even if typed after the description was generated
    description: applyMeasurementsToDescription(
      p.description_style_a || p.description || '',
      readMeasurements(p.raw_input_text, p.pit_to_pit)
    ),
    price,
    currency: p.currency,
    sku: p.sku,
    brand: p.brand,
    garment_type: p.garment_type,
    shopify_tags: p.shopify_tags,
    collections_tags: p.collections_tags,
  };
}

/**
 * Send products to Shopify in small groups. A failed group does not stop the
 * rest; its products come back as failed so they can simply be retried (the
 * server will recognise any that did get created).
 */
export async function uploadProductsToShopify(opts: {
  products: Product[];
  imagesByProduct: Record<string, ShopifyImagePayload[]>;
  storeUrl: string;
  onProgress?: (done: number, total: number) => void;
}): Promise<ShopifyUploadSummary> {
  const { products, imagesByProduct, storeUrl, onProgress } = opts;
  const results: ShopifyUploadResult[] = [];

  for (let i = 0; i < products.length; i += PRODUCTS_PER_REQUEST) {
    const group = products.slice(i, i + PRODUCTS_PER_REQUEST);
    const images: Record<string, ShopifyImagePayload[]> = {};
    for (const p of group) images[p.id] = imagesByProduct[p.id] || [];

    try {
      const { data, error } = await supabase.functions.invoke('create-shopify-product', {
        body: {
          products: group.map(buildShopifyProductPayload),
          images,
          shopifyStoreUrl: storeUrl,
        },
      });
      if (error) {
        let message = error.message;
        try {
          const ctx = (error as { context?: Response }).context;
          const body = ctx ? await ctx.json() : null;
          if (body?.error) message = body.error;
        } catch { /* keep original message */ }
        throw new Error(message);
      }
      results.push(...((data?.results || []) as ShopifyUploadResult[]));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Upload request failed';
      console.error('[Shopify] Upload group failed:', message);
      for (const p of group) {
        results.push({ productId: p.id, success: false, status: 'failed', error: message });
      }
    }

    onProgress?.(Math.min(i + group.length, products.length), products.length);
  }

  return {
    results,
    createdCount: results.filter(r => r.status === 'created').length,
    alreadyCount: results.filter(r => r.status === 'already_on_shopify').length,
    errorCount: results.filter(r => !r.success).length,
    partialCount: results.filter(r => r.success && !!r.error).length,
  };
}

/**
 * Find products that are already on Shopify (by stored link, exact SKU, or a
 * unique exact title when there's no SKU) and link them, so they show as
 * Uploaded. Never creates anything on Shopify.
 */
export async function checkShopifyLinks(opts: {
  products: Product[];
  storeUrl: string;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ linked: ShopifyUploadResult[]; notFound: number; failed: number; firstError?: string }> {
  const { products, storeUrl, onProgress } = opts;
  const linked: ShopifyUploadResult[] = [];
  let notFound = 0;
  let failed = 0;
  let firstError: string | undefined;
  const GROUP = 10;
  for (let i = 0; i < products.length; i += GROUP) {
    const group = products.slice(i, i + GROUP);
    try {
      const { data, error } = await supabase.functions.invoke('create-shopify-product', {
        body: {
          products: group.map(buildShopifyProductPayload),
          images: {},
          shopifyStoreUrl: storeUrl,
          checkOnly: true,
        },
      });
      if (error) {
        let message = error.message;
        try {
          const ctx = (error as { context?: Response }).context;
          const body = ctx ? await ctx.json() : null;
          if (body?.error) message = body.error;
        } catch { /* keep original message */ }
        throw new Error(message);
      }
      for (const r of (data?.results || []) as ShopifyUploadResult[]) {
        if (r.status === 'already_on_shopify' && r.success) linked.push(r);
        else if (r.status === 'not_on_shopify') notFound++;
        else {
          failed++;
          firstError = firstError || r.error;
        }
      }
    } catch (err) {
      failed += group.length;
      firstError = firstError || (err instanceof Error ? err.message : 'Check failed');
    }
    onProgress?.(Math.min(i + group.length, products.length), products.length);
  }
  return { linked, notFound, failed, firstError };
}
