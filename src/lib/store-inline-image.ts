import { supabase } from '@/integrations/supabase/client';

/**
 * AI image tools sometimes hand back the whole image as a "data:" URL.
 * Saving that into the images table made rows ~1.6 MB each, so opening a batch
 * downloaded tens of MB. Upload it to storage and return a normal storage URL.
 * Anything that isn't a data URL is returned unchanged. If the upload fails we
 * throw rather than save the inline image.
 */
export async function storeInlineImage(url: string): Promise<string> {
  if (!url || !url.startsWith('data:')) return url;

  const match = url.match(/^data:([^;,]+)(;base64)?,(.*)$/s);
  if (!match) throw new Error('Unrecognised image data');
  const mimeType = match[1] || 'image/png';
  const isBase64 = !!match[2];
  const payload = match[3];

  let bytes: Uint8Array<ArrayBuffer>;
  if (isBase64) {
    const binary = atob(payload);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  } else {
    bytes = new TextEncoder().encode(decodeURIComponent(payload));
  }

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error('You must be logged in');

  const ext = mimeType.includes('png') ? 'png' : mimeType.includes('webp') ? 'webp' : 'jpg';
  // First folder must be the user's id (storage upload policy)
  const path = `${user.id}/ai/${crypto.randomUUID()}.${ext}`;
  const { error } = await supabase.storage
    .from('product-images')
    .upload(path, new Blob([bytes], { type: mimeType }), { contentType: mimeType, upsert: false });
  if (error) throw new Error(`Image upload failed: ${error.message}`);

  return supabase.storage.from('product-images').getPublicUrl(path).data.publicUrl;
}
