import { useCallback, useEffect, useRef, useState } from 'react';
import ReactCrop, { centerCrop, convertToPixelCrop, makeAspectCrop, type Crop, type PixelCrop } from 'react-image-crop';
import 'react-image-crop/dist/ReactCrop.css';
import { Crop as CropIcon, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { supabase } from '@/integrations/supabase/client';
import { resolveImageUrl } from '@/lib/storage-url';
import { cn } from '@/lib/utils';

export interface CropTarget {
  id: string;
  url: string;
  label?: string;
}

interface CropDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** One photo, or several to step through (Save & next / Skip). */
  images: CropTarget[];
  batchId: string;
  /** Called after a photo's crop is saved (the images row is already updated). */
  onCropped: (imageId: string, newUrl: string, originalUrl: string) => void;
}

const ASPECTS: { label: string; value: number | undefined }[] = [
  { label: 'Free', value: undefined },
  { label: 'Square', value: 1 },
  { label: '4:5', value: 4 / 5 },
  { label: '3:4', value: 3 / 4 },
];

function defaultCrop(width: number, height: number, aspect?: number): Crop {
  if (aspect) {
    return centerCrop(makeAspectCrop({ unit: '%', width: 90 }, aspect, width, height), width, height);
  }
  return { unit: '%', x: 5, y: 5, width: 90, height: 90 };
}

/** Restore an image to its pre-crop version. */
export async function undoCrop(imageId: string, originalUrl: string): Promise<boolean> {
  const { error } = await supabase.from('images').update({ url: originalUrl, thumb_url: null }).eq('id', imageId);
  return !error;
}

export function CropDialog({ open, onOpenChange, images, batchId, onCropped }: CropDialogProps) {
  const [index, setIndex] = useState(0);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [mime, setMime] = useState('image/jpeg');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [crop, setCrop] = useState<Crop>();
  const [completed, setCompleted] = useState<PixelCrop>();
  const [aspect, setAspect] = useState<number | undefined>(undefined);
  const imgRef = useRef<HTMLImageElement>(null);

  const current = images[index];

  // Start from the first photo each time it opens
  useEffect(() => {
    if (open) setIndex(0);
  }, [open]);

  // Load the photo as a local copy so it can be drawn and saved
  useEffect(() => {
    if (!open || !current) return;
    let cancelled = false;
    let made: string | null = null;
    setLoading(true);
    setObjectUrl(null);
    setCrop(undefined);
    setCompleted(undefined);
    (async () => {
      try {
        const signed = await resolveImageUrl(current.url);
        const res = await fetch(signed);
        if (!res.ok) throw new Error(`Could not load photo (${res.status})`);
        const blob = await res.blob();
        if (cancelled) return;
        made = URL.createObjectURL(blob);
        setMime(blob.type === 'image/png' || blob.type === 'image/webp' ? blob.type : 'image/jpeg');
        setObjectUrl(made);
      } catch (err) {
        console.error('[Crop] load failed', err);
        if (!cancelled) toast.error('Could not load this photo for cropping');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      if (made) URL.revokeObjectURL(made);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, current?.id, current?.url]);

  const onImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const { width, height } = e.currentTarget;
    const c = defaultCrop(width, height, aspect);
    setCrop(c);
    setCompleted(convertToPixelCrop(c, width, height));
  };

  const changeAspect = (value: number | undefined) => {
    setAspect(value);
    const img = imgRef.current;
    if (img) {
      const c = defaultCrop(img.width, img.height, value);
      setCrop(c);
      setCompleted(convertToPixelCrop(c, img.width, img.height));
    }
  };

  const goNext = useCallback(() => {
    if (index + 1 < images.length) setIndex(i => i + 1);
    else onOpenChange(false);
  }, [index, images.length, onOpenChange]);

  const handleSave = async () => {
    const img = imgRef.current;
    if (!img || !current || !completed || completed.width < 2 || completed.height < 2) {
      toast.error('Drag on the photo to choose the area to keep');
      return;
    }
    setSaving(true);
    try {
      // Crop at full resolution
      const scaleX = img.naturalWidth / img.width;
      const scaleY = img.naturalHeight / img.height;
      const sx = Math.round(completed.x * scaleX);
      const sy = Math.round(completed.y * scaleY);
      const sw = Math.round(completed.width * scaleX);
      const sh = Math.round(completed.height * scaleY);
      const canvas = document.createElement('canvas');
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas not available');
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, mime, 0.92));
      if (!blob) throw new Error('Could not create the cropped image');

      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error('You must be logged in');
      const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
      const path = `${user.id}/${batchId || 'edits'}/crop-${crypto.randomUUID()}.${ext}`;
      const { error: upErr } = await supabase.storage
        .from('product-images')
        .upload(path, blob, { contentType: mime, upsert: false });
      if (upErr) throw upErr;
      const newUrl = supabase.storage.from('product-images').getPublicUrl(path).data.publicUrl;

      const { error: dbErr } = await supabase
        .from('images')
        .update({ url: newUrl, thumb_url: null })
        .eq('id', current.id);
      if (dbErr) throw dbErr;

      const originalUrl = current.url;
      onCropped(current.id, newUrl, originalUrl);
      toast.success('Photo cropped', {
        action: {
          label: 'Undo',
          onClick: async () => {
            if (await undoCrop(current.id, originalUrl)) {
              onCropped(current.id, originalUrl, newUrl);
              toast.success('Crop undone');
            } else {
              toast.error('Could not undo the crop');
            }
          },
        },
        duration: 6000,
      });
      goNext();
    } catch (err) {
      console.error('[Crop] save failed', err);
      toast.error(err instanceof Error ? `Crop failed: ${err.message}` : 'Crop failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={o => !saving && onOpenChange(o)}>
      <DialogContent className="max-w-3xl w-[95vw] max-h-[95vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CropIcon className="w-5 h-5" />
            Crop photo{images.length > 1 ? ` ${index + 1} of ${images.length}` : ''}
          </DialogTitle>
          <DialogDescription>
            Drag the box or its corners to choose what to keep.{current?.label ? ` ${current.label}` : ''}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap gap-2">
          {ASPECTS.map(a => (
            <Button
              key={a.label}
              type="button"
              size="sm"
              variant={aspect === a.value ? 'default' : 'outline'}
              onClick={() => changeAspect(a.value)}
              disabled={loading || saving}
            >
              {a.label}
            </Button>
          ))}
        </div>

        <div className={cn('flex items-center justify-center bg-muted rounded-md min-h-[240px]', loading && 'animate-pulse')}>
          {loading || !objectUrl ? (
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          ) : (
            <ReactCrop
              crop={crop}
              onChange={(_, percent) => setCrop(percent)}
              onComplete={c => setCompleted(c)}
              aspect={aspect}
              keepSelection
              ruleOfThirds
            >
              <img
                ref={imgRef}
                src={objectUrl}
                alt="Crop preview"
                onLoad={onImageLoad}
                className="max-h-[65vh] w-auto object-contain"
              />
            </ReactCrop>
          )}
        </div>

        <div className="flex justify-end gap-2">
          {images.length > 1 && (
            <Button type="button" variant="ghost" onClick={goNext} disabled={saving}>
              Skip
            </Button>
          )}
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" onClick={handleSave} disabled={saving || loading || !objectUrl}>
            {saving ? <Loader2 className="w-4 h-4 mr-1 animate-spin" /> : <CropIcon className="w-4 h-4 mr-1" />}
            {images.length > 1 && index + 1 < images.length ? 'Save & next' : 'Save crop'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
