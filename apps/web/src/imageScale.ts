// Pictures attached to the AI editor are scaled down in the browser before they are sent: the server
// takes at most 1 MB each, and models see little more than this many pixels on the long side anyway.
export const MAX_SIDE = 1568
export const MAX_BYTES = 1_000_000
const KEEP = new Set(['image/png', 'image/jpeg', 'image/webp'])

const toDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })

// The size to draw at, keeping the shape, so the long side is at most `max`
export function fitWithin(width: number, height: number, max = MAX_SIDE): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

// A data: URL of the picture, small enough to send; throws when it isn't a picture the browser can read
export async function scaleImage(file: Blob): Promise<string> {
  const bitmap = await createImageBitmap(file)
  try {
    if (KEEP.has(file.type) && file.size <= MAX_BYTES && Math.max(bitmap.width, bitmap.height) <= MAX_SIDE) return await toDataUrl(file)
    const size = fitWithin(bitmap.width, bitmap.height)
    const canvas = document.createElement('canvas')
    canvas.width = size.width
    canvas.height = size.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('This browser can’t resize images.')
    // JPEG has no transparency: paint it white rather than black
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, size.width, size.height)
    ctx.drawImage(bitmap, 0, 0, size.width, size.height)
    for (const quality of [0.86, 0.7, 0.5]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality))
      if (blob && blob.size <= MAX_BYTES) return await toDataUrl(blob)
    }
    throw new Error('This image is too large, even scaled down.')
  } finally {
    bitmap.close()
  }
}
