import { supabase } from '@/integrations/supabase/client';

const PAGE_SIZE = 1000; // Supabase returns at most 1000 rows per request

/**
 * Fetch every (non-deleted) image row for a batch, paging past the
 * 1000-row response cap. Returns the same { data, error } shape as a
 * normal Supabase query so callers can swap it in directly.
 */
export async function fetchAllBatchImageRows(batchId: string) {
  const rows: any[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('images')
      .select('*')
      .eq('batch_id', batchId)
      .is('deleted_at', null)
      .order('position', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error) return { data: null, error };
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
  }
  return { data: rows, error: null };
}
