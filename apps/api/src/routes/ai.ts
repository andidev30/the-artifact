import { and, eq, isNull } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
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

const describe = (row: AiSettings | null) =>
  row && {
    baseUrl: row.baseUrl,
    model: row.model,
    hasKey: row.apiKey !== null,
    instructions: row.instructions,
    vision: row.vision,
    enabled: row.enabled,
    updatedAt: row.updatedAt,
  }

// apiKey: a string sets it, null or "" removes it, left out keeps the one saved
type Parsed = { baseUrl?: string; model?: string; apiKey?: string | null; instructions?: string; vision?: boolean; enabled?: boolean }

function parse(body: Record<string, unknown> | null): Parsed | { error: string; field: string } {
  const out: Parsed = {}
  if (body?.baseUrl !== undefined) {
    const checked = checkBaseUrl(body.baseUrl)
    if ('error' in checked) return { error: checked.error, field: 'baseUrl' }
    out.baseUrl = checked.url
  }
  if (body?.model !== undefined) {
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    if (!model) return { error: 'Enter the name of the model, such as gpt-5 or qwen2.5-coder:7b.', field: 'model' }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
    if (model.length > MAX_MODEL_LENGTH || /[\u0000-\u001f\u007f]/.test(model))
      return { error: 'Enter the name of the model as the server lists it.', field: 'model' }
    out.model = model
  }
  if (body?.apiKey !== undefined) {
    if (body.apiKey !== null && typeof body.apiKey !== 'string') return { error: 'Enter the API key as text.', field: 'apiKey' }
    const key = (body.apiKey ?? '').trim()
    if (key.length > MAX_KEY_LENGTH || /\s/.test(key)) return { error: 'That doesn’t look like an API key.', field: 'apiKey' }
    out.apiKey = key || null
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

  // { baseUrl, model, apiKey?, instructions?, vision?, enabled? }; the first save needs baseUrl and model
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
    const { apiKey, ...rest } = parsed
    const values = {
      ...rest,
      baseUrl,
      model,
      ...(apiKey !== undefined ? { apiKey: apiKey === null ? null : await sealApiKey(apiKey) } : {}),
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
  // they can be checked before saving
  r.post('/test', async (c) => {
    const scope = await resolve(c)
    if (!scope) return c.json(NOT_FOUND, 404)
    const parsed = parse((await c.req.json().catch(() => null)) as Record<string, unknown> | null)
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
    return c.json({ result: await testModel(settings) })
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
