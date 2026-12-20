import { and, eq, isNull } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { testVisionModel } from '../ai/describe.js'
import { checkBaseUrl, MAX_MODEL_LENGTH, type ModelSettings, testModel } from '../ai/provider.js'
import { audit } from '../audit.js'
import { isBlocked } from '../auth/factors.js'
import { requireUser, type AuthEnv } from '../auth/session.js'
import { db, schema } from '../db/index.js'
import type { AiSettings } from '../db/schema.js'
import { env } from '../env.js'
import { limitRequest } from '../limits.js'
import { seal, unseal } from '../secrets.js'
import { UUID_RE } from '../validation.js'

// The AI settings of one workspace: /api/organizations/:orgId/ai for an organization's owners and
// admins, /api/me/ai for the person's personal workspace. Everyone else, organizations the person
// isn't in and every install with AI_ENABLED=false get the same 404. The API key goes in and is
// never sent back; the answer only says whether there is one.

type Scope = { organizationId: string } | { userId: string }

const NOT_FOUND = { error: 'Not found' }
const s = schema.aiSettings
const KEY_SECRET = 'ai-api-key'
const VISION_KEY_SECRET = 'ai-vision-api-key'

export const MAX_INSTRUCTIONS_LENGTH = 4000
const MAX_KEY_LENGTH = 1000

const where = (scope: Scope) =>
  'organizationId' in scope ? eq(s.organizationId, scope.organizationId) : and(isNull(s.organizationId), eq(s.userId, scope.userId))

export async function workspaceAiSettings(scope: Scope): Promise<AiSettings | null> {
  const [row] = await db.select().from(s).where(where(scope))
  return row ?? null
}

export const sealApiKey = (key: string) => seal(KEY_SECRET, Buffer.from(key, 'utf8'))
export const openApiKey = async (sealed: string) => (await unseal(KEY_SECRET, sealed)).toString('utf8')
const sealVisionKey = (key: string) => seal(VISION_KEY_SECRET, Buffer.from(key, 'utf8'))
const openVisionKey = async (sealed: string) => (await unseal(VISION_KEY_SECRET, sealed)).toString('utf8')

// Whether people may attach images: the model reads them, or another model describes them
export const takesImages = (row: AiSettings) => row.vision || row.visionModel !== null

// The model that describes images, when the main model doesn't read them itself: on its own server
// with its own key, or on the main model's
export async function visionModelSettings(row: AiSettings): Promise<ModelSettings | null> {
  if (row.vision || !row.visionModel) return null
  if (row.visionBaseUrl) return { baseUrl: row.visionBaseUrl, model: row.visionModel, apiKey: row.visionApiKey ? await openVisionKey(row.visionApiKey) : null }
  return { baseUrl: row.baseUrl, model: row.visionModel, apiKey: row.apiKey ? await openApiKey(row.apiKey) : null }
}

const describe = (row: AiSettings | null) =>
  row && {
    baseUrl: row.baseUrl,
    model: row.model,
    hasKey: row.apiKey !== null,
    instructions: row.instructions,
    vision: row.vision,
    visionModel: row.visionModel,
    visionBaseUrl: row.visionBaseUrl,
    hasVisionKey: row.visionApiKey !== null,
    enabled: row.enabled,
    updatedAt: row.updatedAt,
  }

// apiKey: a string sets it, null or "" removes it, left out keeps the one saved
// visionModel, visionBaseUrl and visionApiKey: a string sets it, null or "" removes it
type Parsed = {
  baseUrl?: string
  model?: string
  apiKey?: string | null
  instructions?: string
  vision?: boolean
  enabled?: boolean
  visionModel?: string | null
  visionBaseUrl?: string | null
  visionApiKey?: string | null
}

function parseModel(value: unknown): string | null {
  const model = typeof value === 'string' ? value.trim() : ''
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (!model || model.length > MAX_MODEL_LENGTH || /[\u0000-\u001f\u007f]/.test(model)) return null
  return model
}

function parseKey(value: unknown): string | null | { error: string } {
  if (value !== null && typeof value !== 'string') return { error: 'Enter the API key as text.' }
  const key = (value ?? '').trim()
  if (key.length > MAX_KEY_LENGTH || /\s/.test(key)) return { error: 'That doesn’t look like an API key.' }
  return key || null
}

function parse(body: Record<string, unknown> | null): Parsed | { error: string; field: string } {
  const out: Parsed = {}
  if (body?.baseUrl !== undefined) {
    const checked = checkBaseUrl(body.baseUrl)
    if ('error' in checked) return { error: checked.error, field: 'baseUrl' }
    out.baseUrl = checked.url
  }
  if (body?.model !== undefined) {
    if (typeof body.model !== 'string' || !body.model.trim())
      return { error: 'Enter the name of the model, such as gpt-5 or qwen2.5-coder:7b.', field: 'model' }
    const model = parseModel(body.model)
    if (!model) return { error: 'Enter the name of the model as the server lists it.', field: 'model' }
    out.model = model
  }
  if (body?.apiKey !== undefined) {
    const key = parseKey(body.apiKey)
    if (key && typeof key === 'object') return { ...key, field: 'apiKey' }
    out.apiKey = key
  }
  if (body?.visionModel !== undefined) {
    const empty = body.visionModel === null || (typeof body.visionModel === 'string' && !body.visionModel.trim())
    const model = empty ? null : parseModel(body.visionModel)
    if (!empty && !model) return { error: 'Enter the name of the image model as the server lists it.', field: 'visionModel' }
    out.visionModel = model
  }
  if (body?.visionBaseUrl !== undefined) {
    if (body.visionBaseUrl === null || (typeof body.visionBaseUrl === 'string' && !body.visionBaseUrl.trim())) out.visionBaseUrl = null
    else {
      const checked = checkBaseUrl(body.visionBaseUrl)
      if ('error' in checked) return { error: checked.error, field: 'visionBaseUrl' }
      out.visionBaseUrl = checked.url
    }
  }
  if (body?.visionApiKey !== undefined) {
    const key = parseKey(body.visionApiKey)
    if (key && typeof key === 'object') return { ...key, field: 'visionApiKey' }
    out.visionApiKey = key
  }
  if (body?.instructions !== undefined) {
    if (typeof body.instructions !== 'string') return { error: 'Enter the instructions as text.', field: 'instructions' }
    const instructions = body.instructions.trim()
    if (instructions.length > MAX_INSTRUCTIONS_LENGTH)
      return { error: `Keep the instructions under ${MAX_INSTRUCTIONS_LENGTH} characters.`, field: 'instructions' }
    out.instructions = instructions
  }
  for (const field of ['vision', 'enabled'] as const) {
    if (body?.[field] === undefined) continue
    if (typeof body[field] !== 'boolean') return { error: 'Turn it on or off.', field }
    out[field] = body[field]
  }
  return out
}

function auditChange(c: Context<AuthEnv>, scope: Scope, details: Record<string, unknown>) {
  if (!('organizationId' in scope) || !Object.keys(details).length) return
  const user = c.get('user')!
  audit({
    action: 'organization.ai_settings_changed',
    organizationId: scope.organizationId,
    actor: { id: user.id, email: user.email },
    target: { type: 'organization', id: scope.organizationId, label: 'AI settings' },
    details,
  })
}

// For the audit log: the server's host, never the whole address
const host = (url: string | undefined) => (url ? new URL(url).host : null)

function changes(before: AiSettings | null, after: AiSettings | null): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (before?.baseUrl !== after?.baseUrl) out.server = { from: host(before?.baseUrl), to: host(after?.baseUrl) }
  if (before?.model !== after?.model) out.model = { from: before?.model ?? null, to: after?.model ?? null }
  if (before?.apiKey !== after?.apiKey) out.apiKey = after?.apiKey ? 'changed' : 'removed'
  if ((before?.instructions ?? '') !== (after?.instructions ?? '')) out.instructions = 'changed'
  if ((before?.visionModel ?? null) !== (after?.visionModel ?? null)) out.visionModel = { from: before?.visionModel ?? null, to: after?.visionModel ?? null }
  if ((before?.visionBaseUrl ?? null) !== (after?.visionBaseUrl ?? null))
    out.visionServer = { from: host(before?.visionBaseUrl ?? undefined), to: host(after?.visionBaseUrl ?? undefined) }
  if ((before?.visionApiKey ?? null) !== (after?.visionApiKey ?? null)) out.visionApiKey = after?.visionApiKey ? 'changed' : 'removed'
  for (const k of ['vision', 'enabled'] as const) if (before?.[k] !== after?.[k]) out[k] = { from: before?.[k] ?? null, to: after?.[k] ?? null }
  return out
}

function routes(resolve: (c: Context<AuthEnv>) => Promise<Scope | null>) {
  const r = new Hono<AuthEnv>()
  r.use(requireUser)
  r.use(async (c, next) => {
    if (!env.ai.enabled) return c.json(NOT_FOUND, 404)
    await next()
  })

  r.get('/', async (c) => {
    const scope = await resolve(c)
    if (!scope) return c.json(NOT_FOUND, 404)
    return c.json({ settings: describe(await workspaceAiSettings(scope)) })
  })

  // { baseUrl, model, apiKey?, instructions?, vision?, enabled?, visionModel?, visionBaseUrl?, visionApiKey? };
  // the first save needs baseUrl and model
  r.put('/', async (c) => {
    const scope = await resolve(c)
    if (!scope) return c.json(NOT_FOUND, 404)
    const parsed = parse((await c.req.json().catch(() => null)) as Record<string, unknown> | null)
    if ('error' in parsed) return c.json(parsed, 400)
    const before = await workspaceAiSettings(scope)
    const baseUrl = parsed.baseUrl ?? before?.baseUrl
    const model = parsed.model ?? before?.model
    if (!baseUrl) return c.json({ error: 'Enter the address of the model server.', field: 'baseUrl' }, 400)
    if (!model) return c.json({ error: 'Enter the name of the model, such as gpt-5 or qwen2.5-coder:7b.', field: 'model' }, 400)
    // A saved key only goes to the server it was saved for: another admin can't point it somewhere else
    if (before?.apiKey && baseUrl !== before.baseUrl && parsed.apiKey === undefined)
      return c.json({ error: 'Enter the API key again for the new address, or leave it empty if the server needs none.', field: 'apiKey' }, 400)
    // The image model's own key follows the same rule, and lives only with its own server
    const visionModel = parsed.visionModel !== undefined ? parsed.visionModel : (before?.visionModel ?? null)
    const visionBaseUrl = visionModel === null ? null : parsed.visionBaseUrl !== undefined ? parsed.visionBaseUrl : (before?.visionBaseUrl ?? null)
    if (visionBaseUrl === null && parsed.visionApiKey)
      return c.json({ error: 'Enter the image model’s server address, or leave its key empty to use the one above.', field: 'visionBaseUrl' }, 400)
    if (visionBaseUrl && before?.visionApiKey && visionBaseUrl !== before.visionBaseUrl && parsed.visionApiKey === undefined)
      return c.json(
        { error: 'Enter the image model’s API key again for the new address, or leave it empty if the server needs none.', field: 'visionApiKey' },
        400,
      )
    const { apiKey, visionApiKey, ...rest } = parsed
    const values = {
      ...rest,
      baseUrl,
      model,
      visionModel,
      visionBaseUrl,
      ...(apiKey !== undefined ? { apiKey: apiKey === null ? null : await sealApiKey(apiKey) } : {}),
      ...(visionBaseUrl === null
        ? { visionApiKey: null }
        : visionApiKey !== undefined
          ? { visionApiKey: visionApiKey === null ? null : await sealVisionKey(visionApiKey) }
          : {}),
      updatedBy: c.get('user')!.id,
      updatedAt: new Date(),
    }
    const [after] = before
      ? await db.update(s).set(values).where(eq(s.id, before.id)).returning()
      : await db
          .insert(s)
          .values({ ...('organizationId' in scope ? { organizationId: scope.organizationId } : { userId: scope.userId }), ...values })
          .returning()
    auditChange(c, scope, changes(before, after))
    return c.json({ settings: describe(after) })
  })

  r.delete('/', async (c) => {
    const scope = await resolve(c)
    if (!scope) return c.json(NOT_FOUND, 404)
    const [before] = await db.delete(s).where(where(scope)).returning()
    if (before) auditChange(c, scope, changes(before, null))
    return c.body(null, 204)
  })

  // Tries the settings sent, with what is saved filling in what is left out (the key, usually), so
  // they can be checked before saving. { target: 'vision', … } tries the image model instead.
  r.post('/test', async (c) => {
    const scope = await resolve(c)
    if (!scope) return c.json(NOT_FOUND, 404)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    const parsed = parse(body)
    if ('error' in parsed) return c.json(parsed, 400)
    const saved = await workspaceAiSettings(scope)
    const baseUrl = parsed.baseUrl ?? saved?.baseUrl
    const model = parsed.model ?? saved?.model
    if (!baseUrl) return c.json({ error: 'Enter the address of the model server.', field: 'baseUrl' }, 400)
    if (!model) return c.json({ error: 'Enter the name of the model, such as gpt-5 or qwen2.5-coder:7b.', field: 'model' }, 400)
    const busy = await limitRequest(c, 'ai-test', c.get('user')!.id, 'You have tested the model a lot in a short time.')
    if (busy) return busy
    // A saved key is only sent to the server it was saved for, so changing the address can't send it elsewhere
    const savedKey = saved?.apiKey && saved.baseUrl === baseUrl ? await openApiKey(saved.apiKey) : null
    const settings: ModelSettings = { baseUrl, model, apiKey: parsed.apiKey !== undefined ? parsed.apiKey : savedKey }
    if (body?.target !== 'vision') return c.json({ result: await testModel(settings) })
    const visionModel = parsed.visionModel !== undefined ? parsed.visionModel : saved?.visionModel
    if (!visionModel) return c.json({ error: 'Enter the name of the image model.', field: 'visionModel' }, 400)
    const visionBaseUrl = parsed.visionBaseUrl !== undefined ? parsed.visionBaseUrl : (saved?.visionBaseUrl ?? null)
    if (!visionBaseUrl) return c.json({ result: await testVisionModel({ ...settings, model: visionModel }) })
    const savedVisionKey = saved?.visionApiKey && saved.visionBaseUrl === visionBaseUrl ? await openVisionKey(saved.visionApiKey) : null
    const apiKey = parsed.visionApiKey !== undefined ? parsed.visionApiKey : savedVisionKey
    return c.json({ result: await testVisionModel({ baseUrl: visionBaseUrl, model: visionModel, apiKey }) })
  })

  return r
}

// Mounted at /api/organizations/:orgId/ai: owners and admins only
export const organizationAi = routes(async (c) => {
  const orgId = c.req.param('orgId') ?? ''
  const user = c.get('user')!
  if (!UUID_RE.test(orgId) || isBlocked(user.blockedOrgs, orgId)) return null
  const [row] = await db
    .select({ role: schema.memberships.role })
    .from(schema.memberships)
    .where(and(eq(schema.memberships.organizationId, orgId), eq(schema.memberships.userId, user.id)))
  return row && row.role !== 'member' ? { organizationId: orgId } : null
})

// Mounted at /api/me/ai: the signed-in person's personal workspace
export const personalAi = routes(async (c) => ({ userId: c.get('user')!.id }))
