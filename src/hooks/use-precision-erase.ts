import { useState } from 'react';
import { storeInlineImage } from '@/lib/store-inline-image';
import { erasePaintedAreaOnly } from '@/lib/hanger-patch';
import { resolveImageUrl } from '@/lib/storage-url';
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';

export type EraseMode = 'erase' | 'smooth';

interface UsePrecisionEraseReturn {
  isProcessing: boolean;
  processErase: (
    imageUrl: string,
    maskDataUrl: string,
    intensity: number,
    mode: EraseMode
  ) => Promise<string | null>;
}

export function usePrecisionErase(): UsePrecisionEraseReturn {
  const [isProcessing, setIsProcessing] = useState(false);

  const processErase = async (
    imageUrl: string,
    maskDataUrl: string,
    intensity: number,
    mode: EraseMode
  ): Promise<string | null> => {
    setIsProcessing(true);
    
    try {
      const load = async (url: string) => {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`Could not open the photo (${res.status})`);
        return res.blob();
      };
      // Keep the real photo: the AI only sees the area around the paint, and only the painted part is taken from its edit
      const patched = await erasePaintedAreaOnly(
        await load(await resolveImageUrl(imageUrl)),
        await load(maskDataUrl),
        async (areaDataUrl, areaMaskDataUrl) => {
          const { data, error } = await supabase.functions.invoke('precision-erase', {
            body: { imageUrl: areaDataUrl, maskDataUrl: areaMaskDataUrl, intensity, mode },
          });
          if (error) {
            console.error('Precision erase error:', error);
            throw new Error('Failed to process image');
          }
          if (!data?.success || !data?.processedImageUrl) throw new Error(data?.error || 'Failed to process image');
          return load(data.processedImageUrl);
        },
      );
      const patchedDataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(patched);
      });

      // Never save a whole image inline in the database - put it in storage
      return await storeInlineImage(patchedDataUrl);
    } catch (err) {
      console.error('Precision erase exception:', err);
      toast.error(err instanceof Error && err.message ? err.message : 'Failed to process image');
      return null;
    } finally {
      setIsProcessing(false);
    }
  };

  return { isProcessing, processErase };
}
