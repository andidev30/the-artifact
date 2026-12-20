import { createHmac, timingSafeEqual } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Context } from 'hono'
import { getFile, getVersion } from '../artifacts.js'
import { blockedOrganizations } from '../auth/factors.js'
import { contentCsp, onContentHost } from '../content.js'
import { db, schema } from '../db/index.js'
import { env } from '../env.js'
import { checkPath, ENTRY_PATH } from '../files.js'
import { serverSecret } from '../secrets.js'
import { draftHtml, loadSession } from './sessions.js'

// The draft of a session, served for the editor's preview like a version: sandboxed, with the
// page's CSP, and with CONTENT_ORIGIN only from that origin. Sandboxed frames send no cookies, so
// the address carries a token naming the person, and their access to the session is checked again
// on every request: /api/ai/drafts/<session id>/~<token>/<path>. The entry is the draft; any other
// path is a file of the version the draft started from, so pages with images keep them.

const TOKEN_MS = 12 * 3600_000
const linkSecret = () => serverSecret('content-links')
const toUuid = (hex: string) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`

// "ai-draft|" keeps these apart from version link tokens signed with the same key
const mac = (key: Buffer, userId: string, sessionId: string, exp: number) =>
  createHmac('sha256', key).update(`ai-draft|${userId}|${sessionId}|${exp}`).digest('base64url').slice(0, 32)

export async function signDraftLink(userId: string, sessionId: string, now = Date.now()): Promise<string> {
  // Stable for an hour at a time, like version links
  const exp = Math.floor((Math.floor(now / 3600_000) * 3600_000 + TOKEN_MS + 3600_000) / 1000)
  return `${userId.replaceAll('-', '')}.${exp.toString(36)}.${mac(await linkSecret(), userId, sessionId, exp)}`
}

export async function verifyDraftLink(token: string, sessionId: string, now = Date.now()): Promise<string | null> {
  const match = token.match(/^([0-9a-f]{32})\.([0-9a-z]{1,10})\.([A-Za-z0-9_-]{32})$/)
  if (!match) return null
  const userId = toUuid(match[1])
  const exp = parseInt(match[2], 36)
  if (exp * 1000 < now) return null
  const expected = Buffer.from(mac(await linkSecret(), userId, sessionId, exp))
  const given = Buffer.from(match[3])
  return given.length === expected.length && timingSafeEqual(given, expected) ? userId : null
}

export async function draftUrl(userId: string, sessionId: string): Promise<string> {
  return `${env.contentOrigin ?? ''}/api/ai/drafts/${sessionId}/~${await signDraftLink(userId, sessionId)}/`
}

const notFound = (c: Context) => c.text('Not found', 404, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// GET /api/ai/drafts/:id/~<token>/<path>
export async function serveDraft(c: Context) {
  // With a content origin, nothing of a page is served on the app's host
  if (env.contentOrigin && !onContentHost(c)) return notFound(c)
  const id = c.req.param('id') ?? ''
  if (!UUID.test(id)) return notFound(c)
  const base = `/api/ai/drafts/${id}/`
  const pathname = new URL(c.req.url).pathname
  if (!pathname.startsWith(`${base}~`)) return notFound(c)
  const rest = pathname.slice(base.length + 1)
  const slash = rest.indexOf('/')
  if (slash === -1) return c.redirect(`${pathname}/`, 301)
  const userId = await verifyDraftLink(rest.slice(0, slash), id)
  if (!userId) return notFound(c)
  let path: string
  try {
    path = rest
      .slice(slash + 1)
      .split('/')
      .map(decodeURIComponent)
      .join('/')
  } catch {
    return notFound(c)
  }
  if (path === '') path = ENTRY_PATH
  else if (!('path' in checkPath(path))) return notFound(c)

  // Tokens can't be revoked, so suspension and access are checked on every use
  const [user] = await db
    .select({ id: schema.users.id, email: schema.users.email, suspendedAt: schema.users.suspendedAt })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
  if (!user || user.suspendedAt) return notFound(c)
  const loaded = await loadSession(id, { id: user.id, email: user.email, blockedOrgs: await blockedOrganizations(user.id) })
  if (!loaded) return notFound(c)

  const headers: Record<string, string> = {
    'Content-Security-Policy': contentCsp(),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Access-Control-Allow-Origin': '*',
  }
  if (path === ENTRY_PATH) {
    const html = await draftHtml(loaded.session)
    // A draft changes with every turn
    return c.body(html, 200, { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  }
  const { artifact, session } = loaded
  const version = artifact && session.baseVersion ? await getVersion(artifact, session.baseVersion) : null
  const file = version ? await getFile(version, path) : null
  if (!file) return notFound(c)
  return c.body(new Uint8Array(file.content), 200, { ...headers, 'Content-Type': file.contentType, 'Cache-Control': 'private, max-age=3600' })
}
