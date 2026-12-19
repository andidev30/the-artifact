import { eq } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { artifactUrl, parseArtifactRef, publish, PublishError, updateFiles, VersionConflictError } from '../artifacts.js'
import { db, schema } from '../db/index.js'
import type { Visibility } from '../db/schema.js'
import { ENTRY_PATH, MAX_TOTAL_BYTES, type FileInput } from '../files.js'
import { hit, rule, tooManyRequests, waitText, windowText } from '../limits.js'
import { authenticateBearer, type McpAuth } from '../oauth/server.js'
import { hasControlChars, MAX_VERSION } from '../validation.js'
import { chooseWorkspace, WorkspaceChoiceError, workspacesOf } from '../workspaces.js'

// POST /api/publish: publishing without an MCP client, for CI jobs and scripts (and the CLI that
// builds on it), with an access token from settings as the bearer token. Takes what publish_artifact
// takes, as JSON or as multipart form data, goes through the same publish, quotas and "publish" limit,
// and answers with the link. With mode=update it takes only the files to add or replace and the paths
// to remove, as update_files does. docs/publishing.md documents it; keep it stable.

const VISIBILITIES = new Set<Visibility>(['private', 'organization', 'link'])
const FIELDS = new Set(['title', 'artifact_id', 'visibility', 'folder', 'workspace', 'mode', 'base_version'])

// Base64 in JSON makes files a third larger, plus room for the rest of the body
const MAX_BODY = Math.ceil((MAX_TOTAL_BYTES * 4) / 3) + 1024 * 1024

type Common = { files: FileInput[]; artifact_id?: string; visibility?: Visibility; folder?: string; workspace?: string }
type Input =
  | (Common & { mode: 'publish'; title: string; html: string })
  | (Common & { mode: 'update'; artifact_id: string; title?: string; remove: string[]; base_version?: number })

type Raw = {
  title?: unknown
  html?: unknown
  files: FileInput[]
  artifact_id?: unknown
  visibility?: unknown
  folder?: unknown
  workspace?: unknown
  mode?: unknown
  remove?: unknown
  base_version?: unknown
}

class InputError extends Error {
  field?: string
  constructor(message: string, field?: string) {
    super(message)
    this.field = field
  }
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new InputError(`${field} must be text.`, field)
  return value
}

// A whole number from JSON, or from the text of a form field
function baseVersion(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_VERSION) {
    throw new InputError('base_version is the number of the version your changes start from, like 3.', 'base_version')
  }
  return n
}

function removals(value: unknown): string[] {
  if (value === undefined || value === null) return []
  const list = Array.isArray(value) ? value : [value]
  if (list.some((p) => typeof p !== 'string')) throw new InputError('remove is a list of paths, like ["old.css"].', 'remove')
  return list as string[]
}

function checkInput(raw: Raw): Input {
  const mode = optionalString(raw.mode, 'mode') ?? 'publish'
  if (mode !== 'publish' && mode !== 'update') throw new InputError('mode is publish (the default) or update.', 'mode')
  const title = optionalString(raw.title, 'title')
  if (title !== undefined && hasControlChars(title)) throw new InputError("The title can't contain control characters.", 'title')
  const visibility = optionalString(raw.visibility, 'visibility')
  if (visibility !== undefined && !VISIBILITIES.has(visibility as Visibility))
    throw new InputError('visibility is one of private, organization or link.', 'visibility')
  const common = {
    files: raw.files,
    artifact_id: optionalString(raw.artifact_id, 'artifact_id') || undefined,
    visibility: visibility as Visibility | undefined,
    folder: optionalString(raw.folder, 'folder'),
    workspace: optionalString(raw.workspace, 'workspace')?.trim() || undefined,
  }
  const remove = removals(raw.remove)
  const base = baseVersion(raw.base_version)

  if (mode === 'update') {
    if (!common.artifact_id) throw new InputError('Say which page to update with artifact_id.', 'artifact_id')
    const html = optionalString(raw.html, 'html')
    // The page itself, when sent, is one of the files it replaces
    const files = html === undefined ? common.files : [{ path: ENTRY_PATH, content: html }, ...common.files]
    return { ...common, mode, artifact_id: common.artifact_id, files, title: title?.trim() ? title : undefined, remove, base_version: base }
  }
  if (remove.length || base !== undefined) throw new InputError('remove and base_version go with mode update.', remove.length ? 'remove' : 'base_version')
  if (!title?.trim()) throw new InputError('Give the page a title.', 'title')
  if (typeof raw.html !== 'string' || !raw.html.trim()) throw new InputError('Send the page itself as html, or as a file part named index.html.', 'html')
  return { ...common, mode, title, html: raw.html }
}

// { title, html, files: [{ path, content, encoding }], artifact_id, workspace, visibility, folder }, as in publish_artifact,
// or with mode "update" { artifact_id, files, remove, base_version } and optionally the rest, as in update_files
async function fromJson(c: Context): Promise<Input> {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputError('Send a JSON object.')
  const files = body.files ?? []
  if (!Array.isArray(files) || files.some((f) => !f || typeof f !== 'object')) {
    throw new InputError('files is a list of { path, content, encoding }.', 'files')
  }
  return checkInput({ ...body, files: files as FileInput[] })
}

// Fields title, artifact_id, workspace, visibility and folder, and one file part per file of the page, named by
// its path: index.html for the page itself, css/site.css, img/logo.png... That is what curl sends for
// -F 'index.html=@report/index.html' -F 'img/logo.png=@report/img/logo.png'. For an update, also mode,
// base_version and a remove field per path to remove.
async function fromForm(c: Context): Promise<Input> {
  const form = await c.req.parseBody({ all: true }).catch(() => null)
  if (!form) throw new InputError('The form data could not be read.')
  const fields: Record<string, string> = {}
  let html: string | undefined
  const files: FileInput[] = []
  const remove: string[] = []
  for (const [name, value] of Object.entries(form)) {
    if (name === 'remove') {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item !== 'string') throw new InputError('remove is a text field with a path, once per file to remove.', 'remove')
        remove.push(item)
      }
      continue
    }
    if (Array.isArray(value)) throw new InputError(`"${name}" is in the form more than once.`, name)
    if (name === ENTRY_PATH || name === 'html') {
      if (html !== undefined) throw new InputError('Send the page itself once, as index.html.', 'html')
      html = typeof value === 'string' ? value : await value.text()
    } else if (typeof value === 'string') {
      if (!FIELDS.has(name)) throw new InputError(`"${name}" isn't a field this takes. Send files as file parts, named by their path.`, name)
      fields[name] = value
    } else {
      files.push({ path: name, content: new Uint8Array(await value.arrayBuffer()) })
    }
  }
  return checkInput({ ...fields, html, files, remove })
}

function unauthorized(c: Context, sent: boolean) {
  return c.json(
    { error: sent ? 'This access token is not valid. It may have expired or been revoked.' : 'Send an access token as Authorization: Bearer <token>.' },
    401,
    { 'WWW-Authenticate': `Bearer realm="The Artifact"${sent ? ', error="invalid_token"' : ''}` },
  )
}

async function folderName(folderId: string | null) {
  if (!folderId) return null
  const [row] = await db.select({ name: schema.folders.name }).from(schema.folders).where(eq(schema.folders.id, folderId))
  return row?.name ?? null
}

export const publishApi = new Hono()

publishApi.post(
  '/',
  bodyLimit({
    maxSize: MAX_BODY,
    onError: (c) => c.json({ error: `The request is too large. A page and its files can be up to ${MAX_TOTAL_BYTES / 1024 / 1024} MB.` }, 413),
  }),
  async (c) => {
    const header = c.req.header('authorization')
    const auth: McpAuth | null = await authenticateBearer(header)
    if (!auth) return unauthorized(c, Boolean(header))

    const type = c.req.header('content-type') ?? ''
    let input: Input
    try {
      if (type.includes('application/json')) input = await fromJson(c)
      else if (type.includes('multipart/form-data')) input = await fromForm(c)
      else return c.json({ error: 'Send JSON (Content-Type: application/json) or multipart/form-data.' }, 415)
    } catch (err) {
      if (err instanceof InputError) return c.json({ error: err.message, ...(err.field ? { field: err.field } : {}) }, 400)
      throw err
    }

    const wait = await hit('publish', auth.userId)
    if (wait) {
      const r = rule('publish')!
      return tooManyRequests(
        c,
        `This account is past this server's limit of ${r.max} new pages and versions per ${windowText(r.seconds)}. Try again in ${waitText(wait)}.`,
        wait,
      )
    }

    try {
      const actor = { id: auth.userId, email: auth.email, blockedOrgs: auth.blockedOrgs }
      // A new page goes to the workspace named (or the token's one); a new version stays where its page is
      const organizationId = input.artifact_id && !input.workspace ? undefined : await chooseWorkspace(actor, auth.workspace, input.workspace)
      const target = {
        userId: auth.userId,
        email: auth.email,
        blockedOrgs: auth.blockedOrgs,
        scope: auth.workspace,
        organizationId,
        clientName: auth.clientName,
        title: input.title,
        files: input.files,
        visibility: input.visibility,
        folder: input.folder,
      }
      const artifact =
        input.mode === 'update'
          ? await updateFiles({ ...target, slug: parseArtifactRef(input.artifact_id), remove: input.remove, baseVersion: input.base_version })
          : await publish({ ...target, title: input.title, html: input.html, slug: input.artifact_id ? parseArtifactRef(input.artifact_id) : undefined })
      return c.json(
        {
          id: artifact.slug,
          url: artifactUrl(artifact.slug),
          title: artifact.title,
          version: artifact.currentVersion,
          visibility: artifact.visibility,
          folder: await folderName(artifact.folderId),
        },
        input.artifact_id ? 200 : 201,
      )
    } catch (err) {
      if (err instanceof VersionConflictError) return c.json({ error: err.message, field: 'base_version' }, 409)
      if (err instanceof PublishError) return c.json({ error: err.message }, 400)
      if (err instanceof WorkspaceChoiceError) return c.json({ error: err.message, field: 'workspace' }, 400)
      throw err
    }
  },
)

// GET /api/whoami: who a bearer token acts for and in which workspaces, so the CLI and scripts can
// check a token before relying on it. Bearer tokens only, like POST /api/publish. workspace is the
// token's one workspace; for a connection to every workspace it names none (id null, as for Personal,
// which CLIs before 0.7 only print), and workspaces lists them.
export const whoamiApi = new Hono()

whoamiApi.get('/', async (c) => {
  const header = c.req.header('authorization')
  const auth = await authenticateBearer(header)
  if (!auth) return unauthorized(c, Boolean(header))
  const [user] = await db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, auth.userId))
  const all = await workspacesOf({ id: auth.userId, email: auth.email, blockedOrgs: auth.blockedOrgs })
  const scope = auth.workspace
  const listed = (scope ? all.filter((w) => w.organizationId === scope.organizationId) : all).filter((w) => !w.blocked)
  const own = scope ? (listed[0] ?? { organizationId: scope.organizationId, name: 'Personal' }) : null
  return c.json({
    email: auth.email,
    name: user?.name ?? null,
    workspace: own ? { id: own.organizationId, name: own.name } : { id: null, name: 'all your workspaces' },
    workspaces: listed.map((w) => ({ id: w.organizationId, name: w.name })),
    all_workspaces: !scope,
    client: auth.clientName,
  })
})
