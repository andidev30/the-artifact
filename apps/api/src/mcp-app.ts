import { artifactUrl, canView, findBySlug, type Viewer } from './artifacts.js'
import type { Artifact } from './db/schema.js'
import { frameLink } from './content.js'
import { FRAME_SANDBOX } from './embeds.js'
import { env } from './env.js'

// The server's own MCP app (the MCP Apps extension, io.modelcontextprotocol/ui, spec 2026-01-26).
// Clients that support it render VIEWER_URI under the tools that name it in _meta.ui.resourceUri, and
// hand it the tool's result; the viewer then reads PAGE_TEMPLATE for the page through the host, over
// the agent's own connection, and frames the page. Clients without the extension ignore both.
//
// The viewer is our static document and never holds a page: the host runs it in its own sandbox, and
// the page loads in a frame of its own from /api/artifacts/<slug>/v/<n>/ under its sandbox CSP, on
// CONTENT_ORIGIN when there is one. Restricted and organization pages open under a content link signed
// for the connected person (frameLink), as in the app's viewer: it expires after TOKEN_HOURS, access is
// checked again on every request, and a new one is signed on every read, so no lasting key stays in a chat.

export const VIEWER_URI = 'ui://the-artifact/viewer'
export const VIEWER_MIME = 'text/html;profile=mcp-app'
export const PAGE_TEMPLATE = 'artifact://{id}/view'
const pageUri = (slug: string) => `artifact://${slug}/view`

// For the tools that publish or make a page: the host renders the viewer under their result
export const VIEWER_TOOL_META = { ui: { resourceUri: VIEWER_URI } }

// The host's CSP for the viewer: nothing to fetch or load (it is one inline document, and reads through
// the host), and frames only from the server that serves pages
export function viewerMeta() {
  const frameDomains = [new URL(env.appUrl).origin]
  if (env.contentOrigin) frameDomains.push(env.contentOrigin)
  return { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains }, prefersBorder: true } }
}

// What the viewer reads for a page, or null when it is missing or not this person's to open: the same
// answer either way, so a private page doesn't reveal it exists. Only the current version, which
// everyone who can open a page may see; a page reached only through a link's key isn't the person's own.
export async function viewPage(slug: string, viewer: Viewer) {
  const artifact = await findBySlug(slug)
  if (!artifact || !(await canView(artifact, viewer))) return null
  return {
    uri: pageUri(artifact.slug),
    mimeType: 'application/json',
    text: JSON.stringify(await pageView(artifact, viewer)),
  }
}

async function pageView(artifact: Artifact, viewer: Viewer) {
  return {
    id: artifact.slug,
    title: artifact.title,
    version: artifact.currentVersion,
    url: artifactUrl(artifact.slug),
    frame: await frameLink(viewer.id, artifact, artifact.currentVersion, viewer.workspace),
  }
}

// One self-contained document: no network of its own, no dependencies. Everything it shows is set
// through textContent and properties, never as HTML, and it frames only http(s) addresses.
export const VIEWER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The Artifact</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
html,body{margin:0}
body{font:13px/1.4 ui-sans-serif,system-ui,sans-serif;color:light-dark(#1c2b4b,#e6ebf5);background:light-dark(#fafbfd,#141a26)}
header{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid light-dark(#dde4ef,#2a3346)}
h1{flex:1;margin:0;font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.version{color:light-dark(#5b6b8c,#9aa7c2)}
a{color:light-dark(#3056d3,#8ea8ff);white-space:nowrap}
iframe{display:block;width:100%;height:560px;border:0;background:#fff}
p{margin:0;padding:16px 12px;color:light-dark(#5b6b8c,#9aa7c2)}
[hidden]{display:none!important}
</style>
</head>
<body>
<header hidden><h1></h1><span class="version"></span><a target="_blank" rel="noopener noreferrer">Open in The Artifact</a></header>
<iframe hidden sandbox="${FRAME_SANDBOX}" allow="fullscreen" referrerpolicy="no-referrer"></iframe>
<p>Loading the page…</p>
<script>
(() => {
  const header = document.querySelector('header')
  const heading = document.querySelector('h1')
  const version = document.querySelector('.version')
  const open = document.querySelector('a')
  const frame = document.querySelector('iframe')
  const status = document.querySelector('p')
  const pending = new Map()
  let nextId = 1
  let host = {}

  const send = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*')
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      send({ id, method, params })
    })
  const notify = (method, params) => send({ method, params })

  const say = (text) => {
    status.textContent = text
    status.hidden = false
  }
  const isWeb = (url) => {
    try {
      return ['http:', 'https:'].includes(new URL(url).protocol)
    } catch {
      return false
    }
  }
  const theme = (context) => {
    if (context && (context.theme === 'light' || context.theme === 'dark')) document.documentElement.style.colorScheme = context.theme
  }
  const resize = () => {
    const box = document.documentElement.getBoundingClientRect()
    notify('ui/notifications/size-changed', { width: Math.ceil(box.width), height: Math.ceil(box.height) })
  }

  const showHeader = (page) => {
    heading.textContent = page.title || ''
    version.textContent = page.version ? 'Version ' + page.version : ''
    if (isWeb(page.url)) open.href = page.url
    open.hidden = !isWeb(page.url)
    header.hidden = false
  }

  async function show(result) {
    const published = result && !result.isError ? result.structuredContent : null
    if (!published || typeof published.id !== 'string') return say('There is no page to show.')
    showHeader(published)
    try {
      const read = await request('resources/read', { uri: 'artifact://' + encodeURIComponent(published.id) + '/view' })
      const page = JSON.parse(read.contents[0].text)
      if (!isWeb(page.frame)) throw new Error('No address to open')
      showHeader(page)
      frame.title = page.title || 'Page'
      frame.src = page.frame
      frame.hidden = false
      status.hidden = true
    } catch {
      say("This page can't be shown here. Open it in The Artifact instead.")
    }
  }

  open.addEventListener('click', (event) => {
    if (!host.openLinks || !open.href) return
    event.preventDefault()
    request('ui/open-link', { url: open.href }).catch(() => window.open(open.href, '_blank', 'noopener'))
  })

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return
    const message = event.data
    if (!message || message.jsonrpc !== '2.0') return
    if (message.method === undefined) {
      const waiting = pending.get(message.id)
      if (!waiting) return
      pending.delete(message.id)
      if (message.error) waiting.reject(message.error)
      else waiting.resolve(message.result)
      return
    }
    if (message.method === 'ui/notifications/tool-result') show(message.params)
    else if (message.method === 'ui/notifications/tool-cancelled') say('There is no page to show.')
    else if (message.method === 'ui/notifications/host-context-changed') theme(message.params)
    else if (message.id !== undefined) {
      if (message.method === 'ui/resource-teardown' || message.method === 'ping') send({ id: message.id, result: {} })
      else send({ id: message.id, error: { code: -32601, message: 'Method not found' } })
    }
  })

  new ResizeObserver(resize).observe(document.body)
  request('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'The Artifact', version: '1' },
    appCapabilities: { availableDisplayModes: ['inline'] },
  }).then((result) => {
    host = (result && result.hostCapabilities) || {}
    theme(result && result.hostContext)
    notify('ui/notifications/initialized', {})
  }, () => say("This client can't show pages here."))
})()
</script>
</body>
</html>
`
