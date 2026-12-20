import { asc, eq } from 'drizzle-orm'
import { findComment, threadOf } from '../comments.js'
import { db, schema } from '../db/index.js'
import type { Artifact } from '../db/schema.js'

// A comment thread passed to the AI editor with a person's message ("Fix with AI"): a copy taken
// when it is sent, kept in the conversation, so the model and the people reading it later see what
// was asked even after the thread changes or is deleted.

// Replies quoted with a thread: the first ones, which usually say what is wrong
export const MAX_QUOTED_REPLIES = 20

export type QuotedComment = {
  id: string
  // The version it was written on
  version: number
  // Names only: email addresses aren't sent to the model server
  author: string | null
  body: string
  replies: { author: string | null; body: string }[]
  anchor: { selector: string; snippet: string } | null
}

const c = schema.artifactComments

// The thread a comment is in, if it is on this page; replies to it point at their thread
export async function quoteThread(artifact: Artifact, id: string): Promise<QuotedComment | null> {
  const found = await findComment(artifact, id)
  const thread = found && (await threadOf(artifact, found))
  if (!thread) return null
  const [first] = thread.authorId ? await db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, thread.authorId)) : []
  const replies = await db
    .select({ body: c.body, author: schema.users.name })
    .from(c)
    .leftJoin(schema.users, eq(schema.users.id, c.authorId))
    .where(eq(c.parentId, thread.id))
    .orderBy(asc(c.createdAt), asc(c.id))
    .limit(MAX_QUOTED_REPLIES)
  return {
    id: thread.id,
    version: thread.version,
    author: first?.name ?? null,
    body: thread.body,
    replies: replies.map((r) => ({ author: r.author ?? null, body: r.body })),
    anchor: thread.anchor ? { selector: thread.anchor.selector, snippet: thread.anchor.snippet } : null,
  }
}

// The thread as the model reads it, before the person's own message
export function commentText(q: QuotedComment): string {
  const lines = [`The person passes on a comment thread from the page, written on version ${q.version}:`, `${q.author ?? 'Someone'}: ${q.body}`]
  for (const r of q.replies) lines.push(`${r.author ?? 'Someone'} (reply): ${r.body}`)
  if (q.anchor) {
    lines.push(`It is about the element matching the CSS selector ${JSON.stringify(q.anchor.selector)}`)
    if (q.anchor.snippet) lines.push(`which read: ${JSON.stringify(q.anchor.snippet)}`)
  } else lines.push('It is about the page as a whole.')
  return lines.join('\n')
}
