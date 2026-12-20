import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

// A stand-in for an OpenAI-compatible model server, for tests: answers /v1/chat/completions with
// what the test scripted, streamed or not as asked, and records every request.

export type FakeRequest = { path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }

// What to answer one request: a tool call, plain text, or an error status
export type FakeReply = { toolCall: { name: string; args: Record<string, unknown> } } | { text: string } | { status: number }

export type FakeLlm = {
  url: string
  requests: FakeRequest[]
  // Decides each answer; by default it calls the first tool offered, then answers "Done." once a tool result is in
  reply: (req: FakeRequest) => FakeReply
  close: () => Promise<void>
}

export function defaultReply(req: FakeRequest): FakeReply {
  const messages = (req.body.messages ?? []) as { role: string }[]
  const tools = (req.body.tools ?? []) as { function: { name: string } }[]
  if (tools.length && messages.at(-1)?.role !== 'tool') return { toolCall: { name: tools[0].function.name, args: {} } }
  return { text: 'Done.' }
}

const base = (model: unknown) => ({ id: 'chatcmpl-test', created: Math.floor(Date.now() / 1000), model: String(model ?? 'test') })

export async function startFakeLlm(port = 0): Promise<FakeLlm> {
  const fake: FakeLlm = { url: '', requests: [], reply: defaultReply, close: async () => {} }
  const server: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>
      const request = { path: req.url ?? '', headers: req.headers, body }
      fake.requests.push(request)
      // For a check that the server is up
      if (req.url === '/v1/models') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"object":"list","data":[]}')
      if (req.url !== '/v1/chat/completions') return res.writeHead(404).end('{"error":{"message":"not found"}}')
      const reply = fake.reply(request)
      if ('status' in reply) return res.writeHead(reply.status, { 'content-type': 'application/json' }).end('{"error":{"message":"scripted failure"}}')
      const toolCalls =
        'toolCall' in reply
          ? [{ id: 'call_1', type: 'function', function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.args) } }]
          : null
      const finish = toolCalls ? 'tool_calls' : 'stop'
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(
          JSON.stringify({
            ...base(body.model),
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'text' in reply ? reply.text : null, tool_calls: toolCalls ?? undefined },
                finish_reason: finish,
              },
            ],
            usage,
          }),
        )
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (chunk: unknown) => res.write(`data: ${JSON.stringify({ ...base(body.model), object: 'chat.completion.chunk', ...(chunk as object) })}\n\n`)
      if ('text' in reply) for (const word of reply.text.split(/(?<= )/)) send({ choices: [{ index: 0, delta: { role: 'assistant', content: word } }] })
      else send({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: toolCalls?.map((t, index) => ({ index, ...t })) } }] })
      send({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  fake.close = () => new Promise((resolve) => server.close(() => resolve()))
  return fake
}
