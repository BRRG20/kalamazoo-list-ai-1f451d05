import { assertItemFound, assertPlainBackdrop, backdropStats, carefulKeep, dropShadow, MODEL_SIZE, modelInput, roughMask, sharpEdges, WORK_SIZE, type Shadow } from '@/lib/cutout';
import { runCutoutModel } from '@/lib/cutout-model';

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

function canvasOf(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Could not prepare the photo');
  context.imageSmoothingQuality = 'high';
  return { canvas, context };
}

/** A see-through black layer whose opacity is `opacity` (0 to 1 per pixel). */
function opacityLayer(opacity: Float32Array, width: number, height: number): HTMLCanvasElement {
  const { canvas, context } = canvasOf(width, height);
  const layer = context.createImageData(width, height);
  for (let i = 0; i < opacity.length; i++) layer.data[i * 4 + 3] = Math.round(opacity[i] * 255);
  context.putImageData(layer, 0, 0);
  return canvas;
}

/**
 * The seller's own photo, full size and upright, with everything around the
 * item turned pure white. The item's pixels are the original ones: nothing is
 * redrawn. A photo the full cut-out is unsafe on gets the careful mode instead
 * of being skipped; NoBackgroundError means there was no background to whiten.
 */
export async function whiteBackgroundPhoto(blob: Blob, shadow: Shadow = 'none'): Promise<Blob> {
  const image = await createImageBitmap(blob); // applies the phone's "turn me" note
  try {
    const full = canvasOf(image.width, image.height);
    full.context.fillStyle = '#ffffff'; // see-through input (an earlier cut-out) counts as white
    full.context.fillRect(0, 0, image.width, image.height);
    full.context.drawImage(image, 0, 0);

    const workScale = Math.min(1, WORK_SIZE / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * workScale));
    const height = Math.max(1, Math.round(image.height * workScale));
    const work = canvasOf(width, height);
    work.context.drawImage(full.canvas, 0, 0, width, height);
    const workPixels = work.context.getImageData(0, 0, width, height).data;

    const modelScale = MODEL_SIZE / Math.max(width, height);
    const smallWidth = Math.max(1, Math.round(width * modelScale));
    const smallHeight = Math.max(1, Math.round(height * modelScale));
    const small = canvasOf(smallWidth, smallHeight);
    small.context.drawImage(work.canvas, 0, 0, smallWidth, smallHeight);
    const output = await runCutoutModel(
      modelInput(small.context.getImageData(0, 0, smallWidth, smallHeight).data, smallWidth, smallHeight),
    );

    // Scale the model's small mask up to the working copy
    const rough = roughMask(output, smallWidth, smallHeight);
    const grey = small.context.createImageData(smallWidth, smallHeight);
    for (let i = 0; i < rough.length; i++) {
      const value = Math.round(rough[i] * 255);
      grey.data[i * 4] = grey.data[i * 4 + 1] = grey.data[i * 4 + 2] = value;
      grey.data[i * 4 + 3] = 255;
    }
    small.context.putImageData(grey, 0, 0);
    const scaled = canvasOf(width, height);
    scaled.context.drawImage(small.canvas, 0, 0, width, height);
    const scaledPixels = scaled.context.getImageData(0, 0, width, height).data;
    const mask = new Float32Array(width * height);
    for (let i = 0; i < mask.length; i++) mask[i] = scaledPixels[i * 4] / 255;

    let keep = sharpEdges(workPixels, mask, width, height);
    const stats = backdropStats(workPixels, keep, width, height);
    try {
      assertItemFound(keep);
      assertPlainBackdrop(stats);
    } catch {
      // Never skip a photo: where the full cut-out is unsafe, whiten what is clearly backdrop
      keep = carefulKeep(workPixels, keep, width, height);
    }
    console.debug('White background check:', stats);

    // Keep the original pixels where the item is, then put white (and any shadow) behind them
    full.context.globalCompositeOperation = 'destination-in';
    full.context.drawImage(opacityLayer(keep, width, height), 0, 0, image.width, image.height);
    full.context.globalCompositeOperation = 'destination-over';
    const shade = dropShadow(keep, width, height, shadow);
    if (shade) full.context.drawImage(opacityLayer(shade, width, height), 0, 0, image.width, image.height);
    full.context.fillStyle = '#ffffff';
    full.context.fillRect(0, 0, image.width, image.height);

    return await new Promise<Blob>((resolve, reject) => {
      full.canvas.toBlob(result => result ? resolve(result) : reject(new Error('Could not save the white background')), 'image/jpeg', 0.95);
    });
  } finally {
    image.close();
  }
}
