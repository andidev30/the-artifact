import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { publish } from '../../src/artifacts.js'
import { claimTurn, HISTORY_IMAGES } from '../../src/ai/sessions.js'
import { db, schema } from '../../src/db/index.js'
import { env } from '../../src/env.js'
import { sweepStorage } from '../../src/gc.js'
import { getBlob } from '../../src/storage.js'
import { type FakeLlm, type FakeReply, type FakeRequest, startFakeLlm } from './fake-llm.js'
import { addMember, call, createOrg, createPage, createUser, type TestUser } from './helpers.js'

let llm: FakeLlm
const original = { ...env.ai }

beforeAll(async () => {
  llm = await startFakeLlm()
})

afterAll(async () => {
  await llm.close()
})

beforeEach(() => {
  llm.requests = []
  env.ai.allowedHosts = [{ host: '127.0.0.1', port: null }]
})

afterEach(() => {
  env.ai.enabled = original.enabled
  env.ai.allowedHosts = original.allowedHosts
})

const PAGE = '<!DOCTYPE html><html><body><h1>Sales</h1><p>Numbers</p></body></html>'

// The model answers each turn with these tool calls in order, then with text
function script(steps: FakeReply[], answer = 'I made the page.') {
  llm.reply = (req: FakeRequest) => {
    const messages = (req.body.messages ?? []) as { role: string }[]
    const lastUser = messages.map((m) => m.role).lastIndexOf('user')
    const done = messages.slice(lastUser).filter((m) => m.role === 'tool').length
    return steps[done] ?? { text: answer }
  }
}

async function setUp(user: TestUser, path = '/api/me/ai') {
  const res = await call(path, { method: 'PUT', cookie: user.cookie, json: { baseUrl: llm.url, model: 'test-model', instructions: 'Use blue.' } })
  expect(res.status).toBe(200)
}

type Event = { event: string; data: Record<string, unknown> }

async function send(user: TestUser, id: string, text: string, images?: string[]): Promise<{ status: number; events: Event[]; error?: string }> {
  const res = await call(`/api/ai/sessions/${id}/messages`, { cookie: user.cookie, json: { text, ...(images ? { images } : {}) } })
  if (res.headers.get('content-type')?.startsWith('text/event-stream') !== true)
    return { status: res.status, events: [], error: ((await res.json().catch(() => ({}))) as { error?: string }).error }
  const events = (await res.text())
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? ''
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? '{}'
      return { event, data: JSON.parse(data) }
    })
  return { status: res.status, events }
}

const session = async (user: TestUser, id: string) => (await call(`/api/ai/sessions/${id}`, { cookie: user.cookie })).json()

async function newSession(user: TestUser, body: Record<string, unknown>) {
  const res = await call('/api/ai/sessions', { cookie: user.cookie, json: body })
  return { status: res.status, id: ((await res.json()) as { id?: string }).id ?? '' }
}

describe('availability', () => {
  it('follows the workspace’s settings', async () => {
    const me = await createUser()
    const ask = async () => (await (await call('/api/ai/availability?workspace=personal', { cookie: me.cookie })).json()).available
    expect(await ask()).toBe(false)
    expect((await newSession(me, { workspace: 'personal' })).status).toBe(404)
    await setUp(me)
    expect(await ask()).toBe(true)
    await call('/api/me/ai', { method: 'PUT', cookie: me.cookie, json: { enabled: false } })
    expect(await ask()).toBe(false)
  })
})

describe('a new page', () => {
  it('is written by the model into a draft, previewed, and published as version 1', async () => {
    const me = await createUser()
    await setUp(me)
    const { status, id } = await newSession(me, { workspace: 'personal' })
    expect(status).toBe(201)

    script([{ toolCall: { name: 'write_page', args: { html: PAGE } } }, { toolCall: { name: 'set_title', args: { title: 'Sales report' } } }])
    const turn = await send(me, id, 'Make a sales report')
    expect(turn.status).toBe(200)
    const kinds = turn.events.map((e) => e.event)
    expect(kinds).toContain('draft')
    expect(turn.events).toContainEqual({ event: 'title', data: { title: 'Sales report' } })
    expect(
      turn.events
        .filter((e) => e.event === 'text')
        .map((e) => e.data.delta)
        .join(''),
    ).toBe('I made the page.')
    expect(kinds.at(-1)).toBe('done')

    // The model got the workspace's instructions and the tools
    const first = llm.requests.find((r) => r.body.stream)!
    expect(JSON.stringify(first.body.messages)).toContain('Use blue.')
    expect((first.body.tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual(['read_page', 'edit_page', 'write_page', 'set_title'])

    const { session: s, messages } = await session(me, id)
    expect(s.page).toBeNull()
    expect(s.draft).toMatchObject({ title: 'Sales report', empty: false, changed: true })
    expect(messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant'])
    expect(messages[1].tools.map((t: { name: string }) => t.name)).toEqual(['write_page', 'set_title'])

    // The preview: the draft, sandboxed, under a token, no cookie needed
    const preview = await call(s.previewUrl)
    expect(preview.status).toBe(200)
    expect(await preview.text()).toBe(PAGE)
    expect(preview.headers.get('content-security-policy')).toContain('sandbox')
    expect(preview.headers.get('cache-control')).toBe('no-store')

    const published = await call(`/api/ai/sessions/${id}/publish`, { cookie: me.cookie, json: {} })
    expect(published.status).toBe(200)
    const { page } = await published.json()
    expect(page).toMatchObject({ title: 'Sales report', version: 1 })
    const [artifact] = await db.select().from(schema.artifacts).where(eq(schema.artifacts.slug, page.slug))
    expect(artifact).toMatchObject({ ownerId: me.id, organizationId: null, publishedWith: 'The Artifact AI' })
    // The conversation now belongs to the page
    expect((await newSession(me, { page: page.slug })).id).toBe(id)
  })

  it('keeps whole pages out of the stored history', async () => {
    const me = await createUser()
    await setUp(me)
    const { id } = await newSession(me, { workspace: 'personal' })
    const big = `<!DOCTYPE html><p>${'x'.repeat(5000)}</p>`
    script([{ toolCall: { name: 'write_page', args: { html: big } } }])
    await send(me, id, 'Make it')
    const rows = await db.select().from(schema.aiMessages).where(eq(schema.aiMessages.sessionId, id))
    expect(JSON.stringify(rows.map((r) => r.content))).not.toContain('x'.repeat(5000))

    // The next turn sends the history, shortened, back to the model
    llm.requests = []
    script([], 'Sure.')
    await send(me, id, 'Thanks')
    const sent = JSON.stringify(llm.requests.at(-1)!.body.messages)
    expect(sent).toContain('Make it')
    expect(sent).toContain('characters of HTML, now in the draft')
  })
})

describe('an existing page', () => {
  it('is edited in a draft and published as a new version only on Publish', async () => {
    const me = await createUser()
    await setUp(me)
    const page = await createPage(me, { html: PAGE, title: 'Sales' })
    const { id } = await newSession(me, { page: page.slug })

    script([
      { toolCall: { name: 'read_page', args: {} } },
      { toolCall: { name: 'edit_page', args: { old_text: '<h1>Sales</h1>', new_text: '<h1>Revenue</h1>' } } },
    ])
    const turn = await send(me, id, 'Rename the heading to Revenue')
    expect(turn.events.filter((e) => e.event === 'tool').map((e) => [e.data.name, e.data.status])).toEqual([
      ['read_page', 'started'],
      ['read_page', 'done'],
      ['edit_page', 'started'],
      ['edit_page', 'done'],
    ])
    // read_page handed the model the page as it is
    expect(JSON.stringify(llm.requests.at(-1)!.body.messages)).toContain('<p>Numbers</p>')

    const [unchanged] = await db.select().from(schema.artifacts).where(eq(schema.artifacts.id, page.id))
    expect(unchanged.currentVersion).toBe(1)
    const { session: s } = await session(me, id)
    expect(await (await call(s.previewUrl)).text()).toContain('<h1>Revenue</h1>')

    const res = await call(`/api/ai/sessions/${id}/publish`, { cookie: me.cookie, json: {} })
    expect((await res.json()).page).toMatchObject({ slug: page.slug, version: 2, title: 'Sales' })
    const html = await (await call(`/api/artifacts/${page.slug}/v/2/`, { cookie: me.cookie })).text()
    expect(html).toContain('<h1>Revenue</h1>')
  })

  it('tells the model when an edit doesn’t match, and leaves the draft as it was', async () => {
    const me = await createUser()
    await setUp(me)
    const page = await createPage(me, { html: PAGE })
    const { id } = await newSession(me, { page: page.slug })
    script([{ toolCall: { name: 'edit_page', args: { old_text: '<h2>Nope</h2>', new_text: 'x' } } }], 'I could not find it.')
    const turn = await send(me, id, 'Change it')
    expect(turn.events).toContainEqual({ event: 'tool', data: { type: 'tool', name: 'edit_page', status: 'failed' } })
    expect(JSON.stringify(llm.requests.at(-1)!.body.messages)).toContain('old_text is not in the page')
    expect((await session(me, id)).session.draft.changed).toBe(false)
  })

  it('refuses to publish over a version someone published since the draft started, until it starts over', async () => {
    const me = await createUser()
    await setUp(me)
    const page = await createPage(me, { html: PAGE })
    const { id } = await newSession(me, { page: page.slug })
    script([{ toolCall: { name: 'write_page', args: { html: '<!DOCTYPE html><p>AI</p>' } } }])
    await send(me, id, 'Redo it')
    await publish({ userId: me.id, email: me.email, scope: null, clientName: 'agent', slug: page.slug, html: '<!DOCTYPE html><p>Agent</p>' })

    expect((await session(me, id)).session.stale).toBe(true)
    const res = await call(`/api/ai/sessions/${id}/publish`, { cookie: me.cookie, json: {} })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/Someone published version 2/)

    const discarded = await (await call(`/api/ai/sessions/${id}/discard`, { cookie: me.cookie, json: {} })).json()
    expect(discarded.session).toMatchObject({ stale: false, baseVersion: 2, draft: { changed: false } })
    expect(await (await call(discarded.session.previewUrl)).text()).toContain('Agent')
  })

  it('serves the page’s other files in the preview', async () => {
    const me = await createUser()
    await setUp(me)
    const page = await publish({
      userId: me.id,
      email: me.email,
      scope: null,
      organizationId: null,
      clientName: 'agent',
      html: '<!DOCTYPE html><link rel="stylesheet" href="style.css">',
      files: [{ path: 'style.css', content: 'h1 { color: blue }' }],
    })
    const { id } = await newSession(me, { page: page.slug })
    const { session: s } = await session(me, id)
    const css = await call(`${s.previewUrl}style.css`)
    expect(await css.text()).toBe('h1 { color: blue }')
    expect((await call(`${s.previewUrl}missing.css`)).status).toBe(404)
  })
})

describe('who can use a session', () => {
  it('is every editor of the page, sharing one conversation; nobody else', async () => {
    const owner = await createUser({ email: 'owner@example.com' })
    const editor = await createUser({ email: 'editor@example.com' })
    const member = await createUser({ email: 'member@example.com' })
    const outsider = await createUser({ email: 'out@example.com' })
    const org = await createOrg(owner)
    await addMember(org.id, editor, 'admin')
    await addMember(org.id, member, 'member')
    await setUp(owner, `/api/organizations/${org.id}/ai`)
    const page = await createPage(owner, { organizationId: org.id, html: PAGE })

    const { id } = await newSession(owner, { page: page.slug })
    // Organization admins edit every page of it
    expect((await newSession(editor, { page: page.slug })).id).toBe(id)
    for (const user of [member, outsider]) {
      expect((await newSession(user, { page: page.slug })).status).toBe(404)
      expect((await call(`/api/ai/sessions/${id}`, { cookie: user.cookie })).status).toBe(404)
      expect((await send(user, id, 'hi')).status).toBe(404)
    }
    // A preview link is no use to someone who lost access
    const link = (await session(editor, id)).session.previewUrl
    await db.delete(schema.memberships).where(eq(schema.memberships.userId, editor.id))
    expect((await call(link)).status).toBe(404)
  })

  it('is only its starter for a page not published yet', async () => {
    const me = await createUser({ email: 'me@example.com' })
    const other = await createUser({ email: 'other@example.com' })
    await setUp(me)
    const { id } = await newSession(me, { workspace: 'personal' })
    expect((await call(`/api/ai/sessions/${id}`, { cookie: other.cookie })).status).toBe(404)
    const drafts = await (await call('/api/ai/sessions?workspace=personal', { cookie: me.cookie })).json()
    expect(drafts.drafts.map((d: { id: string }) => d.id)).toEqual([id])
    expect((await call(`/api/ai/sessions/${id}`, { method: 'DELETE', cookie: me.cookie })).status).toBe(204)
    expect((await call(`/api/ai/sessions/${id}`, { cookie: me.cookie })).status).toBe(404)
  })

  it('runs one turn at a time', async () => {
    const me = await createUser()
    await setUp(me)
    const { id } = await newSession(me, { workspace: 'personal' })
    expect(await claimTurn(id)).toBe(true)
    const res = await send(me, id, 'Make a page')
    expect(res.status).toBe(409)
  })

  it('needs the workspace’s AI to be on', async () => {
    const me = await createUser()
    await setUp(me)
    const { id } = await newSession(me, { workspace: 'personal' })
    env.ai.enabled = false
    expect((await send(me, id, 'Make a page')).status).toBe(400)
  })
})

describe('when the model fails', () => {
  it('says so in the stream and frees the session', async () => {
    const me = await createUser()
    await setUp(me)
    const { id } = await newSession(me, { workspace: 'personal' })
    llm.reply = () => ({ status: 401 })
    const turn = await send(me, id, 'Make a page')
    expect(turn.events).toContainEqual({ event: 'error', data: { type: 'error', error: 'The model server refused the API key.' } })
    expect(turn.events.at(-1)).toEqual({ event: 'done', data: { failed: true } })
    expect(await claimTurn(id)).toBe(true)
  })
})

// Enough of each format for its signature: the server checks the bytes, not what the browser says
const PNG = (n: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`png ${n}`)]).toString('base64')
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64')

// The image parts of each user message the model got in its last request
function imagesSent(): string[][] {
  const messages = (llm.requests.at(-1)?.body.messages ?? []) as { role: string; content: unknown }[]
  return messages
    .filter((m) => m.role === 'user')
    .map((m) => (Array.isArray(m.content) ? (m.content as { type: string; image_url?: { url: string } }[]) : []))
    .map((parts) => parts.flatMap((p) => (p.type === 'image_url' && p.image_url ? [p.image_url.url] : [])))
}

describe('images', () => {
  it('are refused unless the workspace’s model reads them', async () => {
    const me = await createUser()
    await setUp(me)
    const { id } = await newSession(me, { workspace: 'personal' })
    const res = await send(me, id, 'Copy this', [PNG(1)])
    expect(res.status).toBe(400)
    expect(res.error).toMatch(/doesn’t read images/)
    expect(llm.requests).toHaveLength(0)
  })

  it('go to the model with the message, show in the conversation, and are served only to its people', async () => {
    const me = await createUser()
    const other = await createUser({ email: 'other@example.com' })
    await setUp(me)
    await call('/api/me/ai', { method: 'PUT', cookie: me.cookie, json: { vision: true } })
    const { id } = await newSession(me, { workspace: 'personal' })
    script([], 'Looks like a chart.')
    const res = await send(me, id, 'Copy this', [PNG(1), `data:image/png;base64,${PNG(2)}`])
    expect(res.events.at(-1)?.event).toBe('done')
    expect(imagesSent()).toEqual([[`data:image/png;base64,${PNG(1)}`, `data:image/png;base64,${PNG(2)}`]])

    const { messages } = await session(me, id)
    const images = messages[0].images as string[]
    expect(images).toHaveLength(2)
    const url = `/api/ai/sessions/${id}/attachments/${images[0]}`
    const image = await call(url, { cookie: me.cookie })
    expect(image.status).toBe(200)
    expect(image.headers.get('content-type')).toBe('image/png')
    expect(image.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await image.arrayBuffer()).toString('base64')).toBe(PNG(1))
    expect((await call(url, { cookie: other.cookie })).status).toBe(404)
    // An image of another session isn't served through this one
    const { id: second } = await newSession(me, { workspace: 'personal' })
    expect((await call(`/api/ai/sessions/${second}/attachments/${images[0]}`, { cookie: me.cookie })).status).toBe(404)

    // Kept by the storage sweep while the conversation is
    await sweepStorage({ graceMs: 0 })
    expect(await getBlob(images[0])).not.toBeNull()
  })

  it('accept only a few PNG, JPEG or WebP images under 1 MB', async () => {
    const me = await createUser()
    await setUp(me)
    await call('/api/me/ai', { method: 'PUT', cookie: me.cookie, json: { vision: true } })
    const { id } = await newSession(me, { workspace: 'personal' })
    expect((await send(me, id, 'x', [SVG])).error).toMatch(/PNG, JPEG or WebP/)
    expect((await send(me, id, 'x', ['not base64!'])).error).toMatch(/under 1 MB/)
    expect((await send(me, id, 'x', [PNG(1), PNG(2), PNG(3), PNG(4)])).error).toMatch(/at most 3/)
    const big = Buffer.concat([Buffer.from(PNG(0), 'base64'), Buffer.alloc(1_000_001)]).toString('base64')
    expect((await send(me, id, 'x', [big])).status).toBe(400)
    expect(llm.requests).toHaveLength(0)
  })

  it('are sent again only for the newest few, and not at all once images are turned off', async () => {
    const me = await createUser()
    await setUp(me)
    await call('/api/me/ai', { method: 'PUT', cookie: me.cookie, json: { vision: true } })
    const { id } = await newSession(me, { workspace: 'personal' })
    script([], 'Ok.')
    for (let i = 0; i < 3; i++) await send(me, id, `Image ${i}`, [PNG(i * 2), PNG(i * 2 + 1)])
    const sent = imagesSent()
    expect(sent.flat()).toHaveLength(HISTORY_IMAGES)
    // The newest ones, in order
    expect(sent.at(-1)).toEqual([`data:image/png;base64,${PNG(4)}`, `data:image/png;base64,${PNG(5)}`])
    expect(sent[0]).toEqual([])

    await call('/api/me/ai', { method: 'PUT', cookie: me.cookie, json: { vision: false } })
    await send(me, id, 'Now without')
    expect(imagesSent().flat()).toHaveLength(0)
    const notes = JSON.stringify(llm.requests.at(-1)?.body.messages)
    expect(notes).toContain('An image the person attached earlier')
  })
})

describe('images described by another model', () => {
  // The image model describes each picture; the main model answers as scripted
  function twoModels(describe: (req: FakeRequest) => FakeReply = () => ({ text: 'A bar chart, blue bars.' })) {
    const main = llm.reply
    llm.reply = (req) => (req.body.model === 'seer' ? describe(req) : main(req))
  }
  const visionRequests = () => llm.requests.filter((r) => r.body.model === 'seer')
  const mainRequests = () => llm.requests.filter((r) => r.body.model === 'test-model')

  it('are described once, and the main model gets the description instead of the picture', async () => {
    const me = await createUser()
    await setUp(me)
    await call('/api/me/ai', { method: 'PUT', cookie: me.cookie, json: { visionModel: 'seer' } })
    expect(await (await call('/api/ai/availability?workspace=personal', { cookie: me.cookie })).json()).toMatchObject({ vision: true })
    const { id } = await newSession(me, { workspace: 'personal' })
    script([], 'Made it.')
    twoModels()
    const res = await send(me, id, 'Copy this', [PNG(1)])
    expect(res.events.filter((e) => e.event === 'tool').map((e) => e.data.status)).toEqual(['started', 'done'])
    expect(res.events.at(-1)).toMatchObject({ event: 'done', data: { failed: false } })
    expect(visionRequests()).toHaveLength(1)
    expect(JSON.stringify(visionRequests()[0].body.messages)).toContain(`data:image/png;base64,${PNG(1)}`)
    expect(imagesSent().flat()).toHaveLength(0)
    expect(JSON.stringify(mainRequests().at(-1)?.body.messages)).toContain('A bar chart, blue bars.')

    // The next message reuses the description
    await send(me, id, 'Make it bigger')
    expect(visionRequests()).toHaveLength(1)
    expect(JSON.stringify(mainRequests().at(-1)?.body.messages)).toContain('A bar chart, blue bars.')
  })

  it('keep the message when the image model fails, and describe it with the next one', async () => {
    const me = await createUser()
    await setUp(me)
    await call('/api/me/ai', { method: 'PUT', cookie: me.cookie, json: { visionModel: 'seer' } })
    const { id } = await newSession(me, { workspace: 'personal' })
    script([], 'Ok.')
    twoModels(() => ({ status: 404 }))
    const failed = await send(me, id, 'Copy this', [PNG(1)])
    expect(failed.events.find((e) => e.event === 'error')?.data.error).toMatch(/image model couldn’t read/)
    expect(failed.events.at(-1)).toMatchObject({ event: 'done', data: { failed: true } })
    expect(mainRequests()).toHaveLength(0)
    expect((await session(me, id)).messages[0].images).toHaveLength(1)
    expect((await session(me, id)).session.busy).toBe(false)

    script([], 'Ok.')
    twoModels(() => ({ text: 'A login form.' }))
    await send(me, id, 'Try again')
    expect(JSON.stringify(mainRequests().at(-1)?.body.messages)).toContain('A login form.')
  })

  it('aren’t described when the main model reads them itself', async () => {
    const me = await createUser()
    await setUp(me)
    await call('/api/me/ai', { method: 'PUT', cookie: me.cookie, json: { vision: true, visionModel: 'seer' } })
    const { id } = await newSession(me, { workspace: 'personal' })
    script([], 'Ok.')
    twoModels()
    await send(me, id, 'Copy this', [PNG(1)])
    expect(visionRequests()).toHaveLength(0)
    expect(imagesSent()).toEqual([[`data:image/png;base64,${PNG(1)}`]])
  })
})

describe('comments', () => {
  async function comment(user: TestUser, slug: string, json: Record<string, unknown>): Promise<string> {
    const res = await call(`/api/artifacts/${slug}/comments`, { cookie: user.cookie, json })
    expect(res.status).toBe(201)
    return ((await res.json()) as { id: string }).id
  }

  it('are passed on to the model with the message, by an editor, and kept as they were', async () => {
    const owner = await createUser({ name: 'Owner', email: 'owner@example.com' })
    const viewer = await createUser({ name: 'Vera', email: 'vera@example.com' })
    const org = await createOrg(owner)
    await addMember(org.id, viewer, 'member')
    await setUp(owner, `/api/organizations/${org.id}/ai`)
    const page = await createPage(owner, { organizationId: org.id, html: PAGE, visibility: 'organization' })
    const anchor = { version: 1, selector: 'body > h1', snippet: 'Sales', path: 'index.html' }
    const thread = await comment(viewer, page.slug, { body: 'The heading should say Revenue', anchor })
    const reply = await comment(owner, page.slug, { body: 'Agreed', replyTo: thread })
    const { id } = await newSession(owner, { page: page.slug })

    // What the editor shows before sending; a reply stands for its thread
    const shown = await call(`/api/ai/sessions/${id}/comments/${reply}`, { cookie: owner.cookie })
    expect(await shown.json()).toEqual({
      comment: {
        id: thread,
        version: 1,
        author: 'Vera',
        body: 'The heading should say Revenue',
        replies: [{ author: 'Owner', body: 'Agreed' }],
        anchor: { selector: 'body > h1', snippet: 'Sales' },
      },
    })

    script([{ toolCall: { name: 'edit_page', args: { old_text: '<h1>Sales</h1>', new_text: '<h1>Revenue</h1>' } } }], 'Renamed the heading.')
    const res = await call(`/api/ai/sessions/${id}/messages`, { cookie: owner.cookie, json: { text: 'Fix this', comment: thread } })
    await res.text()
    const first = llm.requests[0].body.messages as { role: string; content: unknown }[]
    const asked = JSON.stringify(first.find((m) => m.role === 'user'))
    expect(asked).toContain('Vera: The heading should say Revenue')
    expect(asked).toContain('Owner (reply): Agreed')
    expect(asked).toContain('body > h1')
    expect(asked).toContain('Fix this')
    // Names only, never addresses
    expect(asked).not.toContain('@example.com')
    expect((await session(owner, id)).session.draft.changed).toBe(true)

    // Deleting the thread later leaves the copy in the conversation
    await db.delete(schema.artifactComments).where(eq(schema.artifactComments.id, thread))
    const { messages } = await session(owner, id)
    expect(messages[0].comment).toEqual({ id: thread, author: 'Vera', body: 'The heading should say Revenue' })
    expect(messages[0].text).toBe('Fix this')
    script([], 'Ok.')
    await send(owner, id, 'And again')
    expect(JSON.stringify(llm.requests.at(-1)?.body.messages)).toContain('Vera: The heading should say Revenue')
  })

  it('must be on the session’s page', async () => {
    const me = await createUser()
    await setUp(me)
    const page = await createPage(me, { html: PAGE })
    const other = await createPage(me, { html: PAGE })
    const elsewhere = await comment(me, other.slug, { body: 'Not here' })
    const { id } = await newSession(me, { page: page.slug })
    const res = await call(`/api/ai/sessions/${id}/messages`, { cookie: me.cookie, json: { text: 'Fix', comment: elsewhere } })
    expect(res.status).toBe(400)
    expect((await res.json()).field).toBe('comment')
    expect((await call(`/api/ai/sessions/${id}/comments/${elsewhere}`, { cookie: me.cookie })).status).toBe(404)
    // A new page has no comments
    const { id: fresh } = await newSession(me, { workspace: 'personal' })
    expect((await call(`/api/ai/sessions/${fresh}/messages`, { cookie: me.cookie, json: { text: 'Fix', comment: elsewhere } })).status).toBe(400)
    expect(llm.requests).toHaveLength(0)
  })
})
