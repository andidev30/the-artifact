import { createHash } from 'node:crypto'

// Images a person attaches to a message for a model that reads them (the workspace's "vision"
// setting): screenshots, sketches, a design to copy. Kept in storage as blobs like page files.

// Three of 1 MB stay under Vercel's 4.5 MB request body once base64 in JSON; the web app scales
// pictures down before sending, so a photo straight off a phone still fits
export const MAX_IMAGES = 3
export const MAX_IMAGE_BYTES = 1_000_000

export type ImageType = 'image/png' | 'image/jpeg' | 'image/webp'
export type Image = { bytes: Buffer; mediaType: ImageType; sha256: string }

// The type from the file's first bytes, never from what the browser claims, so nothing but these
// three raster formats is stored or served back (no SVG, which can carry script)
export function imageType(bytes: Buffer): ImageType | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

export class ImageError extends Error {}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

// images: base64 strings, each optionally a data: URL
export function parseImages(input: unknown): Image[] {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw new ImageError('Images must be a list.')
  if (input.length > MAX_IMAGES) throw new ImageError(`Attach at most ${MAX_IMAGES} images to one message.`)
  return input.map((item) => {
    if (typeof item !== 'string') throw new ImageError('An image couldn’t be read.')
    const data = item.replace(/^data:[^,]*;base64,/, '')
    // Base64 of more than the limit is rejected before it is decoded
    if (data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || !BASE64.test(data)) throw new ImageError('Each image must be under 1 MB.')
    const bytes = Buffer.from(data, 'base64')
    if (bytes.length > MAX_IMAGE_BYTES) throw new ImageError('Each image must be under 1 MB.')
    const mediaType = imageType(bytes)
    if (!mediaType) throw new ImageError('Attach PNG, JPEG or WebP images.')
    return { bytes, mediaType, sha256: createHash('sha256').update(bytes).digest('hex') }
  })
}
