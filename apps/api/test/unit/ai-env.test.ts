import { describe, expect, it } from 'vitest'
import { aiAllowedHosts } from '../../src/env.js'

describe('AI_ALLOWED_HOSTS', () => {
  it('is empty when unset', () => {
    expect(aiAllowedHosts(undefined)).toEqual([])
    expect(aiAllowedHosts('  ')).toEqual([])
  })

  it('reads hosts with and without ports, separated by commas or spaces', () => {
    expect(aiAllowedHosts('localhost:11434, Ollama.Internal  [::1]:8000,10.0.0.5')).toEqual([
      { host: 'localhost', port: '11434' },
      { host: 'ollama.internal', port: null },
      { host: '::1', port: '8000' },
      { host: '10.0.0.5', port: null },
    ])
  })

  it.each(['http://localhost:11434', 'localhost:', 'host/path', '*.internal'])('refuses %s', (value) => {
    expect(() => aiAllowedHosts(value)).toThrow(/AI_ALLOWED_HOSTS/)
  })
})
