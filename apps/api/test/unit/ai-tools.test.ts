import { describe, expect, it } from 'vitest'
import { compact } from '../../src/ai/sessions.js'
import { applyEdit, checkDraft, DraftError } from '../../src/ai/tools.js'

describe('applyEdit', () => {
  it('replaces the one place the text appears', () => {
    expect(applyEdit('<h1>A</h1><p>B</p>', '<p>B</p>', '<p>C</p>')).toBe('<h1>A</h1><p>C</p>')
  })

  it.each([
    ['', 'is empty'],
    ['<h2>', 'is not in the page'],
    ['<p>', 'appears more than once'],
  ])('refuses %j with a message for the model', (old, message) => {
    expect(() => applyEdit('<p>x</p><p>y</p>', old, 'z')).toThrow(message)
  })

  it('treats the text literally, not as a pattern', () => {
    expect(applyEdit('a$&b', '$&', '[$&]')).toBe('a[$&]b')
  })
})

describe('checkDraft', () => {
  it('refuses pages over the size limit', () => {
    expect(() => checkDraft('x'.repeat(3 * 1024 * 1024))).toThrow(DraftError)
    expect(() => checkDraft('<p>ok</p>')).not.toThrow()
  })
})

describe('compact', () => {
  it('shortens whole pages the model wrote, and pages it read', () => {
    const html = `<p>${'x'.repeat(3000)}</p>`
    const call = compact({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: '1', toolName: 'write_page', input: { html } }] })
    expect(JSON.stringify(call)).not.toContain('x'.repeat(3000))
    expect(JSON.stringify(call)).toContain('3007 characters of HTML')
    const read = compact({ role: 'tool', content: [{ type: 'tool-result', toolCallId: '2', toolName: 'read_page', output: { type: 'text', value: html } }] })
    expect(JSON.stringify(read)).not.toContain('xxxx')
  })

  it('keeps short edits and everything else as they are', () => {
    const edit = {
      role: 'assistant' as const,
      content: [{ type: 'tool-call' as const, toolCallId: '1', toolName: 'edit_page', input: { old_text: 'a', new_text: 'b' } }],
    }
    expect(compact(edit)).toEqual(edit)
    expect(compact({ role: 'user', content: 'hi' })).toEqual({ role: 'user', content: 'hi' })
  })
})
