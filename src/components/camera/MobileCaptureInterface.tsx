import { useState, useRef, useCallback, useEffect } from 'react';
import { Camera, Upload, X, Check, ChevronLeft, AlertCircle, Image as ImageIcon, Sparkles, ArrowRight, CloudUpload, CheckCircle2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  startCaptureSession,
  addCapturedShot,
  removeCapturedShot,
  closeCaptureGroup,
  setGroupMeasurements,
  hasMeasurements,
  type Measurements,
  endCaptureSession,
  getSessionShotStatus,
  subscribeCaptureQueue,
} from '@/lib/capture-queue';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

interface CapturedImage {
  id: string;
  file: File;
  previewUrl: string;
  note?: string;
  hasStain?: boolean;
  type?: 'front' | 'back' | 'side' | 'detail' | 'label';
  productIndex: number; // Which product this image belongs to
}

export interface CaptureSessionSummary {
  sessionId: string;
  batchId: string;
  shots: number;
  /** Number of items turned into products (0 = photos left for grouping) */
  groupsClosed: number;
}

interface MobileCaptureInterfaceProps {
  isOpen: boolean;
  onClose: () => void;
  /** Batch the photos belong to. Every photo is saved to it as it's taken. */
  batchId: string;
  /** Called after Done/Close; photos are already saved (or saving). */
  onSessionDone?: (summary: CaptureSessionSummary) => Promise<void> | void;
  mode: 'batch' | 'quick-product' | 'quick-product-batch';
}

export function MobileCaptureInterface({
  isOpen,
  onClose,
  batchId,
  onSessionDone,
  mode,
}: MobileCaptureInterfaceProps) {
  const [capturedImages, setCapturedImages] = useState<CapturedImage[]>([]);
  const [showNoteDialog, setShowNoteDialog] = useState(false);
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [noteText, setNoteText] = useState('');
  const [markAsStain, setMarkAsStain] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  
  // Quick product batch mode tracking - 4 shots per product
  const quickBatchTypes: ('front' | 'back' | 'side' | 'detail')[] = ['front', 'back', 'side', 'detail'];
  // Legacy single product mode - includes label
  const quickProductTypes: ('front' | 'back' | 'label' | 'detail')[] = ['front', 'back', 'label', 'detail'];
  
  const [currentProductIndex, setCurrentProductIndex] = useState(0);
  const [currentShotIndex, setCurrentShotIndex] = useState(0);

  // Auto-save: one capture session per opening of the camera sheet
  const sessionIdRef = useRef<string | null>(null);
  const sessionReadyRef = useRef<Promise<string> | null>(null);
  const closedGroupsRef = useRef<Set<number>>(new Set());
  const [closedGroupCount, setClosedGroupCount] = useState(0);
  const [shotStatus, setShotStatus] = useState<Map<string, 'pending' | 'uploaded'>>(new Map());
  // Measurements typed per item (keyed by item index)
  const [measurements, setMeasurements] = useState<Record<number, Measurements>>({});
  const measurementsRef = useRef<Record<number, Measurements>>({});
  const measurementTimers = useRef<Record<number, ReturnType<typeof setTimeout>>>({});

  // Get the right type array based on mode
  const shotTypes = mode === 'quick-product-batch' ? quickBatchTypes : quickProductTypes;

  // Reset state when opening, and start a new auto-save session
  useEffect(() => {
    if (isOpen) {
      setCapturedImages([]);
      setShowNoteDialog(false);
      setSelectedImageId(null);
      setNoteText('');
      setMarkAsStain(false);
      setCurrentProductIndex(0);
      setCurrentShotIndex(0);
      setIsSaving(false);
      closedGroupsRef.current = new Set();
      setClosedGroupCount(0);
      setShotStatus(new Map());
      setMeasurements({});
      measurementsRef.current = {};
      Object.values(measurementTimers.current).forEach(clearTimeout);
      measurementTimers.current = {};
      sessionIdRef.current = null;
      sessionReadyRef.current = startCaptureSession(batchId, mode).then(id => {
        sessionIdRef.current = id;
        return id;
      });
    }
  }, [isOpen, batchId, mode]);

  // Keep the "Saving… / Saved" ticks up to date
  useEffect(() => {
    if (!isOpen) return;
    let alive = true;
    const refresh = async () => {
      const id = sessionIdRef.current;
      if (!id) return;
      const map = await getSessionShotStatus(id);
      if (alive) setShotStatus(map);
    };
    const unsub = subscribeCaptureQueue(() => { void refresh(); });
    const timer = setInterval(() => { void refresh(); }, 1500);
    return () => {
      alive = false;
      unsub();
      clearInterval(timer);
    };
  }, [isOpen]);

  // Save one photo to the device right away (upload continues in background)
  const saveShot = useCallback(async (id: string, file: File, groupIndex: number) => {
    try {
      const sessionId = sessionIdRef.current ?? (await sessionReadyRef.current!);
      await addCapturedShot({ id, sessionId, batchId, groupIndex, file });
      setShotStatus(prev => new Map(prev).set(id, 'pending'));
    } catch (err) {
      console.error('[Camera] Could not save photo on device', err);
      toast.error('Could not save that photo. Please take it again.');
    }
  }, [batchId]);

  // Finish an item: its photos become one product once uploaded
  const closeGroup = useCallback(async (groupIndex: number) => {
    if (closedGroupsRef.current.has(groupIndex)) return;
    closedGroupsRef.current.add(groupIndex);
    setClosedGroupCount(closedGroupsRef.current.size);
    const sessionId = sessionIdRef.current ?? (await sessionReadyRef.current!);
    await closeCaptureGroup(sessionId, batchId, groupIndex);
  }, [batchId]);

  // Save an item's measurements (debounced while typing)
  const saveMeasurementsNow = useCallback(async (groupIndex: number) => {
    if (measurementTimers.current[groupIndex]) {
      clearTimeout(measurementTimers.current[groupIndex]);
      delete measurementTimers.current[groupIndex];
    }
    const m = measurementsRef.current[groupIndex];
    if (!m) return;
    try {
      const sessionId = sessionIdRef.current ?? (await sessionReadyRef.current!);
      await setGroupMeasurements(sessionId, batchId, groupIndex, m);
    } catch (err) {
      console.error('[Camera] Could not save measurements', err);
      toast.error('Could not save those measurements. Please try again.');
    }
  }, [batchId]);

  const updateMeasurement = useCallback((groupIndex: number, field: keyof Measurements, value: string) => {
    const next = { ...(measurementsRef.current[groupIndex] || {}), [field]: value };
    measurementsRef.current = { ...measurementsRef.current, [groupIndex]: next };
    setMeasurements(measurementsRef.current);
    if (measurementTimers.current[groupIndex]) clearTimeout(measurementTimers.current[groupIndex]);
    measurementTimers.current[groupIndex] = setTimeout(() => { void saveMeasurementsNow(groupIndex); }, 600);
  }, [saveMeasurementsNow]);

  const flushAllMeasurements = useCallback(async () => {
    const pending = Object.keys(measurementTimers.current).map(Number);
    for (const g of pending) await saveMeasurementsNow(g);
  }, [saveMeasurementsNow]);

  const renderMeasurementFields = (groupIndex: number) => {
    const m = measurements[groupIndex] || {};
    const fields: { key: keyof Measurements; label: string }[] = [
      { key: 'pitToPit', label: 'Pit to pit' },
      { key: 'shoulderToWaist', label: 'Shoulder to waist' },
      { key: 'shoulderToCuff', label: 'Shoulder to cuff' },
    ];
    return (
      <div className="mt-2">
        <p className="text-[11px] text-muted-foreground mb-1">Measurements in inches (optional, fill in any)</p>
        <div className="grid grid-cols-3 gap-2">
          {fields.map(f => (
            <label key={f.key} className="flex flex-col gap-0.5">
              <span className="text-[10px] font-medium text-muted-foreground">{f.label}</span>
              <Input
                value={m[f.key] || ''}
                onChange={e => updateMeasurement(groupIndex, f.key, e.target.value)}
                onBlur={() => { void saveMeasurementsNow(groupIndex); }}
                inputMode="decimal"
                placeholder="e.g. 22"
                className="h-8 text-sm px-2"
              />
            </label>
          ))}
        </div>
      </div>
    );
  };

  const handleCapture = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileSelect = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || files.length === 0) return;

    const newImages: CapturedImage[] = [];
    
    for (let i = 0; i < files.length; i++) {
      const id = `capture-${Date.now()}-${i}`;
      // Phones often name every shot "image.jpg". Give each capture a unique
      // name so notes, group numbers and retry-dedup (all keyed by name) work.
      const original = files[i];
      const ext = (original.name.split('.').pop() || 'jpg').toLowerCase();
      const file = new File([original], `${id}.${ext}`, { type: original.type || 'image/jpeg' });
      const previewUrl = URL.createObjectURL(file);
      
      // Assign type based on current shot index for quick modes
      let type: 'front' | 'back' | 'side' | 'detail' | 'label' | undefined;
      let productIdx = currentProductIndex;
      
      if (mode === 'quick-product-batch') {
        const shotIdx = currentShotIndex + i;
        if (shotIdx < 4) {
          type = quickBatchTypes[shotIdx];
        } else {
          // Overflow to next product
          const overflow = Math.floor(shotIdx / 4);
          productIdx = currentProductIndex + overflow;
          type = quickBatchTypes[shotIdx % 4];
        }
      } else if (mode === 'quick-product') {
        if (currentShotIndex + i < 4) {
          type = quickProductTypes[currentShotIndex + i];
        }
      }
      
      newImages.push({
        id,
        file,
        previewUrl,
        type,
        productIndex: productIdx,
      });
    }

    setCapturedImages(prev => [...prev, ...newImages]);
    // Upload every photo to the Lister straight away (a backup copy is kept on the device if possible)
    for (const img of newImages) {
      void saveShot(img.id, img.file, img.productIndex);
    }
    
    if (mode === 'quick-product-batch') {
      const totalShots = currentShotIndex + files.length;
      // Any product that just reached 4 shots is finished
      const finishedUpTo = currentProductIndex + Math.floor(totalShots / 4);
      for (let g = currentProductIndex; g < finishedUpTo; g++) {
        void closeGroup(g);
      }
      const newProductIndex = Math.floor(totalShots / 4);
      const newShotIndex = totalShots % 4;
      setCurrentProductIndex(prev => prev + Math.floor((currentShotIndex + files.length) / 4));
      setCurrentShotIndex(totalShots % 4);
    } else if (mode === 'quick-product') {
      setCurrentShotIndex(prev => Math.min(prev + files.length, 4));
    }

    // Reset input to allow re-selecting same file
    event.target.value = '';
  }, [mode, currentShotIndex, currentProductIndex, saveShot, closeGroup]);

  const handleRemoveImage = useCallback((id: string) => {
    // Remove the saved copy too (on device and, if uploaded, from the batch)
    void removeCapturedShot(id);
    setCapturedImages(prev => {
      const updated = prev.filter(img => img.id !== id);
      // Revoke object URL to prevent memory leaks
      const removed = prev.find(img => img.id === id);
      if (removed) {
        URL.revokeObjectURL(removed.previewUrl);
      }
      return updated;
    });
    
    // Adjust indices for quick modes
    if (mode === 'quick-product-batch' || mode === 'quick-product') {
      // Recalculate based on remaining images
      setCapturedImages(prev => {
        const totalImages = prev.filter(img => img.id !== id).length;
        if (mode === 'quick-product-batch') {
          setCurrentProductIndex(Math.floor(totalImages / 4));
          setCurrentShotIndex(totalImages % 4);
        } else {
          setCurrentShotIndex(Math.min(totalImages, 4));
        }
        return prev.filter(img => img.id !== id);
      });
    }
  }, [mode]);

  const handleOpenNote = useCallback((imageId: string) => {
    const image = capturedImages.find(img => img.id === imageId);
    if (image) {
      setSelectedImageId(imageId);
      setNoteText(image.note || '');
      setMarkAsStain(image.hasStain || false);
      setShowNoteDialog(true);
    }
  }, [capturedImages]);

  const handleSaveNote = useCallback(() => {
    if (selectedImageId) {
      setCapturedImages(prev => prev.map(img => 
        img.id === selectedImageId 
          ? { ...img, note: noteText, hasStain: markAsStain }
          : img
      ));
    }
    setShowNoteDialog(false);
    setSelectedImageId(null);
    setNoteText('');
    setMarkAsStain(false);
  }, [selectedImageId, noteText, markAsStain]);

  // Advance to next product in batch mode
  const handleNextProduct = useCallback(() => {
    // The current product is finished: its photos become a product
    if (capturedImages.some(img => img.productIndex === currentProductIndex)) {
      void closeGroup(currentProductIndex);
    }
    // Complete current product's 4 shots (fill remaining with undefined)
    const remainingShots = 4 - currentShotIndex;
    if (remainingShots > 0 && currentShotIndex > 0) {
      // User has taken some shots but not all 4 - that's okay, advance anyway
      setCurrentProductIndex(prev => prev + 1);
      setCurrentShotIndex(0);
    } else if (currentShotIndex === 4 || currentShotIndex === 0) {
      // Either completed all 4 or hasn't started - just advance
      setCurrentProductIndex(prev => prev + 1);
      setCurrentShotIndex(0);
    }
  }, [currentShotIndex, currentProductIndex, capturedImages, closeGroup]);

  // Batch mode: finish the current item and start the next one
  const handleNextItem = useCallback(() => {
    const count = capturedImages.filter(img => img.productIndex === currentProductIndex).length;
    if (count === 0) return;
    void saveMeasurementsNow(currentProductIndex);
    void closeGroup(currentProductIndex);
    setCurrentProductIndex(prev => prev + 1);
    toast.success(`Item ${currentProductIndex + 1} saved (${count} photo${count !== 1 ? 's' : ''})`);
  }, [capturedImages, currentProductIndex, closeGroup, saveMeasurementsNow]);

  const handleComplete = useCallback(async () => {
    if (isSaving) return; // Prevent double-tap
    setIsSaving(true);
    try {
      const sessionId = sessionIdRef.current ?? (await sessionReadyRef.current!);
      await flushAllMeasurements();
      const hasCurrent = capturedImages.some(img => img.productIndex === currentProductIndex);
      const currentHasMeasurements = hasMeasurements(measurementsRef.current[currentProductIndex]);
      // Finish the last item. In plain batch mode this only happens if you used
      // "Next item" at least once; otherwise the photos stay unassigned for
      // AI Smart Match / Auto-group, as before.
      // Typing measurements for an item also makes it a product.
      if (hasCurrent && (mode !== 'batch' || closedGroupsRef.current.size > 0 || currentHasMeasurements)) {
        await closeGroup(currentProductIndex);
      }
      await endCaptureSession(sessionId);
      capturedImages.forEach(img => URL.revokeObjectURL(img.previewUrl));
      const summary: CaptureSessionSummary = {
        sessionId,
        batchId,
        shots: capturedImages.length,
        groupsClosed: closedGroupsRef.current.size,
      };
      onClose();
      // Parent refreshes the batch once uploads finish (photos are already safe)
      await onSessionDone?.(summary);
    } catch (error) {
      console.error('Camera capture finish failed:', error);
      toast.error('Something went wrong finishing the capture. Your photos will keep uploading to the Lister.');
      onClose();
    } finally {
      setIsSaving(false);
    }
  }, [isSaving, capturedImages, currentProductIndex, mode, closeGroup, batchId, onClose, onSessionDone, flushAllMeasurements]);

  if (!isOpen) return null;

  const selectedImage = capturedImages.find(img => img.id === selectedImageId);
  
  // Calculate product counts for batch mode
  const productCount = mode === 'quick-product-batch' 
    ? Math.max(1, Math.ceil(capturedImages.length / 4))
    : mode === 'batch'
    ? Math.max(1, currentProductIndex + 1, ...capturedImages.map(img => img.productIndex + 1))
    : 1;
  const groupedView = mode === 'quick-product-batch' || mode === 'batch';
  const itemWord = mode === 'batch' ? 'Item' : 'Product';
  const savingCount = capturedImages.filter(img => shotStatus.get(img.id) !== 'uploaded').length;
  const savedCount = capturedImages.length - savingCount;
  const currentItemCount = capturedImages.filter(img => img.productIndex === currentProductIndex).length;
  
  // Get images for current product preview in batch mode
  const currentProductImages = mode === 'quick-product-batch'
    ? capturedImages.filter(img => img.productIndex === currentProductIndex)
    : capturedImages;

  return (
    <div className="fixed inset-0 z-50 bg-background flex flex-col">
      {/* Hidden file input - accepts camera capture on mobile */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        multiple={mode === 'batch'}
        onChange={handleFileSelect}
        className="hidden"
      />

      {/* Header */}
      <div className="flex items-center justify-between p-4 border-b bg-card">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => (capturedImages.length > 0 ? handleComplete() : onClose())}
          disabled={isSaving}
          title="Close - photos are already saved"
        >
          <X className="w-5 h-5 mr-1" />
          Close
        </Button>
        <div className="text-center">
          <h2 className="font-semibold">
            {mode === 'batch' 
              ? 'Batch Capture' 
              : mode === 'quick-product-batch'
              ? 'Quick Product Batch (4-shot)'
              : 'Quick Product Shots'}
          </h2>
          <p className="text-xs text-muted-foreground">
            {mode === 'quick-product-batch' 
              ? `${capturedImages.length} shots • ${productCount} product${productCount !== 1 ? 's' : ''}`
              : mode === 'batch'
              ? `${capturedImages.length} photo${capturedImages.length !== 1 ? 's' : ''} • ${productCount} item${productCount !== 1 ? 's' : ''}`
              : `${capturedImages.length} image${capturedImages.length !== 1 ? 's' : ''} captured`
            }
          </p>
          {capturedImages.length > 0 && (
            <p className={cn('text-[11px] flex items-center justify-center gap-1', savingCount > 0 ? 'text-amber-600' : 'text-green-600')}>
              {savingCount > 0 ? (
                <><CloudUpload className="w-3 h-3" /> Uploading {savingCount} to Lister…</>
              ) : (
                <><CheckCircle2 className="w-3 h-3" /> All {savedCount} saved</>
              )}
            </p>
          )}
        </div>
        <Button 
          variant="default" 
          size="sm" 
          onClick={handleComplete}
          disabled={capturedImages.length === 0 || isSaving}
        >
          <Check className="w-4 h-4 mr-1" />
          {isSaving ? 'Saving...' : 'Done'}
        </Button>
      </div>

      {/* Batch mode: one item at a time */}
      {mode === 'batch' && (
        <div className="p-3 bg-primary/5 border-b border-primary/20 flex items-center justify-between gap-2">
          <div className="text-sm">
            <span className="font-medium">{itemWord} #{currentProductIndex + 1}</span>
            <span className="text-muted-foreground"> — {currentItemCount} photo{currentItemCount !== 1 ? 's' : ''}</span>
            <p className="text-[11px] text-muted-foreground">
              Shoot one item, then tap Next item. Each item becomes a product.
            </p>
          </div>
          <Button
            size="sm"
            onClick={handleNextItem}
            disabled={currentItemCount === 0 || isSaving}
            className="shrink-0"
          >
            <ArrowRight className="w-4 h-4 mr-1" />
            Next item
          </Button>
        </div>
      )}

      {/* Quick Product Batch Mode Guide */}
      {mode === 'quick-product-batch' && (
        <div className="p-3 bg-cyan-500/10 border-b border-cyan-500/20">
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-cyan-600" />
              <span className="text-sm font-medium text-cyan-800 dark:text-cyan-200">
                Product #{currentProductIndex + 1} — {4 - currentShotIndex} shot{4 - currentShotIndex !== 1 ? 's' : ''} remaining
              </span>
            </div>
            {currentShotIndex > 0 && (
              <Button 
                variant="outline" 
                size="sm" 
                onClick={handleNextProduct}
                className="text-xs h-7 px-2"
              >
                <ArrowRight className="w-3 h-3 mr-1" />
                Next Product
              </Button>
            )}
          </div>
          <div className="flex gap-2">
            {quickBatchTypes.map((type, idx) => (
              <Badge
                key={type}
                variant={idx < currentShotIndex ? 'default' : 'outline'}
                className={cn(
                  'capitalize text-xs',
                  idx < currentShotIndex && 'bg-green-600'
                )}
              >
                {idx + 1}. {type}
              </Badge>
            ))}
          </div>
        </div>
      )}

      {/* Legacy Quick Product Mode Guide */}
      {mode === 'quick-product' && (
        <div className="p-3 bg-amber-500/10 border-b border-amber-500/20">
          <div className="flex items-center gap-2 mb-2">
            <Sparkles className="w-4 h-4 text-amber-600" />
            <span className="text-sm font-medium text-amber-800 dark:text-amber-200">
              AI will generate additional listing images
            </span>
          </div>
          <div className="flex gap-2">
            {quickProductTypes.map((type, idx) => (
              <Badge
                key={type}
                variant={idx < capturedImages.length ? 'default' : 'outline'}
                className={cn(
                  'capitalize text-xs',
                  idx < capturedImages.length && 'bg-green-600'
                )}
              >
                {idx + 1}. {type}
              </Badge>
            ))}
          </div>
        </div>
      )}

      {/* Image Grid */}
      <div className="flex-1 overflow-auto p-4">
        {capturedImages.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-muted-foreground">
            <Camera className="w-16 h-16 mb-4 opacity-30" />
            <p className="text-lg font-medium">No images yet</p>
            <p className="text-sm text-center">
              {mode === 'batch' 
                ? 'Tap the camera button to start capturing'
                : mode === 'quick-product-batch'
                ? 'Capture Front, Back, Side, Detail for each product'
                : 'Capture Front, Back, Label, and Detail shots'}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Group images by product in batch mode */}
            {groupedView ? (
              Array.from({ length: productCount }).map((_, productIdx) => {
                const productImages = capturedImages.filter(img => img.productIndex === productIdx);
                if (productImages.length === 0) return null;
                
                return (
                  <div key={productIdx} className="border border-border rounded-lg p-3">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-sm font-medium text-foreground">
                        {itemWord} #{productIdx + 1}
                        {closedGroupsRef.current.has(productIdx) && (
                          <Badge variant="outline" className="ml-2 text-[10px] text-green-700 border-green-600">done</Badge>
                        )}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {mode === 'quick-product-batch' ? `${productImages.length}/4 shots` : `${productImages.length} photo${productImages.length !== 1 ? 's' : ''}`}
                      </span>
                    </div>
                    {renderMeasurementFields(productIdx)}
                    <div className="h-2" />
                    <div className="grid grid-cols-4 gap-2">
                      {productImages.map((image) => (
                        <div 
                          key={image.id}
                          className="relative aspect-square rounded-lg overflow-hidden bg-muted border group"
                        >
                          <img 
                            src={image.previewUrl} 
                            alt="Captured" 
                            className="w-full h-full object-cover"
                          />
                          
                          {/* Type badge */}
                          {image.type && (
                            <Badge className="absolute top-1 left-1 capitalize text-[10px] px-1 py-0 bg-blue-600">
                              {image.type}
                            </Badge>
                          )}
                          
                          {/* Stain indicator */}
                          {image.hasStain && (
                            <Badge className="absolute top-1 right-1 bg-red-600 text-[10px] px-1 py-0">
                              <AlertCircle className="w-2 h-2" />
                            </Badge>
                          )}

                          {/* Saved / saving */}
                          <span className="absolute bottom-1 right-1 rounded-full bg-black/60 p-0.5" title={shotStatus.get(image.id) === 'uploaded' ? 'Saved' : 'Uploading to Lister'}>
                            {shotStatus.get(image.id) === 'uploaded'
                              ? <CheckCircle2 className="w-3 h-3 text-green-400" />
                              : <CloudUpload className="w-3 h-3 text-amber-300" />}
                          </span>

                          {/* Overlay actions on tap/hover */}
                          <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-1">
                            <Button 
                              size="sm" 
                              variant="secondary"
                              className="h-6 w-6 p-0"
                              onClick={() => handleOpenNote(image.id)}
                            >
                              <AlertCircle className="w-3 h-3" />
                            </Button>
                            <Button 
                              size="sm" 
                              variant="destructive"
                              className="h-6 w-6 p-0"
                              onClick={() => handleRemoveImage(image.id)}
                            >
                              <X className="w-3 h-3" />
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })
            ) : (
              <>
              <div className="border border-border rounded-lg p-3">{renderMeasurementFields(0)}</div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {capturedImages.map((image) => (
                  <div 
                    key={image.id}
                    className="relative aspect-square rounded-lg overflow-hidden bg-muted border group"
                  >
                    <img 
                      src={image.previewUrl} 
                      alt="Captured" 
                      className="w-full h-full object-cover"
                    />
                    
                    {/* Type badge for quick product mode */}
                    {image.type && (
                      <Badge className="absolute top-2 left-2 capitalize text-xs bg-blue-600">
                        {image.type}
                      </Badge>
                    )}
                    
                    {/* Stain indicator */}
                    {image.hasStain && (
                      <Badge className="absolute top-2 right-2 bg-red-600">
                        <AlertCircle className="w-3 h-3 mr-1" />
                        Stain
                      </Badge>
                    )}
                    
                    {/* Note indicator */}
                    {image.note && !image.hasStain && (
                      <Badge className="absolute top-2 right-2 bg-amber-600">
                        Note
                      </Badge>
                    )}

                    {/* Saved / saving */}
                    <span className="absolute bottom-2 right-2 rounded-full bg-black/60 p-1" title={shotStatus.get(image.id) === 'uploaded' ? 'Saved' : 'Uploading to Lister'}>
                      {shotStatus.get(image.id) === 'uploaded'
                        ? <CheckCircle2 className="w-4 h-4 text-green-400" />
                        : <CloudUpload className="w-4 h-4 text-amber-300" />}
                    </span>

                    {/* Overlay actions */}
                    <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-2">
                      <Button 
                        size="sm" 
                        variant="secondary"
                        onClick={() => handleOpenNote(image.id)}
                      >
                        <AlertCircle className="w-4 h-4 mr-1" />
                        Note
                      </Button>
                      <Button 
                        size="sm" 
                        variant="destructive"
                        onClick={() => handleRemoveImage(image.id)}
                      >
                        <X className="w-4 h-4" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Capture Controls */}
      <div className="p-4 border-t bg-card flex items-center justify-center gap-4">
        {mode === 'batch' ? (
          <>
            <Button
              size="lg"
              className="h-16 w-16 rounded-full"
              onClick={handleCapture}
            >
              <Camera className="w-8 h-8" />
            </Button>
            <Button
              size="lg"
              variant="outline"
              className="h-16 w-16 rounded-full"
              onClick={() => {
                const input = fileInputRef.current;
                if (input) {
                  input.removeAttribute('capture');
                  input.click();
                  // Restore capture attribute after
                  setTimeout(() => input.setAttribute('capture', 'environment'), 100);
                }
              }}
            >
              <Upload className="w-6 h-6" />
            </Button>
          </>
        ) : mode === 'quick-product-batch' ? (
          <div className="flex flex-col items-center gap-2">
            <Button
              size="lg"
              className="h-16 px-8"
              onClick={handleCapture}
            >
              <Camera className="w-6 h-6 mr-2" />
              Capture {quickBatchTypes[currentShotIndex]?.toUpperCase() || 'FRONT'}
            </Button>
            <p className="text-xs text-muted-foreground">
              Product #{currentProductIndex + 1} • {currentShotIndex}/4 shots
            </p>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2">
            {currentShotIndex < 4 ? (
              <>
                <Button
                  size="lg"
                  className="h-16 px-8"
                  onClick={handleCapture}
                >
                  <Camera className="w-6 h-6 mr-2" />
                  Capture {quickProductTypes[currentShotIndex].toUpperCase()}
                </Button>
                <p className="text-xs text-muted-foreground">
                  {4 - currentShotIndex} shot{4 - currentShotIndex !== 1 ? 's' : ''} remaining
                </p>
              </>
            ) : (
              <div className="text-center">
                <div className="flex items-center gap-2 text-green-600 mb-2">
                  <Check className="w-5 h-5" />
                  <span className="font-medium">All 4 shots captured!</span>
                </div>
                <p className="text-xs text-muted-foreground">
                  Tap Done to generate listing images
                </p>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Note Dialog */}
      {showNoteDialog && selectedImage && (
        <div className="fixed inset-0 z-60 bg-black/80 flex items-center justify-center p-4">
          <div className="bg-card rounded-lg w-full max-w-md overflow-hidden">
            {/* Preview */}
            <div className="aspect-video relative">
              <img 
                src={selectedImage.previewUrl} 
                alt="Selected" 
                className="w-full h-full object-contain bg-black"
              />
            </div>
            
            {/* Note Form */}
            <div className="p-4 space-y-4">
              <h3 className="font-semibold">Add Note</h3>
              
              <Button
                variant={markAsStain ? 'destructive' : 'outline'}
                className="w-full"
                onClick={() => setMarkAsStain(!markAsStain)}
              >
                <AlertCircle className="w-4 h-4 mr-2" />
                {markAsStain ? 'Marked as Stain' : 'Mark as Stain'}
              </Button>
              
              <Textarea
                placeholder="Add a note about this image (e.g., small hole on sleeve, fading on collar)..."
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                rows={3}
              />
              
              <div className="flex gap-2">
                <Button 
                  variant="outline" 
                  className="flex-1"
                  onClick={() => {
                    setShowNoteDialog(false);
                    setSelectedImageId(null);
                  }}
                >
                  Cancel
                </Button>
                <Button 
                  className="flex-1"
                  onClick={handleSaveNote}
                >
                  <Check className="w-4 h-4 mr-1" />
                  Save & Continue
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
