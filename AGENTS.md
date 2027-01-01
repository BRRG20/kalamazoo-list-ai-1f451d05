# Project decisions

- Use `@lovable.dev/ai-gateway` only inside Edge Functions for background-removal inference; keep its generated Deno contracts under `supabase/functions/_shared/ai-gateway` so gateway credentials and prompts never ship to the browser.