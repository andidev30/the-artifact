import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { APICallError, generateText, type LanguageModel, tool } from 'ai'
import { z } from 'zod'
import { env } from '../env.js'
import { fetchOutbound, isPublicAddress, OutboundError } from '../network.js'

// Talking to the model server a workspace chose (any OpenAI-compatible chat completions API). Its
// address is typed by a workspace admin, so every request goes through fetchOutbound: public
// addresses only, after resolving the name and pinned to the checked address, no redirects. An
// operator lets private ones through by name with AI_ALLOWED_HOSTS (a local Ollama, a model server
// inside the company network).

export const MAX_BASE_URL_LENGTH = 500
export const MAX_MODEL_LENGTH = 200

// Wait this long for a first answer, and between two pieces of a streamed one: a local model may
// need a while to load
const TIMEOUT_MS = 120_000
const MAX_ANSWER_BYTES = 20 * 1024 * 1024

const defaultPort = (url: URL) => url.port || (url.protocol === 'https:' ? '443' : '80')

// Whether the operator allowed this host (and port) to be private
export function allowedPrivateHost(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return env.ai.allowedHosts.some((a) => a.host === host && (a.port === null || a.port === defaultPort(url)))
}

// A base URL a workspace may save: https (http only to a host the operator allowed), no user name or
// password, no query. Kept without a trailing slash; the provider adds /chat/completions.
export function checkBaseUrl(value: unknown): { url: string } | { error: string } {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return { error: 'Enter the address of the model server.' }
  if (raw.length > MAX_BASE_URL_LENGTH) return { error: `Keep the address under ${MAX_BASE_URL_LENGTH} characters.` }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { error: 'Enter a full address, such as https://api.openai.com/v1.' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { error: 'Enter a full address, such as https://api.openai.com/v1.' }
  if (url.username || url.password) return { error: 'Leave the user name and password out of the address. Put the key in API key.' }
  if (url.search || url.hash) return { error: 'Leave the query out of the address.' }
  if (url.protocol === 'http:' && !allowedPrivateHost(url)) return { error: 'Use an https:// address.' }
  return { url: url.href.replace(/\/+$/, '') }
}

function headersOf(headers: HeadersInit | undefined): Record<string, string> {
  return Object.fromEntries(new Headers(headers).entries())
}

// The fetch the AI SDK uses: every request to the model server goes out through fetchOutbound
export function modelFetch(base: URL): typeof fetch {
  const allowPrivate = allowedPrivateHost(base)
  const allow = (ip: string) => allowPrivate || isPublicAddress(ip)
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    // The SDK only builds addresses under the base URL; anything else is refused rather than sent
    if (url.origin !== base.origin) throw new OutboundError('The address could not be reached.')
    const body = init?.body
    if (body !== undefined && body !== null && typeof body !== 'string') throw new OutboundError('The request could not be sent.')
    return fetchOutbound(url, {
      method: init?.method ?? 'GET',
      headers: headersOf(init?.headers),
      body: body ?? undefined,
      allow,
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_ANSWER_BYTES,
      signal: init?.signal ?? undefined,
      stream: true,
    })
  }) as typeof fetch
}

export type ModelSettings = { baseUrl: string; model: string; apiKey: string | null }

export function languageModel(s: ModelSettings): LanguageModel {
  const base = new URL(s.baseUrl)
  const provider = createOpenAICompatible({
    name: 'workspace',
    baseURL: s.baseUrl,
    ...(s.apiKey ? { apiKey: s.apiKey } : {}),
    fetch: modelFetch(base),
    includeUsage: true,
  })
  return provider.chatModel(s.model)
}

// What went wrong, for the people using the editor: never the key, and nothing from the server's
// answer beyond its status, since a hostile server could put anything there
// images: the request was for the model that describes images, which needs no tools
export function describeModelError(err: unknown, model: string, images = false): string {
  const cause = err instanceof Error && err.cause ? err.cause : null
  if (err instanceof OutboundError || cause instanceof OutboundError) {
    const e = (err instanceof OutboundError ? err : cause) as OutboundError
    return e.message === 'The answer is too large.' ? 'The model server sent too long an answer.' : 'The model server could not be reached.'
  }
  if (APICallError.isInstance(err)) {
    const status = err.statusCode ?? 0
    if (status === 401 || status === 403) return 'The model server refused the API key.'
    if (status === 404) return `The model server has no model named “${model}”, or the address is wrong.`
    if (status === 429) return 'The model server is busy, or the key has run out of quota. Try again later.'
    if (status === 400) return `The model server refused the request. Check that the model ${images ? 'reads images' : 'supports tools'}.`
    if (status >= 500) return `The model server had a problem (${status}). Try again later.`
    if (status) return `The model server answered ${status}.`
  }
  if (err instanceof Error && err.name === 'AbortError') return 'The model took too long to answer.'
  return 'The model server sent an answer the editor could not read.'
}

export type TestResult = { ok: true; tools: boolean } | { ok: false; error: string }

// One short request to check the address, key and model, and whether the model calls tools, which
// the editor needs to change pages
export async function testModel(s: ModelSettings): Promise<TestResult> {
  const model = languageModel(s)
  const abortSignal = AbortSignal.timeout(60_000)
  try {
    const result = await generateText({
      model,
      prompt: 'Call the ping tool once.',
      tools: { ping: tool({ description: 'Answers pong.', inputSchema: z.object({}), execute: async () => 'pong' }) },
      toolChoice: 'required',
      maxOutputTokens: 50,
      maxRetries: 0,
      abortSignal,
    })
    if (result.toolCalls.length) return { ok: true, tools: true }
  } catch (err) {
    // Some servers refuse toolChoice outright; a plain request below tells that apart from a bad key
    if (!(APICallError.isInstance(err) && err.statusCode === 400)) return { ok: false, error: describeModelError(err, s.model) }
  }
  try {
    await generateText({ model, prompt: 'Answer with the word OK.', maxOutputTokens: 10, maxRetries: 0, abortSignal })
    return { ok: true, tools: false }
  } catch (err) {
    return { ok: false, error: describeModelError(err, s.model) }
  }
}
