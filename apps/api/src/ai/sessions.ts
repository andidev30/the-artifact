import type { ModelMessage } from 'ai'
import { and, asc, desc, eq, isNull, lt, or, sql } from 'drizzle-orm'
import { canEdit, findBySlug, getVersion, publish, updateFiles, type Viewer, VersionConflictError } from '../artifacts.js'
import { db, schema } from '../db/index.js'
import type { AiSession, AiSettings, Artifact } from '../db/schema.js'
import { env } from '../env.js'
import { belongsTo } from '../folders.js'
import { holdStorageLock } from '../gc.js'
import { getBlob, getText, putBlob } from '../storage.js'
import type { Image, ImageType } from './attachments.js'
import { commentText, type QuotedComment } from './comments.js'
import { checkDraft } from './tools.js'
import { createHash } from 'node:crypto'

// Conversations with a workspace's model about a page, and their drafts. Every editor of a page
// shares its one session; a page not published yet belongs to the person who started it.

export const AI_CLIENT_NAME = 'The Artifact AI'
// How long a turn may hold a session before another may take it over (a crashed server's turn)
const TURN_HOLD_MS = 6 * 60 * 1000
// Messages sent to the model with each turn: the newest, so a long conversation stays affordable
const HISTORY = 40

const s = schema.aiSessions
const m = schema.aiMessages

export class SessionError extends Error {
  status: 400 | 404 | 409
  constructor(message: string, status: 400 | 404 | 409 = 400) {
    super(message)
    this.status = status
  }
}

type Scope = { organizationId: string } | { userId: string }

// The workspace whose AI settings a page uses: its organization, or its owner's personal workspace
export const scopeOf = (organizationId: string | null, userId: string): Scope => (organizationId ? { organizationId } : { userId })

export async function aiSettingsFor(scope: Scope): Promise<AiSettings | null> {
  if (!env.ai.enabled) return null
  const where = 'organizationId' in scope ? eq(schema.aiSettings.organizationId, scope.organizationId) : eq(schema.aiSettings.userId, scope.userId)
  const [row] = await db.select().from(schema.aiSettings).where(where)
  return row?.enabled ? row : null
}

export type Loaded = { session: AiSession; artifact: Artifact | null }

// The session, if this person may use it: an editor of its page, or for a page not published yet,
// the person who started it while they are still in its workspace. Anything else looks missing.
export async function loadSession(id: string, viewer: Viewer): Promise<Loaded | null> {
  const [session] = await db.select().from(s).where(eq(s.id, id))
  if (!session) return null
  if (session.artifactId) {
    const [artifact] = await db.select().from(schema.artifacts).where(eq(schema.artifacts.id, session.artifactId))
    if (!artifact || !(await canEdit(artifact, viewer))) return null
    return { session, artifact }
  }
  if (session.userId !== viewer.id || !(await belongsTo(viewer, { userId: session.userId, organizationId: session.organizationId }))) return null
  return { session, artifact: null }
}

export const settingsScope = ({ session, artifact }: Loaded) => scopeOf(artifact?.organizationId ?? session.organizationId, artifact?.ownerId ?? session.userId)

// The session of a page, made on first use with the current version as its draft
export async function sessionForPage(slug: string, viewer: Viewer): Promise<AiSession> {
  const artifact = await findBySlug(slug)
  if (!artifact || !(await canEdit(artifact, viewer))) throw new SessionError('Not found', 404)
  if (!(await aiSettingsFor(scopeOf(artifact.organizationId, artifact.ownerId)))) throw new SessionError('AI isn’t set up for this page’s workspace.', 404)
  const [existing] = await db.select().from(s).where(eq(s.artifactId, artifact.id))
  if (existing) return existing
  const current = await getVersion(artifact, artifact.currentVersion)
  const [made] = await db
    .insert(s)
    .values({
      artifactId: artifact.id,
      organizationId: artifact.organizationId,
      userId: viewer.id,
      baseVersion: artifact.currentVersion,
      draftSha256: current?.htmlSha256 ?? null,
      draftSize: current?.htmlSize ?? null,
    })
    .onConflictDoNothing()
    .returning()
  if (made) return made
  // Someone else started it at the same moment
  const [raced] = await db.select().from(s).where(eq(s.artifactId, artifact.id))
  return raced
}

// A session for a new page in one of the person's workspaces
export async function sessionForNewPage(organizationId: string | null, viewer: Viewer): Promise<AiSession> {
  if (!(await belongsTo(viewer, { userId: viewer.id, organizationId }))) throw new SessionError('Not found', 404)
  if (!(await aiSettingsFor(scopeOf(organizationId, viewer.id)))) throw new SessionError('AI isn’t set up for this workspace.', 404)
  const [made] = await db.insert(s).values({ organizationId, userId: viewer.id }).returning()
  return made
}

// Unpublished new pages a person started in a workspace, newest first, so they can go back to one
export async function draftsOf(viewer: Viewer, organizationId: string | null) {
  return db
    .select({ id: s.id, title: s.draftTitle, updatedAt: s.updatedAt })
    .from(s)
    .where(and(eq(s.userId, viewer.id), isNull(s.artifactId), organizationId ? eq(s.organizationId, organizationId) : isNull(s.organizationId)))
    .orderBy(desc(s.updatedAt))
    .limit(20)
}

export async function draftHtml(session: AiSession): Promise<string> {
  if (!session.draftSha256) return ''
  return (await getText(session.draftSha256)) ?? ''
}

// Saves a new draft: the blob and the row in one transaction under the storage lock, so the sweep
// can't remove the blob in between
export async function saveDraft(sessionId: string, html: string): Promise<number> {
  checkDraft(html)
  const hash = createHash('sha256').update(html).digest('hex')
  return db.transaction(async (tx) => {
    await holdStorageLock(tx)
    await putBlob(html, hash)
    const [row] = await tx
      .update(s)
      .set({ draftSha256: hash, draftSize: Buffer.byteLength(html), draftRevision: sql`${s.draftRevision} + 1`, updatedAt: new Date() })
      .where(eq(s.id, sessionId))
      .returning({ revision: s.draftRevision })
    return row.revision
  })
}

export async function renameDraft(sessionId: string, title: string) {
  await db.update(s).set({ draftTitle: title, updatedAt: new Date() }).where(eq(s.id, sessionId))
}

// Takes the session for one turn; false while another turn holds it
export async function claimTurn(sessionId: string): Promise<boolean> {
  const now = new Date()
  const rows = await db
    .update(s)
    .set({ busyUntil: new Date(now.getTime() + TURN_HOLD_MS) })
    .where(and(eq(s.id, sessionId), or(isNull(s.busyUntil), lt(s.busyUntil, now))))
    .returning({ id: s.id })
  return rows.length > 0
}

export async function releaseTurn(sessionId: string) {
  await db.update(s).set({ busyUntil: null }).where(eq(s.id, sessionId))
}

const LONG = 2000

// Whole pages in what the model sent or got back are replaced by a note before they are stored:
// the model reads the draft again when it needs it, and the history stays small
export function compact(message: ModelMessage): ModelMessage {
  if (message.role === 'assistant' && Array.isArray(message.content)) {
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== 'tool-call' || part.toolName !== 'write_page') return part
        const html = (part.input as { html?: unknown })?.html
        return typeof html === 'string' && html.length > LONG ? { ...part, input: { html: `[${html.length} characters of HTML, now in the draft]` } } : part
      }),
    }
  }
  if (message.role === 'tool') {
    return {
      ...message,
      content: message.content.map((part) =>
        part.type === 'tool-result' && part.toolName === 'read_page'
          ? { ...part, output: { type: 'text' as const, value: '[The page as it was then. Call read_page again for the current one.]' } }
          : part,
      ),
    }
  }
  return message
}

export async function appendMessages(sessionId: string, messages: ModelMessage[], authorId: string | null) {
  if (!messages.length) return
  // One timestamp each, a millisecond apart, so they read back in the order they were said
  const base = Date.now()
  await db.insert(m).values(
    messages.map((msg, i) => ({
      sessionId,
      role: msg.role,
      content: compact(msg) as unknown,
      authorId: msg.role === 'user' ? authorId : null,
      createdAt: new Date(base + i),
    })),
  )
  await db.update(s).set({ updatedAt: new Date() }).where(eq(s.id, sessionId))
}

// An image in a stored user message: the blob it is in, swapped for its bytes when sent to a model
// that reads images, or for its description, written once by the workspace's image model
type StoredImage = { type: 'attachment'; sha256: string; mediaType: ImageType; description?: string }
// A comment thread passed on with the message, as it was then; sent to the model as text before the message
type StoredComment = { type: 'comment'; comment: QuotedComment }
type StoredUserPart = { type: 'text'; text: string } | StoredImage | StoredComment

// Images sent again with each turn, newest first; older ones become a note, so a long conversation
// with screenshots doesn't send them all every time
export const HISTORY_IMAGES = 4
const EARLIER_IMAGE = { type: 'text' as const, text: '[An image the person attached earlier, no longer shown.]' }
const describedImage = (description: string) => ({
  type: 'text' as const,
  text: `[An image the person attached, described by another model that read it:]\n${description}`,
})

// How images reach the model: as files, as the image model's descriptions, or as a note only
export type ImageMode = 'files' | 'descriptions' | 'none'

// The person's message as stored, with its images saved as blobs in the same transaction
export async function appendUserMessage(sessionId: string, text: string, images: Image[], authorId: string, comment: QuotedComment | null = null) {
  const content: StoredUserPart[] = [
    ...(comment ? [{ type: 'comment' as const, comment }] : []),
    { type: 'text', text },
    ...images.map((i): StoredImage => ({ type: 'attachment', sha256: i.sha256, mediaType: i.mediaType })),
  ]
  await db.transaction(async (tx) => {
    if (images.length) {
      await holdStorageLock(tx)
      for (const image of images) await putBlob(image.bytes, image.sha256)
    }
    await tx.insert(m).values({
      sessionId,
      role: 'user',
      content: { role: 'user', content: images.length || comment ? content : text } as unknown,
      authorId,
      attachments: images.length ? images.map((i) => i.sha256) : null,
    })
    await tx.update(s).set({ updatedAt: new Date() }).where(eq(s.id, sessionId))
  })
}

// Describes the newest images of the session that have no description yet (the ones just sent, or
// ones whose describing failed before) and keeps the descriptions with their messages. Only one turn
// runs at a time (claimTurn), so nothing else writes these messages meanwhile. onStart is called
// before the first image is described; describing errors are thrown after what worked is saved.
export async function describeMissing(
  sessionId: string,
  describe: (image: { bytes: Buffer; mediaType: ImageType }) => Promise<string>,
  onStart: () => Promise<void> | void,
): Promise<void> {
  const rows = await db
    .select({ id: m.id, content: m.content })
    .from(m)
    .where(and(eq(m.sessionId, sessionId), eq(m.role, 'user'), sql`${m.attachments} is not null`))
    .orderBy(desc(m.createdAt))
    .limit(HISTORY_IMAGES)
  const todo: { row: (typeof rows)[number]; part: StoredImage }[] = []
  let seen = 0
  for (const row of rows) {
    const content = (row.content as { content: unknown }).content
    if (!Array.isArray(content)) continue
    for (const part of [...(content as StoredUserPart[])].reverse()) {
      if (part.type !== 'attachment' || seen >= HISTORY_IMAGES) continue
      seen += 1
      if (!part.description) todo.push({ row, part })
    }
  }
  if (!todo.length) return
  await onStart()
  const results = await Promise.allSettled(
    todo.map(async ({ part }) => {
      const bytes = await getBlob(part.sha256)
      if (bytes) part.description = await describe({ bytes, mediaType: part.mediaType })
    }),
  )
  for (const row of new Set(todo.map((t) => t.row))) await db.update(m).set({ content: row.content }).where(eq(m.id, row.id))
  const failed = results.find((r) => r.status === 'rejected')
  if (failed) throw (failed as PromiseRejectedResult).reason
}

// The newest messages for the model. With 'files', the newest images go as files; with
// 'descriptions', every image goes as its description; otherwise, or for older ones, a note says one
// was there. `attaching` images of the message being sent count first.
export async function history(sessionId: string, mode: ImageMode, attaching = 0): Promise<ModelMessage[]> {
  const rows = await db.select().from(m).where(eq(m.sessionId, sessionId)).orderBy(desc(m.createdAt)).limit(HISTORY)
  const stored = rows.reverse().map((r) => r.content as ModelMessage)
  // Start at a person's message, so no tool result is left without the call it answers
  const start = stored.findIndex((msg) => msg.role === 'user')
  if (start === -1) return []
  const messages = stored.slice(start)
  let left = mode === 'files' ? Math.max(0, HISTORY_IMAGES - attaching) : 0
  const out: ModelMessage[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role !== 'user' || typeof msg.content === 'string') {
      out.push(msg)
      continue
    }
    const parts = await Promise.all(
      [...(msg.content as StoredUserPart[])].reverse().map(async (part) => {
        if (part.type === 'comment') return { type: 'text' as const, text: commentText(part.comment) }
        if (part.type !== 'attachment') return part
        if (mode === 'descriptions') return part.description ? describedImage(part.description) : EARLIER_IMAGE
        if (left <= 0) return EARLIER_IMAGE
        left -= 1
        const bytes = await getBlob(part.sha256)
        return bytes ? { type: 'file' as const, data: { type: 'data' as const, data: bytes }, mediaType: part.mediaType } : EARLIER_IMAGE
      }),
    )
    out.push({ role: 'user', content: parts.reverse() })
  }
  return out.reverse()
}

// Whether an image belongs to a message of this session, before it is served to someone who can open the session
export async function hasAttachment(sessionId: string, sha256: string): Promise<boolean> {
  const rows = await db
    .select({ id: m.id })
    .from(m)
    .where(and(eq(m.sessionId, sessionId), sql`${sha256} = any(${m.attachments})`))
    .limit(1)
  return rows.length > 0
}

export type ChatItem = {
  id: string
  role: 'user' | 'assistant'
  text: string
  author: string | null
  authorId: string | null
  // Hashes of the images the person attached
  images: string[]
  // The comment thread passed on with it
  comment: { id: string; author: string | null; body: string } | null
  tools: { name: string; detail?: string }[]
  at: Date
}

// The conversation as people read it: what they asked, what the model answered and which tools it used
export async function transcript(sessionId: string): Promise<ChatItem[]> {
  const rows = await db
    .select({ id: m.id, role: m.role, content: m.content, authorId: m.authorId, at: m.createdAt, name: schema.users.name, email: schema.users.email })
    .from(m)
    .leftJoin(schema.users, eq(schema.users.id, m.authorId))
    .where(eq(m.sessionId, sessionId))
    .orderBy(asc(m.createdAt))
  const items: ChatItem[] = []
  for (const row of rows) {
    // Each row holds the whole model message
    const content = (row.content as ModelMessage).content
    if (row.role === 'user') {
      const parts = typeof content === 'string' ? [] : (content as StoredUserPart[])
      const text = typeof content === 'string' ? content : parts.map((p) => (p.type === 'text' ? p.text : '')).join('')
      const images = parts.flatMap((p) => (p.type === 'attachment' ? [p.sha256] : []))
      const quoted = parts.find((p): p is StoredComment => p.type === 'comment')?.comment
      const comment = quoted ? { id: quoted.id, author: quoted.author, body: quoted.body } : null
      items.push({ id: row.id, role: 'user', text, author: row.name ?? row.email ?? null, authorId: row.authorId, images, comment, tools: [], at: row.at })
    } else if (row.role === 'assistant') {
      const parts =
        typeof content === 'string' ? [{ type: 'text', text: content }] : (content as { type: string; text?: string; toolName?: string; input?: unknown }[])
      // Consecutive assistant messages of one turn read as one answer
      const last = items.at(-1)
      const item: ChatItem =
        last?.role === 'assistant'
          ? last
          : { id: row.id, role: 'assistant', text: '', author: null, authorId: null, images: [], comment: null, tools: [], at: row.at }
      for (const p of parts) {
        if (p.type === 'text' && p.text) item.text = item.text ? `${item.text}\n\n${p.text}` : p.text
        if (p.type === 'tool-call' && p.toolName) {
          const title = (p.input as { title?: unknown })?.title
          item.tools.push({ name: p.toolName, ...(p.toolName === 'set_title' && typeof title === 'string' ? { detail: title } : {}) })
        }
      }
      if (item !== last) items.push(item)
    }
  }
  return items
}

type Publisher = { id: string; email: string; blockedOrgs?: readonly string[] }

// Publishes the draft as a new version (or a new page) through the same path as agents, with the
// version the draft started from as base_version, so someone else's version in between is never lost
export async function publishDraft(loaded: Loaded, user: Publisher): Promise<Artifact> {
  const { session, artifact } = loaded
  const html = await draftHtml(session)
  if (!html.trim()) throw new SessionError('The draft is empty. Ask for a page first.')
  const target = { userId: user.id, email: user.email, blockedOrgs: user.blockedOrgs, scope: null, clientName: AI_CLIENT_NAME }
  if (artifact) {
    let updated: Artifact
    try {
      updated = await updateFiles({
        ...target,
        slug: artifact.slug,
        files: [{ path: 'index.html', content: html }],
        baseVersion: session.baseVersion ?? artifact.currentVersion,
        ...(session.draftTitle ? { title: session.draftTitle } : {}),
      })
    } catch (err) {
      if (err instanceof VersionConflictError)
        throw new SessionError(
          `Someone published version ${artifact.currentVersion} since this draft started. Start over from the newest version, or copy what you need first.`,
          409,
        )
      throw err
    }
    await db.update(s).set({ baseVersion: updated.currentVersion, draftTitle: null, updatedAt: new Date() }).where(eq(s.id, session.id))
    return updated
  }
  const created = await publish({ ...target, html, organizationId: session.organizationId, title: session.draftTitle ?? 'Untitled page' })
  await db.update(s).set({ artifactId: created.id, baseVersion: 1, draftTitle: null, updatedAt: new Date() }).where(eq(s.id, session.id))
  return created
}

// Puts the draft back to the page's current version (or empties a new page's), keeping the conversation
export async function discardDraft({ session, artifact }: Loaded) {
  const current = artifact ? await getVersion(artifact, artifact.currentVersion) : null
  await db
    .update(s)
    .set({
      baseVersion: artifact?.currentVersion ?? null,
      draftSha256: current?.htmlSha256 ?? null,
      draftSize: current?.htmlSize ?? null,
      draftTitle: null,
      draftRevision: sql`${s.draftRevision} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(s.id, session.id))
}

// Deletes an unpublished page's session; a page's own session goes with the page
export async function deleteNewPageSession({ session }: Loaded) {
  if (session.artifactId) throw new SessionError('This conversation belongs to a page. Discard the draft instead.')
  await db.delete(s).where(eq(s.id, session.id))
}

// Whether the draft differs from the version it started from
export async function draftChanged({ session, artifact }: Loaded): Promise<boolean> {
  if (!artifact) return Boolean(session.draftSha256)
  if (session.draftTitle && session.draftTitle !== artifact.title) return true
  const base = session.baseVersion ? await getVersion(artifact, session.baseVersion) : null
  return base?.htmlSha256 !== session.draftSha256
}
