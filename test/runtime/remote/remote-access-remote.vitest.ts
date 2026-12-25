/**
 * The Remote `RemoteAccessPort`: generation-fenced status and login-link calls
 * over the private `piTuiRemoteAccess` Client namespace.
 *
 * @module @xmoon76/dsh-pi-tui/test/runtime/remote/remote-access-remote
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  RemoteRemoteAccessPort,
  type RemoteRemoteAccessNamespace,
} from '../../../src/runtime/remote/remote-access-remote.ts'
import { SupersededReadError } from '../../../src/runtime/read-error.ts'
import type { RemoteAccessStatus } from '../../../src/runtime/remote-access-port.ts'
import type { RemoteConnectionGeneration } from '../../../src/runtime/remote/session-reader-remote.ts'

function generationSource(initial: RemoteConnectionGeneration | undefined) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next: RemoteConnectionGeneration | undefined) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    listeners: () => listeners.size,
  }
}

const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value })

function nextGeneration(): RemoteConnectionGeneration {
  return { id: Symbol('generation') } as unknown as RemoteConnectionGeneration
}

const STATUS: RemoteAccessStatus = {
  bindHost: '127.0.0.1',
  port: 3081,
  listenOrigin: 'http://127.0.0.1:3081',
  publicUrl: '',
  trustedHosts: [],
  advertisedBaseUrl: 'http://127.0.0.1:3081/',
  reachability: 'local-only',
  webserverOverridden: false,
}

function namespace(overrides: Partial<RemoteRemoteAccessNamespace> = {}) {
  const calls: Array<[string, unknown]> = []
  const face: RemoteRemoteAccessNamespace = {
    getStatus: async () => {
      calls.push(['getStatus', undefined])
      return ok(STATUS)
    },
    getLoginUrl: async request => {
      calls.push(['getLoginUrl', request])
      return ok({ url: 'http://127.0.0.1:3081/?token=secret' })
    },
    ...overrides,
  }
  return { face, calls }
}

test('getStatus and getLoginUrl are generation-fenced and forward the request', async () => {
  const generation = generationSource(nextGeneration())
  const source = namespace()
  const port = new RemoteRemoteAccessPort(source.face, generation)
  assert.deepEqual(await port.getStatus(), STATUS)
  assert.deepEqual(await port.getLoginUrl({ baseUrl: 'https://proxy.example/ui/' }),
    { url: 'http://127.0.0.1:3081/?token=secret' })
  assert.deepEqual(source.calls, [
    ['getStatus', undefined],
    ['getLoginUrl', { baseUrl: 'https://proxy.example/ui/' }],
  ])
})

test('a disconnected or unmounted namespace is a definite failure, never a fake status', async () => {
  await assert.rejects(
    new RemoteRemoteAccessPort(namespace().face, generationSource(undefined)).getStatus(),
    /not connected to a Host/u,
  )
  await assert.rejects(
    new RemoteRemoteAccessPort(undefined, generationSource(nextGeneration())).getStatus(),
    /piTuiRemoteAccess Remote namespace is not mounted/u,
  )
})

test('expectedGeneration refuses BEFORE dispatch when the Host was replaced', async () => {
  const observed = nextGeneration()
  const generation = generationSource(observed)
  const source = namespace()
  const port = new RemoteRemoteAccessPort(source.face, generation)
  generation.set(nextGeneration())
  await assert.rejects(port.getLoginUrl(undefined, observed), SupersededReadError)
  assert.deepEqual(source.calls, [], 'zero Host dispatch')
  assert.deepEqual(await port.getLoginUrl(undefined, generation.getSnapshot()), {
    url: 'http://127.0.0.1:3081/?token=secret',
  })
  assert.equal(source.calls.length, 1)
})

test('a status reply carried by a replaced Host is superseded', async () => {
  const generation = generationSource(nextGeneration())
  const source = namespace({
    getStatus: async () => {
      generation.set(nextGeneration())
      return ok(STATUS)
    },
  })
  await assert.rejects(new RemoteRemoteAccessPort(source.face, generation).getStatus(), SupersededReadError)
})

test('currentGeneration/subscribeGeneration forward the ONE Connection authority', () => {
  const first = nextGeneration()
  const generation = generationSource(first)
  const port = new RemoteRemoteAccessPort(namespace().face, generation)
  assert.equal(port.currentGeneration(), first)
  let fired = 0
  const off = port.subscribeGeneration(() => { fired += 1 })
  generation.set(nextGeneration())
  assert.equal(fired, 1)
  assert.equal(generation.listeners(), 1)
  off()
  assert.equal(generation.listeners(), 0, 'the unsubscribe was returned')
})
