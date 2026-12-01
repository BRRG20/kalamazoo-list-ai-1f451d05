import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { encode as encodeBase64 } from "https://deno.land/std@0.168.0/encoding/base64.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { signImageUrl } from "../_shared/storage-url.ts";
import { verifyAuth, unauthorizedResponse, corsHeaders } from "../_shared/auth.ts";

// Shopify retires API versions after ~12 months and silently serves the oldest
// supported one instead, so keep this pinned to a current stable version.
const SHOPIFY_API_VERSION = '2026-10';

// Input validation constants
const MAX_PRODUCTS = 100;
const MAX_STRING_LENGTH = 1000;
const IMAGE_UPLOAD_RETRIES = 3;
const RETRY_DELAY_MS = 1000;

function sanitizeString(value: unknown, maxLength = MAX_STRING_LENGTH): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') return String(value).slice(0, maxLength);
  return value.slice(0, maxLength).trim();
}

function validateProducts(products: unknown): { valid: boolean; error?: string } {
  if (!Array.isArray(products)) {
    return { valid: false, error: 'Products must be an array' };
  }
  if (products.length === 0) {
    return { valid: false, error: 'At least one product is required' };
  }
  if (products.length > MAX_PRODUCTS) {
    return { valid: false, error: `Maximum ${MAX_PRODUCTS} products allowed per request` };
  }
  return { valid: true };
}

function validateStoreUrl(url: unknown): { valid: boolean; error?: string; sanitized?: string } {
  if (!url || typeof url !== 'string') {
    return { valid: false, error: 'Shopify store URL is required' };
  }
  let storeUrl = url.trim();

  // Convert admin.shopify.com/store/STORE_NAME format to STORE_NAME.myshopify.com
  const adminMatch = storeUrl.match(/admin\.shopify\.com\/store\/([^\/]+)/);
  if (adminMatch) {
    storeUrl = `https://${adminMatch[1]}.myshopify.com`;
  }

  // Remove protocol, any path and trailing slash
  const cleaned = storeUrl
    .replace(/^https?:\/\//, '')
    .split('/')[0];

  if (!cleaned.endsWith('.myshopify.com')) {
    return { valid: false, error: 'Invalid Shopify store URL. Should be like: https://yourstore.myshopify.com' };
  }

  return { valid: true, sanitized: `https://${cleaned}` };
}

interface ProductPayload {
  id: string;
  title: string;
  description: string;
  price: number | null;
  currency: string;
  sku: string | null;
  brand: string | null;
  garment_type: string | null;
  shopify_tags: string | null;
  collections_tags: string | null;
}

interface ImagePayload {
  url: string;
  position: number;
}

type ResultStatus = 'created' | 'already_on_shopify' | 'not_on_shopify' | 'failed';

interface ProductResult {
  productId: string;
  success: boolean;
  status: ResultStatus;
  shopifyProductId?: string;
  shopifyHandle?: string;
  error?: string;
  warnings?: string[];
  imageResults?: { url: string; success: boolean; error?: string }[];
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function toGid(id: string | number): string {
  const s = String(id);
  return s.startsWith('gid://') ? s : `gid://shopify/Product/${s}`;
}

function numericId(id: string): string {
  return id.replace('gid://shopify/Product/', '');
}

// Build a de-duplicated (case-insensitive) tag list
function buildTags(...sources: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const src of sources) {
    if (!src) continue;
    for (const raw of src.split(',')) {
      const t = raw.trim();
      if (!t) continue;
      const key = t.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push(t);
    }
  }
  return tags;
}

// Format description for Shopify - preserve line breaks properly
function formatDescriptionHtml(desc: string): string {
  if (!desc) return '';
  return desc
    .split(/\n\n+/)
    .filter(Boolean)
    .map(para => `<p>${para.trim().replace(/\n/g, '<br>')}</p>`)
    .join('');
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authResult = await verifyAuth(req);
    if (!authResult.authenticated) {
      return unauthorizedResponse(authResult.error);
    }

    const body = await req.json();
    const products = body.products;
    const images: Record<string, ImagePayload[]> = body.images || {};
    const shopifyStoreUrl = body.shopifyStoreUrl;
    // Check mode: only find products that are already on Shopify and link them.
    // Never creates anything.
    const checkOnly = body.checkOnly === true;

    const productsValidation = validateProducts(products);
    if (!productsValidation.valid) {
      return new Response(
        JSON.stringify({ error: productsValidation.error }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const urlValidation = validateStoreUrl(shopifyStoreUrl);
    if (!urlValidation.valid) {
      return new Response(
        JSON.stringify({ error: urlValidation.error }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    const storeUrl = urlValidation.sanitized!;

    const shopifyAccessToken = Deno.env.get('SHOPIFY_ACCESS_TOKEN');
    if (!shopifyAccessToken) {
      console.error('SHOPIFY_ACCESS_TOKEN secret not configured');
      return new Response(
        JSON.stringify({ error: 'Shopify access token not configured. Please contact your administrator.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const apiBase = `${storeUrl}/admin/api/${SHOPIFY_API_VERSION}`;
    const shopifyHeaders = {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': shopifyAccessToken,
    };

    // Database client acting as the signed-in user (row level security applies),
    // so the function can see and record upload state itself.
    const db = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: req.headers.get('Authorization')! } } },
    );

    // ---------- Shopify helpers ----------

    async function shopifyFetch(path: string, init: RequestInit = {}, attempts = 3): Promise<Response> {
      let last: Response | null = null;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const res = await fetch(`${apiBase}${path}`, { ...init, headers: { ...shopifyHeaders, ...(init.headers || {}) } });
        if (res.status !== 429 && res.status < 500) return res;
        last = res;
        const retryAfter = Number(res.headers.get('Retry-After')) || attempt;
        await sleep(retryAfter * 1000);
      }
      return last!;
    }

    // Does a product with this ID still exist on Shopify? Only a definite 404
    // counts as "gone"; any other error stops the upload rather than risk a duplicate.
    async function getShopifyProduct(id: string): Promise<{ id: string; handle: string } | null> {
      const res = await shopifyFetch(`/products/${numericId(id)}.json?fields=id,handle`);
      if (res.status === 404) {
        await res.text();
        return null;
      }
      if (!res.ok) {
        throw new Error(`Could not confirm existing Shopify product: ${res.status} - ${(await res.text()).slice(0, 200)}`);
      }
      const data = await res.json();
      return data.product ? { id: String(data.product.id), handle: data.product.handle } : null;
    }

    // Find an existing Shopify product by exact SKU match
    async function findBySku(sku: string): Promise<{ id: string; handle: string } | null> {
      const query = `sku:"${sku.replace(/["\\]/g, '')}"`;
      const res = await shopifyFetch('/graphql.json', {
        method: 'POST',
        body: JSON.stringify({
          query: `query($q: String!) {
            productVariants(first: 10, query: $q) {
              edges { node { sku product { legacyResourceId handle } } }
            }
          }`,
          variables: { q: query },
        }),
      });
      if (!res.ok) {
        throw new Error(`SKU lookup failed: ${res.status} - ${await res.text()}`);
      }
      const data = await res.json();
      if (data.errors) {
        throw new Error(`SKU lookup failed: ${JSON.stringify(data.errors).slice(0, 300)}`);
      }
      const edges = data.data?.productVariants?.edges || [];
      const match = edges.find((e: any) => (e.node?.sku || '').trim().toLowerCase() === sku.trim().toLowerCase());
      return match ? { id: String(match.node.product.legacyResourceId), handle: match.node.product.handle } : null;
    }

    // Find a Shopify product by exact title; only if exactly one matches
    async function findByUniqueTitle(title: string): Promise<{ id: string; handle: string } | null> {
      const t = title.trim();
      if (!t) return null;
      const res = await shopifyFetch('/graphql.json', {
        method: 'POST',
        body: JSON.stringify({
          query: `query($q: String!) {
            products(first: 10, query: $q) { edges { node { legacyResourceId handle title } } }
          }`,
          variables: { q: `title:"${t.replace(/["\\]/g, '')}"` },
        }),
      });
      if (!res.ok) throw new Error(`Title lookup failed: ${res.status} - ${await res.text()}`);
      const data = await res.json();
      if (data.errors) throw new Error(`Title lookup failed: ${JSON.stringify(data.errors).slice(0, 300)}`);
      const exact = (data.data?.products?.edges || []).filter(
        (e: any) => (e.node?.title || '').trim().toLowerCase() === t.toLowerCase()
      );
      return exact.length === 1 ? { id: String(exact[0].node.legacyResourceId), handle: exact[0].node.handle } : null;
    }

    let cachedLocationId: string | null | undefined;
    async function getPrimaryLocationId(): Promise<string | null> {
      if (cachedLocationId !== undefined) return cachedLocationId;
      const res = await shopifyFetch('/locations.json');
      if (!res.ok) {
        console.warn(`Could not read locations: ${res.status} - ${await res.text()}`);
        cachedLocationId = null;
        return null;
      }
      const data = await res.json();
      const loc = (data.locations || []).find((l: any) => l.active) || data.locations?.[0];
      cachedLocationId = loc ? String(loc.id) : null;
      return cachedLocationId;
    }

    // Shopify no longer accepts inventory_quantity when creating a product, so set stock explicitly
    async function setStockToOne(inventoryItemId: string): Promise<string | null> {
      const locationId = await getPrimaryLocationId();
      if (!locationId) return 'Stock not set: could not read store locations (token needs read_locations scope)';
      const res = await shopifyFetch('/inventory_levels/set.json', {
        method: 'POST',
        body: JSON.stringify({ location_id: Number(locationId), inventory_item_id: Number(inventoryItemId), available: 1 }),
      });
      if (!res.ok) {
        return `Stock not set: ${res.status} - ${(await res.text()).slice(0, 200)} (token needs write_inventory scope)`;
      }
      return null;
    }

    async function uploadImageWithRetry(
      shopifyProductId: string,
      imageUrl: string,
      position: number,
    ): Promise<{ success: boolean; error?: string }> {
      for (let attempt = 1; attempt <= IMAGE_UPLOAD_RETRIES; attempt++) {
        try {
          const response = await fetch(`${apiBase}/products/${shopifyProductId}/images.json`, {
            method: 'POST',
            headers: shopifyHeaders,
            body: JSON.stringify({ image: { src: imageUrl, position: position + 1 } }),
          });
          if (response.ok) {
            await response.json();
            return { success: true };
          }
          const errorText = await response.text();
          console.error(`Image upload attempt ${attempt}/${IMAGE_UPLOAD_RETRIES} failed: ${response.status} - ${errorText}`);
          if (response.status >= 400 && response.status < 500 && response.status !== 429) {
            return { success: false, error: `Image upload failed: ${response.status} - ${errorText}` };
          }
        } catch (error) {
          console.error(`Image upload attempt ${attempt}/${IMAGE_UPLOAD_RETRIES} error:`, error);
        }
        if (attempt < IMAGE_UPLOAD_RETRIES) await sleep(RETRY_DELAY_MS * attempt);
      }
      return { success: false, error: `Failed to upload image after ${IMAGE_UPLOAD_RETRIES} attempts` };
    }

    // Send the photo file itself (when Shopify can't fetch it from the link)
    async function uploadImageAsAttachment(
      shopifyProductId: string,
      imageUrl: string,
      position: number,
    ): Promise<{ success: boolean; error?: string }> {
      try {
        const fileRes = await fetch(imageUrl);
        if (!fileRes.ok) return { success: false, error: `Could not read photo (${fileRes.status})` };
        const bytes = new Uint8Array(await fileRes.arrayBuffer());
        if (bytes.length > 19 * 1024 * 1024) return { success: false, error: 'Photo is larger than Shopify allows (20MB)' };
        const type = fileRes.headers.get('content-type') || 'image/jpeg';
        const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
        const res = await shopifyFetch(`/products/${shopifyProductId}/images.json`, {
          method: 'POST',
          body: JSON.stringify({ image: { attachment: encodeBase64(bytes), filename: `photo-${position + 1}.${ext}`, position: position + 1 } }),
        });
        if (res.ok) {
          await res.json();
          return { success: true };
        }
        return { success: false, error: `Image upload failed: ${res.status} - ${(await res.text()).slice(0, 200)}` };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : 'Image upload failed' };
      }
    }

    /** Link first, then the file itself if the link didn't work. */
    async function uploadImage(shopifyProductId: string, storedUrl: string, position: number) {
      const signed = await signImageUrl(storedUrl);
      const viaLink = await uploadImageWithRetry(shopifyProductId, signed, position);
      if (viaLink.success) return viaLink;
      console.warn(`  - Link upload failed (${viaLink.error}); sending the file instead`);
      const viaFile = await uploadImageAsAttachment(shopifyProductId, signed, position);
      return viaFile.success ? viaFile : { success: false, error: viaFile.error || viaLink.error };
    }

    /**
     * Product already on Shopify: add any photos that are missing (e.g. a
     * previous upload created the product but its photos failed).
     */
    async function ensureImages(shopifyProductId: string, productImages: ImagePayload[]) {
      if (productImages.length === 0) return { added: 0, missing: 0 };
      const res = await shopifyFetch(`/products/${numericId(shopifyProductId)}/images/count.json`);
      if (!res.ok) {
        await res.text();
        return { added: 0, missing: 0 };
      }
      const have = Number((await res.json()).count) || 0;
      if (have >= productImages.length) return { added: 0, missing: 0 };
      let added = 0, missing = 0;
      for (let i = have; i < productImages.length; i++) {
        const r = await uploadImage(numericId(shopifyProductId), productImages[i].url, i);
        if (r.success) added++;
        else missing++;
        await sleep(200);
      }
      console.log(`  - Repaired photos: ${added} added, ${missing} still missing`);
      return { added, missing };
    }

    // Record the Shopify link in the database straight away, so a timeout or a
    // closed browser tab can never cause the same product to be created twice.
    async function recordUploaded(productId: string, shopifyId: string, handle: string) {
      const { error } = await db
        .from('products')
        .update({
          status: 'created_in_shopify',
          shopify_product_id: toGid(shopifyId),
          shopify_handle: handle,
          uploaded_at: new Date().toISOString(),
          upload_error: null,
        })
        .eq('id', productId);
      if (error) console.error(`  - Failed to record upload for ${productId}:`, error.message);
    }

    // Remember that photos are missing, so the next Upload adds them
    async function notePhotosMissing(productId: string, missing: number, total: number) {
      const { error } = await db
        .from('products')
        .update({ upload_error: `On Shopify, but ${missing} of ${total} photos didn't attach. Press Upload again to add them.` })
        .eq('id', productId);
      if (error) console.error(`  - Could not note missing photos for ${productId}:`, error.message);
    }

    // ---------- Load current state from the database ----------

    const typedProducts = products as ProductPayload[];
    const ids = typedProducts.map(p => p.id);
    const { data: dbRows, error: dbError } = await db
      .from('products')
      .select('id, sku, shopify_product_id, status')
      .in('id', ids);
    if (dbError) {
      console.error('Could not load products from database:', dbError.message);
      return new Response(
        JSON.stringify({ error: 'Could not check upload status. Please try again.' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
    const dbById = new Map((dbRows || []).map(r => [r.id, r]));

    console.log(`Processing ${typedProducts.length} products for Shopify store: ${storeUrl}`);

    const results: ProductResult[] = [];
    const seenProductIds = new Set<string>();
    const seenSkus = new Map<string, string>(); // sku -> shopify id created/linked in this request

    for (const product of typedProducts) {
      try {
        if (seenProductIds.has(product.id)) continue;
        seenProductIds.add(product.id);

        const row = dbById.get(product.id);
        if (!row) {
          results.push({ productId: product.id, success: false, status: 'failed', error: 'Product not found in your account' });
          continue;
        }

        const sanitizedTitle = sanitizeString(product.title, 255);
        const sanitizedSku = sanitizeString(row.sku ?? product.sku, 100);
        const sanitizedBrand = sanitizeString(product.brand, 100);
        const sanitizedGarmentType = sanitizeString(product.garment_type, 100);
        const skuKey = sanitizedSku.toLowerCase();

        console.log(`Processing product ${sanitizedSku || product.id}: ${sanitizedTitle}`);

        // CHECK 1: already linked in our database and still on Shopify
        if (row.shopify_product_id) {
          const existing = await getShopifyProduct(row.shopify_product_id);
          if (existing) {
            console.log(`  - Already on Shopify (${existing.id}), not creating again`);
            await recordUploaded(product.id, existing.id, existing.handle);
            const repair = checkOnly
              ? { added: 0, missing: 0 }
              : await ensureImages(existing.id, [...(images[product.id] || [])].sort((a, b) => a.position - b.position));
            results.push({
              productId: product.id, success: true, status: 'already_on_shopify',
              shopifyProductId: toGid(existing.id), shopifyHandle: existing.handle,
              ...(repair.added ? { warnings: [`${repair.added} missing photo(s) added`] } : {}),
              ...(repair.missing ? { error: `On Shopify, but ${repair.missing} photo(s) still could not be added` } : {}),
            });
            if (repair.missing) await notePhotosMissing(product.id, repair.missing, (images[product.id] || []).length);
            if (skuKey) seenSkus.set(skuKey, existing.id);
            continue;
          }
          console.log(`  - Stored Shopify ID ${row.shopify_product_id} no longer exists on Shopify`);
        }

        // CHECK 2: same SKU twice in this upload
        if (skuKey && seenSkus.has(skuKey)) {
          results.push({
            productId: product.id, success: false, status: 'failed',
            error: `Duplicate SKU ${sanitizedSku}: another product in this upload already uses it`,
          });
          continue;
        }

        // CHECK 3: a product with this SKU already exists on Shopify
        if (sanitizedSku) {
          const existing = await findBySku(sanitizedSku);
          if (existing) {
            console.log(`  - SKU ${sanitizedSku} already on Shopify (${existing.id}), linking instead of creating`);
            await recordUploaded(product.id, existing.id, existing.handle);
            seenSkus.set(skuKey, existing.id);
            const repair = checkOnly
              ? { added: 0, missing: 0 }
              : await ensureImages(existing.id, [...(images[product.id] || [])].sort((a, b) => a.position - b.position));
            results.push({
              productId: product.id, success: true, status: 'already_on_shopify',
              shopifyProductId: toGid(existing.id), shopifyHandle: existing.handle,
              ...(repair.added ? { warnings: [`${repair.added} missing photo(s) added`] } : {}),
              ...(repair.missing ? { error: `On Shopify, but ${repair.missing} photo(s) still could not be added` } : {}),
            });
            if (repair.missing) await notePhotosMissing(product.id, repair.missing, (images[product.id] || []).length);
            continue;
          }
        }

        if (checkOnly) {
          // No SKU to match on: fall back to a unique exact title
          if (!sanitizedSku && sanitizedTitle) {
            const byTitle = await findByUniqueTitle(sanitizedTitle);
            if (byTitle) {
              console.log(`  - Title match on Shopify (${byTitle.id}), linking`);
              await recordUploaded(product.id, byTitle.id, byTitle.handle);
              results.push({
                productId: product.id, success: true, status: 'already_on_shopify',
                shopifyProductId: toGid(byTitle.id), shopifyHandle: byTitle.handle,
              });
              continue;
            }
          }
          results.push({ productId: product.id, success: true, status: 'not_on_shopify' });
          continue;
        }

        const productImages = [...(images[product.id] || [])].sort((a, b) => a.position - b.position);
        const tags = buildTags(product.shopify_tags, product.collections_tags);
        const warnings: string[] = [];
        if (!sanitizedSku) warnings.push('No SKU: duplicate check on Shopify was not possible');

        // STEP 1: Create product WITHOUT images first
        const shopifyProduct = {
          product: {
            title: sanitizedTitle || sanitizedSku || 'Untitled Product',
            body_html: formatDescriptionHtml(product.description || ''),
            vendor: sanitizedBrand || 'Kalamazoo Vintage',
            product_type: sanitizedGarmentType || '',
            tags: tags.join(', '),
            variants: [
              {
                price: product.price != null && product.price > 0 ? product.price.toFixed(2) : '0.00',
                sku: sanitizedSku || '',
                inventory_management: 'shopify',
                inventory_policy: 'deny',
              }
            ],
          }
        };

        const shopifyResponse = await shopifyFetch('/products.json', {
          method: 'POST',
          body: JSON.stringify(shopifyProduct),
        }, 1);

        if (!shopifyResponse.ok) {
          const errorText = await shopifyResponse.text();
          console.error(`  - Shopify product creation error: ${shopifyResponse.status} - ${errorText}`);
          results.push({
            productId: product.id, success: false, status: 'failed',
            error: `Shopify API error: ${shopifyResponse.status} - ${errorText.slice(0, 300)}`,
          });
          continue;
        }

        const createdProduct = (await shopifyResponse.json()).product;
        const shopifyProductId = String(createdProduct.id);
        if (skuKey) seenSkus.set(skuKey, shopifyProductId);
        console.log(`  - Product created: ${shopifyProductId}`);

        // Record immediately, before the slower image uploads
        await recordUploaded(product.id, shopifyProductId, createdProduct.handle);

        // STEP 2: Stock of 1 (one-off vintage piece)
        const variant = createdProduct.variants?.[0];
        if (variant?.inventory_item_id && Number(variant.inventory_quantity) !== 1) {
          const stockWarning = await setStockToOne(String(variant.inventory_item_id));
          if (stockWarning) {
            console.warn(`  - ${stockWarning}`);
            warnings.push(stockWarning);
          }
        }

        // STEP 3: Upload images one by one
        const imageResults: { url: string; success: boolean; error?: string }[] = [];
        for (let i = 0; i < productImages.length; i++) {
          const img = productImages[i];
          // Private bucket: Shopify needs a signed link to download the photo
          const result = await uploadImage(shopifyProductId, img.url, i);
          imageResults.push({ url: img.url, success: result.success, error: result.error });
          if (!result.success) console.error(`  - Failed to upload image ${i + 1}: ${result.error}`);
          if (i < productImages.length - 1) await sleep(200);
        }

        const failedImages = imageResults.filter(r => !r.success).length;
        if (failedImages > 0) {
          warnings.push(`${failedImages}/${productImages.length} images failed`);
          await notePhotosMissing(product.id, failedImages, productImages.length);
        }

        results.push({
          productId: product.id,
          success: true,
          status: 'created',
          shopifyProductId: toGid(shopifyProductId),
          shopifyHandle: createdProduct.handle,
          imageResults,
          warnings: warnings.length ? warnings : undefined,
          error: failedImages > 0
            ? `On Shopify, but ${failedImages} of ${productImages.length} photos didn't attach. Press Upload again to add them.`
            : undefined,
        });
      } catch (productError) {
        console.error(`Error processing product ${product.id}:`, productError);
        results.push({
          productId: product.id, success: false, status: 'failed',
          error: productError instanceof Error ? productError.message : 'Unknown error',
        });
      }

      // Delay between products to avoid rate limiting
      await sleep(300);
    }

    const createdCount = results.filter(r => r.status === 'created').length;
    const alreadyCount = results.filter(r => r.status === 'already_on_shopify').length;
    const successCount = results.filter(r => r.success).length;
    const errorCount = results.filter(r => !r.success).length;
    const partialCount = results.filter(r => r.status === 'created' && r.error).length;

    console.log(`Completed: ${createdCount} created, ${alreadyCount} already on Shopify, ${errorCount} errors, ${partialCount} with image warnings`);

    return new Response(
      JSON.stringify({ results, successCount, createdCount, alreadyCount, errorCount, partialCount }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('Edge function error:', error);
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : 'Unknown error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
