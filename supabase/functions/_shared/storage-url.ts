// The product-images bucket is private. Image rows store the old public URL
// form, which now fails ("Bucket not found"). Before handing an image to the
// AI service or Shopify, swap it for a short-lived signed URL.
import { createClient } from "npm:@supabase/supabase-js@2";

const BUCKET = "product-images";
const PUBLIC_MARKER = `/storage/v1/object/public/${BUCKET}/`;
const SIGN_SECONDS = 60 * 60; // 1 hour: long enough for AI + Shopify to fetch

function pathFromUrl(url: string): string | null {
  const i = url.indexOf(PUBLIC_MARKER);
  if (i === -1) return null;
  const path = url.slice(i + PUBLIC_MARKER.length).split("?")[0];
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

let admin: ReturnType<typeof createClient> | null = null;
function getAdmin() {
  if (!admin) {
    admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );
  }
  return admin;
}

/** Sign many URLs in one call. Non-bucket URLs (data:, external) pass through. */
export async function signImageUrls(urls: unknown): Promise<string[]> {
  if (!Array.isArray(urls)) return [];
  const list = urls.map((u) => (typeof u === "string" ? u : ""));
  const paths = list.map(pathFromUrl);
  const toSign = [...new Set(paths.filter((p): p is string => !!p))];
  if (toSign.length === 0) return list;

  const { data, error } = await getAdmin().storage.from(BUCKET).createSignedUrls(toSign, SIGN_SECONDS);
  if (error || !data) {
    console.error("[storage-url] Failed to sign image URLs:", error);
    return list;
  }
  const signed = new Map<string, string>();
  for (const row of data) {
    if (row.path && row.signedUrl) signed.set(row.path, row.signedUrl);
  }
  return list.map((u, i) => (paths[i] && signed.get(paths[i]!)) || u);
}

export async function signImageUrl(url: unknown): Promise<string> {
  if (typeof url !== "string" || !url) return typeof url === "string" ? url : "";
  return (await signImageUrls([url]))[0];
}
