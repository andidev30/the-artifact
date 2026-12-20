import { describe, expect, it } from 'vitest'
import { fitWithin } from './imageScale'

describe('fitWithin', () => {
  it('keeps small pictures as they are', () => {
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 })
  })

  it('scales the long side down, keeping the shape', () => {
    expect(fitWithin(4000, 3000)).toEqual({ width: 1568, height: 1176 })
    expect(fitWithin(1000, 5000)).toEqual({ width: 314, height: 1568 })
  })
})
