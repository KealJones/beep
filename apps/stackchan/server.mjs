import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { expressions, poses, validateAction } from './mod/actions.js'

const port = Number(process.env.BEEP_STACKCHAN_PORT || 8787)
const origin = `http://127.0.0.1:${port}`
const model = process.env.BEEP_STACKCHAN_MODEL || 'gemma4:e2b'
const robotUrl = process.env.BEEP_STACKCHAN_DEVICE
const robotToken = process.env.BEEP_STACKCHAN_TOKEN
if (robotUrl && !robotToken) throw new Error('Set BEEP_STACKCHAN_TOKEN when using a physical robot.')

const tool = (name, description, key, values) => ({
  type: 'function',
  function: {
    name, description,
    parameters: {
      type: 'object', required: [key], additionalProperties: false,
      properties: { [key]: { type: 'string', ...(values && { enum: values }) } },
    },
  },
})
const tools = [
  tool('speak', 'Say one short conversational reply aloud.', 'text'),
  tool('set_expression', 'Change the expression on your face.', 'expression', expressions),
  tool('move_head', 'Turn your head or nod.', 'pose', Object.keys(poses)),
]
const personality = 'You are Beep, a tiny, earnest, slightly dopey desktop robot. You have deadpan timing and get pleased by very small accomplishments. Use set_expression and move_head when they fit the moment or the user asks. Put gestures before speech. Say one short natural reply via speak, unless asked to stay silent. Only use the provided tools for actions.'

async function* respond(history, signal) {
  const response = await fetch('http://127.0.0.1:11434/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal,
    body: JSON.stringify({
      model, stream: true, think: false, tools,
      messages: [{ role: 'system', content: personality }, ...history],
      options: { num_ctx: 4096, num_predict: 256, temperature: 0.4 },
    }),
  }).catch(error => {
    if (signal.aborted) throw error
    throw new Error('Could not reach Ollama. Open Ollama or run ollama serve.')
  })
  if (!response.ok) throw new Error(`Ollama ${response.status}: ${(await response.text()).slice(0, 240)}`)

  let pending = ''
  let reply = ''
  let heard = false
  let done = false
  let count = 0
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk
    const lines = pending.split('\n')
    pending = lines.pop()
    for (const line of lines) {
      if (!line.trim()) continue
      const packet = JSON.parse(line)
      if (packet.error) throw new Error(packet.error)
      reply += packet.message?.content || ''
      for (const { function: call } of packet.message?.tool_calls || []) {
        const action = validateAction(call.name, call.arguments)
        if (!action || count >= 8 || (heard && action.name === 'speak')) continue
        count++
        heard ||= action.name === 'speak'
        yield action
      }
      done ||= packet.done === true
    }
  }
  if (!done) throw new Error('Ollama stopped before completing the reply.')
  if (!heard && reply.trim()) yield validateAction('speak', { text: reply })
  if (!count && !reply.trim()) throw new Error('The model returned no usable actions.')
}

const files = new Map([
  ['/', ['web/index.html', 'text/html']],
  ['/companion.js', ['web/companion.js', 'text/javascript']],
  ['/style.css', ['web/style.css', 'text/css']],
  ['/actions.mjs', ['mod/actions.js', 'text/javascript']],
])
let busy = false

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (req.headers.host !== `127.0.0.1:${port}`) return res.writeHead(403).end()
  const file = files.get(req.url)
  if (file && req.method === 'GET') {
    try {
      const data = await readFile(new URL(file[0], import.meta.url))
      res.writeHead(200, { 'content-type': file[1] }).end(data)
    } catch {
      res.writeHead(500).end('Could not load the preview.')
    }
    return
  }
  if (req.url !== '/turn' || req.method !== 'POST') return res.writeHead(404).end()
  if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') {
    return res.writeHead(403).end()
  }
  if (busy) return res.writeHead(409).end('Beep is finishing another turn.')
  busy = true
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 90_000)
  res.on('close', () => controller.abort())
  try {
    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > 20_000) return res.writeHead(413).end()
    }
    let history
    try { history = JSON.parse(body) } catch { return res.writeHead(400).end('Invalid JSON.') }
    if (!Array.isArray(history) || history.length > 13 || history.at(-1)?.role !== 'user' ||
      history.some(item => !['user', 'assistant'].includes(item?.role) ||
        typeof item.content !== 'string' || item.content.length > 1000)) {
      return res.writeHead(400).end('Invalid chat history.')
    }
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.flushHeaders()
    for await (const action of respond(history, controller.signal)) {
      res.write(JSON.stringify({ action, device: Boolean(robotUrl) }) + '\n')
      if (robotUrl) {
        const result = await fetch(new URL('/beep/action', robotUrl), {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + robotToken },
          body: JSON.stringify(action),
          signal: controller.signal,
          redirect: 'error',
        })
        if (!result.ok || !(await result.json()).ok) throw new Error('Stack-chan rejected the action.')
      }
    }
    res.end()
  } catch (error) {
    if (!res.destroyed) {
      if (!res.headersSent) res.writeHead(500)
      res.end(JSON.stringify({ error: controller.signal.aborted ? 'Beep timed out.' : error.message }) + '\n')
    }
  } finally {
    clearTimeout(timeout)
    busy = false
  }
})
server.listen(port, '127.0.0.1', () => console.log(`Beep companion at ${origin} · ${model}`))
