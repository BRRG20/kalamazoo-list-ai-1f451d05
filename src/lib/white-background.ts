/** Composite every pixel over white without changing opaque garment pixels. */
export function compositePixelsOnWhite(pixels: Uint8ClampedArray): void {
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3] / 255;
    if (alpha !== 1) {
      for (let channel = 0; channel < 3; channel++) {
        pixels[i + channel] = Math.round(pixels[i + channel] * alpha + 255 * (1 - alpha));
      }
      pixels[i + 3] = 255;
    }
  }
}

/** Bake white into the saved PNG, rather than relying on the display background. */
export async function opaqueWhitePng(blob: Blob): Promise<Blob> {
  const image = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not prepare the white background');
    context.imageSmoothingEnabled = false;
    context.drawImage(image, 0, 0);
    const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
    compositePixelsOnWhite(imageData.data);
    context.putImageData(imageData, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(result => result ? resolve(result) : reject(new Error('Could not save the white background')), 'image/png');
    });
  } finally {
    image.close();
  }
}