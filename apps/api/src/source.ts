// The conversation a version came from, as an MCP client says in a tool call's _meta. The model never
// sees _meta, so the link can't be forgotten or mistyped, but the client is still untrusted: the value
// is checked here, stored as text, shown in the history as a plain link and never fetched by the server.

// The key any client can send, defined by The Artifact. Reverse DNS of the project's GitHub namespace,
// as the MCP Registry names servers, because the spec asks for a prefix the definer controls.
export const SOURCE_META_KEY = 'io.github.andidev30.the-artifact/source'

// Keys clients already send for their own purposes, accepted as they are. The first that holds a
// valid link wins, so the neutral key does when both are there.
const KNOWN_KEYS = [SOURCE_META_KEY, 'io.auxilia/conversation']

export const MAX_SOURCE_URL_LENGTH = 2048

// The link to store, or null when there is none or it doesn't pass. A bad value never fails the
// publish: the person can't fix what their client sends, and the page matters more than the link.
export function sourceFromMeta(meta: Record<string, unknown> | undefined): string | null {
  if (!meta) return null
  for (const key of KNOWN_KEYS) {
    const value = meta[key]
    const url = value !== null && typeof value === 'object' ? (value as { url?: unknown }).url : undefined
    const checked = checkSourceUrl(url)
    if (checked) return checked
  }
  return null
}

export function checkSourceUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SOURCE_URL_LENGTH) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  // A user name or password in the link would be shown to everyone who can read the history
  if (url.username || url.password) return null
  const href = url.href
  return href.length > MAX_SOURCE_URL_LENGTH ? null : href
}
