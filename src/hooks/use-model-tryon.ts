import { useState, useCallback, useRef } from 'react';
import { storeInlineImage } from '@/lib/store-inline-image';
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';

export type FitStyle = 'regular' | 'oversized' | 'tucked';
export type PoseType = 'front_neutral' | 'three_quarter' | 'relaxed' | 'arms_bent' | 'close_up_detail' | 'movement';
export type OutfitStyle = 'stylish_casual' | 'streetwear' | 'vintage' | 'hipster' | 'cool' | 'vibrant' | 'chic' | 'eastern_fusion';

export interface AIFashionModel {
  id: string;
  name: string;
  gender: 'male' | 'female';
  description: string | null;
}

export interface ModelTryOnResult {
  originalUrl: string;
  processedUrl: string;
  imageId: string;
}

// 12 AI Models based on reference images
const MODELS: AIFashionModel[] = [
  // Male Models
  { id: '11111111-1111-1111-1111-111111111111', name: 'Alex', gender: 'male', description: 'Mediterranean, dark hair, clean-shaven' },
  { id: '22222222-2222-2222-2222-222222222222', name: 'Marcus', gender: 'male', description: 'Black, athletic, full beard' },
  { id: '33333333-3333-3333-3333-333333333333', name: 'James', gender: 'male', description: 'European, light eyes, angular' },
  { id: '44444444-4444-4444-4444-444444444444', name: 'Theo', gender: 'male', description: 'Long wavy hair, Mediterranean' },
  { id: '88888888-8888-8888-8888-888888888888', name: 'Ryan', gender: 'male', description: 'Rugged, brown wavy hair, outdoorsy' },
  { id: '99999999-9999-9999-9999-999999999999', name: 'Darnell', gender: 'male', description: 'Black, clean-shaven, athletic' },
  // Female Models
  { id: '55555555-5555-5555-5555-555555555555', name: 'Sophie', gender: 'female', description: 'European, long brown hair' },
  { id: '66666666-6666-6666-6666-666666666666', name: 'Zoe', gender: 'female', description: 'Edgy, undercut bob, alternative' },
  { id: '77777777-7777-7777-7777-777777777777', name: 'Lily', gender: 'female', description: 'East Asian, long black hair' },
  { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', name: 'Mei', gender: 'female', description: 'East Asian, black bob, modern' },
  { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', name: 'Nina', gender: 'female', description: 'Tan skin, black bob, streetwear' },
  { id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', name: 'Elena', gender: 'female', description: 'Mediterranean, slicked bun, elegant' },
];

const POSES: { id: PoseType; name: string; description: string }[] = [
  { id: 'front_neutral', name: 'Front Neutral', description: 'Standing facing camera, full body, cool stance' },
  { id: 'three_quarter', name: '3/4 Angle', description: 'Body angled, elegant silhouette' },
  { id: 'relaxed', name: 'Relaxed', description: 'Casual relaxed stance with natural S-curve' },
  { id: 'arms_bent', name: 'Arms Bent', description: 'Hand on hip, showing waistline and fit' },
  { id: 'close_up_detail', name: 'Close-Up Detail', description: 'Waist-to-thigh crop showing fit and texture' },
  { id: 'movement', name: 'Movement', description: 'Dynamic walking or turning pose' },
];

export function useModelTryOn() {
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState({ current: 0, total: 0 });
  const undoDataRef = useRef<Map<string, ModelTryOnResult>>(new Map());

  const getModels = useCallback((): AIFashionModel[] => {
    return MODELS;
  }, []);

  const getPoses = useCallback(() => {
    return POSES;
  }, []);

  const processImage = useCallback(async (
    imageUrl: string,
    modelId: string,
    poseId: PoseType = 'front_neutral',
    fitStyle: FitStyle = 'regular',
    styleOutfit: boolean = false,
    outfitStyle: OutfitStyle = 'stylish_casual'
  ): Promise<string | null> => {
    try {
      const response = await fetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/model-tryon`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY}`,
          },
          body: JSON.stringify({
            garmentImageUrl: imageUrl,
            modelId,
            poseId,
            fitStyle,
            styleOutfit,
            outfitStyle,
          }),
        }
      );

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
        if (response.status === 429) {
          toast.error('Rate limit exceeded. Please wait and try again.');
        } else if (response.status === 402) {
          toast.error('AI credits exhausted. Please add credits.');
        } else {
          toast.error(errorData.error || 'Model try-on failed');
        }
        return null;
      }

      const data = await response.json();
      // Show how the outfit was styled (one message, replaced on each photo)
      if (data.garmentCategory && data.garmentCategory !== 'unknown') {
        if (data.outfitCheckFailed) {
          toast.warning(`Model photo may be wrong (${data.outfitCheckReason || 'outfit check failed'}). Please regenerate it.`, { id: 'model-style', duration: 8000 });
        } else {
          toast.info(`Model photo styled for a ${data.garmentCategory === 'bottoms' ? 'trousers/jeans item' : data.garmentCategory} and checked`, { id: 'model-style', duration: 4000 });
        }
      }
      // Never save a whole image inline in the database - put it in storage
      return data.processedImageUrl ? await storeInlineImage(data.processedImageUrl) : null;
    } catch (error) {
      console.error('Model try-on error:', error);
      toast.error('Failed to process model try-on');
      return null;
    }
  }, []);

  const processSingle = useCallback(async (
    imageUrl: string,
    imageId: string,
    batchId: string,
    modelId: string,
    poseId: PoseType = 'front_neutral',
    fitStyle: FitStyle = 'regular',
    styleOutfit: boolean = false,
    outfitStyle: OutfitStyle = 'stylish_casual'
  ): Promise<string | null> => {
    setIsProcessing(true);
    
    try {
      const processedUrl = await processImage(imageUrl, modelId, poseId, fitStyle, styleOutfit, outfitStyle);
      
      if (processedUrl) {
        // Store undo data
        undoDataRef.current.set(imageId, {
          originalUrl: imageUrl,
          processedUrl,
          imageId,
        });
        
        toast.success('Model try-on complete');
        return processedUrl;
      }
      
      return null;
    } finally {
      setIsProcessing(false);
    }
  }, [processImage]);

  const processBulk = useCallback(async (
    images: { id: string; url: string }[],
    batchId: string,
    modelId: string,
    poseId: PoseType = 'front_neutral',
    fitStyle: FitStyle = 'regular',
    styleOutfit: boolean = false,
    outfitStyle: OutfitStyle = 'stylish_casual',
    onImageProcessed?: (originalUrl: string, newUrl: string) => Promise<void>
  ): Promise<ModelTryOnResult[]> => {
    if (images.length === 0) return [];
    
    setIsProcessing(true);
    setProgress({ current: 0, total: images.length });
    
    const results: ModelTryOnResult[] = [];
    
    try {
      for (let i = 0; i < images.length; i++) {
        const img = images[i];
        setProgress({ current: i + 1, total: images.length });
        
        const processedUrl = await processImage(img.url, modelId, poseId, fitStyle, styleOutfit, outfitStyle);
        
        if (processedUrl) {
          const result: ModelTryOnResult = {
            originalUrl: img.url,
            processedUrl,
            imageId: img.id,
          };
          results.push(result);
          undoDataRef.current.set(img.id, result);
          
          if (onImageProcessed) {
            await onImageProcessed(img.url, processedUrl);
          }
        }
        
        // Small delay to avoid rate limits
        if (i < images.length - 1) {
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
      
      if (results.length > 0) {
        toast.success(`Placed ${results.length} item(s) on model`);
      }
      
      return results;
    } finally {
      setIsProcessing(false);
      setProgress({ current: 0, total: 0 });
    }
  }, [processImage]);

  const canUndo = useCallback((imageId: string): boolean => {
    return undoDataRef.current.has(imageId);
  }, []);

  const getUndoData = useCallback((imageId: string): ModelTryOnResult | undefined => {
    return undoDataRef.current.get(imageId);
  }, []);

  const clearUndoData = useCallback((imageId: string): void => {
    undoDataRef.current.delete(imageId);
  }, []);

  const getAllUndoData = useCallback((): ModelTryOnResult[] => {
    return Array.from(undoDataRef.current.values());
  }, []);

  const clearAllUndoData = useCallback((): void => {
    undoDataRef.current.clear();
  }, []);

  return {
    isProcessing,
    progress,
    getModels,
    getPoses,
    processSingle,
    processBulk,
    canUndo,
    getUndoData,
    clearUndoData,
    getAllUndoData,
    clearAllUndoData,
  };
}