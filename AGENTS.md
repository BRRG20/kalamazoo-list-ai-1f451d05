# Project decisions

- Use `@lovable.dev/ai-gateway` only inside Edge Functions for image-editing inference (background removal, ghost mannequin); keep its generated Deno contracts under `supabase/functions/_shared/ai-gateway` so gateway credentials and prompts never ship to the browser.
- Ghost mannequin never lets the AI edit a whole photo: the browser blanks the located hanger boxes in a crop around the hanger, the Edge Function only fills those gaps, and `src/lib/hanger-patch.ts` pastes the fill into the full-size original (rejecting fills that do not line up), because whole-image edits redraw and shift the garment.
