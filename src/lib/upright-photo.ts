/**
 * The photo as the seller sees it, for sending to an image tool.
 * Phone photos are often stored sideways with a "turn me" note that image tools
 * ignore; decoding in the browser applies the note, so what is sent is upright.
 */
export async function uprightPhotoDataUrl(blob: Blob, longest = 2048): Promise<string> {
  const image = await createImageBitmap(blob);
  try {
    const factor = Math.min(1, longest / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.width * factor);
    canvas.height = Math.round(image.height * factor);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not prepare the photo');
    context.fillStyle = '#ffffff'; // see-through areas would turn black in a JPEG
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.92);
  } finally {
    image.close();
  }
}
