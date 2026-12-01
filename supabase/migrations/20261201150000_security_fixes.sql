-- Security fixes for Lovable's security scan (1 Dec 2026)
--
-- 1. CRITICAL: product-images files could be downloaded by anyone (even signed
--    out). Replace the open read rule with one that only lets a signed-in user
--    read photos in their own folder, photos they uploaded, or photos listed in
--    their own images records. The backend (service role) is unaffected.
-- 2. CRITICAL: some tables had rules that let everyone through. Remove every
--    "anyone, always" rule in the public schema; the app needs a sign-in for
--    everything. AI model reference lists stay readable to signed-in users.
-- 3. WARNING: any signed-in user could change lister_sku_sequence. The app does
--    not write to it; remove all write rules (backend can still use it).

------------------------------------------------------------------------------
-- 1. Storage: product-images read access
------------------------------------------------------------------------------
DO $$
DECLARE p record;
BEGIN
  FOR p IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND cmd = 'SELECT'
      AND qual ILIKE '%product-images%'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON storage.objects', p.policyname);
  END LOOP;
END $$;

-- Fast lookup for the "listed in your own images records" check below
CREATE INDEX IF NOT EXISTS images_url_hash_idx ON public.images USING hash (url);

CREATE POLICY "Owners can view their product images"
ON storage.objects
FOR SELECT
TO authenticated
USING (
  bucket_id = 'product-images'
  AND (
    (storage.foldername(name))[1] = auth.uid()::text
    OR owner = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.images i
      WHERE i.user_id = auth.uid()
        AND (
          i.url = 'https://bembvdjhyrlgkdiqkfqr.supabase.co/storage/v1/object/public/product-images/' || storage.objects.name
          OR i.thumb_url = 'https://bembvdjhyrlgkdiqkfqr.supabase.co/storage/v1/object/public/product-images/' || storage.objects.name
        )
    )
  )
);

-- Keep the bucket itself private
UPDATE storage.buckets SET public = false WHERE id = 'product-images';

------------------------------------------------------------------------------
-- 2. Public-schema rules that let everyone through
------------------------------------------------------------------------------
-- Each such rule is re-created for signed-in users only (same effect for you,
-- but signed-out visitors are locked out). authorized_emails and the AI model
-- tables are handled explicitly below instead.
DO $$
DECLARE p record;
BEGIN
  FOR p IN
    SELECT tablename, policyname, permissive, cmd, qual, with_check FROM pg_policies
    WHERE schemaname = 'public'
      AND (roles @> ARRAY['public']::name[] OR roles @> ARRAY['anon']::name[])
      AND (coalesce(qual, '') = 'true' OR coalesce(with_check, '') = 'true')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', p.policyname, p.tablename);
    IF p.tablename NOT IN ('authorized_emails', 'ai_fashion_models', 'ai_model_poses') THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I AS %s FOR %s TO authenticated %s %s',
        left(p.policyname, 50) || ' (signed in)',
        p.tablename,
        p.permissive,
        p.cmd,
        CASE WHEN p.qual IS NOT NULL THEN 'USING (' || p.qual || ')' ELSE '' END,
        CASE WHEN p.with_check IS NOT NULL THEN 'WITH CHECK (' || p.with_check || ')' ELSE '' END
      );
    END IF;
  END LOOP;
END $$;

-- AI model reference data: signed-in users only (read-only)
DROP POLICY IF EXISTS "Signed-in users can view AI models" ON public.ai_fashion_models;
CREATE POLICY "Signed-in users can view AI models"
ON public.ai_fashion_models FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "Signed-in users can view AI model poses" ON public.ai_model_poses;
CREATE POLICY "Signed-in users can view AI model poses"
ON public.ai_model_poses FOR SELECT TO authenticated USING (true);

-- authorized_emails: no client access at all (backend/service role only)

------------------------------------------------------------------------------
-- 3. lister_sku_sequence: no writes from the app
------------------------------------------------------------------------------
DO $$
DECLARE p record;
BEGIN
  FOR p IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'lister_sku_sequence'
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.lister_sku_sequence', p.policyname);
  END LOOP;
END $$;
