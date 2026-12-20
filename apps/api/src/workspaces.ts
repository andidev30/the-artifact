import { asc, eq } from 'drizzle-orm'
import { db, schema } from './db/index.js'
import { publishTarget, TransferError } from './transfer.js'
import { UUID_RE } from './validation.js'

// Which workspace an agent, the CLI or a script publishes to. A connection made on the consent page
// acts in every workspace the person is in and names one per call ("personal", an organization's id
// or its name); an access token, and a connection made before that, acts in its one workspace.

export type Scope = { organizationId: string | null } | null

type Actor = { id: string; email: string; blockedOrgs?: readonly string[] }

export type WorkspaceEntry = {
  // null: the person's personal workspace
  organizationId: string | null
  name: string
  role: string | null
  // The organization requires a second factor this person hasn't set up, so nothing can be published there yet
  blocked: boolean
}

// ask: the caller named no workspace and has to; agents are told to ask the person rather than guess
export class WorkspaceChoiceError extends Error {
  constructor(
    message: string,
    readonly ask = false,
  ) {
    super(message)
  }
}

// Personal first, then organizations by name
export async function workspacesOf(actor: Actor): Promise<WorkspaceEntry[]> {
  const orgs = await db
    .select({ id: schema.organizations.id, name: schema.organizations.name, role: schema.memberships.role })
    .from(schema.memberships)
    .innerJoin(schema.organizations, eq(schema.organizations.id, schema.memberships.organizationId))
    .where(eq(schema.memberships.userId, actor.id))
    .orderBy(asc(schema.organizations.name))
  return [
    { organizationId: null, name: 'Personal', role: null, blocked: false },
    ...orgs.map((o) => ({ organizationId: o.id, name: o.name, role: o.role, blocked: Boolean(actor.blockedOrgs?.includes(o.id)) })),
  ]
}

// The workspaces to offer when one has to be named, one per line with the value to pass
export function listChoices(entries: WorkspaceEntry[]): string {
  return entries
    .filter((w) => !w.blocked)
    .map((w) => (w.organizationId ? `- ${w.organizationId} (${w.name})` : '- personal (your personal workspace)'))
    .join('\n')
}

// 'personal', an organization id, or the name of an organization the person is in (ignoring case),
// as an organization id for publishTarget to check. Names that match nothing are left for it to refuse.
export async function resolveWorkspaceKey(actor: Actor, key: string): Promise<string> {
  const k = key.trim()
  // Lower case, as stored: ids are compared as text with blockedOrgs and the page's own workspace
  if (k.toLowerCase() === 'personal' || UUID_RE.test(k)) return k.toLowerCase()
  const named = (await workspacesOf(actor)).filter((w) => w.organizationId && w.name.trim().toLowerCase() === k.toLowerCase())
  if (named.length > 1) {
    throw new WorkspaceChoiceError(`You are in more than one organization called "${k}". Name it by its id:\n${listChoices(named)}`)
  }
  return named[0]?.organizationId ?? k
}

// The workspace a new page goes to (an organization id, or null for personal) for a token acting in
// `scope`, given the workspace the caller named, if any. Left out, a token for one workspace uses it,
// and a connection to every workspace uses Personal only when that is the person's one workspace:
// otherwise the person has to say which, so a page meant for one organization doesn't land in another.
export async function chooseWorkspace(actor: Actor, scope: Scope, key: string | undefined): Promise<string | null> {
  if (scope) {
    if (key === undefined || !key.trim()) return scope.organizationId
    const named = await resolveWorkspaceKey(actor, key).catch(() => key)
    if (named === (scope.organizationId ?? 'personal')) return scope.organizationId
    const own = (await workspacesOf(actor)).find((w) => w.organizationId === scope.organizationId)
    throw new WorkspaceChoiceError(
      `This token publishes to ${own?.organizationId ? own.name : 'your personal workspace'} only. Leave workspace out to publish there. ` +
        'Connecting an agent or the CLI again lets it publish to any of your workspaces; an access token stays with its one.',
    )
  }
  const entries = await workspacesOf(actor)
  if (key === undefined || !key.trim()) {
    const usable = entries.filter((w) => !w.blocked)
    if (usable.length === 1) return null
    throw new WorkspaceChoiceError(`You have more than one workspace, so say which one with workspace. Workspaces you can use:\n${listChoices(entries)}`, true)
  }
  try {
    return (await publishTarget(actor, await resolveWorkspaceKey(actor, key), actor.id)).organizationId
  } catch (err) {
    if (!(err instanceof TransferError)) throw err
    // Second factor missing: the message says what to do; anything else, offer the ones that work
    if (err.blockedOrg) throw new WorkspaceChoiceError(err.message)
    throw new WorkspaceChoiceError(`There is no workspace "${key.trim()}" you can publish to. Workspaces you can use:\n${listChoices(entries)}`)
  }
}
