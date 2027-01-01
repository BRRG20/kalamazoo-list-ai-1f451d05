import { useState, useCallback, useRef } from 'react';
import { toast } from 'sonner';
import { supabase } from '@/integrations/supabase/client';
import { opaqueWhitePng, whiteBackgroundPhoto } from '@/lib/white-background';
import { FILL_ATTEMPTS, removeHangerOnly } from '@/lib/hanger-patch';
import { resolveImageUrl } from '@/lib/storage-url';

/** Hanger removal is mostly waiting on the AI, so a few photos are worked on at once. */
const PHOTOS_AT_ONCE = 3;

/**
 * The seller's own photo with everything around the item turned white, made in
 * the browser from the original pixels (no AI redraw). Cutting out is heavy
 * work, so photos take turns at it while their downloads and uploads overlap.
 */
let cutoutTurn: Promise<unknown> = Promise.resolve();
async function whitePhotoUrl(imageUrl: string, shadow: 'none' | 'light' | 'medium' | 'harsh'): Promise<string> {
  const res = await fetch(await resolveImageUrl(imageUrl));
  if (!res.ok) throw new Error(`Could not open the original photo (${res.status})`);
  const original = await res.blob();
  const turn = cutoutTurn.then(() => whiteBackgroundPhoto(original, shadow));
  cutoutTurn = turn.catch(() => undefined);
  return URL.createObjectURL(await turn);
}

export type ShadowType = 'none' | 'light' | 'medium' | 'harsh';

export interface BackgroundRemovalOptions {
  secondPass?: boolean;
  shadow?: ShadowType;
}

export interface BackgroundRemovalProgress {
  current: number;
  total: number;
  status: 'idle' | 'loading-model' | 'processing' | 'uploading' | 'complete' | 'error';
}

export function useBackgroundRemoval() {
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState<BackgroundRemovalProgress>({
    current: 0,
    total: 0,
    status: 'idle',
  });

  // Track which images have been processed for undo
  const processedImagesRef = useRef<Map<string, { originalUrl: string; newUrl: string }>>(new Map());

  // Convert base64 to blob and upload to storage
  const uploadProcessedImage = async (
    base64Data: string,
    userId: string,
    batchId: string,
    whiteBackground = false
  ): Promise<string> => {
    let blob: Blob;
    if (base64Data.startsWith('data:')) {
      // Inline image: decode it
      const base64Content = base64Data.replace(/^data:[^;,]+;base64,/, '');
      const binaryString = atob(base64Content);
      const bytes = new Uint8Array(binaryString.length);
      for (let i = 0; i < binaryString.length; i++) {
        bytes[i] = binaryString.charCodeAt(i);
      }
      blob = new Blob([bytes], { type: 'image/png' });
    } else {
      // The AI sometimes returns a link instead: download it and keep our own copy
      const res = await fetch(base64Data);
      if (!res.ok) throw new Error(`Could not download the edited image (${res.status})`);
      blob = await res.blob();
    }

    if (whiteBackground) blob = await opaqueWhitePng(blob);

    const isJpeg = blob.type === 'image/jpeg';
    const fileName = `bg-removed-${Date.now()}-${Math.random().toString(36).substring(7)}.${isJpeg ? 'jpg' : 'png'}`;
    const filePath = `${userId}/${batchId || 'edits'}/${fileName}`;

    const { error: uploadError } = await supabase.storage
      .from('product-images')
      .upload(filePath, blob, {
        contentType: isJpeg ? 'image/jpeg' : 'image/png',
        upsert: false,
      });

    if (uploadError) {
      throw new Error(`Upload failed: ${uploadError.message}`);
    }

    const { data: urlData } = supabase.storage
      .from('product-images')
      .getPublicUrl(filePath);

    return urlData.publicUrl;
  };

  // Ghost mannequin: the real photo with only the hanger area replaced
  const hangerRemovedPhoto = async (imageUrl: string, accessToken: string): Promise<Blob> => {
    const originalRes = await fetch(await resolveImageUrl(imageUrl));
    if (!originalRes.ok) throw new Error(`Could not open the original photo (${originalRes.status})`);
    const ask = async (body: Record<string, string | undefined>) => {
      const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/ghost-mannequin`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${accessToken}`,
          'apikey': import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
        },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) throw new Error(data.error || `Processing failed: ${response.status}`);
      return data;
    };
    return removeHangerOnly(await originalRes.blob(), {
      locate: async photo => {
        const data = await ask({ step: 'locate', imageUrl: photo });
        return { hanger: data.hangerBoxes ?? [], protect: data.protectBoxes ?? [], garment: data.garment };
      },
      mark: async (area, aspectRatio) => {
        const data = await ask({ step: 'mark', imageUrl: area, aspectRatio });
        if (!data.processedImageUrl) throw new Error('No processed image returned');
        return (await fetch(data.processedImageUrl)).blob();
      },
      erase: async (area, aspectRatio, garment) => {
        const data = await ask({ step: 'erase', imageUrl: area, aspectRatio, garment });
        if (!data.processedImageUrl) throw new Error('No processed image returned');
        return (await fetch(data.processedImageUrl)).blob();
      },
    });
  };

  const removeBackgroundSingle = useCallback(
    async (
      imageUrl: string, 
      batchId: string,
      options: BackgroundRemovalOptions = {},
      onImageProcessed?: (newUrl: string) => Promise<void>
    ): Promise<string | null> => {
      setIsProcessing(true);
      setProgress({ current: 0, total: 1, status: 'processing' });

      try {
        // Get current user for storage path
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) {
          throw new Error('Not authenticated');
        }

        // Get session for auth token
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          throw new Error('No active session');
        }

        const edited = await whitePhotoUrl(imageUrl, options.shadow ?? 'none');

        setProgress({ current: 0, total: 1, status: 'uploading' });

        const newUrl = await uploadProcessedImage(edited, user.id, batchId).finally(() => URL.revokeObjectURL(edited));
        await onImageProcessed?.(newUrl);

        // Store original URL for undo
        processedImagesRef.current.set(imageUrl, {
          originalUrl: imageUrl,
          newUrl: newUrl,
        });

        setProgress({ current: 1, total: 1, status: 'complete' });
        toast.success('Background removed successfully!');

        return newUrl;
      } catch (error) {
        console.error('Background removal failed:', error);
        setProgress({ current: 0, total: 0, status: 'error' });
        toast.error(
          error instanceof Error ? error.message : 'Background removal failed'
        );
        return null;
      } finally {
        setIsProcessing(false);
      }
    },
    []
  );

  const applyGhostMannequin = useCallback(
    async (
      imageUrl: string, 
      batchId: string,
      onImageProcessed?: (newUrl: string) => Promise<void>
    ): Promise<string | null> => {
      setIsProcessing(true);
      setProgress({ current: 0, total: 1, status: 'processing' });

      try {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) {
          throw new Error('Not authenticated');
        }

        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          throw new Error('No active session');
        }

        const edited = URL.createObjectURL(await hangerRemovedPhoto(imageUrl, session.access_token));

        setProgress({ current: 0, total: 1, status: 'uploading' });

        const newUrl = await uploadProcessedImage(edited, user.id, batchId).finally(() => URL.revokeObjectURL(edited));
        // An uploaded file is not a saved product photo yet
        await onImageProcessed?.(newUrl);

        processedImagesRef.current.set(imageUrl, {
          originalUrl: imageUrl,
          newUrl: newUrl,
        });

        setProgress({ current: 1, total: 1, status: 'complete' });
        toast.success('Ghost mannequin applied successfully!');

        return newUrl;
      } catch (error) {
        console.error('Ghost mannequin failed:', error);
        setProgress({ current: 0, total: 0, status: 'error' });
        toast.error(
          error instanceof Error ? error.message : 'Ghost mannequin processing failed'
        );
        return null;
      } finally {
        setIsProcessing(false);
      }
    },
    []
  );

  const applyGhostMannequinBulk = useCallback(
    async (
      imageUrls: string[],
      batchId: string,
      onImageProcessed?: (originalUrl: string, newUrl: string) => void | Promise<void>
    ): Promise<Map<string, string>> => {
      if (imageUrls.length === 0) return new Map();

      setIsProcessing(true);
      setProgress({ current: 0, total: imageUrls.length, status: 'processing' });

      const results = new Map<string, string>();
      const failedImages: number[] = [];
      const noHanger: number[] = [];
      processedImagesRef.current.clear();

      try {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) {
          throw new Error('Not authenticated');
        }

        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          throw new Error('No active session');
        }

        let next = 0;
        let finished = 0;
        const worker = async () => {
          while (next < imageUrls.length) {
            const i = next++;
            const url = imageUrls[i];
            try {
              const edited = URL.createObjectURL(await hangerRemovedPhoto(url, session.access_token));
              const newUrl = await uploadProcessedImage(edited, user.id, batchId).finally(() => URL.revokeObjectURL(edited));
              // An uploaded file is not a saved product photo yet
              await onImageProcessed?.(url, newUrl);

              processedImagesRef.current.set(url, { originalUrl: url, newUrl });
              results.set(url, newUrl);
            } catch (err) {
              console.error(`Failed to process ${url}:`, err);
              // A photo with no hanger needs nothing done: that is not a failure
              if (err instanceof Error && err.name === 'NoHangerError') noHanger.push(i + 1);
              else failedImages.push(i + 1);
            }
            finished++;
            setProgress({ current: finished, total: imageUrls.length, status: 'processing' });
          }
        };
        await Promise.all(Array.from({ length: Math.min(PHOTOS_AT_ONCE, imageUrls.length) }, worker));

        setProgress({
          current: imageUrls.length,
          total: imageUrls.length,
          status: failedImages.length ? 'error' : 'complete',
        });

        const message = `Hanger removed from ${results.size} of ${imageUrls.length} photos`;
        const without = noHanger.length
          ? `Photos ${noHanger.sort((a, b) => a - b).join(', ')} in this selection show no hanger, so nothing needed removing.`
          : '';
        if (failedImages.length) {
          toast.error(message, { description: `Not completed after ${FILL_ATTEMPTS} tries: photos ${failedImages.sort((a, b) => a - b).join(', ')} in this selection. Their originals were kept.${without ? ` ${without}` : ''}`, duration: 20000 });
        } else if (without) {
          toast.success(message, { description: without, duration: 20000 });
        } else {
          toast.success(message);
        }
        return results;
      } catch (error) {
        console.error('Bulk ghost mannequin failed:', error);
        setProgress({ current: 0, total: 0, status: 'error' });
        toast.error('Ghost mannequin processing failed');
        return results;
      } finally {
        setIsProcessing(false);
      }
    },
    []
  );

  const removeBackgroundBulk = useCallback(
    async (
      imageUrls: string[],
      batchId: string,
      onImageProcessed?: (originalUrl: string, newUrl: string, imageIndex: number) => void | Promise<void>,
      options: BackgroundRemovalOptions = {}
    ): Promise<Map<string, string>> => {
      if (imageUrls.length === 0) return new Map();

      setIsProcessing(true);
      setProgress({ current: 0, total: imageUrls.length, status: 'processing' });

      const results = new Map<string, string>();
      const failedImages: number[] = [];
      const failedReasons = new Set<string>();
      const noBackground: number[] = [];
      let savedCount = 0;
      // Clear previous batch tracking
      processedImagesRef.current.clear();

      try {
        // Get current user for storage path
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) {
          throw new Error('Not authenticated');
        }

        // Get session for auth token
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) {
          throw new Error('No active session');
        }

        let next = 0;
        let finished = 0;
        const worker = async () => {
          while (next < imageUrls.length) {
            const i = next++;
            const url = imageUrls[i];
            try {
              const edited = await whitePhotoUrl(url, options.shadow ?? 'none');
              const newUrl = await uploadProcessedImage(edited, user.id, batchId).finally(() => URL.revokeObjectURL(edited));
              // An uploaded file is not a saved product photo yet.
              await onImageProcessed?.(url, newUrl, i);

              // Store original URL for undo
              processedImagesRef.current.set(url, { originalUrl: url, newUrl });
              results.set(url, newUrl);
              savedCount++;
            } catch (err) {
              console.error(`Failed to process ${url}:`, err);
              if (err instanceof Error && err.name === 'NoBackgroundError') {
                noBackground.push(i + 1); // a close-up: nothing to whiten, so nothing failed
              } else {
                failedImages.push(i + 1);
                failedReasons.add(err instanceof Error ? err.message : 'The photo could not be processed.');
              }
            }
            finished++;
            setProgress({ current: finished, total: imageUrls.length, status: 'processing' });
          }
        };
        await Promise.all(Array.from({ length: Math.min(PHOTOS_AT_ONCE, imageUrls.length) }, worker));

        setProgress({
          current: imageUrls.length,
          total: imageUrls.length,
          status: failedImages.length ? 'error' : 'complete',
        });

        const message = `White backgrounds saved for ${savedCount} of ${imageUrls.length} photos`;
        const closeUps = noBackground.length
          ? `Photos ${noBackground.sort((a, b) => a - b).join(', ')} in this selection have no plain light background showing, so nothing needed whitening.`
          : '';
        if (failedImages.length) {
          toast.error(message, { description: `Not completed: photos ${failedImages.sort((a, b) => a - b).join(', ')} in this selection. Their originals were kept. ${[...failedReasons].join(' ')}${closeUps ? ` ${closeUps}` : ''}`, duration: 20000 });
        } else if (closeUps) {
          toast.success(message, { description: closeUps, duration: 20000 });
        } else {
          toast.success(message);
        }
        return results;
      } catch (error) {
        console.error('Bulk background removal failed:', error);
        setProgress({ current: 0, total: 0, status: 'error' });
        toast.error('Background removal failed');
        return results;
      } finally {
        setIsProcessing(false);
      }
    },
    []
  );

  // Undo background removal - returns map of new URLs to original URLs
  const getUndoMap = useCallback((): Map<string, string> => {
    const undoMap = new Map<string, string>();
    processedImagesRef.current.forEach(({ originalUrl, newUrl }) => {
      undoMap.set(newUrl, originalUrl);
    });
    return undoMap;
  }, []);

  const canUndo = useCallback((): boolean => {
    return processedImagesRef.current.size > 0;
  }, []);

  const clearUndoHistory = useCallback(() => {
    processedImagesRef.current.clear();
  }, []);

  return {
    isProcessing,
    progress,
    removeBackgroundSingle,
    removeBackgroundBulk,
    applyGhostMannequin,
    applyGhostMannequinBulk,
    getUndoMap,
    canUndo,
    clearUndoHistory,
  };
}