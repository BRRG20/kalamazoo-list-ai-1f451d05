import { forwardRef } from 'react';
import type { ImgHTMLAttributes } from 'react';
import { useStorageUrl } from '@/lib/storage-url';

/**
 * Drop-in replacement for <img> that loads photos from the private
 * product-images bucket through a signed URL. Any other src is passed
 * through unchanged.
 */
export const StorageImg = forwardRef<HTMLImageElement, ImgHTMLAttributes<HTMLImageElement>>(
  function StorageImg({ src, ...rest }, ref) {
    const resolved = useStorageUrl(src);
    // Render nothing in src until signed, so the browser never requests the broken public URL
    return <img ref={ref} src={resolved} {...rest} />;
  }
);
