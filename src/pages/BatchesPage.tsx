import { useState, useCallback, useEffect, useRef } from 'react';
import { prefetchImageUrls } from '@/lib/storage-url';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { AppLayout } from '@/components/layout/AppLayout';
import { BatchList } from '@/components/batches/BatchList';
import { BatchDetail } from '@/components/batches/BatchDetail';
import { EmptyState } from '@/components/batches/EmptyState';
import { ProductDetailPanel } from '@/components/products/ProductDetailPanel';
import { ShopifySuccessDialog } from '@/components/batches/ShopifySuccessDialog';
import { DeletedProductsPanel } from '@/components/batches/DeletedProductsPanel';
import { DeletedImagesPanel } from '@/components/batches/DeletedImagesPanel';
import { HiddenProductsPanel } from '@/components/batches/HiddenProductsPanel';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { BatchExpandProgress } from '@/components/batches/BatchExpandProgress';
import { ImageGroup, MatchingProgress } from '@/components/batches/ImageGroupManager';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { 
  useBatches, 
  useProducts, 
  useImages, 
  useSettings, 
  useImageUpload,
  useDeletedProducts,
  useDeletedImages,
  useHiddenProducts,
  generateListingBlock,
  validateProductForExport,
  generateAutoTitle,
  getDefaultPrice,
  UPLOAD_LIMITS,
} from '@/hooks/use-database';
import { useDefaultTags } from '@/hooks/use-default-tags';
import { useAIGeneration } from '@/hooks/use-ai-generation';
import { useImageExpansion } from '@/hooks/use-image-expansion';
import { useModelTryOn } from '@/hooks/use-model-tryon';
import { useMajorActionUndo } from '@/hooks/use-major-action-undo';
import type { Product, ProductImage } from '@/types';

// Default model IDs based on department
const DEFAULT_MALE_MODEL_ID = '33333333-3333-3333-3333-333333333333'; // James - white male
const DEFAULT_FEMALE_MODEL_ID = '55555555-5555-5555-5555-555555555555'; // Sophie - white female

// Upload size thresholds (non-blocking warnings). Chosen conservatively so
// raw camera JPEGs from modern phones (~3-6 MB) never trip them, while
// obvious footguns (4K video frames, uncompressed TIFFs) do.
const PER_FILE_WARN_BYTES = 10 * 1024 * 1024; // 10 MB per file
const TOTAL_WARN_BYTES = 200 * 1024 * 1024;   // 200 MB aggregate

const formatMB = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/**
 * Scans the incoming file list and emits non-blocking size warnings. Never
 * blocks the upload — user may still want to attempt it, and partial-failure
 * handling in the upload pipeline will surface per-file outcomes.
 */
function warnAboutLargeFiles(files: File[]): void {
  if (files.length === 0) return;
  let total = 0;
  const oversize: File[] = [];
  for (const f of files) {
    total += f.size;
    if (f.size > PER_FILE_WARN_BYTES) oversize.push(f);
  }
  if (oversize.length > 0) {
    const biggest = oversize.reduce((a, b) => (a.size > b.size ? a : b));
    toast.warning(
      `${oversize.length} file(s) are larger than 10 MB (biggest: ${formatMB(biggest.size)}). Upload may be slow.`
    );
  }
  if (total > TOTAL_WARN_BYTES) {
    toast.warning(
      `Total upload size is ${formatMB(total)} — consider uploading in smaller groups for reliability.`
    );
  }
}

export default function BatchesPage() {
  const { batches, createBatch, updateBatch, deleteBatch, getProductCount } = useBatches();
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [showHiddenInline, setShowHiddenInline] = useState(false);
  const { products, createProduct, createProductWithImages, updateProduct, updateProductDBOnly, deleteProduct, deleteEmptyProducts, hideProduct, isMutating, acquireLock, releaseLock, refetch: refetchProducts } = useProducts(selectedBatchId, showHiddenInline);
  const { deletedProducts, recoverProduct, permanentlyDelete: permanentlyDeleteProduct, emptyTrash, refetch: refetchDeletedProducts } = useDeletedProducts(selectedBatchId);
  const { deletedImages, recoverImage, permanentlyDelete: permanentlyDeleteImage, emptyImageTrash, recoverAllImages, refetch: refetchDeletedImages } = useDeletedImages(selectedBatchId);
  const { hiddenProducts, unhideProduct, refetch: refetchHiddenProducts } = useHiddenProducts(selectedBatchId);
  const { fetchImagesForProduct, fetchImagesForBatch, addImageToBatch, addImagesToBatch, updateImage, excludeLastNImages, clearCache, deleteImage, updateImageProductIdByUrl } = useImages();
  const { settings } = useSettings();
  const { uploadImagesAligned, uploading, progress, uploadStartTime, uploadTotal, uploadCompleted } = useImageUpload();
  const { getMatchingTags } = useDefaultTags();
  
  // AI Generation hook. `updateProductDBOnly` + `refetchProducts` are used by
  // bulk runs to avoid N re-renders across await boundaries.
  const aiGeneration = useAIGeneration({
    fetchImagesForProduct: async (productId: string) => {
      const images = await fetchImagesForProduct(productId);
      return images.map(img => ({ url: img.url }));
    },
    updateProduct,
    updateProductDBOnly,
    refetchProducts,
    getMatchingTags,
  });
  
  // AI Image Expansion hook
  const { isExpanding: isExpandingImages, batchState: expandBatchState, runQueue: runExpandQueue, cancelBatch: cancelExpandBatch, dismissBatch: dismissExpandBatch, startBatchExpansion, updateBatchProgress, endBatchExpansion } = useImageExpansion();
  
  // Model Try-On hook for generating model images before expansion
  const modelTryOn = useModelTryOn();
  
  // Major action undo hook for database-level undo
  const majorActionUndo = useMajorActionUndo(selectedBatchId);
  
  // Initialize AI generated status when the *set* of products changes
  // (batch switch, product create, product delete). Content-only updates
  // (e.g. setProducts during single-item AI generation) must NOT re-trigger
  // this, because initializeAIGeneratedStatus clears generatingProductIdsRef
  // and failedProductsRef — doing that mid-flight would wipe the in-flight
  // generation lock for the product currently being generated.
  const aiInitKeyRef = useRef<string>('');
  useEffect(() => {
    if (products.length === 0) {
      aiInitKeyRef.current = '';
      return;
    }
    const key = products.map(p => p.id).sort().join(',');
    if (key === aiInitKeyRef.current) return;
    aiInitKeyRef.current = key;
    aiGeneration.initializeAIGeneratedStatus(products);
  }, [products]);
  
  // Deleted/hidden products/images panel state
  const [showDeletedProducts, setShowDeletedProducts] = useState(false);
  const [showDeletedImages, setShowDeletedImages] = useState(false);
  const [showHiddenProducts, setShowHiddenProducts] = useState(false);
  
  const [selectedProductIds, setSelectedProductIds] = useState<Set<string>>(new Set());
  const [editingProductId, setEditingProductId] = useState<string | null>(null);
  const [editingProductImages, setEditingProductImages] = useState<ProductImage[]>([]);
  const [regeneratingField, setRegeneratingField] = useState<string | null>(null);
  const [isGeneratingDetailPanel, setIsGeneratingDetailPanel] = useState(false);
  const [isCreatingShopify, setIsCreatingShopify] = useState(false);
  const [pendingImageUrls, setPendingImageUrls] = useState<string[]>([]);
  const [productCounts, setProductCounts] = useState<Record<string, number>>({});
  const [shopifySuccessData, setShopifySuccessData] = useState<{ successCount: number; errorCount: number } | null>(null);
  const lastExpandModeRef = useRef<'product_photos' | 'ai_model'>('product_photos');
  
  // Shopify upload warning dialog state
  const [shopifyWarningData, setShopifyWarningData] = useState<{
    show: boolean;
    missingCount: number;
    totalCount: number;
    productIds: string[];
  } | null>(null);
  
  // Use AI generation state from hook
  const isGenerating = aiGeneration.isGenerating;
  const generationProgress = aiGeneration.generationProgress;

  // Image group management state
  const [imageGroups, setImageGroups] = useState<ImageGroup[]>([]);
  const [unassignedImages, setUnassignedImages] = useState<string[]>([]);
  const [showGroupManager, setShowGroupManager] = useState(false);
  // Desktop: batch list collapses to a slim strip while a batch is open
  const [batchListOpen, setBatchListOpen] = useState(true);
  const confirmingGroupingRef = useRef(false);
  const [isMatching, setIsMatching] = useState(false);
  const [matchingProgress, setMatchingProgress] = useState<MatchingProgress>({ current: 0, total: 0, currentBatch: 0, totalBatches: 0 });
  const [isConfirmingGrouping, setIsConfirmingGrouping] = useState(false);
  
  // Track initial state for change detection in Confirm Grouping
  const [initialImageAssignments, setInitialImageAssignments] = useState<Map<string, string | null>>(new Map());
  
  // Force refresh key for images - increment to force BatchDetail to re-fetch
  const [imageRefreshKey, setImageRefreshKey] = useState(0);
  const forceRefreshImages = useCallback(() => {
    setImageRefreshKey(prev => prev + 1);
  }, []);
  
  // Global undo state for all actions
  interface UndoState {
    type: 'delete_products' | 'group_change';
    label: string;
    imageGroups?: ImageGroup[];
    unassignedImages?: string[];
    deletedProductIds?: string[];
  }
  const [undoStack, setUndoStack] = useState<UndoState[]>([]);
  
  const saveUndoState = (state: UndoState) => {
    setUndoStack(prev => [...prev.slice(-9), state]);
  };
  
  const handleGlobalUndo = async () => {
    if (undoStack.length === 0) return;
    
    const lastAction = undoStack[undoStack.length - 1];
    setUndoStack(prev => prev.slice(0, -1));
    
    if (lastAction.type === 'group_change') {
      if (lastAction.imageGroups) setImageGroups(lastAction.imageGroups);
      if (lastAction.unassignedImages) setUnassignedImages(lastAction.unassignedImages);
      toast.success(`Undone: ${lastAction.label}`);
    } else if (lastAction.type === 'delete_products') {
      // Deleted products can now be recovered from the trash
      toast.info('Deleted products can be recovered from the trash bin');
      setShowDeletedProducts(true);
    }
  };

  // Fetch product counts for batches - only when batches change
  useEffect(() => {
    const fetchCounts = async () => {
      // Count all batches in parallel instead of one after another
      const entries = await Promise.all(
        batches.map(async (batch) => [batch.id, await getProductCount(batch.id)] as const)
      );
      setProductCounts(Object.fromEntries(entries));
    };
    if (batches.length > 0) {
      fetchCounts();
    }
  }, [batches]);

  // Load images when editing a product
  useEffect(() => {
    const loadImages = async () => {
      if (editingProductId) {
        const images = await fetchImagesForProduct(editingProductId);
        setEditingProductImages(images);
      }
    };
    loadImages();
  }, [editingProductId, fetchImagesForProduct]);

const handleSelectBatch = useCallback((id: string) => {
    setSelectedBatchId(id);
    // Opening a batch tucks the batch list away so the batch gets the full width
    setBatchListOpen(false);
    setSelectedProductIds(new Set());
    setPendingImageUrls([]);
    // Reset image groups when switching batches
    setImageGroups([]);
    setUnassignedImages([]);
  }, []);

  // Load all images (both assigned and unassigned) when the batch changes.
  // Intentionally scoped to batch-switch only: subsequent product mutations
  // (auto-group, create-from-unassigned, confirm grouping) already keep
  // imageGroups/unassignedImages in sync via their own handlers, and a
  // "View All Images" button exists for explicit re-sync. Re-running this
  // effect on every products-array change caused a duplicate batch-wide image
  // fetch (BatchDetail already fetches the same table) without benefit.
  //
  // `products` is intentionally read inside the effect rather than being a
  // dependency; the latest render's products list is what we need.
  useEffect(() => {
    const loadBatchImages = async () => {
      if (!selectedBatchId) {
        setUnassignedImages([]);
        setImageGroups([]);
        setInitialImageAssignments(new Map());
        return;
      }

      // Fetch all images for the batch from the database (source of truth
      // for cross-device sync of unassigned-pool visibility)
      const allBatchImages = await fetchImagesForBatch(selectedBatchId);

      if (allBatchImages.length === 0) {
        setUnassignedImages([]);
        setImageGroups([]);
        setInitialImageAssignments(new Map());
        return;
      }

      const imagesByProduct: Record<string, string[]> = {};
      const unassigned: string[] = [];
      const initialAssignments = new Map<string, string | null>();

      for (const img of allBatchImages) {
        initialAssignments.set(img.url, img.product_id || null);
        if (img.product_id && img.product_id !== '') {
          if (!imagesByProduct[img.product_id]) {
            imagesByProduct[img.product_id] = [];
          }
          imagesByProduct[img.product_id].push(img.url);
        } else {
          unassigned.push(img.url);
        }
      }

      const groups: ImageGroup[] = products
        .filter(p => imagesByProduct[p.id] && imagesByProduct[p.id].length > 0)
        .map((product, index) => ({
          productId: product.id,
          productNumber: index + 1,
          images: imagesByProduct[product.id] || [],
          selectedImages: new Set<string>(),
          isGrouped: product.is_grouped || false,
        }));

      setImageGroups(groups);
      setUnassignedImages(unassigned);
      setInitialImageAssignments(initialAssignments);

      if (unassigned.length > 0) {
        setShowGroupManager(true);
      }
    };

    loadBatchImages();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedBatchId, fetchImagesForBatch]);

  const handleCreateBatch = useCallback(async (name: string, notes: string) => {
    const batch = await createBatch(name, notes);
    if (batch) {
      handleSelectBatch(batch.id);
      toast.success('Batch created');
    }
  }, [createBatch, handleSelectBatch]);

  const handleUpdateBatch = useCallback(async (id: string, name: string, notes: string) => {
    const success = await updateBatch(id, { name, notes });
    if (success) {
      toast.success('Batch updated');
    }
  }, [updateBatch]);

  const handleDeleteBatch = useCallback(async (id: string) => {
    const success = await deleteBatch(id);
    if (success) {
      if (selectedBatchId === id) {
        setSelectedBatchId(null);
      }
      toast.success('Batch deleted');
    }
  }, [selectedBatchId, deleteBatch]);

  const handleUploadImages = useCallback(async (files: File[], addToUnassigned: boolean = false) => {
    if (!selectedBatchId) return;

    if (files.length > UPLOAD_LIMITS.WARNING_THRESHOLD) {
      toast.warning(`Large batches may slow down processing. For best results, upload in batches of ${UPLOAD_LIMITS.RECOMMENDED_IMAGES_PER_BATCH} images.`);
    }
    warnAboutLargeFiles(files);

    toast.info(`Uploading ${files.length} image(s)...`);

    const aligned = await uploadImagesAligned(files, selectedBatchId);
    const uploadFailed = aligned.filter(u => u === null).length;

    // Bulk-insert all successfully uploaded URLs in a single round-trip
    const uploadedUrls = aligned.filter((u): u is string => !!u);
    const inserted = uploadedUrls.length > 0
      ? await addImagesToBatch(selectedBatchId, uploadedUrls, 0)
      : [];
    const persistedUrls: string[] = [];
    let dbFailed = 0;
    for (let i = 0; i < uploadedUrls.length; i++) {
      if (inserted[i]) {
        persistedUrls.push(uploadedUrls[i]);
      } else {
        dbFailed++;
        console.error(`[UPLOAD] FAILED to persist image to DB: ${uploadedUrls[i]}`);
      }
    }

    if (persistedUrls.length > 0) {
      if (addToUnassigned) {
        setUnassignedImages(prev => [...prev, ...persistedUrls]);
        setShowGroupManager(true);
      } else {
        setPendingImageUrls(prev => [...prev, ...persistedUrls]);
      }
    }

    const lost = uploadFailed + dbFailed;
    if (lost > 0 && persistedUrls.length > 0) {
      toast.warning(`Uploaded ${persistedUrls.length} of ${files.length}. ${lost} failed — please retry the missing ones.`);
    } else if (lost > 0) {
      toast.error(`Failed to upload any of the ${files.length} image(s). Please retry.`);
    } else if (addToUnassigned) {
      toast.success(`${persistedUrls.length} image(s) added to unassigned pool.`);
    } else {
      toast.success(`${persistedUrls.length} image(s) uploaded. Click "Auto-group" to create products.`);
    }
  }, [selectedBatchId, uploadImagesAligned, addImagesToBatch]);

  // Turn captured photos into products using the group number chosen while
  // shooting. Returns how many products were created. If everything was shot
  // as one group, returns 0 so the caller can fall back to the grouping view.
  const createProductsFromCaptureGroups = useCallback(async (
    pairs: { file: File; url: string }[],
    notes: Map<string, { productIndex?: number }>
  ): Promise<number> => {
    const groups = new Map<number, string[]>();
    for (const { file, url } of pairs) {
      const idx = notes.get(file.name)?.productIndex ?? 0;
      if (!groups.has(idx)) groups.set(idx, []);
      groups.get(idx)!.push(url);
    }
    if (groups.size <= 1) return 0;

    let created = 0;
    // Create in shooting order so product 1 is the first group shot
    for (const idx of [...groups.keys()].sort((a, b) => a - b)) {
      try {
        const product = await createProductWithImages(groups.get(idx)!);
        if (product) created++;
      } catch (e) {
        console.error('[CAMERA] Failed to create product for group', idx, e);
      }
    }
    await refetchProducts();
    forceRefreshImages();
    return created;
  }, [createProductWithImages, refetchProducts, forceRefreshImages]);

  // Camera capture handler - routes camera images through the same upload
  // pipeline. On partial failure we throw a structured error carrying the list
  // of file names that *did* succeed, so MobileCaptureInterface can drop them
  // from the sheet and only retry the missing ones (preventing duplicate
  // uploads of images that already landed).
  const handleCameraCapture = useCallback(async (
    files: File[],
    notes: Map<string, { note?: string; hasStain?: boolean; type?: string }>
  ) => {
    if (!selectedBatchId || files.length === 0) return;

    warnAboutLargeFiles(files);
    toast.info(`Processing ${files.length} camera image(s)...`);

    const aligned = await uploadImagesAligned(files, selectedBatchId);
    const uploadFailed = aligned.filter(u => u === null).length;

    // Track which files made it to DB (for retry dedup)
    const uploadedPairs: { file: File; url: string }[] = [];
    for (let i = 0; i < files.length; i++) {
      const url = aligned[i];
      if (url) uploadedPairs.push({ file: files[i], url });
    }

    const inserted = uploadedPairs.length > 0
      ? await addImagesToBatch(selectedBatchId, uploadedPairs.map(p => p.url), 0)
      : [];

    const persistedUrls: string[] = [];
    const persistedFileNames: string[] = [];
    let dbFailed = 0;
    for (let i = 0; i < uploadedPairs.length; i++) {
      if (inserted[i]) {
        persistedUrls.push(uploadedPairs[i].url);
        persistedFileNames.push(uploadedPairs[i].file.name);
        const noteData = notes.get(uploadedPairs[i].file.name);
        if (noteData && (noteData.note || noteData.hasStain)) {
          console.log(`[CAMERA] ${uploadedPairs[i].file.name} note:`, noteData);
        }
      } else {
        dbFailed++;
      }
    }

    let createdProducts = 0;
    if (persistedUrls.length > 0) {
      const persistedPairs = uploadedPairs.filter((_, i) => inserted[i]);
      createdProducts = await createProductsFromCaptureGroups(persistedPairs, notes as any);
      if (createdProducts === 0) {
        // One group only: show the photos in the grouping view so they don't vanish
        setPendingImageUrls(prev => [...prev, ...persistedUrls]);
        setShowGroupManager(true);
      }
    }

    const lost = uploadFailed + dbFailed;
    if (lost > 0 && persistedUrls.length > 0) {
      toast.warning(`Saved ${persistedUrls.length} of ${files.length} images. ${lost} failed — please retry the missing ones.`);
      const err = new Error(`${lost} camera image(s) failed`) as Error & { persistedFileNames?: string[] };
      err.persistedFileNames = persistedFileNames;
      throw err;
    } else if (lost > 0) {
      toast.error(`All ${files.length} camera image(s) failed to save. Please retry.`);
      throw new Error('All camera uploads failed');
    } else if (createdProducts > 0) {
      toast.success(`${persistedUrls.length} photo(s) saved as ${createdProducts} product(s).`);
    } else {
      toast.success(`${persistedUrls.length} camera image(s) uploaded. Group them, or click "Auto-group".`);
    }
  }, [selectedBatchId, uploadImagesAligned, addImagesToBatch, createProductsFromCaptureGroups]);

  // Quick Product Shots handler - same pattern as camera capture, including
  // per-file retry-dedup via structured error on partial failure.
  const handleQuickProductCapture = useCallback(async (
    files: File[],
    notes: Map<string, { note?: string; hasStain?: boolean; type?: string }>
  ) => {
    if (!selectedBatchId || files.length === 0) return;

    warnAboutLargeFiles(files);
    toast.info(`Processing ${files.length} quick product shot(s)...`);

    const aligned = await uploadImagesAligned(files, selectedBatchId);
    const uploadFailed = aligned.filter(u => u === null).length;

    const uploadedPairs: { file: File; url: string }[] = [];
    for (let i = 0; i < files.length; i++) {
      const url = aligned[i];
      if (url) uploadedPairs.push({ file: files[i], url });
    }

    const inserted = uploadedPairs.length > 0
      ? await addImagesToBatch(selectedBatchId, uploadedPairs.map(p => p.url), 0)
      : [];

    const persistedUrls: string[] = [];
    const persistedFileNames: string[] = [];
    let dbFailed = 0;
    for (let i = 0; i < uploadedPairs.length; i++) {
      if (inserted[i]) {
        persistedUrls.push(uploadedPairs[i].url);
        persistedFileNames.push(uploadedPairs[i].file.name);
      } else {
        dbFailed++;
      }
    }

    let createdProducts = 0;
    if (persistedUrls.length > 0) {
      const persistedPairs = uploadedPairs.filter((_, i) => inserted[i]);
      createdProducts = await createProductsFromCaptureGroups(persistedPairs, notes as any);
      if (createdProducts === 0) {
        setPendingImageUrls(prev => [...prev, ...persistedUrls]);
        setShowGroupManager(true);
      }
    }

    const lost = uploadFailed + dbFailed;
    if (lost > 0 && persistedUrls.length > 0) {
      toast.warning(`Saved ${persistedUrls.length} of ${files.length} shots. ${lost} failed — please retry the missing ones.`);
      const err = new Error(`${lost} quick shot(s) failed`) as Error & { persistedFileNames?: string[] };
      err.persistedFileNames = persistedFileNames;
      throw err;
    } else if (lost > 0) {
      toast.error(`All ${files.length} quick shot(s) failed to save. Please retry.`);
      throw new Error('All quick shots failed');
    } else {
      toast.success(createdProducts > 0
        ? `${persistedUrls.length} shot(s) saved as ${createdProducts} product(s).`
        : `${persistedUrls.length} quick shot(s) uploaded. Group them and use "Expand Images" to generate additional listing photos.`);
    }
  }, [selectedBatchId, uploadImagesAligned, addImagesToBatch, createProductsFromCaptureGroups]);

  // AI Image Expansion handler - queue-based batch expand up to 50 items
  const handleExpandProductImages = useCallback(async (productIds: string | string[], mode: 'product_photos' | 'ai_model', shotCount?: number) => {
    const idsToProcess = Array.isArray(productIds) ? productIds : [productIds];
    
    if (idsToProcess.length === 0) {
      toast.error('No products selected');
      return;
    }
    
    lastExpandModeRef.current = mode;
    
    // Get current user for RLS
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      toast.error('You must be logged in');
      return;
    }
    
    // Build jobs: resolve source images upfront so queue workers stay lightweight
    const jobs: Array<{
      productId: string;
      sourceImageUrl: string;
      mode: 'product_photos' | 'ai_model';
      currentImageCount: number;
      shotCount?: number;
    }> = [];
    
    for (const productId of idsToProcess) {
      const product = products.find(p => p.id === productId);
      if (!product) continue;
      
      const images = await fetchImagesForProduct(productId);
      if (images.length === 0 || images.length >= 9) continue;
      
      const sortedImages = [...images].sort((a, b) => a.position - b.position);
      let sourceImageUrl: string | null = null;
      
      if (mode === 'product_photos') {
        const original = sortedImages.find(img => !img.source || img.source === 'upload');
        if (original) sourceImageUrl = original.url;
      } else {
        const modelImg = sortedImages.find(img => img.source === 'model_tryon');
        if (modelImg) sourceImageUrl = modelImg.url;
      }
      
      if (sourceImageUrl) {
        jobs.push({ productId, sourceImageUrl, mode, currentImageCount: images.length, shotCount });
      }
    }
    
    if (jobs.length === 0) {
      toast.warning('No eligible products to expand (missing source images or already at 9)');
      return;
    }
    
    let totalGenerated = 0;
    
    await runExpandQueue(jobs, async (productId, result) => {
      if (result.success && result.generatedImages.length > 0) {
        // Fetch current images to get next position
        const currentImages = await fetchImagesForProduct(productId);
        const nextPosition = currentImages.length;
        
        // Insert generated images in parallel
        const inserts = result.generatedImages.map((genImg, i) =>
          supabase.from('images').insert({
            url: genImg.url,
            product_id: productId,
            batch_id: selectedBatchId,
            position: nextPosition + i,
            include_in_shopify: true,
            user_id: user.id,
            source: mode === 'product_photos' ? 'product_expansion' : 'model_expansion',
          })
        );
        const results = await Promise.all(inserts);
        totalGenerated += results.filter(r => !r.error).length;
      }
    });
    
    // Refresh after all done
    clearCache();
    await refetchProducts();
    forceRefreshImages();
    
    if (totalGenerated > 0) {
      toast.success(`Expanded — ${totalGenerated} images added across ${jobs.length} products`);
    }
  }, [products, fetchImagesForProduct, selectedBatchId, clearCache, refetchProducts, runExpandQueue, forceRefreshImages]);

  // Retry only failed items from last batch expand
  const handleRetryFailedExpand = useCallback(async () => {
    const failedIds = expandBatchState.items
      .filter(i => i.status === 'failed')
      .map(i => i.productId);
    if (failedIds.length === 0) return;
    // Re-trigger expand with the failed IDs using the same mode
    // We need to figure out the mode — store it or default to product_photos
    handleExpandProductImages(failedIds, lastExpandModeRef.current);
  }, [expandBatchState.items, handleExpandProductImages]);

  const handleAutoGroup = useCallback(async (imagesPerProduct: number) => {
    if (!selectedBatchId) return;
    if (pendingImageUrls.length === 0) {
      toast.error('No images to group. Upload images first.');
      return;
    }

    // Save current state for undo
    saveUndoState({
      type: 'group_change',
      label: 'Before auto-group',
      imageGroups: imageGroups.map(g => ({ ...g, selectedImages: new Set(g.selectedImages) })),
      unassignedImages: [...unassignedImages],
    });

    // Create image groups for preview/management
    const chunks: string[][] = [];
    for (let i = 0; i < pendingImageUrls.length; i += imagesPerProduct) {
      chunks.push(pendingImageUrls.slice(i, i + imagesPerProduct));
    }

    const newGroups: ImageGroup[] = chunks.map((chunk, index) => ({
      productId: `temp-${Date.now()}-${index}`,
      productNumber: products.length + index + 1,
      images: chunk,
      selectedImages: new Set<string>(),
    }));

    // For new pending images, set initial assignment to null (unassigned)
    // This ensures they'll be correctly tracked as "new" temp groups
    setInitialImageAssignments(prev => {
      const updated = new Map(prev);
      for (const url of pendingImageUrls) {
        if (!updated.has(url)) {
          updated.set(url, null); // Mark as initially unassigned
        }
      }
      return updated;
    });

    setImageGroups(newGroups);
    setUnassignedImages([]);
    setPendingImageUrls([]);
    setShowGroupManager(true);
    toast.success(`Created ${chunks.length} group(s). Review and adjust, then confirm.`);
  }, [selectedBatchId, pendingImageUrls, products.length, imageGroups, unassignedImages, saveUndoState]);

  // Re-auto-group all images (from existing groups + unassigned + pending)
  const handleReAutoGroupAll = useCallback((imagesPerProduct: number) => {
    // Separate locked (confirmed) groups from unlocked groups
    const lockedGroups = imageGroups.filter(g => g.isGrouped);
    const unlockedGroups = imageGroups.filter(g => !g.isGrouped);
    
    // Collect images only from unlocked sources
    const allImages: string[] = [
      ...unlockedGroups.flatMap(g => g.images),
      ...unassignedImages,
      ...pendingImageUrls,
    ];

    if (allImages.length === 0) {
      if (lockedGroups.length > 0) {
        toast.info(`All groups are confirmed. Unlock groups first to re-group them.`);
      } else {
        toast.error('No images to group.');
      }
      return;
    }

    // Save current state for undo
    saveUndoState({
      type: 'group_change',
      label: 'Before re-group all',
      imageGroups: imageGroups.map(g => ({ ...g, selectedImages: new Set(g.selectedImages) })),
      unassignedImages: [...unassignedImages],
    });

    // Create new groups from unlocked images only
    const chunks: string[][] = [];
    for (let i = 0; i < allImages.length; i += imagesPerProduct) {
      chunks.push(allImages.slice(i, i + imagesPerProduct));
    }

    const newGroups: ImageGroup[] = chunks.map((chunk, index) => ({
      productId: `temp-${Date.now()}-${index}`,
      productNumber: lockedGroups.length + index + 1,
      images: chunk,
      selectedImages: new Set<string>(),
    }));

    // Keep locked groups at the start, add new groups after
    const finalGroups = [
      ...lockedGroups.map((g, idx) => ({ ...g, productNumber: idx + 1 })),
      ...newGroups,
    ];

    setImageGroups(finalGroups);
    setUnassignedImages([]);
    setPendingImageUrls([]);
    setShowGroupManager(true);
    
    const lockedMsg = lockedGroups.length > 0 ? ` (${lockedGroups.length} confirmed group(s) preserved)` : '';
    toast.success(`Re-grouped into ${chunks.length} product(s)${lockedMsg}. Review and adjust, then confirm.`);
  }, [imageGroups, unassignedImages, pendingImageUrls, saveUndoState]);

  // Load all images from products into group manager view
  const handleLoadAllImagesIntoGroups = useCallback(async () => {
    if (!selectedBatchId) return;
    
    // ONE-TIME CLEANUP: Delete any ghost/empty products before loading
    // This silently cleans up products with 0 images that may have been created by bugs
    const cleanedCount = await deleteEmptyProducts();
    if (cleanedCount > 0) {
      console.log(`Cleaned up ${cleanedCount} empty product(s) before loading All Images view`);
    }
    
    // Fetch all images for the batch
    const allBatchImages = await fetchImagesForBatch(selectedBatchId);
    
    if (allBatchImages.length === 0) {
      toast.error('No images found in this batch.');
      return;
    }
    
    // Group images by product_id and track initial assignments
    const imagesByProduct: Record<string, string[]> = {};
    const unassigned: string[] = [];
    const initialAssignments = new Map<string, string | null>();
    
    for (const img of allBatchImages) {
      // Track initial assignment for change detection
      initialAssignments.set(img.url, img.product_id || null);
      
      if (img.product_id && img.product_id !== '') {
        if (!imagesByProduct[img.product_id]) {
          imagesByProduct[img.product_id] = [];
        }
        imagesByProduct[img.product_id].push(img.url);
      } else {
        unassigned.push(img.url);
      }
    }
    
    // Create groups ONLY from existing products that have at least 1 image
    // This prevents empty product boxes from ever appearing
    const groups: ImageGroup[] = products
      .filter(p => imagesByProduct[p.id] && imagesByProduct[p.id].length > 0)
      .map((product, index) => ({
        productId: product.id,
        productNumber: index + 1,
        images: imagesByProduct[product.id] || [],
        selectedImages: new Set<string>(),
        isGrouped: product.is_grouped || false,
      }));
    
    setImageGroups(groups);
    setUnassignedImages(unassigned);
    setInitialImageAssignments(initialAssignments); // CRITICAL: Set initial state for change detection
    setShowGroupManager(true);
    
    const totalImages = allBatchImages.length;
    const assignedCount = totalImages - unassigned.length;
    toast.success(`Loaded ${totalImages} images (${assignedCount} assigned, ${unassigned.length} unassigned)`);
  }, [selectedBatchId, fetchImagesForBatch, products, deleteEmptyProducts]);

  // Regroup selected products - collect their images and re-chunk them
  const handleRegroupSelectedProducts = useCallback(async (productIds: string[], imagesPerProduct: number) => {
    if (productIds.length === 0) {
      toast.error('No products selected to regroup.');
      return;
    }

    // Filter out confirmed/locked products
    const lockedProductIds = productIds.filter(id => {
      const product = products.find(p => p.id === id);
      return product?.is_grouped;
    });
    const unlockedProductIds = productIds.filter(id => {
      const product = products.find(p => p.id === id);
      return !product?.is_grouped;
    });

    if (unlockedProductIds.length === 0) {
      toast.info(`All ${lockedProductIds.length} selected product(s) are confirmed. Unlock them first to regroup.`);
      return;
    }

    // Fetch images only for unlocked selected products
    const allImages: string[] = [];
    const newInitialAssignments = new Map<string, string | null>();
    
    for (const productId of unlockedProductIds) {
      const images = await fetchImagesForProduct(productId);
      for (const img of images) {
        allImages.push(img.url);
        // Mark these images with their current product ID as initial state
        newInitialAssignments.set(img.url, productId);
      }
    }

    if (allImages.length === 0) {
      toast.error('No images found in selected unlocked products.');
      return;
    }

    // Create new groups from collected images
    const chunks: string[][] = [];
    for (let i = 0; i < allImages.length; i += imagesPerProduct) {
      chunks.push(allImages.slice(i, i + imagesPerProduct));
    }

    const newGroups: ImageGroup[] = chunks.map((chunk, index) => ({
      productId: `temp-regroup-${Date.now()}-${index}`,
      productNumber: index + 1,
      images: chunk,
      selectedImages: new Set<string>(),
    }));

    // Delete only the unlocked old products
    for (const productId of unlockedProductIds) {
      await deleteProduct(productId);
    }

    // Clear selection
    setSelectedProductIds(new Set());

    setImageGroups(newGroups);
    setUnassignedImages([]);
    // Update initial assignments so new temp groups are correctly tracked as "new"
    setInitialImageAssignments(prev => {
      const updated = new Map(prev);
      // Clear out old assignments for these images and mark them as needing creation
      for (const url of allImages) {
        updated.delete(url); // These are now in temp groups, will be created fresh
      }
      return updated;
    });
    setShowGroupManager(true);
    
    const skippedMsg = lockedProductIds.length > 0 ? ` (${lockedProductIds.length} confirmed product(s) skipped)` : '';
    toast.success(`Re-grouped ${allImages.length} images into ${chunks.length} product(s)${skippedMsg}. Review and confirm.`);
  }, [fetchImagesForProduct, deleteProduct, products]);

  // Regroup unassigned images in the group manager view
  const handleRegroupUnassigned = useCallback((imagesPerProduct: number) => {
    if (unassignedImages.length === 0) {
      toast.error('No unassigned images to group.');
      return;
    }

    // Save current state for undo
    saveUndoState({
      type: 'group_change',
      label: 'Before auto-group unassigned',
      imageGroups: imageGroups.map(g => ({ ...g, selectedImages: new Set(g.selectedImages) })),
      unassignedImages: [...unassignedImages],
    });

    // Chunk unassigned images into groups
    const chunks: string[][] = [];
    for (let i = 0; i < unassignedImages.length; i += imagesPerProduct) {
      chunks.push(unassignedImages.slice(i, i + imagesPerProduct));
    }

    const newGroups: ImageGroup[] = chunks.map((chunk, index) => ({
      productId: `temp-${Date.now()}-${index}`,
      productNumber: imageGroups.length + index + 1,
      images: chunk,
      selectedImages: new Set<string>(),
    }));

    // Add new groups to existing groups
    setImageGroups(prev => [...prev, ...newGroups]);
    setUnassignedImages([]);
    toast.success(`Grouped ${unassignedImages.length} images into ${chunks.length} new product(s).`);
  }, [unassignedImages, imageGroups, saveUndoState]);

  // AI Smart Match - uses image recognition to group similar images with real-time progress
  const handleSmartMatch = useCallback(async () => {
    if (unassignedImages.length === 0) {
      toast.error('No unassigned images to match.');
      return;
    }

    if (unassignedImages.length > 500) {
      toast.error('AI matching supports up to 500 images. Please use auto-group first to split into smaller sets.');
      return;
    }

    // Save current state for undo
    saveUndoState({
      type: 'group_change',
      label: 'Before AI Smart Match',
      imageGroups: imageGroups.map(g => ({ ...g, selectedImages: new Set(g.selectedImages) })),
      unassignedImages: [...unassignedImages],
    });

    setIsMatching(true);
    
    const BATCH_SIZE = 15;
    const totalImages = unassignedImages.length;
    const totalBatches = Math.ceil(totalImages / BATCH_SIZE);
    
    // Initialize progress
    setMatchingProgress({
      current: 0,
      total: totalImages,
      currentBatch: 0,
      totalBatches
    });
    
    try {
      const allGroupResults: { imageUrl: string; groupNumber: number }[] = [];
      let globalGroupOffset = 0;
      
      // Process images in chunks on the frontend for real-time progress
      for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
        const start = batchIndex * BATCH_SIZE;
        const end = Math.min(start + BATCH_SIZE, totalImages);
        const batchImages = unassignedImages.slice(start, end);
        
        // Update progress state
        setMatchingProgress({
          current: start,
          total: totalImages,
          currentBatch: batchIndex + 1,
          totalBatches
        });
        
        try {
          // Photos are in a private bucket: send signed links the AI can open,
          // then map results back to the original URLs the app uses as IDs.
          const signedBatch = await prefetchImageUrls(batchImages);
          const signedToOriginal = new Map(signedBatch.map((u, i) => [u, batchImages[i]]));
          const { data, error } = await supabase.functions.invoke('match-images', {
            body: { 
              imageUrls: signedBatch,
              imagesPerGroup: settings?.default_images_per_product || 9,
              groupOffset: globalGroupOffset
            }
          });

          if (error) throw error;
          
          if (data?.groups) {
            // Adjust group numbers with global offset
            const adjustedGroups = data.groups.map((g: { imageUrl: string; groupNumber: number }) => ({
              imageUrl: signedToOriginal.get(g.imageUrl) ?? g.imageUrl,
              groupNumber: g.groupNumber + globalGroupOffset
            }));
            allGroupResults.push(...adjustedGroups);
            
            // Update global offset for next batch
            const maxGroup = Math.max(...data.groups.map((g: { groupNumber: number }) => g.groupNumber), 0);
            globalGroupOffset += maxGroup + 1;
          }
        } catch (batchError) {
          console.error(`Batch ${batchIndex + 1} failed:`, batchError);
          // Continue with remaining batches
        }
        
        // Small delay between batches to prevent rate limiting
        if (batchIndex < totalBatches - 1) {
          await new Promise(resolve => setTimeout(resolve, 300));
        }
      }
      
      // Final progress update
      setMatchingProgress({
        current: totalImages,
        total: totalImages,
        currentBatch: totalBatches,
        totalBatches
      });

      // Convert AI response to ImageGroups
      const groupMap = new Map<number, string[]>();
      for (const item of allGroupResults) {
        const group = groupMap.get(item.groupNumber) || [];
        group.push(item.imageUrl);
        groupMap.set(item.groupNumber, group);
      }

      const newGroups: ImageGroup[] = Array.from(groupMap.entries()).map(([groupNum, images], index) => ({
        productId: `temp-match-${Date.now()}-${index}`,
        productNumber: imageGroups.length + index + 1,
        images,
        selectedImages: new Set<string>(),
      }));

      setImageGroups(prev => [...prev, ...newGroups]);
      setUnassignedImages([]);
      
      toast.success(`AI matched ${totalImages} images into ${newGroups.length} product groups (${totalBatches} batches processed).`);
    } catch (error) {
      console.error('Smart match error:', error);
      toast.error(error instanceof Error ? error.message : 'AI matching failed');
    } finally {
      setIsMatching(false);
      setMatchingProgress({ current: 0, total: 0, currentBatch: 0, totalBatches: 0 });
    }
  }, [unassignedImages, imageGroups, settings?.default_images_per_product, saveUndoState]);


  // Use the new AI generation hook for bulk operations
  const handleGenerateAll = useCallback(async () => {
    if (!selectedBatchId || products.length === 0) return;
    await aiGeneration.generateBulk(products, selectedProductIds.size > 0 ? selectedProductIds : undefined);
  }, [selectedBatchId, products, selectedProductIds, aiGeneration]);

  // Generate bulk - with configurable batch size
  const handleGenerateBulk = useCallback(async (customBatchSize?: 5 | 10 | 20) => {
    if (!selectedBatchId || products.length === 0) return;
    await aiGeneration.generateBulk(products, undefined, customBatchSize);
  }, [selectedBatchId, products, aiGeneration]);

  // Generate AI for a single product
  const handleGenerateSingleProduct = useCallback(async (productId: string) => {
    const product = products.find(p => p.id === productId);
    if (!product) return;
    
    const result = await aiGeneration.generateSingleProduct(product);
    if (!result.success && !result.skipped) {
      if (result.noImages) {
        toast.error('This product has no images to analyze.');
      } else {
        toast.error(`AI generation failed: ${result.error || 'Unknown error'}`);
      }
    }
  }, [products, aiGeneration]);

  // Undo AI for a single product
  const handleUndoSingleProduct = useCallback(async (productId: string) => {
    await aiGeneration.undoSingleProduct(productId);
  }, [aiGeneration]);

  // Undo bulk AI generation
  const handleUndoBulkGeneration = useCallback(async () => {
    await aiGeneration.undoBulkGeneration();
  }, [aiGeneration]);

  // Retry failed AI generation
  const handleRetryFailed = useCallback(async () => {
    if (!selectedBatchId || products.length === 0) return;
    await aiGeneration.retryFailed(products);
  }, [selectedBatchId, products, aiGeneration]);

  const handleExcludeLast2All = useCallback(async () => {
    if (!selectedBatchId) return;
    
    for (const product of products) {
      await excludeLastNImages(product.id, 2);
    }
    
    clearCache();
    toast.success('Excluded last 2 images from Shopify for all products');
  }, [selectedBatchId, products, excludeLastNImages, clearCache]);

  // Helper to check if a product is missing key fields
  const checkProductMissingFields = useCallback((product: Product): boolean => {
    const keyFields = [
      product.garment_type,
      product.department,
      product.era,
      product.brand,
      product.size_label || product.size_recommended, // Either one is ok
      product.material,
      product.condition,
      product.pit_to_pit,
    ];
    // If any key field is missing/empty, count as incomplete
    return keyFields.some(f => !f || (typeof f === 'string' && f.trim() === ''));
  }, []);

  // Pre-upload check that shows warning dialog if products have missing fields
  const handleShopifyUploadCheck = useCallback((productIds: string[]) => {
    if (!settings?.shopify_store_url) {
      toast.error('Shopify store URL is not configured. Go to Settings to add it.');
      return;
    }
    
    const uniqueProductIds = Array.from(new Set(productIds));
    const allProducts = uniqueProductIds
      .map(id => products.find(p => p.id === id))
      .filter(Boolean) as Product[];
    
    // Filter out already uploaded products
    const productsToCreate = allProducts.filter(p => !p.shopify_product_id && p.status !== 'created_in_shopify');
    
    if (productsToCreate.length === 0) {
      toast.success('All selected products are already uploaded to Shopify');
      return;
    }
    
    // Count products with missing fields
    const missingCount = productsToCreate.filter(checkProductMissingFields).length;
    
    if (missingCount > 0) {
      // Show warning dialog
      setShopifyWarningData({
        show: true,
        missingCount,
        totalCount: productsToCreate.length,
        productIds: uniqueProductIds,
      });
    } else {
      // No missing fields, proceed directly
      handleCreateInShopify(uniqueProductIds);
    }
  }, [settings?.shopify_store_url, products, checkProductMissingFields]);

  const handleCreateInShopify = useCallback(async (productIds: string[]) => {
    if (!settings?.shopify_store_url) {
      toast.error('Shopify store URL is not configured. Go to Settings to add it.');
      return;
    }

    setIsCreatingShopify(true);
    
    try {
      // Prepare products and images for the edge function
      const uniqueProductIds = Array.from(new Set(productIds));
      console.log(`[SHOPIFY-DEBUG] Selected ${uniqueProductIds.length} unique product IDs for upload`);
      
      const allProducts = uniqueProductIds
        .map(id => products.find(p => p.id === id))
        .filter(Boolean) as Product[];
      
      console.log(`[SHOPIFY-DEBUG] Found ${allProducts.length} products in current list`);
      
      // IDEMPOTENCY CHECK: Filter out products that already have a Shopify ID
      const alreadyUploaded = allProducts.filter(p => !!p.shopify_product_id || p.status === 'created_in_shopify');
      const productsToCreate = allProducts.filter(p => !p.shopify_product_id && p.status !== 'created_in_shopify');
      
      console.log(`[SHOPIFY-DEBUG] Already uploaded: ${alreadyUploaded.length}, To create: ${productsToCreate.length}`);
      if (alreadyUploaded.length > 0) {
        console.log(`[SHOPIFY-DEBUG] Skipped SKUs: ${alreadyUploaded.map(p => p.sku || p.id).join(', ')}`);
      }
      
      if (alreadyUploaded.length > 0) {
        toast.info(`Skipping ${alreadyUploaded.length} product(s) already uploaded to Shopify`);
      }
      
      if (productsToCreate.length === 0) {
        toast.success('All selected products are already uploaded to Shopify');
        setIsCreatingShopify(false);
        return;
      }
      
      toast.info(`Preparing ${productsToCreate.length} products for Shopify...`);
      
      // Fetch images for all products in parallel
      const imagesMap: Record<string, { url: string; position: number }[]> = {};
      const imagePromises = productsToCreate.map(async (product) => {
        const allImages = await fetchImagesForProduct(product.id);
        const shopifyImages = [...allImages]
          .sort((a, b) => a.position - b.position) // Ensure correct order
          .map(img => ({ url: img.url, position: img.position }));
        return { productId: product.id, images: shopifyImages };
      });
      
      const imageResults = await Promise.all(imagePromises);
      for (const result of imageResults) {
        imagesMap[result.productId] = result.images;
      }
      
      // EXPORT VALIDATION: Check each product and warn about missing fields
      const validationResults = productsToCreate.map(product => {
        const imageCount = imagesMap[product.id]?.length || 0;
        return { product, validation: validateProductForExport(product, imageCount) };
      });
      
      const invalidProducts = validationResults.filter(r => !r.validation.isValid);
      const productsWithWarnings = validationResults.filter(r => r.validation.warnings.length > 0);
      
      console.log(`[SHOPIFY-DEBUG] Validation: ${invalidProducts.length} invalid, ${productsWithWarnings.length} with warnings`);
      if (invalidProducts.length > 0) {
        console.log(`[SHOPIFY-DEBUG] Invalid products (no images): ${invalidProducts.map(r => r.product.sku || r.product.id).join(', ')}`);
      }
      
      // Block export if any products are missing required fields
      if (invalidProducts.length > 0) {
        const missingList = invalidProducts.map(r => 
          `${r.product.sku || r.product.title || 'Product'}: ${r.validation.missingFields.join(', ')}`
        ).join('\n');
        toast.error(`Cannot export ${invalidProducts.length} product(s) - missing required fields:\n${missingList}`);
        setIsCreatingShopify(false);
        return;
      }
      
      // Show warnings but allow export
      if (productsWithWarnings.length > 0) {
        const warningCount = productsWithWarnings.length;
        const warningFields = [...new Set(productsWithWarnings.flatMap(r => r.validation.warnings))];
        toast.warning(`${warningCount} product(s) missing recommended fields: ${warningFields.join(', ')}. Exporting anyway.`);
      }
      
      // Log image counts for debugging
      let totalImages = 0;
      for (const [productId, imgs] of Object.entries(imagesMap)) {
        console.log(`Product ${productId}: ${imgs.length} images`);
        totalImages += imgs.length;
      }
      console.log(`Total images to upload: ${totalImages}`);
      
      toast.info(`Uploading ${productsToCreate.length} products with ${totalImages} images...`);
      
      // Prepare product payloads with auto-fill for missing title/price
      const productPayloads = productsToCreate.map(p => {
        // Auto-generate title if missing
        let title = p.title;
        if (!title || title.trim() === '') {
          title = generateAutoTitle(p);
          console.log(`[Shopify] Auto-generated title for ${p.sku || p.id}: "${title}"`);
        }
        
        // Auto-set price if missing (using rule-based pricing)
        let price = p.price;
        if (!price || price <= 0) {
          price = getDefaultPrice(p.garment_type, {
            brand: p.brand,
            material: p.material,
            condition: p.condition,
            collections_tags: p.collections_tags,
            title: p.title,
            style: p.style,
          });
          console.log(`[Shopify] Auto-set price for ${p.sku || p.id}: £${price}`);
        }
        
        return {
          id: p.id,
          title,
          description: p.description_style_a || p.description || '',
          price,
          currency: p.currency,
          sku: p.sku,
          brand: p.brand,
          garment_type: p.garment_type,
          shopify_tags: p.shopify_tags,
          collections_tags: p.collections_tags,
        };
      });
      
      // Get the current session for auth token
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        throw new Error('You must be logged in to upload to Shopify');
      }
      
      // Call the edge function with user's session token (required by verifyAuth)
      const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/create-shopify-product`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          products: productPayloads,
          images: imagesMap,
          shopifyStoreUrl: settings.shopify_store_url,
        }),
      });
      
      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || 'Failed to create products in Shopify');
      }
      
      const data = await response.json();
      
      console.log(`[SHOPIFY-DEBUG] Edge function response: ${data.successCount} success, ${data.errorCount} errors, ${data.partialCount || 0} partial`);
      
      // Update products with results
      const successIds: string[] = [];
      const failedIds: string[] = [];
      
      for (const result of data.results) {
        if (result.success) {
          successIds.push(result.productId);
          await updateProduct(result.productId, {
            status: 'created_in_shopify',
            shopify_product_id: result.shopifyProductId,
            shopify_handle: result.shopifyHandle,
            uploaded_at: new Date().toISOString(),
            upload_error: null,
          });
          
          // Log any image warnings
          if (result.error) {
            console.warn(`Product ${result.productId}: ${result.error}`);
          }
        } else {
          failedIds.push(result.productId);
          await updateProduct(result.productId, { 
            status: 'error',
            upload_error: result.error || 'Unknown error',
          });
          console.error(`[SHOPIFY-DEBUG] Product ${result.productId} failed: ${result.error}`);
        }
      }
      
      console.log(`[SHOPIFY-DEBUG] Final: uploaded=${successIds.length}, failed=${failedIds.length}`);
      
      setSelectedProductIds(new Set());
      
      // Show success dialog with image warning count
      const partialCount = data.partialCount || 0;
      if (partialCount > 0) {
        toast.warning(`${partialCount} products had some images fail to upload. Check Shopify to verify.`);
      }
      setShopifySuccessData({ successCount: data.successCount, errorCount: data.errorCount });
      
    } catch (error) {
      console.error('Shopify creation error:', error);
      toast.error(error instanceof Error ? error.message : 'Failed to create products in Shopify');
    } finally {
      setIsCreatingShopify(false);
    }
  }, [products, settings, updateProduct, fetchImagesForProduct]);

  const handleToggleProductSelection = useCallback((productId: string) => {
    setSelectedProductIds(prev => {
      const next = new Set(prev);
      if (next.has(productId)) {
        next.delete(productId);
      } else {
        next.add(productId);
      }
      return next;
    });
  }, []);

  const handleBulkSelectProducts = useCallback((productIds: string[]) => {
    setSelectedProductIds(new Set(productIds));
  }, []);

  // Sync selection with current products - remove any stale IDs that no longer exist
  // Sync selection with products - clear stale IDs and filter out products with no images
  // This effect only runs when the products list changes (batch switch, delete, etc.)
  useEffect(() => {
    if (products.length === 0) {
      setSelectedProductIds(new Set());
      return;
    }
    
    const validProductIds = new Set(products.map(p => p.id));
    setSelectedProductIds(prev => {
      // If no previous selection, keep it empty (don't auto-select)
      if (prev.size === 0) return prev;
      
      const validSelection = new Set<string>();
      prev.forEach(id => {
        if (validProductIds.has(id)) {
          validSelection.add(id);
        }
      });
      // Only update if something changed (size differs means stale IDs were removed)
      if (validSelection.size !== prev.size) {
        return validSelection;
      }
      return prev;
    });
  }, [products]);

  const handleSaveProduct = useCallback(async (updates: Partial<Product>) => {
    if (!editingProductId) return;
    
    // Generate listing block
    const currentProduct = products.find(p => p.id === editingProductId);
    if (currentProduct) {
      const updatedProduct = { ...currentProduct, ...updates };
      const listingBlock = generateListingBlock(updatedProduct as Product);
      await updateProduct(editingProductId, { ...updates, listing_block: listingBlock });
    }
  }, [editingProductId, products, updateProduct]);

  const handleUpdateImage = useCallback(async (imageId: string, updates: Partial<ProductImage>) => {
    if (!editingProductId) return;
    const success = await updateImage(imageId, editingProductId, updates);
    if (success) {
      // Refresh images
      const images = await fetchImagesForProduct(editingProductId);
      setEditingProductImages(images);
      toast.success('Image updated');
    } else {
      toast.error('Failed to update image');
    }
  }, [editingProductId, updateImage, fetchImagesForProduct]);

  const handleReorderImages = useCallback(async (imageId: string, newPosition: number) => {
    if (!editingProductId) return;
    
    const oldPosition = editingProductImages.find(i => i.id === imageId)?.position || 0;
    if (oldPosition === newPosition) return;
    
    try {
      for (const img of editingProductImages) {
        if (img.id === imageId) {
          await updateImage(img.id, editingProductId, { position: newPosition });
        } else if (oldPosition < newPosition) {
          if (img.position > oldPosition && img.position <= newPosition) {
            await updateImage(img.id, editingProductId, { position: img.position - 1 });
          }
        } else {
          if (img.position >= newPosition && img.position < oldPosition) {
            await updateImage(img.id, editingProductId, { position: img.position + 1 });
          }
        }
      }
      
      // Refresh images
      clearCache(editingProductId);
      const images = await fetchImagesForProduct(editingProductId);
      setEditingProductImages(images);
      toast.success('Image order saved');
    } catch (error) {
      console.error('Error reordering images:', error);
      toast.error('Failed to reorder images');
    }
  }, [editingProductId, editingProductImages, updateImage, clearCache, fetchImagesForProduct]);

  const handleDeleteImageFromProduct = useCallback(async (imageId: string) => {
    if (!editingProductId) return;
    
    const success = await deleteImage(imageId);
    if (success) {
      // Refresh images and recalculate positions
      const images = await fetchImagesForProduct(editingProductId);
      // Update positions to be sequential
      for (let i = 0; i < images.length; i++) {
        if (images[i].position !== i + 1) {
          await updateImage(images[i].id, editingProductId, { position: i + 1 });
        }
      }
      const updatedImages = await fetchImagesForProduct(editingProductId);
      setEditingProductImages(updatedImages);
      toast.success('Image deleted');
    } else {
      toast.error('Failed to delete image');
    }
  }, [editingProductId, deleteImage, fetchImagesForProduct, updateImage]);

  // Handler for deleting individual images from ProductCard (main grid view)
  // Note: The UI refreshes because refetchProducts triggers BatchDetail's image fetch effect
  const handleDeleteImageById = useCallback(async (imageId: string, productId: string) => {
    const success = await deleteImage(imageId);
    if (success) {
      // Clear cache and refetch products - the products array change will trigger BatchDetail image refetch
      clearCache(productId);
      refetchProducts();
      refetchDeletedImages();
      toast.success('Image moved to trash', {
        action: {
          label: 'View Trash',
          onClick: () => setShowDeletedImages(true),
        },
      });
    } else {
      toast.error('Failed to delete image');
    }
  }, [deleteImage, clearCache, refetchProducts, refetchDeletedImages]);

  const handleGenerateProductAI = useCallback(async (regenerateOnly?: 'title' | 'style_a' | 'style_b' | 'all') => {
    if (!editingProductId) return;
    
    // Prevent double-clicks
    if (isGeneratingDetailPanel) {
      console.warn('[AI Detail] Already generating, ignoring request');
      return;
    }
    
    const product = products.find(p => p.id === editingProductId);
    if (!product) return;
    
    // Set loading states
    setIsGeneratingDetailPanel(true);
    if (regenerateOnly && regenerateOnly !== 'all') {
      setRegeneratingField(regenerateOnly);
    }
    
    try {
      // Get product images for AI context
      const images = await fetchImagesForProduct(editingProductId);
      
      if (images.length === 0) {
        toast.error('This product has no images to analyze.');
        return;
      }
      
      // CRITICAL: Use up to 9 images to capture garment, labels, and measurement signs (matches bulk flow)
      const imageUrls = images.slice(0, 9).map(img => img.url).filter(url => url && /^https?:\/\/.+/i.test(url));
      
      console.log(`[AI Detail] Generating for product ${editingProductId} (regenerateOnly: ${regenerateOnly})`);
      
      // Get the user's access token for authenticated edge function calls
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        toast.error('Not authenticated. Please sign in again.');
        return;
      }
      
      // Call the edge function with user's access token and apikey
      const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/generate-listing`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
          'apikey': import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
        },
        body: JSON.stringify({ 
          product, 
          // Photos are in a private bucket: send signed links the AI can open
          imageUrls: await prefetchImageUrls(imageUrls),
          regenerateOnly: regenerateOnly === 'all' ? undefined : regenerateOnly
        }),
      });
      
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
        throw new Error(errorData.error || 'Generation failed');
      }
      
      const data = await response.json();
      const generated = data.generated;
      // The function returns 200 { fallback: true, error } when the AI service hiccups
      if (!generated) {
        throw new Error(data.error || 'AI returned no listing. Please try again.');
      }

      // Update product with generated content - match the bulk flow logic
      // CRITICAL: Always overwrite fields when AI provides non-null values (regenerate mode)
      const updates: Partial<Product> = { status: 'generated' };
      
      // Helper: update field if AI provided a non-null value (matches use-ai-generation.ts)
      const updateField = <K extends keyof Product>(
        key: K, 
        aiValue: Product[K] | null | undefined,
        validator?: (val: unknown) => Product[K] | null
      ) => {
        if (aiValue !== null && aiValue !== undefined && aiValue !== '' && aiValue !== 'null') {
          if (validator) {
            const validated = validator(aiValue);
            if (validated !== null) {
              updates[key] = validated;
            }
          } else {
            updates[key] = aiValue;
          }
        }
      };
      
      if (!regenerateOnly || regenerateOnly === 'all' || regenerateOnly === 'title') {
        updateField('title', generated.title);
      }
      if (!regenerateOnly || regenerateOnly === 'all' || regenerateOnly === 'style_a') {
        updateField('description_style_a', generated.description_style_a);
      }
      if (!regenerateOnly || regenerateOnly === 'all' || regenerateOnly === 'style_b') {
        updateField('description_style_b', generated.description_style_b);
      }
      if (!regenerateOnly || regenerateOnly === 'all') {
        // CRITICAL: Map description_style_a to description field (matches bulk flow)
        if (generated.description_style_a) {
          updates.description = generated.description_style_a;
        }
        
        // Tags - always overwrite with AI values
        updateField('shopify_tags', generated.shopify_tags);
        updateField('etsy_tags', generated.etsy_tags);
        updateField('collections_tags', generated.collections_tags);
        
        // Garment type - always update if AI provided
        if (generated.garment_type && generated.garment_type !== 'null') {
          updates.garment_type = generated.garment_type;
        }
        
        // Fit - always update if AI provided
        if (generated.fit && generated.fit !== 'null') {
          updates.fit = generated.fit;
        }
        
        // Era - validate before updating
        updateField('era', generated.era, (val) => {
          const validEras = ['80s', '90s', 'Y2K', 'Modern'];
          return validEras.includes(String(val)) ? (String(val) as any) : null;
        });
        
        // Condition - sanitize and validate (matches bulk flow logic)
        if (generated.condition) {
          const conditionStr = String(generated.condition);
          let sanitizedCondition: string | null = null;
          let conditionDetails: string | null = null;
          
          const conditionMatch = conditionStr.match(/^(Excellent|Very good|Good|Fair)/i);
          if (conditionMatch) {
            const baseCondition = conditionMatch[1].toLowerCase();
            if (baseCondition === 'excellent') sanitizedCondition = 'Excellent';
            else if (baseCondition === 'very good') sanitizedCondition = 'Very good';
            else if (baseCondition === 'good') sanitizedCondition = 'Good';
            else if (baseCondition === 'fair') sanitizedCondition = 'Fair';
            
            const detailsMatch = conditionStr.match(/\(([^)]+)\)/);
            if (detailsMatch) {
              conditionDetails = detailsMatch[1].trim();
            }
          } else {
            const lowerCondition = conditionStr.toLowerCase();
            if (lowerCondition.includes('excellent')) sanitizedCondition = 'Excellent';
            else if (lowerCondition.includes('very good')) sanitizedCondition = 'Very good';
            else if (lowerCondition.includes('good')) sanitizedCondition = 'Good';
            else if (lowerCondition.includes('fair') || lowerCondition.includes('poor')) sanitizedCondition = 'Fair';
          }
          
          if (sanitizedCondition) {
            updates.condition = sanitizedCondition as any;
            if (conditionDetails) {
              updates.flaws = conditionDetails;
            }
          }
        }
        
        // Department - validate and normalize
        updateField('department', generated.department, (val) => {
          const validDepartments = ['Women', 'Men', 'Unisex', 'Kids'];
          const dept = String(val);
          const normalizedDept = dept.charAt(0).toUpperCase() + dept.slice(1).toLowerCase();
          if (validDepartments.includes(normalizedDept)) return normalizedDept as any;
          if (dept.toLowerCase().includes('men') && !dept.toLowerCase().includes('women')) return 'Men' as any;
          if (dept.toLowerCase().includes('women')) return 'Women' as any;
          if (dept.toLowerCase().includes('unisex')) return 'Unisex' as any;
          return null;
        });
        
        // Other inferred fields - always update if AI provided
        updateField('flaws', generated.flaws);
        updateField('made_in', generated.made_in);
        updateField('pattern', generated.pattern);
        updateField('style', generated.style);
        
        // OCR fields - CRITICAL: always update if AI extracted from labels/signs
        updateField('brand', generated.brand);
        updateField('material', generated.material);
        updateField('size_label', generated.size_label);
        updateField('size_recommended', generated.size_recommended);
        updateField('pit_to_pit', generated.pit_to_pit);
        updateField('colour_main', generated.colour_main);
        updateField('colour_secondary', generated.colour_secondary);
      }
      
      console.log('[AI Detail] Updates to apply:', Object.keys(updates));
      
      // updateProduct uses the specific product ID - never affects other products
      await updateProduct(editingProductId, updates);
      console.log(`[AI Detail] Successfully updated product ${editingProductId}`);
      toast.success(regenerateOnly && regenerateOnly !== 'all' ? `${regenerateOnly.replace('_', ' ')} regenerated` : 'AI generation complete');
      
    } catch (error) {
      console.error('[AI Detail] Generation error:', error);
      toast.error(error instanceof Error ? error.message : 'Generation failed. Please try again.');
    } finally {
      setIsGeneratingDetailPanel(false);
      setRegeneratingField(null);
    }
  }, [editingProductId, products, updateProduct, fetchImagesForProduct, isGeneratingDetailPanel]);

  const getProductImagesCallback = useCallback(async (productId: string) => {
    return await fetchImagesForProduct(productId);
  }, [fetchImagesForProduct]);

  const handleCreateSingleProductInShopify = useCallback(async () => {
    if (!editingProductId) return;
    await handleCreateInShopify([editingProductId]);
  }, [editingProductId, handleCreateInShopify]);

  // Shopify manual status override handlers
  const handleMarkAsUploaded = useCallback(async (productId: string, shopifyProductId?: string) => {
    await updateProduct(productId, {
      status: 'created_in_shopify',
      shopify_product_id: shopifyProductId || null,
      uploaded_at: new Date().toISOString(),
      upload_error: null,
    });
    toast.success('Marked as uploaded to Shopify');
  }, [updateProduct]);

  const handleMarkAsPending = useCallback(async (productId: string) => {
    await updateProduct(productId, {
      status: 'new',
      uploaded_at: null,
      upload_error: null,
      // Keep shopify_product_id if it exists - don't delete it
    });
    toast.success('Marked as pending');
  }, [updateProduct]);

  // Hide product - permanently removes from visible list until explicitly unhidden
  const handleHideProduct = useCallback(async (productId: string, showToast: boolean = true) => {
    await hideProduct(productId, showToast);
  }, [hideProduct]);

  // Delete empty products (products with 0 images) - used in Birds Eye View cleanup
  // SAFETY: Only deletes product records that have NO images in the database
  const handleDeleteEmptyProducts = useCallback(async (productIds: string[]) => {
    if (productIds.length === 0) return;
    
    let deletedCount = 0;
    let skippedCount = 0;
    
    for (const productId of productIds) {
      // SAFETY CHECK: Verify product has no images before deleting
      const { count, error: countError } = await supabase
        .from('images')
        .select('id', { count: 'exact', head: true })
        .eq('product_id', productId);
      
      if (countError) {
        console.error('Error checking images for product:', productId, countError);
        skippedCount++;
        continue;
      }
      
      // Only delete if product truly has 0 images
      if (count === 0) {
        const success = await deleteProduct(productId);
        if (success) {
          deletedCount++;
        }
      } else {
        console.warn(`Skipped deleting product ${productId} - has ${count} images`);
        skippedCount++;
      }
    }
    
    // Clear selection
    setSelectedProductIds(prev => {
      const next = new Set(prev);
      productIds.forEach(id => next.delete(id));
      return next;
    });
    
    // Refresh products
    await refetchProducts();
    
    if (deletedCount > 0) {
      toast.success(`Deleted ${deletedCount} empty product(s)`);
    }
    if (skippedCount > 0) {
      toast.info(`Skipped ${skippedCount} product(s) that still have images`);
    }
  }, [deleteProduct, refetchProducts]);

  const handleMoveImageBetweenProducts = useCallback(async (imageUrl: string, fromProductId: string, toProductId: string) => {
    // Find the image in the database by URL and update its product_id
    const { data: imageData, error: fetchError } = await supabase
      .from('images')
      .select('id, position')
      .eq('url', imageUrl)
      .single();

    if (fetchError || !imageData) {
      toast.error('Failed to find image');
      return;
    }

    // Get the count of images in the target product to set position
    const targetImages = await fetchImagesForProduct(toProductId);
    const newPosition = targetImages.length;

    const { error } = await supabase
      .from('images')
      .update({ product_id: toProductId, position: newPosition })
      .eq('id', imageData.id);

    if (error) {
      toast.error('Failed to move image');
      return;
    }

    // Clear cache and refetch
    clearCache();
    await refetchProducts();
    
    // AUTO-CLEANUP: Delete the source product if it became empty
    await deleteEmptyProducts();
    
    // Force BatchDetail to refresh images from DB
    forceRefreshImages();
    
    toast.success('Image moved successfully');
  }, [fetchImagesForProduct, clearCache, refetchProducts, deleteEmptyProducts, forceRefreshImages]);

  // Handler for moving multiple images by ID from detail panel
  const handleMoveImagesById = useCallback(async (imageIds: string[], targetProductId: string) => {
    if (!editingProductId || imageIds.length === 0) return;
    
    try {
      // Get the count of images in the target product to set starting position
      const targetImages = await fetchImagesForProduct(targetProductId);
      const startPosition = targetImages.length;

      // Move all images in PARALLEL
      const updatePromises = imageIds.map((imageId, index) =>
        supabase
          .from('images')
          .update({ product_id: targetProductId, position: startPosition + index })
          .eq('id', imageId)
      );
      
      const results = await Promise.all(updatePromises);
      const movedCount = results.filter(r => !r.error).length;

      if (movedCount === 0) {
        toast.error('Failed to move images');
        return;
      }

      // Refresh images for both products
      clearCache();
      const updatedImages = await fetchImagesForProduct(editingProductId);
      setEditingProductImages(updatedImages);
      await refetchProducts();
      
      // AUTO-CLEANUP: Delete the source product if it became empty (background)
      deleteEmptyProducts().catch(err => console.error('Cleanup error:', err));
      
      // Force BatchDetail to refresh images from DB
      forceRefreshImages();
      
      toast.success(`${movedCount} image(s) moved`);
    } catch (error) {
      console.error('Error moving images:', error);
      toast.error('Failed to move images');
    }
  }, [editingProductId, fetchImagesForProduct, clearCache, refetchProducts, deleteEmptyProducts, forceRefreshImages]);

  // Standalone handler for moving images by ID (used in birds eye view)
  const handleMoveImagesByIdStandalone = useCallback(async (imageIds: string[], targetProductId: string) => {
    // GUARD: Validate inputs
    if (!imageIds || !Array.isArray(imageIds) || imageIds.length === 0) {
      console.warn('handleMoveImagesByIdStandalone: No images to move');
      return;
    }
    
    if (!targetProductId || typeof targetProductId !== 'string') {
      console.warn('handleMoveImagesByIdStandalone: Invalid target product ID');
      return;
    }
    
    // Filter out any undefined/null image IDs
    const validImageIds = imageIds.filter(id => id && typeof id === 'string');
    if (validImageIds.length === 0) {
      console.warn('handleMoveImagesByIdStandalone: No valid image IDs after filtering');
      return;
    }
    
    // Capture undo snapshot BEFORE making changes
    await majorActionUndo.captureSnapshot(validImageIds, 'move_images', `Move ${validImageIds.length} image(s)`);
    
    try {
      // Get the count of images in the target product to set starting position
      const targetImages = await fetchImagesForProduct(targetProductId);
      const startPosition = Array.isArray(targetImages) ? targetImages.length : 0;

      // Move all images in PARALLEL
      const updatePromises = validImageIds.map((imageId, index) =>
        supabase
          .from('images')
          .update({ product_id: targetProductId, position: startPosition + index })
          .eq('id', imageId)
      );
      
      const results = await Promise.all(updatePromises);
      const movedCount = results.filter(r => !r.error).length;

      if (movedCount === 0) {
        toast.error('Failed to move images');
        return;
      }

      // Clear cache and refetch
      clearCache();
      await refetchProducts();
      
      // AUTO-CLEANUP: Delete any source products that became empty (background)
      deleteEmptyProducts().catch(err => console.error('Cleanup error:', err));
      
      // Force BatchDetail to refresh images from DB
      forceRefreshImages();
      
      toast.success(`${movedCount} image(s) moved`);
    } catch (error) {
      console.error('Error moving images:', error);
      toast.error('Failed to move images');
    }
  }, [fetchImagesForProduct, clearCache, refetchProducts, deleteEmptyProducts, majorActionUndo, forceRefreshImages]);

  // Handler for creating a new product from selected image IDs (used in Birds Eye View)
  // This creates a REAL product in the database and moves images to it
  const handleCreateProductFromImageIds = useCallback(async (imageIds: string[]): Promise<string | null> => {
    // GUARD: Early validation
    if (!selectedBatchId) {
      console.warn('handleCreateProductFromImageIds: No batch selected');
      return null;
    }
    
    if (!imageIds || !Array.isArray(imageIds) || imageIds.length === 0) {
      toast.warning('No images selected');
      return null;
    }
    
    // Filter out any undefined/null image IDs
    const validImageIds = imageIds.filter(id => id && typeof id === 'string');
    if (validImageIds.length === 0) {
      toast.warning('No valid images selected');
      return null;
    }

    // Capture undo snapshot BEFORE making changes
    await majorActionUndo.captureSnapshot(validImageIds, 'bulk_create', `Create product from ${validImageIds.length} image(s)`);

    try {
      // Step 1: Fetch current user ID
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        toast.error('You must be logged in');
        return null;
      }

      // Step 2: Create a new product (SKU will be generated after AI categorization)
      const { data: productData, error: productError } = await supabase
        .from('products')
        .insert({
          batch_id: selectedBatchId,
          sku: null, // SKU generated after AI categorization
          status: 'new',
          currency: 'GBP',
          user_id: user.id,
        })
        .select()
        .single();

      if (productError || !productData) {
        console.error('Error creating product:', productError);
        toast.error('Failed to create product');
        return null;
      }

      const newProductId = productData.id;

      // Step 3: Move all selected images to the new product in PARALLEL
      const updatePromises = validImageIds.map((imageId, index) =>
        supabase
          .from('images')
          .update({ product_id: newProductId, position: index })
          .eq('id', imageId)
      );
      
      const results = await Promise.all(updatePromises);
      const movedCount = results.filter(r => !r.error).length;

      // Step 4: Safety check - delete product if no images were moved
      if (movedCount === 0) {
        console.error('SAFETY: No images moved, deleting empty product');
        await supabase.from('products').delete().eq('id', newProductId);
        toast.error('Failed to move images to new product');
        return null;
      }

      // Step 5: Clear cache and refetch products
      clearCache();
      await refetchProducts();
      
      // Step 6: Clean up empty source products in background (don't await)
      deleteEmptyProducts().catch(err => console.error('Cleanup error:', err));

      // Note: imageGroups and unassignedImages will be updated by the loadBatchImages 
      // effect when productIds changes after refetchProducts completes

      return newProductId;
    } catch (error) {
      console.error('Error creating product from images:', error);
      toast.error('Failed to create product');
      return null;
    }
  }, [selectedBatchId, clearCache, refetchProducts, deleteEmptyProducts, majorActionUndo]);

  // Create product from image URLs (for UnassignedImagePool direct creation)
  const handleCreateProductFromUrls = useCallback(async (urls: string[]): Promise<string | null> => {
    if (!selectedBatchId) {
      console.warn('handleCreateProductFromUrls: No batch selected');
      return null;
    }

    if (!urls || urls.length === 0) {
      toast.warning('No images selected');
      return null;
    }

    // Filter out any empty URLs
    const validUrls = urls.filter(url => url && url.trim() !== '');
    if (validUrls.length === 0) {
      toast.warning('No valid images selected');
      return null;
    }

    try {
      // Step 1: Lookup image IDs from URLs
      const { data: imageRecords, error: lookupError } = await supabase
        .from('images')
        .select('id, url')
        .eq('batch_id', selectedBatchId)
        .in('url', validUrls);

      if (lookupError) {
        console.error('Error looking up images:', lookupError);
        toast.error('Failed to find images');
        return null;
      }

      if (!imageRecords || imageRecords.length === 0) {
        toast.error('No images found in database');
        return null;
      }

      // Get the image IDs in the same order as URLs
      const imageIds = imageRecords.map(r => r.id);

      // Step 2: Use the existing function to create product from IDs
      const productId = await handleCreateProductFromImageIds(imageIds);

      if (productId) {
        // Optimistically update imageGroups to show new product at TOP immediately
        setImageGroups(prev => {
          const newGroup: ImageGroup = {
            productId: productId,
            productNumber: 1, // Will be renumbered by effect
            images: validUrls,
            selectedImages: new Set<string>(),
            isGrouped: false,
          };
          // Add new group at top, renumber existing groups
          return [newGroup, ...prev.map((g, i) => ({ ...g, productNumber: i + 2 }))];
        });
        
        // Remove from unassigned images local state
        setUnassignedImages(prev => prev.filter(url => !validUrls.includes(url)));
      }

      return productId;
    } catch (error) {
      console.error('Error creating product from URLs:', error);
      toast.error('Failed to create product');
      return null;
    }
  }, [selectedBatchId, handleCreateProductFromImageIds]);

  
  const handleReorderProductImages = useCallback(async (productId: string, imageIds: string[]) => {
    // Update positions for all images in the new order
    const updates = imageIds.map((id, index) => 
      supabase
        .from('images')
        .update({ position: index })
        .eq('id', id)
    );

    const results = await Promise.all(updates);
    const hasError = results.some(r => r.error);

    if (hasError) {
      toast.error('Failed to reorder images');
      return;
    }

    // Clear cache and refetch
    clearCache();
    await refetchProducts();
  }, [clearCache, refetchProducts]);

  const isShopifyConfigured = !!settings?.shopify_store_url;

  const editingProduct = editingProductId ? products.find(p => p.id === editingProductId) : null;
  
  const productIndex = editingProductId ? products.findIndex(p => p.id === editingProductId) : -1;
  const hasPrevious = productIndex > 0;
  const hasNext = productIndex < products.length - 1;

  const navigateProduct = useCallback((direction: 'prev' | 'next') => {
    if (direction === 'prev' && hasPrevious) {
      setEditingProductId(products[productIndex - 1].id);
    } else if (direction === 'next' && hasNext) {
      setEditingProductId(products[productIndex + 1].id);
    }
  }, [hasPrevious, hasNext, productIndex, products]);

  const selectedBatch = selectedBatchId ? batches.find(b => b.id === selectedBatchId) : null;

  const batchListCollapsed = !!selectedBatch && !batchListOpen;

  return (
    <AppLayout compact={batchListCollapsed}>
      <div className="h-full flex flex-col md:flex-row">
        {/* Desktop: slim strip to bring the batch list back */}
        {batchListCollapsed && (
          <button
            type="button"
            onClick={() => setBatchListOpen(true)}
            title="Show batches"
            className="hidden md:flex w-10 flex-shrink-0 flex-col items-center gap-3 pt-4 border-r border-border bg-muted/30 hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
          >
            <PanelLeftOpen className="w-4 h-4" />
            <span className="text-xs font-medium [writing-mode:vertical-rl] rotate-180">Batches</span>
          </button>
        )}

        {/* Batch list sidebar - hidden on mobile when a batch is selected,
            collapsed on desktop while a batch is open */}
        <div className={cn(
          "w-full md:w-72 flex-shrink-0 border-b md:border-b-0 md:border-r md:border-border",
          selectedBatch ? "hidden" : "block",
          selectedBatch && !batchListCollapsed && "md:block",
          !selectedBatch && "md:block"
        )}>
          {selectedBatch && (
            <div className="hidden md:flex justify-end px-2 pt-2">
              <button
                type="button"
                onClick={() => setBatchListOpen(false)}
                title="Hide batches"
                className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted"
              >
                <PanelLeftClose className="w-4 h-4" />
              </button>
            </div>
          )}
          <BatchList
            batches={batches}
            selectedBatchId={selectedBatchId}
            onSelectBatch={handleSelectBatch}
            onCreateBatch={handleCreateBatch}
            onDeleteBatch={handleDeleteBatch}
            onUpdateBatch={handleUpdateBatch}
            productCounts={productCounts}
          />
        </div>

        {/* Main content */}
        <div className={cn(
          "flex-1 min-w-0",
          !selectedBatch ? "hidden md:block" : "block"
        )}>
          {/* Batch Expand Progress Panel */}
          {expandBatchState.total > 0 && (
            <BatchExpandProgress
              state={expandBatchState}
              onCancel={cancelExpandBatch}
              onDismiss={dismissExpandBatch}
              onRetryFailed={handleRetryFailedExpand}
            />
          )}
          {selectedBatch ? (
            <BatchDetail
              batch={selectedBatch}
              products={products}
              getProductImages={getProductImagesCallback}
              onUploadImages={handleUploadImages}
              onAutoGroup={handleAutoGroup}
              onReAutoGroupAll={handleReAutoGroupAll}
              onGenerateAll={handleGenerateAll}
              onGenerateBulk={handleGenerateBulk}
              onGenerateSingleProduct={handleGenerateSingleProduct}
              onUndoSingleProduct={handleUndoSingleProduct}
              onUndoBulkGeneration={handleUndoBulkGeneration}
              isProductGenerating={aiGeneration.isProductGenerating}
              hasProductUndoState={aiGeneration.hasUndoState}
              unprocessedCount={aiGeneration.getUnprocessedCount(products)}
              hasBulkUndoState={aiGeneration.hasBulkUndoState}
              lastBulkCount={aiGeneration.lastBulkCount}
              batchSize={aiGeneration.batchSize}
              onBatchSizeChange={aiGeneration.setBatchSize}
              failedProducts={aiGeneration.failedProducts}
              hasFailedProducts={aiGeneration.hasFailedProducts}
              onRetryFailed={handleRetryFailed}
              onExcludeLast2All={handleExcludeLast2All}
              onCreateInShopify={handleShopifyUploadCheck}
              onClearFailedStatus={async (productIds) => {
                // Reset failed products to 'new' status so they can be retried
                for (const id of productIds) {
                  await updateProduct(id, { status: 'new' });
                }
                toast.success(`Cleared ${productIds.length} failed product(s) - ready for retry`);
              }}
              onEditProduct={setEditingProductId}
              onDeleteProduct={async (productId) => {
                await deleteProduct(productId);
                setSelectedProductIds(prev => {
                  const next = new Set(prev);
                  next.delete(productId);
                  return next;
                });
              }}
              onToggleProductSelection={handleToggleProductSelection}
              onBulkSelectProducts={handleBulkSelectProducts}
              onSelectAllProducts={() => {
                setSelectedProductIds(new Set(products.map(p => p.id)));
              }}
              onDeselectAllProducts={() => {
                setSelectedProductIds(new Set());
              }}
              selectedProductIds={selectedProductIds}
              isGenerating={isGenerating}
              generationProgress={generationProgress}
              isCreatingShopify={isCreatingShopify}
              pendingImageUrls={pendingImageUrls}
              onRemovePendingImage={(index) => setPendingImageUrls(prev => prev.filter((_, i) => i !== index))}
              onClearAllPendingImages={() => setPendingImageUrls([])}
              isUploading={uploading}
              uploadProgress={progress}
              uploadStartTime={uploadStartTime}
              uploadTotal={uploadTotal}
              uploadCompleted={uploadCompleted}
              onBack={() => setSelectedBatchId(null)}
              onMarkAsUploaded={handleMarkAsUploaded}
              onMarkAsPending={handleMarkAsPending}
              onHideProduct={handleHideProduct}
              onDeleteImageById={handleDeleteImageById}
              imageGroups={imageGroups}
              unassignedImages={unassignedImages}
              onUpdateImageGroups={setImageGroups}
              onUpdateUnassignedImages={setUnassignedImages}
              onCreateNewGroup={(images) => {
                // GUARD: Never create a product group with 0 images
                const validImages = images.filter(url => url && url.trim() !== '');
                if (validImages.length === 0) {
                  toast.warning('You must select at least one image to create a product.');
                  return;
                }
                
                const newGroup: ImageGroup = {
                  productId: `temp-${Date.now()}`,
                  productNumber: imageGroups.length + 1,
                  images: validImages,
                  selectedImages: new Set(),
                };
                setImageGroups(prev => [...prev, newGroup]);
                // Remove these images from unassigned pool
                setUnassignedImages(prev => prev.filter(url => !validImages.includes(url)));
              }}
              onDeleteGroup={(productId) => {
                const group = imageGroups.find(g => g.productId === productId);
                if (group) {
                  setUnassignedImages(prev => [...prev, ...group.images]);
                  setImageGroups(prev => prev.filter(g => g.productId !== productId));
                }
              }}
              onDeleteImage={async (url) => {
                // Find image in database by URL and delete it
                // Use maybeSingle() instead of single() to avoid error when no rows found
                const { data, error } = await supabase
                  .from('images')
                  .select('id')
                  .eq('url', url)
                  .maybeSingle();
                
                if (error) {
                  console.error('Error finding image to delete:', error);
                  // Still remove from local state even if DB lookup fails
                  setUnassignedImages(prev => prev.filter(u => u !== url));
                  return;
                }
                
                if (data) {
                  const deleted = await deleteImage(data.id);
                  if (deleted) {
                    // Remove from local unassigned images state
                    setUnassignedImages(prev => prev.filter(u => u !== url));
                  }
                } else {
                  // Image not in DB yet - just remove from local state
                  setUnassignedImages(prev => prev.filter(u => u !== url));
                }
              }}
              onCancelGrouping={() => {
                // Discard on-screen grouping changes; nothing is saved.
                // Uploaded photos stay in the batch (unassigned ones show
                // again under "View All Images").
                setImageGroups([]);
                setUnassignedImages([]);
                setPendingImageUrls([]);
                setInitialImageAssignments(new Map());
                setShowGroupManager(false);
                toast.info('Grouping closed - no changes saved');
              }}
              onSaveGroups={async () => {
                // Ref guard: state alone let a fast double-tap save twice
                if (!selectedBatchId || isConfirmingGrouping || confirmingGroupingRef.current) return;
                confirmingGroupingRef.current = true;
                
                setIsConfirmingGrouping(true);
                
                // Capture undo snapshot BEFORE making changes
                try {
                  // Inside try so a failure here can't leave Confirm locked
                  await majorActionUndo.captureAllBatchImages('confirm_grouping', 'Confirm Grouping');
                  // Build current state: image URL -> product ID (or null for unassigned)
                  const currentAssignments = new Map<string, string | null>();
                  
                  // Unassigned first, then groups: if a photo shows up in both
                  // (an on-screen duplicate), the group wins instead of the
                  // photo being pulled out of its product.
                  for (const url of unassignedImages) {
                    if (!url || url.trim() === '') continue;
                    currentAssignments.set(url, null);
                  }
                  for (const group of imageGroups) {
                    for (const url of group.images) {
                      if (!url || url.trim() === '') continue;
                      currentAssignments.set(url, group.productId);
                    }
                  }
                  
                  // Detect changes: compare current vs initial
                  const changedImages: { url: string; newProductId: string | null }[] = [];
                  const newTempGroups: { productId: string; images: string[] }[] = [];
                  
                  for (const [url, currentProductId] of currentAssignments) {
                    const initialProductId = initialImageAssignments.get(url) ?? null;
                    
                    // Skip if no change
                    if (currentProductId === initialProductId) continue;
                    
                    // Skip if image no longer exists (was deleted during session)
                    if (!url || url.trim() === '') continue;
                    
                    // Check if this is a temp group (new product needs to be created)
                    const isNewTempGroup = currentProductId && currentProductId.startsWith('temp-');
                    
                    if (isNewTempGroup) {
                      // Collect images for new temp groups
                      const existingTemp = newTempGroups.find(g => g.productId === currentProductId);
                      if (existingTemp) {
                        existingTemp.images.push(url);
                      } else {
                        newTempGroups.push({ productId: currentProductId!, images: [url] });
                      }
                    } else {
                      // Image moved to existing product or unassigned
                      changedImages.push({ url, newProductId: currentProductId });
                    }
                  }
                  
                  // Count total changes
                  const totalChanges = changedImages.length + newTempGroups.length;
                  
                  if (totalChanges === 0) {
                    toast.info('No changes to save.');
                    setShowGroupManager(false);
                    setIsConfirmingGrouping(false);
                    return;
                  }
                  
                  toast.info(`Saving ${totalChanges} change(s)...`);
                  
                  // 1. Create new products for temp groups (in parallel)
                  const createdProducts: string[] = [];
                  const tempToRealProductMap = new Map<string, string>();
                  
                  if (newTempGroups.length > 0) {
                    const createPromises = newTempGroups.map(async (tempGroup) => {
                      const validImages = tempGroup.images.filter(url => url && url.trim() !== '');
                      if (validImages.length === 0) return null;
                      
                      try {
                        const product = await createProductWithImages(validImages);
                        if (product) {
                          tempToRealProductMap.set(tempGroup.productId, product.id);
                          return product.id;
                        }
                      } catch (error) {
                        console.error('Error creating product:', error);
                      }
                      return null;
                    });
                    
                    const results = await Promise.all(createPromises);
                    results.forEach(id => { if (id) createdProducts.push(id); });
                  }
                  
                  // 2. Update image assignments for moves to existing products (in parallel)
                  if (changedImages.length > 0) {
                    const updatePromises = changedImages.map(async ({ url, newProductId }, index) => {
                      try {
                        await updateImageProductIdByUrl(url, newProductId, index);
                      } catch (error) {
                        console.error('Error updating image:', error);
                      }
                    });
                    
                    await Promise.all(updatePromises);
                  }
                  
                  // 3. Clean up empty products (non-blocking)
                  deleteEmptyProducts().catch(err => console.error('Cleanup error:', err));
                  
                  // Clear group management state
                  setImageGroups([]);
                  setUnassignedImages([]);
                  setPendingImageUrls([]);
                  setShowGroupManager(false);
                  setInitialImageAssignments(new Map());
                  
                  // Clear image cache and refresh
                  clearCache();
                  await refetchProducts();
                  
                  const savedCount = createdProducts.length + (changedImages.length > 0 ? 1 : 0);
                  toast.success(`Saved ${createdProducts.length} new product(s), updated ${changedImages.length} image(s).`);
                  
                } catch (error) {
                  console.error('Error in Confirm Grouping:', error);
                  toast.error('Failed to save grouping. Please try again.');
                } finally {
                  confirmingGroupingRef.current = false;
                  setIsConfirmingGrouping(false);
                }
              }}
              showGroupManager={showGroupManager}
              onToggleGroupManager={() => setShowGroupManager(prev => !prev)}
              onAddToUnassigned={(urls) => {
                setUnassignedImages(prev => [...prev, ...urls]);
                setShowGroupManager(true);
              }}
              onMoveImageBetweenProducts={handleMoveImageBetweenProducts}
              onMoveImagesById={handleMoveImagesByIdStandalone}
              onReorderProductImages={handleReorderProductImages}
              onLoadAllImagesIntoGroups={handleLoadAllImagesIntoGroups}
              onRegroupSelectedProducts={handleRegroupSelectedProducts}
              onRegroupUnassigned={handleRegroupUnassigned}
              onSmartMatch={handleSmartMatch}
              isMatching={isMatching}
              matchingProgress={matchingProgress}
              isConfirmingGrouping={isConfirmingGrouping}
              undoStackLength={undoStack.length}
              onGlobalUndo={handleGlobalUndo}
              lastUndoLabel={undoStack.length > 0 ? undoStack[undoStack.length - 1].label : undefined}
              // Major action undo (database-level)
              hasMajorActionUndo={majorActionUndo.hasUndoAvailable}
              majorActionUndoLabel={majorActionUndo.undoLabel}
              majorActionUndoRemaining={majorActionUndo.undoRemainingSeconds}
              isMajorActionUndoing={majorActionUndo.isUndoing}
              onMajorActionUndo={async () => {
                const success = await majorActionUndo.executeUndo();
                if (success) {
                  clearCache();
                  await refetchProducts();
                }
              }}
              deletedProductsCount={deletedProducts.length}
              deletedImagesCount={deletedImages.length}
              hiddenProductsCount={hiddenProducts.length}
              onOpenDeletedProducts={() => setShowDeletedProducts(true)}
              onOpenDeletedImages={() => setShowDeletedImages(true)}
              onOpenHiddenProducts={() => setShowHiddenProducts(true)}
              showHiddenInline={showHiddenInline}
              onToggleShowHiddenInline={() => setShowHiddenInline(prev => !prev)}
              onUnhideProduct={async (productId) => {
                await unhideProduct(productId);
                refetchProducts();
                refetchHiddenProducts();
              }}
              onDeleteEmptyProducts={handleDeleteEmptyProducts}
              onCreateProductFromImageIds={handleCreateProductFromImageIds}
              onCameraCapture={handleCameraCapture}
              onQuickProductCapture={handleQuickProductCapture}
              onExpandProductImages={handleExpandProductImages}
              isExpandingImages={isExpandingImages}
              onCancelExpand={cancelExpandBatch}
              imageRefreshKey={imageRefreshKey}
              onToggleGroupLock={async (productId: string) => {
                const group = imageGroups.find(g => g.productId === productId);
                if (!group) return;
                const newLockState = !group.isGrouped;
                // Update database
                await updateProduct(productId, { is_grouped: newLockState });
                // Update local state
                setImageGroups(prev => prev.map(g => 
                  g.productId === productId ? { ...g, isGrouped: newLockState } : g
                ));
                toast.success(newLockState ? 'Group confirmed (locked)' : 'Group unlocked');
              }}
              onRefreshProducts={refetchProducts}
              onCreateProductFromUrls={handleCreateProductFromUrls}
            />
          ) : (
            <EmptyState />
          )}
        </div>
      </div>

      {/* Product detail panel - wrapped in error boundary to prevent crashes */}
      {editingProduct && (
        <ErrorBoundary 
          fallbackMessage="Unable to load the product editor. Please close and try again."
          showHomeButton={false}
        >
          <ProductDetailPanel
            product={editingProduct}
            images={editingProductImages}
            batchId={selectedBatchId || ''}
            onClose={() => setEditingProductId(null)}
            onSave={handleSaveProduct}
            onUpdateImage={handleUpdateImage}
            onReorderImages={handleReorderImages}
            onDeleteImage={handleDeleteImageFromProduct}
            onMoveImages={handleMoveImagesById}
            otherProducts={products}
            onGenerateAI={handleGenerateProductAI}
            onCreateInShopify={handleCreateSingleProductInShopify}
            onPrevious={() => navigateProduct('prev')}
            onNext={() => navigateProduct('next')}
            hasPrevious={hasPrevious}
            hasNext={hasNext}
            isGenerating={isGenerating || isGeneratingDetailPanel}
            regeneratingField={regeneratingField}
            isCreatingShopify={isCreatingShopify}
            isShopifyConfigured={!!isShopifyConfigured}
            onMarkAsUploaded={(shopifyProductId) => handleMarkAsUploaded(editingProductId, shopifyProductId)}
            onMarkAsPending={() => handleMarkAsPending(editingProductId)}
          />
        </ErrorBoundary>
      )}

      {/* Shopify Success Dialog */}
      <ShopifySuccessDialog
        open={shopifySuccessData !== null}
        onClose={() => setShopifySuccessData(null)}
        successCount={shopifySuccessData?.successCount || 0}
        errorCount={shopifySuccessData?.errorCount || 0}
        storeUrl={settings?.shopify_store_url || undefined}
      />

      {/* Deleted Products Panel */}
      <DeletedProductsPanel
        open={showDeletedProducts}
        onClose={() => setShowDeletedProducts(false)}
        deletedProducts={deletedProducts}
        onRecover={recoverProduct}
        onPermanentDelete={permanentlyDeleteProduct}
        onEmptyTrash={emptyTrash}
        onProductsChanged={() => {
          refetchProducts();
          refetchDeletedProducts();
        }}
      />

      {/* Deleted Images Panel */}
      <DeletedImagesPanel
        open={showDeletedImages}
        onClose={() => setShowDeletedImages(false)}
        deletedImages={deletedImages}
        onRecover={recoverImage}
        onPermanentDelete={permanentlyDeleteImage}
        onEmptyTrash={emptyImageTrash}
        onRecoverAll={recoverAllImages}
        onImagesChanged={() => {
          refetchProducts();
          refetchDeletedImages();
          clearCache();
        }}
      />

      {/* Hidden Products Panel */}
      <HiddenProductsPanel
        open={showHiddenProducts}
        onClose={() => setShowHiddenProducts(false)}
        hiddenProducts={hiddenProducts}
        onUnhide={unhideProduct}
        onUnhideAll={async () => {
          for (const p of hiddenProducts) {
            await unhideProduct(p.id);
          }
        }}
        onProductsChanged={() => {
          refetchProducts();
          refetchHiddenProducts();
        }}
      />

      {/* Shopify Upload Warning Dialog */}
      <AlertDialog 
        open={shopifyWarningData?.show ?? false} 
        onOpenChange={(open) => !open && setShopifyWarningData(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Some items are missing details</AlertDialogTitle>
            <AlertDialogDescription className="space-y-2">
              <p>
                Missing details: <strong>{shopifyWarningData?.missingCount ?? 0} / {shopifyWarningData?.totalCount ?? 0}</strong> items
              </p>
              <p className="text-muted-foreground text-sm">
                (e.g. size, era, material, brand, pit-to-pit)
              </p>
              <p>Upload anyway?</p>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setShopifyWarningData(null)}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (shopifyWarningData?.productIds) {
                  handleCreateInShopify(shopifyWarningData.productIds);
                }
                setShopifyWarningData(null);
              }}
            >
              Upload Anyway
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppLayout>
  );
}
