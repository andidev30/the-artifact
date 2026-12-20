import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { db, schema } from '../../src/db/index.js'
import { env } from '../../src/env.js'
import { defaultReply, type FakeLlm, startFakeLlm } from './fake-llm.js'
import { addMember, call, createOrg, createUser, type TestUser } from './helpers.js'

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
  llm.reply = defaultReply
  // The fake server is on this machine, which only an operator's AI_ALLOWED_HOSTS lets through
  env.ai.allowedHosts = [{ host: '127.0.0.1', port: null }]
})

afterEach(() => {
  env.ai.enabled = original.enabled
  env.ai.allowedHosts = original.allowedHosts
})

const put = (user: TestUser, path: string, json: unknown) => call(path, { method: 'PUT', cookie: user.cookie, json })

describe('personal AI settings', () => {
  it('starts empty, saves, and never sends the key back', async () => {
    const me = await createUser()
    const empty = await call('/api/me/ai', { cookie: me.cookie })
    expect(await empty.json()).toEqual({ settings: null })

    const res = await put(me, '/api/me/ai', { baseUrl: `${llm.url}/`, model: 'test-model', apiKey: 'sk-secret-123', instructions: 'Use blue.', vision: true })
    expect(res.status).toBe(200)
    const { settings } = await res.json()
    expect(settings).toMatchObject({ baseUrl: llm.url, model: 'test-model', hasKey: true, instructions: 'Use blue.', vision: true, enabled: true })
    expect(JSON.stringify(settings)).not.toContain('sk-secret-123')

    const [row] = await db.select().from(schema.aiSettings).where(eq(schema.aiSettings.userId, me.id))
    expect(row.apiKey).toBeTruthy()
    expect(row.apiKey).not.toContain('sk-secret-123')

    // Left out, the key stays; null removes it
    expect((await (await put(me, '/api/me/ai', { model: 'other' })).json()).settings).toMatchObject({ model: 'other', hasKey: true })
    expect((await (await put(me, '/api/me/ai', { apiKey: null })).json()).settings.hasKey).toBe(false)

    expect((await call('/api/me/ai', { method: 'DELETE', cookie: me.cookie })).status).toBe(204)
    expect(await (await call('/api/me/ai', { cookie: me.cookie })).json()).toEqual({ settings: null })
  })

  it('needs an address and a model the first time', async () => {
    const me = await createUser()
    const res = await put(me, '/api/me/ai', { model: 'x' })
    expect(res.status).toBe(400)
    expect((await res.json()).field).toBe('baseUrl')
    const noModel = await put(me, '/api/me/ai', { baseUrl: 'https://api.example.com/v1' })
    expect((await noModel.json()).field).toBe('model')
  })

  it('refuses http and credentials unless the operator allowed the host', async () => {
    const me = await createUser()
    env.ai.allowedHosts = []
    for (const baseUrl of [llm.url, 'http://example.com/v1', 'https://user:pass@example.com/v1', 'https://example.com/v1?x=1', 'ftp://example.com']) {
      const res = await put(me, '/api/me/ai', { baseUrl, model: 'm' })
      expect(res.status, baseUrl).toBe(400)
      expect((await res.json()).field).toBe('baseUrl')
    }
  })

  it('asks for the key again when the address changes, so it never goes to another server', async () => {
    const me = await createUser()
    await put(me, '/api/me/ai', { baseUrl: llm.url, model: 'm', apiKey: 'sk-one' })
    const moved = await put(me, '/api/me/ai', { baseUrl: 'https://elsewhere.example.com/v1' })
    expect(moved.status).toBe(400)
    expect((await moved.json()).field).toBe('apiKey')
    const withKey = await put(me, '/api/me/ai', { baseUrl: 'https://elsewhere.example.com/v1', apiKey: 'sk-two' })
    expect(withKey.status).toBe(200)

    // Testing another address doesn't send the saved key there either
    llm.requests = []
    await call('/api/me/ai/test', { cookie: me.cookie, json: { baseUrl: llm.url } })
    expect(llm.requests.length).toBeGreaterThan(0)
    expect(llm.requests.every((r) => r.headers.authorization === undefined)).toBe(true)
  })
})

describe('testing the model', () => {
  it('reports that the model answers and calls tools, sending the saved key', async () => {
    const me = await createUser()
    await put(me, '/api/me/ai', { baseUrl: llm.url, model: 'test-model', apiKey: 'sk-secret-123' })
    const res = await call('/api/me/ai/test', { cookie: me.cookie, json: {} })
    expect(await res.json()).toEqual({ result: { ok: true, tools: true } })
    expect(llm.requests[0].headers.authorization).toBe('Bearer sk-secret-123')
    expect(llm.requests[0].body.model).toBe('test-model')
  })

  it('tests unsaved settings', async () => {
    const me = await createUser()
    const res = await call('/api/me/ai/test', { cookie: me.cookie, json: { baseUrl: llm.url, model: 'draft-model' } })
    expect((await res.json()).result).toEqual({ ok: true, tools: true })
    expect(llm.requests[0].body.model).toBe('draft-model')
  })

  it('tells a model without tools apart from a wrong key', async () => {
    const me = await createUser()
    await put(me, '/api/me/ai', { baseUrl: llm.url, model: 'plain' })
    llm.reply = (req) => (req.body.tools ? { status: 400 } : { text: 'OK' })
    expect((await (await call('/api/me/ai/test', { cookie: me.cookie, json: {} })).json()).result).toEqual({ ok: true, tools: false })

    llm.reply = () => ({ status: 401 })
    expect((await (await call('/api/me/ai/test', { cookie: me.cookie, json: {} })).json()).result).toEqual({
      ok: false,
      error: 'The model server refused the API key.',
    })
  })

  it('never reaches a private address the operator didn’t allow', async () => {
    const me = await createUser()
    env.ai.allowedHosts = []
    const port = new URL(llm.url).port
    const res = await call('/api/me/ai/test', { cookie: me.cookie, json: { baseUrl: `https://127.0.0.1:${port}/v1`, model: 'm' } })
    expect((await res.json()).result).toEqual({ ok: false, error: 'The model server could not be reached.' })
    expect(llm.requests).toHaveLength(0)
  })
})

describe('the image model', () => {
  it('uses the main server and key unless it has its own, whose key goes only to its own address', async () => {
    const me = await createUser()
    await put(me, '/api/me/ai', { baseUrl: llm.url, model: 'coder', apiKey: 'sk-main' })
    const same = await put(me, '/api/me/ai', { visionModel: 'seer' })
    expect((await same.json()).settings).toMatchObject({ vision: false, visionModel: 'seer', visionBaseUrl: null, hasVisionKey: false })

    // A key needs the image model's own address
    expect((await (await put(me, '/api/me/ai', { visionApiKey: 'sk-vision' })).json()).field).toBe('visionBaseUrl')
    const own = await put(me, '/api/me/ai', { visionBaseUrl: `${llm.url}/`, visionApiKey: 'sk-vision' })
    const { settings } = await own.json()
    expect(settings).toMatchObject({ visionBaseUrl: llm.url, hasVisionKey: true })
    expect(JSON.stringify(settings)).not.toContain('sk-vision')

    const moved = await put(me, '/api/me/ai', { visionBaseUrl: 'https://elsewhere.example.com/v1' })
    expect(moved.status).toBe(400)
    expect((await moved.json()).field).toBe('visionApiKey')

    // Back on the main server, or with no image model, its own key is gone
    expect((await (await put(me, '/api/me/ai', { visionBaseUrl: null })).json()).settings).toMatchObject({ visionBaseUrl: null, hasVisionKey: false })
    await put(me, '/api/me/ai', { visionBaseUrl: llm.url, visionApiKey: 'sk-vision' })
    expect((await (await put(me, '/api/me/ai', { visionModel: null })).json()).settings).toMatchObject({
      visionModel: null,
      visionBaseUrl: null,
      hasVisionKey: false,
    })
  })

  it('refuses addresses the main model couldn’t use', async () => {
    const me = await createUser()
    await put(me, '/api/me/ai', { baseUrl: llm.url, model: 'coder' })
    env.ai.allowedHosts = []
    const res = await put(me, '/api/me/ai', { visionModel: 'seer', visionBaseUrl: 'http://example.com/v1' })
    expect(res.status).toBe(400)
    expect((await res.json()).field).toBe('visionBaseUrl')
  })

  it('is tested with a picture, on its own server with its own key', async () => {
    const me = await createUser()
    await put(me, '/api/me/ai', { baseUrl: llm.url, model: 'coder', apiKey: 'sk-main', visionModel: 'seer' })
    llm.reply = () => ({ text: 'Red' })
    const res = await call('/api/me/ai/test', { cookie: me.cookie, json: { target: 'vision' } })
    expect(await res.json()).toEqual({ result: { ok: true, sees: true } })
    expect(llm.requests[0].body.model).toBe('seer')
    expect(llm.requests[0].headers.authorization).toBe('Bearer sk-main')
    expect(JSON.stringify(llm.requests[0].body.messages)).toContain('data:image/png;base64,')

    llm.requests = []
    await put(me, '/api/me/ai', { visionBaseUrl: llm.url, visionApiKey: 'sk-vision' })
    llm.reply = () => ({ text: 'I can’t see images.' })
    expect((await (await call('/api/me/ai/test', { cookie: me.cookie, json: { target: 'vision' } })).json()).result).toEqual({ ok: true, sees: false })
    expect(llm.requests[0].headers.authorization).toBe('Bearer sk-vision')

    llm.reply = () => ({ status: 400 })
    expect((await (await call('/api/me/ai/test', { cookie: me.cookie, json: { target: 'vision' } })).json()).result).toEqual({
      ok: false,
      error: 'The model server refused the request. Check that the model reads images.',
    })
  })
})

describe('organization AI settings', () => {
  it('are for owners and admins; members and outsiders get 404', async () => {
    const owner = await createUser({ email: 'owner@example.com' })
    const admin = await createUser({ email: 'admin@example.com' })
    const member = await createUser({ email: 'member@example.com' })
    const outsider = await createUser({ email: 'out@example.com' })
    const org = await createOrg(owner)
    await addMember(org.id, admin, 'admin')
    await addMember(org.id, member, 'member')
    const path = `/api/organizations/${org.id}/ai`

    expect((await put(admin, path, { baseUrl: llm.url, model: 'm', apiKey: 'sk-org' })).status).toBe(200)
    expect((await (await call(path, { cookie: owner.cookie })).json()).settings).toMatchObject({ model: 'm', hasKey: true })
    for (const user of [member, outsider]) {
      expect((await call(path, { cookie: user.cookie })).status).toBe(404)
      expect((await put(user, path, { model: 'x' })).status).toBe(404)
      expect((await call(`${path}/test`, { cookie: user.cookie, json: {} })).status).toBe(404)
    }
    // An organization's settings are its own, apart from anyone's personal ones
    expect(await (await call('/api/me/ai', { cookie: admin.cookie })).json()).toEqual({ settings: null })
  })
})

describe('AI_ENABLED=false', () => {
  it('hides the settings and tells the app', async () => {
    const me = await createUser()
    env.ai.enabled = false
    expect((await call('/api/me/ai', { cookie: me.cookie })).status).toBe(404)
    expect((await (await call('/api/config')).json()).ai).toBe(false)
  })
})
