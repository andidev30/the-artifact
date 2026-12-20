import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { db, schema } from '../../src/db/index.js'
import { sha256 } from '../../src/files.js'
import { MAX_SOURCE_URL_LENGTH, SOURCE_META_KEY } from '../../src/source.js'
import { call, callTool, connectAgent, createUser, slugFrom } from './helpers.js'

const CHAT = 'https://chat.example.com/agents/designer/chat/thread-42'

async function setup() {
  const user = await createUser({ name: 'Dev Person' })
  return { user, token: (await connectAgent(user)).access_token }
}

type HistoryRow = { version: number; publishedWith: string | null; sourceUrl: string | null }

async function history(slug: string, cookie: string): Promise<HistoryRow[]> {
  const res = await call(`/api/artifacts/${slug}/versions`, { cookie })
  expect(res.status).toBe(200)
  return (await res.json()) as HistoryRow[]
}

async function sourceOf(slug: string, version: number) {
  const [page] = await db.select().from(schema.artifacts).where(eq(schema.artifacts.slug, slug))
  const rows = await db.select().from(schema.artifactVersions).where(eq(schema.artifactVersions.artifactId, page.id))
  return rows.find((r) => r.version === version)?.sourceUrl
}

describe('source links on versions', () => {
  it('stores the link from the neutral key and shows it in the history', async () => {
    const { user, token } = await setup()
    const first = await callTool(token, 'publish_artifact', { title: 'Chart', html: '<p>v1</p>' }, { [SOURCE_META_KEY]: { url: CHAT } })
    expect(first.isError).toBe(false)
    const slug = slugFrom(first.text)
    // The next version has no link: each version keeps its own, nothing carries over
    await callTool(token, 'publish_artifact', { title: 'Chart', html: '<p>v2</p>', artifact_id: slug })

    expect(await history(slug, user.cookie)).toMatchObject([
      { version: 2, publishedWith: 'claude-code', sourceUrl: null },
      { version: 1, publishedWith: 'claude-code', sourceUrl: CHAT },
    ])
  })

  it("accepts auxilia's own key, and prefers the neutral one when both are sent", async () => {
    const { user, token } = await setup()
    const auxilia = { 'io.auxilia/conversation': { thread_id: 't-1', url: 'https://auxilia.example.org/agents/a/chat/t-1' } }
    const slug = slugFrom((await callTool(token, 'publish_artifact', { title: 'Page', html: '<p>v1</p>' }, auxilia)).text)

    const updated = await callTool(
      token,
      'update_files',
      { artifact_id: slug, files: [{ path: 'data.json', content: '{}' }] },
      { ...auxilia, [SOURCE_META_KEY]: { url: CHAT } },
    )
    expect(updated.isError).toBe(false)

    // A neutral key that doesn't pass leaves auxilia's to be used
    await callTool(
      token,
      'publish_artifact',
      { title: 'Page', html: '<p>v3</p>', artifact_id: slug },
      { [SOURCE_META_KEY]: { url: 'javascript:alert(1)' }, ...auxilia },
    )

    expect((await history(slug, user.cookie)).map((v) => v.sourceUrl)).toEqual([
      'https://auxilia.example.org/agents/a/chat/t-1',
      CHAT,
      'https://auxilia.example.org/agents/a/chat/t-1',
    ])
  })

  it('stores links sent with publish_upload', async () => {
    const { token } = await setup()
    const html = Buffer.from(`<p>${crypto.randomUUID()}</p>`)
    const manifest = [{ path: 'index.html', size: html.length, sha256: sha256(html) }]
    const prepared = await callTool(token, 'prepare_upload', { files: manifest })
    const url = prepared.text.match(/^curl -fsS -T '[^']+' '([^']+)'/m)![1]
    expect((await fetch(url, { method: 'PUT', body: new Uint8Array(html) })).status).toBe(200)
    const uploadId = prepared.text.match(/upload_id: ([0-9a-f]+)/)![1]

    const published = await callTool(token, 'publish_upload', { title: 'Uploaded', upload_id: uploadId, files: manifest }, { [SOURCE_META_KEY]: { url: CHAT } })
    expect(published.isError).toBe(false)
    expect(await sourceOf(slugFrom(published.text), 1)).toBe(CHAT)
  })

  it('publishes without a link when the value is not an http(s) URL, too long or garbage', async () => {
    const { token } = await setup()
    const refused: unknown[] = [
      'javascript:alert(document.cookie)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/chat',
      'https://user:secret@chat.example.com/thread',
      `https://chat.example.com/${'a'.repeat(MAX_SOURCE_URL_LENGTH)}`,
      'not a url',
      '',
      42,
      null,
      ['https://chat.example.com/thread'],
    ]
    for (const url of refused) {
      const result = await callTool(token, 'publish_artifact', { title: 'Page', html: '<p>hi</p>' }, { [SOURCE_META_KEY]: { url } })
      expect(result.isError).toBe(false)
      expect(await sourceOf(slugFrom(result.text), 1)).toBeNull()
    }
    // The link must be under url, not the value itself
    for (const value of [CHAT, null, 'x', [CHAT]]) {
      const result = await callTool(token, 'publish_artifact', { title: 'Page', html: '<p>hi</p>' }, { [SOURCE_META_KEY]: value })
      expect(result.isError).toBe(false)
      expect(await sourceOf(slugFrom(result.text), 1)).toBeNull()
    }
    // Keys The Artifact doesn't know are ignored
    const other = await callTool(token, 'publish_artifact', { title: 'Page', html: '<p>hi</p>' }, { 'com.example/conversation': { url: CHAT } })
    expect(await sourceOf(slugFrom(other.text), 1)).toBeNull()
  })

  it('stores the link as the URL parser writes it', async () => {
    const { token } = await setup()
    const result = await callTool(
      token,
      'publish_artifact',
      { title: 'Page', html: '<p>hi</p>' },
      { [SOURCE_META_KEY]: { url: 'HTTPS://Chat.Example.com/thread?q=<b>"x"</b>' } },
    )
    expect(await sourceOf(slugFrom(result.text), 1)).toBe('https://chat.example.com/thread?q=%3Cb%3E%22x%22%3C/b%3E')
  })
})
