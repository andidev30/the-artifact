import type { ModelMessage } from 'ai'
import { Hono, type Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import { ImageError, imageType, type Image, parseImages } from '../ai/attachments.js'
import { commentText, type QuotedComment, quoteThread } from '../ai/comments.js'
import { runTurn, systemPrompt, type TurnEvent } from '../ai/agent.js'
import { draftUrl, serveDraft } from '../ai/drafts.js'
import { DescribeError, describeImage } from '../ai/describe.js'
import { languageModel } from '../ai/provider.js'
import {
  aiSettingsFor,
  appendMessages,
  appendUserMessage,
  claimTurn,
  deleteNewPageSession,
  discardDraft,
  draftChanged,
  draftHtml,
  draftsOf,
  hasAttachment,
  describeMissing,
  history,
  type Loaded,
  loadSession,
  publishDraft,
  releaseTurn,
  renameDraft,
  saveDraft,
  scopeOf,
  SessionError,
  sessionForNewPage,
  sessionForPage,
  settingsScope,
  transcript,
} from '../ai/sessions.js'
import { DraftError, draftTools } from '../ai/tools.js'
import { findBySlug, canEdit, PublishError, artifactUrl } from '../artifacts.js'
import { requireUser, type AuthEnv } from '../auth/session.js'
import { getBlob } from '../storage.js'
import { limitRequest } from '../limits.js'
import { log } from '../log.js'
import { UUID_RE } from '../validation.js'
import { openApiKey, takesImages, visionModelSettings } from './ai.js'

// The AI editor, under /api/ai: sessions (one conversation and draft per page, or per new page),
// sending a message (answered as server-sent events while the model works), publishing and
// discarding the draft, and the draft itself for the preview frame.

export const MAX_MESSAGE_LENGTH = 8000
const NOT_FOUND = { error: 'Not found' }

export const aiSessions = new Hono<AuthEnv>()

// For the preview frame, which sends no cookies: the token in the address says who is looking
aiSessions.get('/drafts/:id/*', serveDraft)
aiSessions.get('/drafts/:id', (c) => c.redirect(`${new URL(c.req.url).pathname}/`, 301))

aiSessions.use('/availability', requireUser)
aiSessions.use('/sessions', requireUser)
aiSessions.use('/sessions/*', requireUser)

const viewerOf = (c: Context<AuthEnv>) => {
  const user = c.get('user')!
  return { id: user.id, email: user.email, blockedOrgs: user.blockedOrgs }
}

// "personal" or an organization's id
function workspaceParam(value: unknown): string | null | undefined {
  if (value === 'personal') return null
  return typeof value === 'string' && UUID_RE.test(value) ? value : undefined
}

// Whether the editor can be used: ?page=<slug> for a page the person edits, ?workspace=personal|<org id> for a new page
aiSessions.get('/availability', async (c) => {
  const viewer = viewerOf(c)
  const slug = c.req.query('page')
  let scope: ReturnType<typeof scopeOf> | null = null
  if (slug) {
    const artifact = await findBySlug(slug)
    if (artifact && (await canEdit(artifact, viewer))) scope = scopeOf(artifact.organizationId, artifact.ownerId)
  } else {
    const ws = workspaceParam(c.req.query('workspace'))
    if (ws !== undefined) scope = scopeOf(ws, viewer.id)
  }
  const settings = scope ? await aiSettingsFor(scope) : null
  return c.json({ available: Boolean(settings), vision: settings ? takesImages(settings) : false })
})

async function describe(c: Context<AuthEnv>, loaded: Loaded) {
  const { session, artifact } = loaded
  const settings = await aiSettingsFor(settingsScope(loaded))
  const html = await draftHtml(session)
  return {
    session: {
      id: session.id,
      page: artifact && { slug: artifact.slug, title: artifact.title, url: artifactUrl(artifact.slug), currentVersion: artifact.currentVersion },
      workspace: artifact?.organizationId ?? session.organizationId,
      baseVersion: session.baseVersion,
      draft: { revision: session.draftRevision, title: session.draftTitle, empty: !html.trim(), changed: await draftChanged(loaded) },
      // The page moved on since the draft started: publishing would fail
      stale: Boolean(artifact && session.baseVersion !== null && artifact.currentVersion !== session.baseVersion),
      busy: Boolean(session.busyUntil && session.busyUntil > new Date()),
      available: Boolean(settings),
      vision: settings ? takesImages(settings) : false,
      previewUrl: await draftUrl(c.get('user')!.id, session.id),
    },
    messages: await transcript(session.id),
  }
}

function sessionError(c: Context, err: unknown) {
  if (err instanceof SessionError) return c.json(err.status === 404 ? NOT_FOUND : { error: err.message }, err.status)
  if (err instanceof PublishError) return c.json({ error: err.message }, 400)
  throw err
}

const load = async (c: Context<AuthEnv>) => {
  const id = c.req.param('id') ?? ''
  return UUID_RE.test(id) ? loadSession(id, viewerOf(c)) : null
}

// { page: <slug> } for an existing page, or { workspace: "personal" | <org id> } for a new one
aiSessions.post('/sessions', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { page?: unknown; workspace?: unknown } | null
  const viewer = viewerOf(c)
  try {
    if (typeof body?.page === 'string') return c.json({ id: (await sessionForPage(body.page, viewer)).id })
    const ws = workspaceParam(body?.workspace)
    if (ws === undefined) return c.json({ error: 'Say which page or workspace.' }, 400)
    return c.json({ id: (await sessionForNewPage(ws, viewer)).id }, 201)
  } catch (err) {
    return sessionError(c, err)
  }
})

// New pages the person started in a workspace and hasn't published: ?workspace=personal|<org id>
aiSessions.get('/sessions', async (c) => {
  const ws = workspaceParam(c.req.query('workspace'))
  if (ws === undefined) return c.json({ error: 'Say which workspace.' }, 400)
  return c.json({ drafts: await draftsOf(viewerOf(c), ws) })
})

aiSessions.get('/sessions/:id', async (c) => {
  const loaded = await load(c)
  if (!loaded) return c.json(NOT_FOUND, 404)
  return c.json(await describe(c, loaded))
})

// An image attached to the conversation, for anyone who can open it. Only PNG, JPEG and WebP are
// ever stored (checked by their bytes), served with their own type and nosniff, so none runs as a page
aiSessions.get('/sessions/:id/attachments/:sha256', async (c) => {
  const sha256 = c.req.param('sha256')
  if (!/^[0-9a-f]{64}$/.test(sha256)) return c.json(NOT_FOUND, 404)
  const loaded = await load(c)
  if (!loaded || !(await hasAttachment(loaded.session.id, sha256))) return c.json(NOT_FOUND, 404)
  const bytes = await getBlob(sha256)
  const type = bytes && imageType(bytes)
  if (!bytes || !type) return c.json(NOT_FOUND, 404)
  return c.body(new Uint8Array(bytes), 200, {
    'Content-Type': type,
    'Cache-Control': 'private, max-age=86400, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  })
})

// A comment thread of the session's page as it would be passed on, for the editor to show before sending
aiSessions.get('/sessions/:id/comments/:commentId', async (c) => {
  const loaded = await load(c)
  const comment = loaded?.artifact ? await quoteThread(loaded.artifact, c.req.param('commentId')) : null
  if (!comment) return c.json(NOT_FOUND, 404)
  return c.json({ comment })
})

aiSessions.delete('/sessions/:id', async (c) => {
  const loaded = await load(c)
  if (!loaded) return c.json(NOT_FOUND, 404)
  try {
    await deleteNewPageSession(loaded)
  } catch (err) {
    return sessionError(c, err)
  }
  return c.body(null, 204)
})

aiSessions.post('/sessions/:id/discard', async (c) => {
  const loaded = await load(c)
  if (!loaded) return c.json(NOT_FOUND, 404)
  if (loaded.session.busyUntil && loaded.session.busyUntil > new Date()) return c.json({ error: 'Wait for the AI to finish first.' }, 409)
  await discardDraft(loaded)
  return c.json(await describe(c, (await load(c))!))
})

aiSessions.post('/sessions/:id/publish', async (c) => {
  const loaded = await load(c)
  if (!loaded) return c.json(NOT_FOUND, 404)
  if (loaded.session.busyUntil && loaded.session.busyUntil > new Date()) return c.json({ error: 'Wait for the AI to finish first.' }, 409)
  const user = c.get('user')!
  const busy = await limitRequest(c, 'publish', user.id, 'You have published a lot in a short time.')
  if (busy) return busy
  try {
    const page = await publishDraft(loaded, user)
    return c.json({ page: { slug: page.slug, title: page.title, version: page.currentVersion, url: artifactUrl(page.slug) } })
  } catch (err) {
    return sessionError(c, err)
  }
})

// { text }: one message from the person. Answered with server-sent events as the model works:
// text (a piece of its answer), tool (a tool started, finished or failed), draft (the draft changed;
// reload the preview), title, error, and done at the end. The conversation is saved as it goes.
aiSessions.post('/sessions/:id/messages', async (c) => {
  const loaded = await load(c)
  if (!loaded) return c.json(NOT_FOUND, 404)
  const settings = await aiSettingsFor(settingsScope(loaded))
  if (!settings) return c.json({ error: 'AI isn’t set up for this workspace. An admin can set it up in its settings.' }, 400)
  const body = (await c.req.json().catch(() => null)) as { text?: unknown; images?: unknown; comment?: unknown } | null
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  if (!text) return c.json({ error: 'Write what you want.', field: 'text' }, 400)
  if (text.length > MAX_MESSAGE_LENGTH) return c.json({ error: `Keep the message under ${MAX_MESSAGE_LENGTH} characters.`, field: 'text' }, 400)
  let images: Image[]
  try {
    images = parseImages(body?.images)
  } catch (err) {
    if (err instanceof ImageError) return c.json({ error: err.message, field: 'images' }, 400)
    throw err
  }
  if (images.length && !takesImages(settings))
    return c.json({ error: 'This workspace’s model doesn’t read images. An admin can turn on images in its AI settings.', field: 'images' }, 400)
  // A comment thread of the page to pass on: its id, or a reply's
  let comment: QuotedComment | null = null
  if (body?.comment !== undefined && body.comment !== null) {
    const quoted = typeof body.comment === 'string' && loaded.artifact ? await quoteThread(loaded.artifact, body.comment) : null
    if (!quoted) return c.json({ error: 'That comment isn’t on this page any more.', field: 'comment' }, 400)
    comment = quoted
  }
  const user = c.get('user')!
  const limited = await limitRequest(c, 'ai-message', user.id, 'You have sent the AI a lot of messages in a short time.')
  if (limited) return limited
  const { session, artifact } = loaded
  if (!(await claimTurn(session.id))) return c.json({ error: 'The AI is still working on this page. Wait for it to finish.' }, 409)

  let html: string
  let model: ReturnType<typeof languageModel>
  let prior: ModelMessage[]
  // The workspace's image model, when another model describes images for this one
  const vision = await visionModelSettings(settings).catch(async (err) => {
    await releaseTurn(session.id)
    throw err
  })
  try {
    html = await draftHtml(session)
    model = languageModel({ baseUrl: settings.baseUrl, model: settings.model, apiKey: settings.apiKey ? await openApiKey(settings.apiKey) : null })
    prior = vision ? [] : await history(session.id, settings.vision ? 'files' : 'none', images.length)
  } catch (err) {
    await releaseTurn(session.id)
    throw err
  }
  const userMessage: ModelMessage = {
    role: 'user',
    content: [
      ...(comment ? [{ type: 'text' as const, text: commentText(comment) }] : []),
      { type: 'text', text },
      ...images.map((i) => ({ type: 'file' as const, data: { type: 'data' as const, data: i.bytes }, mediaType: i.mediaType })),
    ],
  }
  const system = systemPrompt({ instructions: settings.instructions, title: session.draftTitle ?? artifact?.title ?? null, newPage: !html.trim() })

  // Proxies such as nginx would otherwise hold the events back until the turn ends
  c.header('X-Accel-Buffering', 'no')
  return streamSSE(c, async (stream) => {
    const controller = new AbortController()
    stream.onAbort(() => controller.abort())
    // The person may have closed the tab; the turn still finishes and is saved
    const send = async (event: string, data: unknown) => {
      if (stream.aborted || stream.closed) return
      await stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {})
    }
    try {
      const started = Date.now()
      await appendUserMessage(session.id, text, images, user.id, comment)
      let messages = [...prior, userMessage]
      if (vision) {
        // Images the main model can't read are described first; the message and its images stay
        // saved if that fails, and the next message tries the missing ones again
        const describer = languageModel(vision)
        let describing = false
        try {
          await describeMissing(
            session.id,
            (image) => describeImage(describer, vision.model, image, controller.signal),
            () => {
              describing = true
              return send('tool', { type: 'tool', name: 'describe_images', status: 'started' })
            },
          )
          if (describing) await send('tool', { type: 'tool', name: 'describe_images', status: 'done' })
        } catch (err) {
          if (!(err instanceof DescribeError)) throw err
          await send('tool', { type: 'tool', name: 'describe_images', status: 'failed' })
          await send('error', { type: 'error', error: err.message })
          await send('done', { failed: true })
          return
        }
        messages = await history(session.id, 'descriptions')
      }
      const tools = draftTools({
        html: () => html,
        write: async (next) => {
          const revision = await saveDraft(session.id, next)
          html = next
          await send('draft', { revision })
        },
        rename: async (title) => {
          await renameDraft(session.id, title)
          await send('title', { title })
        },
      })
      const turn = await runTurn({
        model,
        system,
        messages,
        tools,
        modelName: settings.model,
        abortSignal: controller.signal,
        elapsedMs: Date.now() - started,
        onEvent: (event: TurnEvent) => send(event.type, event),
      })
      await appendMessages(session.id, turn.messages, null)
      await send('done', { failed: turn.failed })
    } catch (err) {
      if (!(err instanceof DraftError)) log.error('AI turn failed', { err, sessionId: session.id })
      await send('error', { error: 'The AI stopped because of a problem on this server. Try again.' })
    } finally {
      await releaseTurn(session.id)
    }
  })
})
