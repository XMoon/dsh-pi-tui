#!/usr/bin/env node
/**
 * Minimal test-only MCP stdio server.
 *
 * The real DSH MCP SDK owns the child process, its stdin/stdout transport and
 * the connection lifecycle. This fixture only answers the protocol so a case
 * can observe the Host's own initialize/tools/list/tools/call path. It never
 * spawns a descendant and never writes product state.
 *
 * argv: <mode> <log-path>
 *   healthy    answers initialize/ping/tools/list/tools/call, exits 0 on EOF
 *   fail       exits 1 immediately
 *   give-up    answers initialize, then drops the transport and exits 1
 *   nonclosing answers and ignores EOF/SIGTERM, keeping the event loop alive
 *
 * Every start/initialize/tools event appends one JSON line to the private log
 * so the case can bind the Host's real connection identity to this process.
 */

import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const mode = process.argv[2]
const logPath = process.argv[3]
const startedAt = Date.now()

function record(event, extra = {}) {
  if (logPath === undefined || logPath === '') return
  appendFileSync(logPath, `${JSON.stringify({ event, mode, pid: process.pid, time: Date.now(), ...extra })}\n`)
}

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

record('start', { argv: process.argv.slice(2), startedAt })

if (mode === 'fail') {
  record('exit', { code: 1, reason: 'fail-mode' })
  process.exit(1)
}

const tools = [{ name: 'echo', description: 'Echo a message', inputSchema: { type: 'object', properties: { message: { type: 'string' } } } }]

const input = createInterface({ input: process.stdin })
input.on('line', line => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message === null || typeof message !== 'object' || message.id === undefined) return
  switch (message.method) {
    case 'initialize':
      record('initialize', { protocolVersion: message.params?.protocolVersion ?? null })
      if (mode === 'give-up') {
        // A real refusal at the initialization boundary: the generation never
        // opens, so the bounded reconnect budget is the ONLY failure source
        // (distinct from the non-closing cleanup class).
        record('disconnect', { reason: 'give-up-refused' })
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'fixture give-up' } })
        setTimeout(() => process.exit(0), 10)
        return
      }
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: `mcp-stdio-${mode}`, version: '1.0.0' },
        },
      })
      return
    case 'ping':
      send({ jsonrpc: '2.0', id: message.id, result: {} })
      return
    case 'tools/list':
      record('tools/list')
      send({ jsonrpc: '2.0', id: message.id, result: { tools } })
      return
    case 'tools/call':
      record('tools/call', { name: message.params?.name ?? null })
      send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } })
      return
    default:
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } })
  }
})

if (mode === 'nonclosing') {
  // A real transport that never closes: EOF and TERM are deliberately ignored
  // so the official manager's bounded close/cleanup has to classify the
  // outcome. The Host group owner remains the reclaim path.
  process.stdin.on('end', () => record('eof-ignored'))
  process.on('SIGTERM', () => record('sigterm-ignored'))
  setInterval(() => {}, 1_000)
} else {
  process.stdin.on('end', () => {
    record('eof')
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    record('sigterm')
    process.exit(0)
  })
}
