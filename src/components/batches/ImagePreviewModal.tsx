import { useState, useEffect, useCallback } from 'react';
import { StorageImg } from '@/components/StorageImg';
import { X, ChevronLeft, ChevronRight, ZoomIn, Pencil, Download, FolderDown, Loader2, Crop, Sun, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from '@/components/ui/dialog';
import { VisuallyHidden } from '@/components/ui/visually-hidden';
import { ImageEditCanvas } from '@/components/image-edit/ImageEditCanvas';
import { downloadImage, downloadAllAsZip } from '@/lib/image-download';
import { toast } from 'sonner';
import { CropDialog, type CropTarget } from '@/components/image-edit/CropDialog';
import { resolveImageUrl } from '@/lib/storage-url';
import { polishImageRow, restoreImageRow, polishPreview, getSavedPolishLevel, savePolishLevel } from '@/lib/polish-image';
import { Slider } from '@/components/ui/slider';
import { duplicateImage } from '@/lib/duplicate-image';

interface ImagePreviewModalProps {
  images: string[];
  initialIndex: number;
  open: boolean;
  onClose: () => void;
  onImageUpdated?: (index: number, newUrl: string) => void;
  productName?: string;
  /** Image row ids in the same order as images; enables Crop */
  imageIds?: string[];
  /** Called after a photo is duplicated */
  onImageAdded?: () => void;
  batchId?: string;
}

export function ImagePreviewModal({
  images,
  initialIndex,
  open,
  onClose,
  onImageUpdated,
  productName,
  imageIds,
  batchId,
  onImageAdded,
}: ImagePreviewModalProps) {
  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const [cropTarget, setCropTarget] = useState<CropTarget[]>([]);
  const [isPolishing, setIsPolishing] = useState(false);
  const [isDuplicating, setIsDuplicating] = useState(false);

  const handleDuplicate = async () => {
    const id = imageIds?.[currentIndex];
    if (!id) return;
    setIsDuplicating(true);
    try {
      await duplicateImage(id);
      toast.success('Photo duplicated (added after this one)');
      onImageAdded?.();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not duplicate the photo');
    } finally {
      setIsDuplicating(false);
    }
  };
  // Live polish preview
  const [polishMode, setPolishMode] = useState(false);
  const [polishLevel, setPolishLevel] = useState(getSavedPolishLevel);
  const [polishPreviewUrl, setPolishPreviewUrl] = useState<string | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);

  // Leave polish mode when the photo or the modal changes
  useEffect(() => {
    setPolishMode(false);
    setPolishPreviewUrl(null);
    setShowOriginal(false);
  }, [currentIndex, open]);

  // Re-render the preview as the slider moves (debounced)
  const polishSourceUrl = images[currentIndex];
  useEffect(() => {
    if (!polishMode) return;
    const url = polishSourceUrl;
    if (!url) return;
    let cancelled = false;
    setPreviewBusy(true);
    const t = setTimeout(async () => {
      try {
        const dataUrl = await polishPreview(url, polishLevel);
        if (!cancelled) setPolishPreviewUrl(dataUrl);
      } catch (err) {
        console.error('[polish preview]', err);
        if (!cancelled) toast.error('Could not preview this photo');
      } finally {
        if (!cancelled) setPreviewBusy(false);
      }
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [polishMode, polishLevel, polishSourceUrl]);

  const handlePolish = async () => {
    const id = imageIds?.[currentIndex];
    if (!id || !onImageUpdated) return;
    const index = currentIndex;
    const originalUrl = images[index];
    setIsPolishing(true);
    savePolishLevel(polishLevel);
    try {
      const newUrl = await polishImageRow(id, originalUrl, batchId || '', polishLevel);
      setPolishMode(false);
      setPolishPreviewUrl(null);
      onImageUpdated(index, newUrl);
      toast.success('Photo polished', {
        action: {
          label: 'Undo',
          onClick: async () => {
            if (await restoreImageRow(id, originalUrl)) {
              onImageUpdated(index, originalUrl);
              toast.success('Polish undone');
            }
          },
        },
        duration: 8000,
      });
    } catch (err) {
      console.error('[polish]', err);
      toast.error(err instanceof Error ? `Polish failed: ${err.message}` : 'Polish failed');
    } finally {
      setIsPolishing(false);
    }
  };
  const [isEditing, setIsEditing] = useState(false);
  const [isDownloadingAll, setIsDownloadingAll] = useState(false);

  useEffect(() => {
    setCurrentIndex(initialIndex);
  }, [initialIndex, open]);

  // Reset editing mode when modal closes
  useEffect(() => {
    if (!open) {
      setIsEditing(false);
    }
  }, [open]);

  const goToPrevious = useCallback(() => {
    setCurrentIndex((prev) => (prev > 0 ? prev - 1 : images.length - 1));
  }, [images.length]);

  const goToNext = useCallback(() => {
    setCurrentIndex((prev) => (prev < images.length - 1 ? prev + 1 : 0));
  }, [images.length]);

  // Keyboard navigation - disabled when editing
  useEffect(() => {
    if (!open || isEditing) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        goToPrevious();
      } else if (e.key === 'ArrowRight') {
        goToNext();
      } else if (e.key === 'Escape') {
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, isEditing, goToPrevious, goToNext, onClose]);

  const handleEditSave = (newUrl: string) => {
    if (onImageUpdated) {
      onImageUpdated(currentIndex, newUrl);
    }
    setIsEditing(false);
  };

  const handleDownload = async () => {
    try {
      await downloadImage(currentImage, `image-${currentIndex + 1}`);
      toast.success('Image downloaded');
    } catch {
      toast.error('Failed to download image');
    }
  };

  const handleDownloadAll = async () => {
    if (images.length === 0) return;
    
    setIsDownloadingAll(true);
    try {
      const zipName = productName 
        ? productName.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase()
        : 'product-images';
      await downloadAllAsZip(images, zipName);
      toast.success(`Downloaded ${images.length} images as zip`);
    } catch (error) {
      toast.error('Failed to download images');
    } finally {
      setIsDownloadingAll(false);
    }
  };

  if (!images.length) return null;

  const currentImage = images[currentIndex];

  return (
    <>
    <Dialog
      open={open}
      onOpenChange={o => {
        if (o) return;
        // While editing, closing just leaves the editor (never get stuck)
        if (isEditing) setIsEditing(false);
        else onClose();
      }}
    >
      <DialogContent className={`p-0 bg-background/95 backdrop-blur-sm border-border ${isEditing ? 'max-w-[95vw] w-[95vw] h-[90vh] max-h-[90vh]' : 'max-w-[95vw] max-h-[95vh] w-auto h-auto'}`}>
        <VisuallyHidden>
          <DialogTitle>{isEditing ? 'Edit Image' : 'Image Preview'}</DialogTitle>
        </VisuallyHidden>
        
        {isEditing ? (
          <ImageEditCanvas
            imageUrl={currentImage}
            onSave={handleEditSave}
            onCancel={() => setIsEditing(false)}
          />
        ) : (
          <>
            {/* Header */}
            <div className="absolute top-0 left-0 right-0 flex items-center justify-between p-3 bg-gradient-to-b from-background/80 to-transparent z-10">
              <span className="text-sm font-medium text-foreground bg-background/60 px-2 py-1 rounded">
                {currentIndex + 1} of {images.length}
              </span>
              <div className="flex items-center gap-2">
                {onImageUpdated && imageIds?.[currentIndex] && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setCropTarget([{ id: imageIds[currentIndex], url: currentImage }])}
                    className="h-8 bg-background/60 hover:bg-background/80"
                    title="Crop"
                  >
                    <Crop className="h-4 w-4 mr-1" />
                    Crop
                  </Button>
                )}
                {onImageAdded && imageIds?.[currentIndex] && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={handleDuplicate}
                    disabled={isDuplicating}
                    className="h-8 bg-background/60 hover:bg-background/80"
                    title="Duplicate this photo"
                  >
                    {isDuplicating ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Copy className="h-4 w-4 mr-1" />}
                    Duplicate
                  </Button>
                )}
                {onImageUpdated && imageIds?.[currentIndex] && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => { setPolishLevel(getSavedPolishLevel()); setPolishMode(m => !m); }}
                    disabled={isPolishing}
                    className={`h-8 hover:bg-background/80 ${polishMode ? 'bg-amber-100 text-amber-800' : 'bg-background/60'}`}
                    title="Polish: brighten the photo and background (no AI)"
                  >
                    {isPolishing ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Sun className="h-4 w-4 mr-1" />}
                    Polish
                  </Button>
                )}
                {onImageUpdated && (
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setIsEditing(true)}
                    className="h-8 w-8 bg-background/60 hover:bg-background/80"
                    title="Edit / Erase"
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={handleDownload}
                  className="h-8 w-8 bg-background/60 hover:bg-background/80"
                  title="Download this image"
                >
                  <Download className="h-4 w-4" />
                </Button>
                {images.length > 1 && (
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={handleDownloadAll}
                    disabled={isDownloadingAll}
                    className="h-8 w-8 bg-background/60 hover:bg-background/80"
                    title="Download all as zip"
                  >
                    {isDownloadingAll ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <FolderDown className="h-4 w-4" />
                    )}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={async () => {
                    // Private bucket: open a signed link (open the tab first so pop-up blockers allow it)
                    const tab = window.open('', '_blank');
                    const url = await resolveImageUrl(currentImage);
                    if (tab) tab.location.href = url;
                    else window.open(url, '_blank');
                  }}
                  className="h-8 w-8 bg-background/60 hover:bg-background/80"
                  title="Open full size"
                >
                  <ZoomIn className="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={onClose}
                  className="h-8 w-8 bg-background/60 hover:bg-background/80"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </div>

            {/* Main image */}
            <div className="flex items-center justify-center min-h-[50vh] max-h-[80vh] p-12">
              {polishMode && polishPreviewUrl && !showOriginal ? (
                <img
                  src={polishPreviewUrl}
                  alt={`Image ${currentIndex + 1} polished preview`}
                  className="max-w-full max-h-[75vh] object-contain rounded-lg shadow-lg"
                />
              ) : (
                <StorageImg
                  src={currentImage}
                  alt={`Image ${currentIndex + 1}`}
                  className="max-w-full max-h-[75vh] object-contain rounded-lg shadow-lg"
                />
              )}
            </div>

            {/* Polish controls: live preview */}
            {polishMode && (
              <div className="absolute left-1/2 -translate-x-1/2 bottom-20 z-20 w-[min(92vw,520px)] rounded-lg border bg-background/95 p-3 shadow-lg space-y-2">
                <div className="flex items-center gap-3">
                  <Sun className="h-4 w-4 text-amber-600 shrink-0" />
                  <span className="text-sm font-medium shrink-0">Brightness</span>
                  <Slider
                    value={[polishLevel]}
                    onValueChange={([v]) => setPolishLevel(v)}
                    min={0}
                    max={100}
                    step={5}
                    className="flex-1"
                  />
                  <span className="w-8 text-right text-sm tabular-nums">{polishLevel}</span>
                  {previewBusy && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onPointerDown={() => setShowOriginal(true)}
                    onPointerUp={() => setShowOriginal(false)}
                    onPointerLeave={() => setShowOriginal(false)}
                    title="Hold to see the original"
                  >
                    Hold for original
                  </Button>
                  <div className="flex gap-2">
                    <Button variant="ghost" size="sm" onClick={() => setPolishMode(false)} disabled={isPolishing}>
                      Cancel
                    </Button>
                    <Button size="sm" onClick={handlePolish} disabled={isPolishing || !polishPreviewUrl}>
                      {isPolishing ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Sun className="h-4 w-4 mr-1" />}
                      Apply
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* Navigation buttons */}
            {images.length > 1 && (
              <>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={goToPrevious}
                  className="absolute left-3 top-1/2 -translate-y-1/2 h-12 w-12 bg-background/60 hover:bg-background/80 rounded-full"
                >
                  <ChevronLeft className="h-6 w-6" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={goToNext}
                  className="absolute right-3 top-1/2 -translate-y-1/2 h-12 w-12 bg-background/60 hover:bg-background/80 rounded-full"
                >
                  <ChevronRight className="h-6 w-6" />
                </Button>
              </>
            )}

            {/* Thumbnail strip */}
            {images.length > 1 && (
              <div className="absolute bottom-0 left-0 right-0 p-3 bg-gradient-to-t from-background/80 to-transparent">
                <div className="flex justify-center gap-2 overflow-x-auto py-2 max-w-full">
                  {images.map((url, index) => (
                    <button
                      key={index}
                      onClick={() => setCurrentIndex(index)}
                      className={`flex-shrink-0 w-12 h-12 rounded overflow-hidden border-2 transition-all ${
                        index === currentIndex
                          ? 'border-primary ring-2 ring-primary/30 scale-110'
                          : 'border-border hover:border-primary/50 opacity-70 hover:opacity-100'
                      }`}
                    >
                      <StorageImg
                        src={url}
                        alt={`Thumbnail ${index + 1}`}
                        className="w-full h-full object-cover"
                      />
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
    <CropDialog
      open={cropTarget.length > 0}
      onOpenChange={o => { if (!o) setCropTarget([]); }}
      images={cropTarget}
      batchId={batchId || ''}
      onCropped={(imageId, newUrl) => {
        const idx = imageIds?.indexOf(imageId) ?? -1;
        if (idx >= 0) onImageUpdated?.(idx, newUrl);
      }}
    />
    </>
  );
}
