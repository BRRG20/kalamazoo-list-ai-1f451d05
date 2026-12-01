import { forwardRef, useState } from 'react';
import type { ImgHTMLAttributes, SyntheticEvent } from 'react';
import { useStorageUrl, invalidateSignedUrl, storagePathFromUrl } from '@/lib/storage-url';

/**
 * Drop-in replacement for <img> that loads photos from the private
 * product-images bucket through a signed URL. Any other src is passed
 * through unchanged. If a signed link fails to load (e.g. it expired),
 * it gets a fresh link once before reporting the error.
 */
export const StorageImg = forwardRef<HTMLImageElement, ImgHTMLAttributes<HTMLImageElement>>(
  function StorageImg({ src, onError, ...rest }, ref) {
    const [retryKey, setRetryKey] = useState(0);
    const [retrySrc, setRetrySrc] = useState(src);
    // New photo in the same slot: allow one retry again
    if (retrySrc !== src) {
      setRetrySrc(src);
      setRetryKey(0);
    }
    const resolved = useStorageUrl(src, retryKey);

    const handleError = (e: SyntheticEvent<HTMLImageElement, Event>) => {
      if (retryKey === 0 && storagePathFromUrl(src)) {
        invalidateSignedUrl(src);
        setRetryKey(1);
        return;
      }
      onError?.(e);
    };

    // Render nothing in src until signed, so the browser never requests the broken public URL
    return <img ref={ref} src={resolved} onError={handleError} {...rest} />;
  }
);
