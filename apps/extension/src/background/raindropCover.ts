export async function encodeRaindropCover(screenshot: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(screenshot);
  try {
    const width = Math.min(500, bitmap.width);
    const height = Math.max(1, Math.round(bitmap.height * width / bitmap.width));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Cover canvas unavailable');
    context.drawImage(bitmap, 0, 0, width, height);
    return await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
  } finally {
    bitmap.close();
  }
}
