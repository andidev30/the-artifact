import { type FakeRequest, startFakeLlm } from '../apps/api/test/integration/fake-llm.ts'

// The model server the e2e APIs use (playwright.config.ts). Each turn writes a page that shows the
// person's last message as its heading, names it, and answers. Never leaves the machine.
type Message = { role: string; content: unknown }

function reply(req: FakeRequest) {
  const messages = (req.body.messages ?? []) as Message[]
  const lastUser = messages.map((m) => m.role).lastIndexOf('user')
  const content = messages[lastUser]?.content
  // A message with images comes as parts: its text, then an image_url for each
  const parts = Array.isArray(content) ? (content as { type: string; text?: string }[]) : null
  // A comment thread passed on comes as a text part before the person's own words
  const texts = parts ? parts.filter((p) => p.type === 'text').map((p) => p.text ?? '') : [String(content ?? '')]
  const asked = texts.at(-1) ?? ''
  const quoted = texts.length > 1
  const images = parts ? parts.filter((p) => p.type === 'image_url').length : 0
  const done = messages.slice(lastUser).filter((m) => m.role === 'tool').length
  if (!req.body.tools) return { text: 'Done.' }
  if (done === 0) return { toolCall: { name: 'write_page', args: { html: `<!DOCTYPE html><html><body><h1>${asked.replace(/[<&]/g, '')}</h1></body></html>` } } }
  if (done === 1) return { toolCall: { name: 'set_title', args: { title: asked.slice(0, 60) } } }
  if (quoted) return { text: 'I wrote the page. I read the comment.' }
  return { text: images ? `I wrote the page. I saw ${images} image${images === 1 ? '' : 's'}.` : 'I wrote the page.' }
}

const fake = await startFakeLlm(Number(process.argv[2] ?? 3009))
fake.reply = (req) => {
  // Keeps memory flat over a long run
  fake.requests.length = 0
  return reply(req)
}
console.log(`fake model server on ${fake.url}`)
