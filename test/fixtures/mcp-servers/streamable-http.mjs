#!/usr/bin/env node
/**
 * Minimal test-only MCP Streamable HTTP server.
 *
 * The Supervisor owns this as one detached helper child. It listens on
 * 127.0.0.1:0, writes one listen-ready record to stdout and appends only its
 * own protocol facts (action/connection id, session id) to the private log.
 * It never records headers or credentials.
 *
 * argv: <log-path>
 * control: one `close` line on stdin stops accepting, closes idle connections
 * and exits 0 after the real server close callback. SIGTERM uses the same
 * path. There is no arbitrary request or command channel.
 */

import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'

const logPath = process.argv[2]

function record(event, extra = {}) {
  if (logPath === undefined || logPath === '') return
  appendFileSync(logPath, `${JSON.stringify({ event, pid: process.pid, time: Date.now(), ...extra })}\n`)
}

const sessions = new Map()

function tools() {
  return [{ name: 'echo', description: 'Echo a message', inputSchema: { type: 'object', properties: { message: { type: 'string' } } } }]
}

function reply(message, sessionId) {
  if (message === null || typeof message !== 'object' || message.id === undefined) return undefined
  switch (message.method) {
    case 'initialize':
      record('initialize', { sessionId, connectionId: sessionId })
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'mcp-streamable-http', version: '1.0.0' },
        },
      }
    case 'ping':
      return { jsonrpc: '2.0', id: message.id, result: {} }
    case 'tools/list':
      record('tools/list', { sessionId })
      return { jsonrpc: '2.0', id: message.id, result: { tools: tools() } }
    case 'tools/call':
      record('tools/call', { sessionId, name: message.params?.name ?? null })
      return { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } }
    default:
      return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } }
  }
}

const socketSessions = new WeakMap()

function rememberSessionSocket(socket, sessionId) {
  let ids = socketSessions.get(socket)
  if (ids === undefined) {
    ids = new Set()
    socketSessions.set(socket, ids)
  }
  ids.add(sessionId)
}

const server = createServer((req, res) => {
  if (req.method === 'GET') {
    record('get-rejected')
    res.writeHead(405, { 'content-type': 'application/json' }).end('{"error":"no sse"}')
    return
  }
  if (req.method === 'DELETE') {
    const sessionId = req.headers['mcp-session-id']
    record('delete', { sessionId: typeof sessionId === 'string' ? sessionId : null })
    if (typeof sessionId === 'string') sessions.delete(sessionId)
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    return
  }
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    let parsed
    try {
      parsed = JSON.parse(body)
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"bad json"}')
      return
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed]
    const initialize = messages.some(message => message?.method === 'initialize')
    const headerSession = req.headers['mcp-session-id']
    if (initialize && (typeof headerSession !== 'string' || !sessions.has(headerSession))) {
      const sessionId = `mcp-http-${randomUUID()}`
      sessions.set(sessionId, { createdAt: Date.now() })
      rememberSessionSocket(req.socket, sessionId)
      record('session-open', { sessionId })
      const initReply = reply(messages.find(message => message?.method === 'initialize'), sessionId)
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': sessionId,
      }).end(JSON.stringify(initReply))
      return
    }
    const sessionId = typeof headerSession === 'string' ? headerSession : null
    if (sessionId !== null) {
      rememberSessionSocket(req.socket, sessionId)
      record('request', { sessionId, method: messages.map(message => message?.method ?? null) })
    }
    const responses = messages.map(message => reply(message, sessionId)).filter(Boolean)
    if (responses.length === 0) {
      res.writeHead(202, { 'content-type': 'application/json' }).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(responses.length === 1 ? responses[0] : responses))
  })
})

let closing = false

function shutdown(reason) {
  if (closing) return
  closing = true
  record('shutdown', { reason })
  const timeout = setTimeout(() => {
    record('shutdown-timeout')
    process.exit(1)
  }, 5_000)
  server.close(() => {
    clearTimeout(timeout)
    record('closed')
    process.exit(0)
  })
  // Drop keep-alive sockets so close() settles on the real owner, never on
  // the timeout above.
  server.closeIdleConnections()
  server.closeAllConnections()
}

createInterface({ input: process.stdin }).on('line', line => {
  if (line.trim() === 'close') shutdown('control')
})
process.on('SIGTERM', () => shutdown('sigterm'))

server.on('connection', socket => {
  socket.on('close', () => {
    const ids = socketSessions.get(socket)
    if (ids === undefined) return
    for (const sessionId of ids) record('session-socket-close', { sessionId })
  })
})

server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  const url = `http://127.0.0.1:${String(address.port)}/mcp`
  record('listening', { url })
  process.stdout.write(`${JSON.stringify({ op: 'mcp-http-fixture', state: 'listening', url, pid: process.pid })}\n`)
})
