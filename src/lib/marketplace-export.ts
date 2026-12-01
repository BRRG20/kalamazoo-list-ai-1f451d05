/**
 * Download listings for any marketplace (Vinted, Depop, eBay...):
 * one folder per product with the photos numbered in order and copy-ready
 * text files (title, description, price, plus a combined listing.txt).
 */
import JSZip from 'jszip';
import { resolveImageUrl } from '@/lib/storage-url';
import { generateAutoTitle, getDefaultPrice } from '@/hooks/use-database';
import { applyMeasurementsToDescription, readMeasurements } from '@/lib/measurements';
import type { Product } from '@/types';

export interface ExportImage {
  url: string;
  position: number;
  include_in_shopify?: boolean | null;
  deleted_at?: string | null;
}

const FOOTER_START = 'We specialize in sourcing original vintage';
const CURRENCY_SYMBOL: Record<string, string> = { GBP: '£', USD: '$', EUR: '€' };

/** Photos to export, in listing order (same set that goes to Shopify). */
export function exportImagesInOrder(images: ExportImage[]): ExportImage[] {
  return images
    .filter(img => img.include_in_shopify !== false && !img.deleted_at)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

export function buildListingTexts(p: Product) {
  const title = (p.title || '').trim() || generateAutoTitle(p);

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
  const priceNumber = price && price > 0 ? price.toFixed(2) : '';
  const symbol = CURRENCY_SYMBOL[(p.currency || 'GBP').toUpperCase()] ?? '';

  // Description with measurements; the long store policy footer is left out
  let description = applyMeasurementsToDescription(
    p.description_style_a || p.description || '',
    readMeasurements(p.raw_input_text, p.pit_to_pit)
  );
  const footerAt = description.indexOf(FOOTER_START);
  if (footerAt !== -1) description = description.slice(0, footerAt);
  description = description.trim();

  const details: [string, string | null | undefined][] = [
    ['Brand', p.brand],
    ['Size', p.size_label],
    ['Recommended size', p.size_recommended],
    ['Condition', p.condition],
    ['Colour', [p.colour_main, p.colour_secondary].filter(Boolean).join(', ')],
    ['Material', p.material],
    ['Category', p.garment_type],
    ['Department', p.department],
    ['SKU', p.sku],
  ];
  const detailLines = details.filter(([, v]) => v && String(v).trim()).map(([k, v]) => `${k}: ${v}`);

  const listing = [
    'TITLE',
    title,
    '',
    'PRICE',
    priceNumber ? `${symbol}${priceNumber}` : '(no price set)',
    '',
    'DESCRIPTION',
    description || '(no description yet)',
    ...(detailLines.length ? ['', 'DETAILS (for the drop-down fields)', ...detailLines] : []),
    '',
  ].join('\n');

  return { title, price: priceNumber, description, listing };
}

function safeName(s: string): string {
  return s.replace(/[\\/:*?"<>|\n\r\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'product';
}

async function fetchBlob(url: string): Promise<Blob | null> {
  try {
    const res = await fetch(await resolveImageUrl(url), { cache: 'no-cache' });
    if (!res.ok) return null;
    return await res.blob();
  } catch {
    return null;
  }
}

function extFor(blob: Blob): string {
  if (blob.type.includes('png')) return 'png';
  if (blob.type.includes('webp')) return 'webp';
  return 'jpg';
}

async function addProductToZip(folder: JSZip, product: Product, images: ExportImage[]): Promise<number> {
  const texts = buildListingTexts(product);
  folder.file('title.txt', texts.title + '\n');
  folder.file('description.txt', texts.description + '\n');
  folder.file('price.txt', (texts.price || '') + '\n');
  folder.file('listing.txt', texts.listing);

  const ordered = exportImagesInOrder(images);
  let missing = 0;
  // A few at a time keeps memory reasonable on phones
  for (let i = 0; i < ordered.length; i += 4) {
    const chunk = ordered.slice(i, i + 4);
    const blobs = await Promise.all(chunk.map(img => fetchBlob(img.url)));
    blobs.forEach((blob, j) => {
      if (!blob) {
        missing++;
        return;
      }
      const n = String(i + j + 1).padStart(2, '0');
      folder.file(`${n}.${extFor(blob)}`, blob);
    });
  }
  return missing;
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/**
 * Download one or more products as a zip. One product: its files at the top
 * of the zip. Several: one folder per product ("01 SKU Title").
 */
export async function downloadListingsForMarketplace(
  items: { product: Product; images: ExportImage[] }[],
  onProgress?: (done: number, total: number) => void
): Promise<{ products: number; missingImages: number }> {
  if (items.length === 0) throw new Error('Nothing to download');
  const zip = new JSZip();
  let missingImages = 0;

  for (let k = 0; k < items.length; k++) {
    const { product, images } = items[k];
    const name = safeName([product.sku, buildListingTexts(product).title].filter(Boolean).join(' '));
    const folder = items.length === 1 ? zip : zip.folder(`${String(k + 1).padStart(2, '0')} ${name}`)!;
    missingImages += await addProductToZip(folder, product, images);
    onProgress?.(k + 1, items.length);
  }

  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  const zipName = items.length === 1
    ? safeName([items[0].product.sku, buildListingTexts(items[0].product).title].filter(Boolean).join(' '))
    : `kalamazoo-listings-${items.length}-products`;
  triggerDownload(blob, `${zipName}.zip`);
  return { products: items.length, missingImages };
}
