import { and, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { findBySlug } from '../../src/artifacts.js'
import { signContentLink } from '../../src/content.js'
import { db, schema } from '../../src/db/index.js'
import { env } from '../../src/env.js'
import { addMember, call, callTool, connectAgent, createOrg, createPage, createUser, mcpRequest, slugFrom } from './helpers.js'

type Rpc<T> = { result?: T; error?: { code: number; message: string } }
type Contents = { contents: { uri: string; mimeType: string; text: string; _meta?: { ui?: { csp?: { frameDomains?: string[] }; prefersBorder?: boolean } } }[] }
type PageView = { id: string; title: string; version: number; url: string; frame: string }

async function rpc<T>(token: string, method: string, params: Record<string, unknown> = {}): Promise<Rpc<T>> {
  const res = await mcpRequest(token, method, params)
  expect(res.status).toBe(200)
  return (await res.json()) as Rpc<T>
}

async function viewOf(token: string, slug: string) {
  return rpc<Contents>(token, 'resources/read', { uri: `artifact://${slug}/view` })
}

async function frameOf(token: string, slug: string): Promise<PageView> {
  const read = await viewOf(token, slug)
  expect(read.error).toBeUndefined()
  expect(read.result!.contents[0].mimeType).toBe('application/json')
  return JSON.parse(read.result!.contents[0].text) as PageView
}

// The frame's address on the app's host, as the app serves it in tests
const open = (frame: string) => call(new URL(frame).pathname, { headers: { origin: '' } })

const savedContentOrigin = env.contentOrigin
afterEach(() => {
  env.contentOrigin = savedContentOrigin
})

describe('MCP app: the viewer', () => {
  it('is listed and read as one HTML document with the MCP app type', async () => {
    const user = await createUser()
    const { access_token } = await connectAgent(user)
    const listed = await rpc<{ resources: { uri: string; mimeType: string }[] }>(access_token, 'resources/list')
    expect(listed.result!.resources).toContainEqual(expect.objectContaining({ uri: 'ui://the-artifact/viewer', mimeType: 'text/html;profile=mcp-app' }))

    const read = await rpc<Contents>(access_token, 'resources/read', { uri: 'ui://the-artifact/viewer' })
    const [viewer] = read.result!.contents
    expect(viewer.mimeType).toBe('text/html;profile=mcp-app')
    expect(viewer.text).toMatch(/^<!DOCTYPE html>/)
    expect(viewer.text).toContain('ui/initialize')
    expect(viewer.text).toContain('sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"')
    // No network of its own: nothing loaded from anywhere
    expect(viewer.text).not.toMatch(/<(script|link)[^>]+(src|href)=/)
    expect(viewer._meta?.ui?.csp?.frameDomains).toEqual([new URL(env.appUrl).origin])
  })

  it('may frame the content origin too, when there is one', async () => {
    env.contentOrigin = 'https://content.example.com'
    const user = await createUser()
    const { access_token } = await connectAgent(user)
    const read = await rpc<Contents>(access_token, 'resources/read', { uri: 'ui://the-artifact/viewer' })
    expect(read.result!.contents[0]._meta?.ui?.csp?.frameDomains).toEqual([new URL(env.appUrl).origin, 'https://content.example.com'])

    const page = await createPage(user)
    const view = await frameOf(access_token, page.slug)
    expect(view.frame.startsWith(`https://content.example.com/api/artifacts/${page.slug}/v/1/~`)).toBe(true)
  })

  it('is named by the tools that publish or make a page, which return the page as data', async () => {
    const user = await createUser()
    const { access_token } = await connectAgent(user)
    const listed = await rpc<{ tools: { name: string; _meta?: { ui?: { resourceUri?: string } } }[] }>(access_token, 'tools/list')
    const withViewer = listed
      .result!.tools.filter((t) => t._meta?.ui?.resourceUri === 'ui://the-artifact/viewer')
      .map((t) => t.name)
      .sort()
    // publish_upload too, when direct uploads are on
    expect(withViewer.filter((n) => n !== 'publish_upload')).toEqual(['duplicate_artifact', 'publish_artifact', 'restore_version', 'update_files'])

    type Called = Rpc<{ structuredContent?: Record<string, unknown>; isError?: boolean }>
    const tool = async (name: string, args: Record<string, unknown>) => (await rpc(access_token, 'tools/call', { name, arguments: args })) as Called

    const published = await tool('publish_artifact', { title: 'Signups', html: '<h1>v1</h1>', workspace: 'personal' })
    const slug = published.result!.structuredContent!.id as string
    expect(published.result!.structuredContent).toEqual({
      id: slug,
      url: `${env.appUrl}/a/${slug}`,
      title: 'Signups',
      version: 1,
      visibility: 'private',
      folder: null,
    })

    const updated = await tool('update_files', { artifact_id: slug, files: [{ path: 'index.html', content: '<h1>v2</h1>' }] })
    expect(updated.result!.structuredContent).toMatchObject({ id: slug, version: 2 })

    const restored = await tool('restore_version', { artifact_id: slug, version: 1 })
    expect(restored.result!.structuredContent).toMatchObject({ id: slug, version: 3 })

    const copy = await tool('duplicate_artifact', { artifact_id: slug, workspace: 'personal' })
    expect(copy.result!.structuredContent).toMatchObject({ title: 'Signups (copy)', version: 1, visibility: 'private' })
    expect(copy.result!.structuredContent!.id).not.toBe(slug)

    const refused = await tool('restore_version', { artifact_id: slug, version: 3 })
    expect(refused.result!.isError).toBe(true)
    expect(refused.result!.structuredContent).toBeUndefined()
  })
})

describe('MCP app: a page to view', () => {
  it('is listed as a template', async () => {
    const user = await createUser()
    const { access_token } = await connectAgent(user)
    const listed = await rpc<{ resourceTemplates: { uriTemplate: string }[] }>(access_token, 'resources/templates/list')
    expect(listed.result!.resourceTemplates.map((t) => t.uriTemplate)).toContain('artifact://{id}/view')
  })

  it('gives the owner the current version under a link that opens it', async () => {
    const owner = await createUser()
    const { access_token } = await connectAgent(owner)
    const slug = slugFrom((await callTool(access_token, 'publish_artifact', { title: 'Plan', html: '<h1>v1</h1>', workspace: 'personal' })).text)
    await callTool(access_token, 'publish_artifact', { title: 'Plan', html: '<h1>v2</h1>', artifact_id: slug })

    const view = await frameOf(access_token, slug)
    expect(view).toMatchObject({ id: slug, title: 'Plan', version: 2, url: `${env.appUrl}/a/${slug}` })
    expect(view.frame.startsWith(`${env.appUrl}/api/artifacts/${slug}/v/2/~`)).toBe(true)
    const res = await open(view.frame)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toContain('sandbox')
    expect(await res.text()).toBe('<h1>v2</h1>')
  })

  it('opens an organization page for its members, and nobody else', async () => {
    const owner = await createUser()
    const member = await createUser()
    const outsider = await createUser()
    const org = await createOrg(owner)
    await addMember(org.id, member, 'member')
    const shared = await createPage(owner, { organizationId: org.id, visibility: 'organization', html: '<h1>For Acme</h1>' })
    const restricted = await createPage(owner, { organizationId: org.id, visibility: 'private' })

    const memberToken = (await connectAgent(member)).access_token
    const outsiderToken = (await connectAgent(outsider)).access_token
    const view = await frameOf(memberToken, shared.slug)
    expect(await (await open(view.frame)).text()).toBe('<h1>For Acme</h1>')

    // Not theirs to open looks exactly like no such page
    const missing = await viewOf(outsiderToken, 'zzzzzzzzzz')
    expect(missing.result).toBeUndefined()
    for (const [token, slug] of [
      [outsiderToken, shared.slug],
      [memberToken, restricted.slug],
    ]) {
      const read = await viewOf(token, slug)
      expect(read.result).toBeUndefined()
      expect(read.error!.code).toBe(missing.error!.code)
      expect(read.error!.message.replace(slug, 'zzzzzzzzzz')).toBe(missing.error!.message)
    }

    // The link names the member and is checked again on use: once they leave, it no longer opens
    await db.delete(schema.memberships).where(and(eq(schema.memberships.organizationId, org.id), eq(schema.memberships.userId, member.id)))
    expect((await open(view.frame)).status).toBe(404)
  })

  it('opens a page shared with the person by email', async () => {
    const owner = await createUser()
    const viewer = await createUser()
    const page = await createPage(owner, { html: '<h1>Shared</h1>' })
    await db.insert(schema.artifactShares).values({ artifactId: page.id, email: viewer.email, role: 'viewer' })
    const view = await frameOf((await connectAgent(viewer)).access_token, page.slug)
    expect(await (await open(view.frame)).text()).toBe('<h1>Shared</h1>')
  })

  it('never opens with an expired link, one for someone else, or one for another page', async () => {
    const owner = await createUser()
    const outsider = await createUser()
    const page = await createPage(owner)
    const other = await createPage(owner)
    const artifact = (await findBySlug(page.slug))!
    const base = `/api/artifacts/${page.slug}/v/1`

    const view = await frameOf((await connectAgent(owner)).access_token, page.slug)
    expect((await open(view.frame)).status).toBe(200)

    const expired = await signContentLink(owner.id, artifact, 1, Date.now() - 14 * 3600_000)
    expect((await call(`${base}/~${expired}/`, { headers: { origin: '' } })).status).toBe(404)

    const forOutsider = await signContentLink(outsider.id, artifact, 1)
    expect((await call(`${base}/~${forOutsider}/`, { headers: { origin: '' } })).status).toBe(404)

    const token = new URL(view.frame).pathname.split('/~')[1].replace(/\/$/, '')
    expect((await call(`/api/artifacts/${other.slug}/v/1/~${token}/`, { headers: { origin: '' } })).status).toBe(404)
  })

  it('keeps an agent connected to one workspace to that workspace', async () => {
    const owner = await createUser()
    const org = await createOrg(owner)
    const page = await createPage(owner, { organizationId: org.id })
    // Connected to the personal workspace only, as agents were before choosing one per call
    const { access_token } = await connectAgent(owner, null)
    const read = await viewOf(access_token, page.slug)
    expect(read.result).toBeUndefined()
    expect(read.error).toBeDefined()
  })
})
