import { tool } from 'ai'
import { z } from 'zod'
import { checkTitle, MAX_HTML_BYTES } from '../artifacts.js'

// The tools the model changes a draft with. The model's input is untrusted like any page content:
// the draft is only ever served sandboxed, and every change is checked for size here.

// What read_page hands the model at most, so one huge page can't fill its context
export const READ_LIMIT = 200_000

export type DraftAccess = {
  html: () => string
  // Saves a new draft; throws DraftError with a message for the model when it can't
  write: (html: string) => Promise<void>
  rename: (title: string) => Promise<void>
}

export class DraftError extends Error {}

export function checkDraft(html: string) {
  if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES)
    throw new DraftError(`The page would be larger than ${MAX_HTML_BYTES / 1024 / 1024} MB. Make it smaller.`)
}

// Replaces the one place old appears in html. Exact text, so the model has to have read the page.
export function applyEdit(html: string, old: string, replacement: string): string {
  if (!old) throw new DraftError('old_text is empty. Copy the exact text to replace from read_page.')
  const first = html.indexOf(old)
  if (first === -1) throw new DraftError('old_text is not in the page. Call read_page and copy the text exactly, including spaces and line breaks.')
  if (html.indexOf(old, first + 1) !== -1) throw new DraftError('old_text appears more than once. Include more of the text around it so it is unique.')
  return html.slice(0, first) + replacement + html.slice(first + old.length)
}

export function draftTools(draft: DraftAccess) {
  return {
    read_page: tool({
      description: 'Read the HTML of the page as it is now. Call it before editing, and again after other changes if you need exact text.',
      inputSchema: z.object({}),
      execute: async () => {
        const html = draft.html()
        if (!html) return 'The page is empty. Create it with write_page.'
        return html.length > READ_LIMIT ? `${html.slice(0, READ_LIMIT)}\n[The page continues; ${html.length - READ_LIMIT} more characters not shown]` : html
      },
    }),
    edit_page: tool({
      description:
        'Replace one exact piece of the page with new text. old_text must appear exactly once in the page. Prefer this to write_page for changes to part of a page.',
      inputSchema: z.object({
        old_text: z.string().describe('The exact text to replace, copied from read_page, long enough to be unique'),
        new_text: z.string().describe('The text to put in its place'),
      }),
      execute: async ({ old_text, new_text }) => {
        const html = applyEdit(draft.html(), old_text, new_text)
        checkDraft(html)
        await draft.write(html)
        return 'Done.'
      },
    }),
    write_page: tool({
      description: 'Write the whole page: a complete, self-contained HTML document. Use it for a new page or a complete redesign.',
      inputSchema: z.object({ html: z.string().describe('The complete HTML document, starting with <!DOCTYPE html>') }),
      execute: async ({ html }) => {
        if (!html.trim()) throw new DraftError('The page is empty. Send the whole HTML document.')
        checkDraft(html)
        await draft.write(html)
        return 'Done.'
      },
    }),
    set_title: tool({
      description: 'Set the name of the page, as shown in the gallery. Short and plain.',
      inputSchema: z.object({ title: z.string() }),
      execute: async ({ title }) => {
        const checked = checkTitle(title)
        if ('error' in checked) throw new DraftError(checked.error)
        await draft.rename(checked.title)
        return 'Done.'
      },
    }),
  }
}

export type DraftTools = ReturnType<typeof draftTools>
