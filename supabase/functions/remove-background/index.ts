import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { isBucketUrl, signImageUrl } from "../_shared/storage-url.ts";
import { generateChatCompletion, GatewayError } from "npm:@lovable.dev/ai-gateway@0.4.1";
import type {} from "../_shared/ai-gateway/models.d.ts";
import { backgroundRemovalPrompt, CLEANUP_PROMPT } from "./prompts.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { z } from "npm:zod@3";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { verifyWhiteBackground } from './verification.ts';

const requestSchema = z.object({
  imageUrl: z.string().min(1).refine(value => value.startsWith('https://') || value.startsWith('data:image/'), 'A valid image URL is required'),
  secondPass: z.boolean().optional().default(false),
  shadow: z.enum(['none', 'light', 'medium', 'harsh']).optional().default('none'),
});

async function editBackground(imageUrl: string, prompt: string): Promise<string> {
  const data = await generateChatCompletion({
    // This is the same model the gateway resolved the old preview alias to.
    model: 'google/gemini-2.5-flash-image',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: imageUrl } },
      ],
    }],
    modalities: ['image', 'text'],
  });
  const message = data.choices?.[0]?.message;
  if (message?.refusal) throw new Error('The image could not be edited. Please try a different photo.');
  const generatedImage = message?.images?.[0]?.image_url?.url;
  if (!generatedImage) throw new Error('No edited image was returned. Your original photo is unchanged.');
  return generatedImage;
}

async function processBackgroundRemoval(
  imageUrl: string,
  shadow: 'none' | 'light' | 'medium' | 'harsh' = 'none',
): Promise<string> {
  return editBackground(imageUrl, backgroundRemovalPrompt(shadow));
}

async function cleanupPass(imageUrl: string): Promise<string> {
  return editBackground(imageUrl, CLEANUP_PROMPT);
}

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authorization = req.headers.get('Authorization');
    const client = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authorization || '' } },
    });
    const { data: { user }, error: authError } = await client.auth.getUser();
    if (!user || authError) {
      return new Response(JSON.stringify({ error: 'Please sign in before editing images.', success: false }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const parsed = requestSchema.safeParse(await req.json());
    if (!parsed.success) {
      return new Response(JSON.stringify({ error: 'Invalid background-removal options.', details: parsed.error.flatten(), success: false }), {
        status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const { imageUrl: rawImageUrl, secondPass, shadow } = parsed.data;
    // Private bucket: give the AI a signed link it can actually open
    // Signed as the signed-in user, so only their own photos can be opened.
    const imageUrl = await signImageUrl(rawImageUrl, client);
    if (isBucketUrl(imageUrl)) {
      return new Response(JSON.stringify({ error: 'This photo could not be opened with your account.', success: false }), {
        status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    
    if (!imageUrl) {
      throw new Error('imageUrl is required');
    }

    console.log('Processing image for background removal:', { 
      imageUrl: imageUrl.substring(0, 50) + '...', 
      secondPass, 
      shadow 
    });

    // First pass - remove background (with shadow if requested)
    let processedImage = await processBackgroundRemoval(imageUrl, shadow);
    console.log('First pass complete');

    // Second pass - cleanup for better edge quality
    if (secondPass) {
      try {
        processedImage = await cleanupPass(processedImage);
        console.log('Cleanup pass complete');
      } catch (cleanupError) {
        console.error('Cleanup pass failed, using first pass result:', cleanupError);
        // Continue with first pass result if cleanup fails
      }
    }

    await verifyWhiteBackground(imageUrl, processedImage, shadow);
    console.log('White background and subject preservation verified');

    return new Response(JSON.stringify({ 
      processedImageUrl: processedImage,
      success: true,
      verified: true
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (error) {
    console.error('Error in remove-background function:', error);
    
    const errorMessage = error instanceof GatewayError
      ? `Image editing could not finish (${error.code}). Your original photo is unchanged.`
      : error instanceof Error ? error.message : 'Background removal failed';
    
    // Check for rate limit or credit errors
    if (error instanceof GatewayError && error.httpStatus === 429) {
      return new Response(JSON.stringify({ error: 'Rate limit exceeded. Please try again later.', success: false }), {
        status: 429,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    if (error instanceof GatewayError && error.httpStatus === 402) {
      return new Response(JSON.stringify({ error: 'AI credits exhausted. Please add credits to continue.', success: false }), {
        status: 402,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    
    return new Response(JSON.stringify({ 
      error: errorMessage,
      success: false,
      fallback: true
    }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});