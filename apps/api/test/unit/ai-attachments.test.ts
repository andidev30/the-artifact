import { describe, expect, it } from 'vitest'
import { ImageError, imageType, parseImages } from '../../src/ai/attachments.js'

const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])
const gif = Buffer.from('GIF89a')

describe('imageType', () => {
  it('reads the type from the bytes', () => {
    expect(imageType(webp)).toBe('image/webp')
    expect(imageType(jpeg)).toBe('image/jpeg')
    expect(imageType(gif)).toBeNull()
    expect(imageType(Buffer.from('<svg/>'))).toBeNull()
  })
})

describe('parseImages', () => {
  it('takes base64 and data: URLs, whatever type the URL claims', () => {
    const [a, b] = parseImages([jpeg.toString('base64'), `data:image/png;base64,${webp.toString('base64')}`])
    expect(a.mediaType).toBe('image/jpeg')
    expect(b.mediaType).toBe('image/webp')
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('takes none', () => {
    expect(parseImages(undefined)).toEqual([])
  })

  it('refuses what isn’t a list of strings', () => {
    expect(() => parseImages('x')).toThrow(ImageError)
    expect(() => parseImages([1])).toThrow(ImageError)
  })
})
