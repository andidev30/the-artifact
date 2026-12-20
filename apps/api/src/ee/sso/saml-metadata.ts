import { X509Certificate } from 'node:crypto'
import { DOMParser } from '@xmldom/xmldom'
import { log } from '../../log.js'
import { idpRequest } from './idp-requests.js'

// Reads what signing in needs from an IdP's SAML metadata: its entity id, where to send people
// (the HTTP-Redirect SingleSignOnService) and the certificates it signs with. The admin supplies the
// metadata, and nothing here trusts it further than that: assertions are still checked against these
// certificates by node-saml on every sign-in.

const MD = 'urn:oasis:names:tc:SAML:2.0:metadata'
const DS = 'http://www.w3.org/2000/09/xmldsig#'
const REDIRECT = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect'
export const MAX_METADATA_BYTES = 1024 * 1024
const TOO_LARGE = 'This metadata is larger than 1 MB. Check that it is the right file.'

export type IdpMetadata = { entityId: string; ssoUrl: string; certificates: string[] }

type Result = { ok: true; value: IdpMetadata } | { ok: false; error: string }

const NOT_METADATA = 'This is not SAML metadata from an identity provider. Copy the whole XML file, starting with <EntityDescriptor.'

function children(parent: Element, ns: string, name: string): Element[] {
  const out: Element[] = []
  for (let n = parent.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && (n as Element).namespaceURI === ns && (n as Element).localName === name) out.push(n as Element)
  }
  return out
}

export function parseIdpMetadata(xml: string): Result {
  const text = xml.trim()
  if (!text) return { ok: false, error: NOT_METADATA }
  if (Buffer.byteLength(text) > MAX_METADATA_BYTES) return { ok: false, error: TOO_LARGE }
  // Metadata never needs a DTD; refusing one rules out entity tricks before parsing
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return { ok: false, error: NOT_METADATA }

  let doc: Document
  const problems: string[] = []
  try {
    // A fatal error throws a ParseError; errors are collected too, so a document xmldom could only
    // half read is refused. Warnings are let through.
    doc = new DOMParser({
      onError: (level, message) => {
        if (level !== 'warning') problems.push(message)
      },
    }).parseFromString(text, 'text/xml') as unknown as Document
  } catch {
    return { ok: false, error: NOT_METADATA }
  }
  const root = doc?.documentElement
  if (problems.length || !root || root.namespaceURI !== MD) return { ok: false, error: NOT_METADATA }

  // A single EntityDescriptor, or the first one with an IdP role inside an EntitiesDescriptor
  const entities = root.localName === 'EntityDescriptor' ? [root] : root.localName === 'EntitiesDescriptor' ? children(root, MD, 'EntityDescriptor') : []
  const entity = entities.find((e) => children(e, MD, 'IDPSSODescriptor').length > 0)
  if (!entity) return { ok: false, error: 'This metadata has no identity provider in it. Use the metadata of your IdP’s app, not of this server.' }

  const entityId = entity.getAttribute('entityID')?.trim() ?? ''
  if (!entityId) return { ok: false, error: NOT_METADATA }
  const idp = children(entity, MD, 'IDPSSODescriptor')[0]

  const sso = children(idp, MD, 'SingleSignOnService').find((s) => s.getAttribute('Binding') === REDIRECT)
  const ssoUrl = sso?.getAttribute('Location')?.trim() ?? ''
  let url: URL | null = null
  try {
    url = new URL(ssoUrl)
  } catch {
    url = null
  }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    return { ok: false, error: 'This metadata has no sign-in address for the HTTP-Redirect binding, which this server uses.' }
  }

  const certificates: string[] = []
  for (const key of children(idp, MD, 'KeyDescriptor')) {
    const use = key.getAttribute('use')
    if (use && use !== 'signing') continue
    for (const info of children(key, DS, 'KeyInfo')) {
      for (const data of children(info, DS, 'X509Data')) {
        for (const cert of children(data, DS, 'X509Certificate')) {
          const body = (cert.textContent ?? '').replace(/\s+/g, '')
          if (!body || certificates.includes(body)) continue
          try {
            new X509Certificate(Buffer.from(body, 'base64'))
          } catch {
            return { ok: false, error: 'A signing certificate in this metadata can’t be read. Download the metadata again.' }
          }
          certificates.push(body)
        }
      }
    }
  }
  if (!certificates.length) return { ok: false, error: 'This metadata has no signing certificate, so sign-ins from it can’t be checked.' }
  return { ok: true, value: { entityId, ssoUrl: url.toString(), certificates } }
}

export const METADATA_URL_FAILED = 'This server couldn’t read SAML metadata from this address. Check the address, or paste the XML instead.'

// Metadata from the IdP's metadata URL, fetched when the admin saves the connection. Every way it can
// fail reads the same, so the form can't be used to find out which hosts and ports answer; the log
// has the reason.
export async function fetchIdpMetadata(address: string): Promise<{ ok: true; xml: string } | { ok: false; error: string }> {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return { ok: false, error: 'Enter the metadata URL, starting with https://.' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, error: 'Enter the metadata URL, starting with https://.' }
  const failed = { ok: false as const, error: METADATA_URL_FAILED }
  try {
    const res = await idpRequest(url, {
      headers: { accept: 'application/samlmetadata+xml, application/xml, text/xml' },
      timeoutMs: 10_000,
      maxBytes: MAX_METADATA_BYTES,
    })
    if (!res.ok) {
      log.warn('SAML metadata download failed', { url: url.toString(), status: res.status })
      return failed
    }
    return { ok: true, xml: await res.text() }
  } catch (err) {
    log.warn('SAML metadata download failed', { url: url.toString(), reason: err instanceof Error ? err.message : String(err) })
    return failed
  }
}

export function pem(body: string): string {
  return `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/g)?.join('\n') ?? body}\n-----END CERTIFICATE-----\n`
}
