import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { GatewayError } from "npm:@lovable.dev/ai-gateway@0.4.1";
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { z } from "npm:zod@3";
import { signImageUrl } from "../_shared/storage-url.ts";
import { eraseHanger, locateHanger } from "./hanger.ts";

const requestSchema = z.object({
  imageUrl: z.string().min(1).refine(value => value.startsWith('https://') || value.startsWith('data:image/'), 'A valid image URL is required'),
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const client = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
    });
    const { data: { user }, error: authError } = await client.auth.getUser();
    if (!user || authError) {
      return json({ error: 'Please sign in before editing images.', success: false }, 401);
    }

    const parsed = requestSchema.safeParse(await req.json());
    if (!parsed.success) {
      return json({ error: 'A valid image is required.', details: parsed.error.flatten().fieldErrors, success: false }, 400);
    }

    // Private bucket: give the AI a signed link it can actually open
    const imageUrl = await signImageUrl(parsed.data.imageUrl);
    console.log('Processing hanger removal:', imageUrl.substring(0, 50) + '...');

    // Locate the hanger and produce the hanger-free version side by side.
    // The app only copies the hanger area from the edit; the rest stays original.
    const [location, processedImage] = await Promise.all([locateHanger(imageUrl), eraseHanger(imageUrl)]);

    if (location.hanger.length === 0) {
      return json({ error: 'No hanger was found in this photo, so it was left unchanged.', success: false });
    }

    return json({
      processedImageUrl: processedImage,
      hangerBoxes: location.hanger,
      protectBoxes: location.protect,
      success: true,
    });
  } catch (error) {
    console.error('Error in ghost-mannequin function:', error);

    if (error instanceof GatewayError && error.httpStatus === 429) {
      return json({ error: 'Rate limit exceeded. Please try again later.', success: false }, 429);
    }
    if (error instanceof GatewayError && error.httpStatus === 402) {
      return json({ error: 'AI credits exhausted. Please add credits to continue.', success: false }, 402);
    }

    const errorMessage = error instanceof GatewayError
      ? `Hanger removal could not finish (${error.code}). Your original photo is unchanged.`
      : error instanceof Error ? error.message : 'Hanger removal failed';
    return json({ error: errorMessage, success: false, fallback: true });
  }
});
