import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { GatewayError } from "npm:@lovable.dev/ai-gateway@0.4.1";
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { z } from "npm:zod@3";
import { fillHangerGaps, locateHanger, markHanger } from "./hanger.ts";

// The app sends the photo itself (already turned upright), in two steps:
// "locate" finds the hanger on the whole photo, "erase" fills the blanked-out hanger
// gaps in the area around it.
const photo = z.string().startsWith('data:image/').max(12_000_000);
const aspectRatio = z.enum(['1:1', '3:4', '4:3', '2:3', '3:2', '4:5', '5:4', '9:16', '16:9']);
const requestSchema = z.discriminatedUnion('step', [
  z.object({ step: z.literal('locate'), imageUrl: photo }),
  // "mark" paints the hanger pink so the app can trace its exact outline; that picture is never saved
  z.object({ step: z.literal('mark'), imageUrl: photo, aspectRatio }),
  z.object({
    step: z.literal('erase'),
    imageUrl: photo,
    aspectRatio,
    // What the item is (from the locate step), so the fill is that garment and not a guess
    garment: z.string().max(300).optional(),
  }),
]);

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

    if (parsed.data.step === 'erase') {
      const processedImageUrl = await fillHangerGaps(parsed.data.imageUrl, parsed.data.aspectRatio, parsed.data.garment);
      return json({ processedImageUrl, success: true });
    }

    if (parsed.data.step === 'mark') {
      return json({ processedImageUrl: await markHanger(parsed.data.imageUrl, parsed.data.aspectRatio), success: true });
    }

    const location = await locateHanger(parsed.data.imageUrl);
    // An empty list is an answer too (the app says "no hanger found", and uses it to confirm the hanger is gone)
    return json({ hangerBoxes: location.hanger, protectBoxes: location.protect, garment: location.garment, success: true });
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
