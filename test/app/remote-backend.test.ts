/**
 * Assembly tests for the experimental Remote `Backend` (M3-3B): `kind` is
 * `'remote'`, the capability set is EXACT (a capability exists only when its
 * port genuinely serves the semantic contract), every part is the very
 * instance handed in, and `BackendKind` accepts `'remote'` without changing
 * the Direct production default.
 * @module @xmoon76/dsh-pi-tui/remote-backend.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { CAPABILITIES, DIRECT_IMPLEMENTED_CAPABILITIES, REMOTE_IMPLEMENTED_CAPABILITIES } from '../../src/runtime/capability.ts'
import { createRemoteBackend, type RemoteBackendParts } from '../../src/runtime/remote/backend-remote.ts'
import { createRemoteBackendRuntime } from '../../src/app/remote/runtime.ts'
import type { BackendKind } from '../../src/runtime/backend.ts'

test('the Remote backend advertises exactly its implemented capabilities', () => {
  const parts: RemoteBackendParts = {
    subagent: {} as RemoteBackendParts['subagent'],
    sessionReader: {} as RemoteBackendParts['sessionReader'],
    pendingInputReader: {} as RemoteBackendParts['pendingInputReader'],
    sessionWriter: {} as RemoteBackendParts['sessionWriter'],
    sessionLifecycle: {} as RemoteBackendParts['sessionLifecycle'],
    interaction: {} as RemoteBackendParts['interaction'],
    catalog: {} as RemoteBackendParts['catalog'],
    config: {} as RemoteBackendParts['config'],
    hostFile: {} as RemoteBackendParts['hostFile'],
    sessionArchive: {} as RemoteBackendParts['sessionArchive'],
    sessionMarkdown: {} as RemoteBackendParts['sessionMarkdown'],
    hostCommand: {} as RemoteBackendParts['hostCommand'],
    pluginManager: {} as RemoteBackendParts['pluginManager'],
    jobObservation: {} as RemoteBackendParts['jobObservation'],
    hostUserShell: {} as RemoteBackendParts['hostUserShell'],
    hostShellCompletion: {} as RemoteBackendParts['hostShellCompletion'],
    deliveredFileRead: {} as RemoteBackendParts['deliveredFileRead'],
    webAccess: {} as RemoteBackendParts['webAccess'],
    acpAccess: {} as RemoteBackendParts['acpAccess'],
    sessionWorkspaceFacts: {} as RemoteBackendParts['sessionWorkspaceFacts'],
    schedule: {} as RemoteBackendParts['schedule'],
    hostDirectoryBrowse: {} as RemoteBackendParts['hostDirectoryBrowse'],
    sessionPolicy: {} as RemoteBackendParts['sessionPolicy'],
    teamMode: {} as RemoteBackendParts['teamMode'],
    teamBoard: {} as RemoteBackendParts['teamBoard'],
    mcpServers: {} as RemoteBackendParts['mcpServers'],
    cuaAccess: {} as RemoteBackendParts['cuaAccess'],
  }
  const backend = createRemoteBackend(parts)
  assert.equal(backend.kind, 'remote')
  assert.deepEqual([...backend.capabilities].sort(), [...REMOTE_IMPLEMENTED_CAPABILITIES].sort())
  // Every advertised capability must be a real vocabulary entry, and the set
  // must be exactly the vocabulary (every M3-3B port is served).
  assert.deepEqual([...REMOTE_IMPLEMENTED_CAPABILITIES].sort(), [...CAPABILITIES].sort())
  // Identity: each adapter instance is the backend's provider (no wrapper).
  assert.equal(backend.config, parts.config)
  assert.equal(backend.interaction, parts.interaction)
  assert.equal(backend.sessionArchive, parts.sessionArchive)
  assert.equal(backend.sessionMarkdown, parts.sessionMarkdown)
  assert.equal(backend.schedule, parts.schedule, 'S5-PR4: the required Schedule port is the very adapter handed in')
  assert.equal(backend.hostDirectoryBrowse, parts.hostDirectoryBrowse,
    'Session Workspace PR1: the required directory-browse port is the very adapter handed in')
  assert.equal(backend.teamMode, parts.teamMode,
    'FR1: the required Team mode port is the very adapter handed in')
  assert.equal(backend.teamBoard, parts.teamBoard,
    'FR2: the required read-only Team board port is the very adapter handed in')
  assert.equal(backend.cuaAccess, parts.cuaAccess,
    'PR-5/MAC-09 v2: the required CUA access port is the very adapter handed in')
})

test('the split Remote backend forwards the root answer-capability read unchanged', () => {
  const eligible = [{ sessionId: 's1', kind: 'question' as const, live: true as const }]
  const parts: RemoteBackendParts = {
    subagent: {} as RemoteBackendParts['subagent'],
    sessionReader: {} as RemoteBackendParts['sessionReader'],
    pendingInputReader: {} as RemoteBackendParts['pendingInputReader'],
    sessionWriter: {} as RemoteBackendParts['sessionWriter'],
    sessionLifecycle: {} as RemoteBackendParts['sessionLifecycle'],
    interaction: {} as RemoteBackendParts['interaction'],
    catalog: {} as RemoteBackendParts['catalog'],
    config: {} as RemoteBackendParts['config'],
    hostFile: {} as RemoteBackendParts['hostFile'],
    sessionArchive: {} as RemoteBackendParts['sessionArchive'],
    sessionMarkdown: {} as RemoteBackendParts['sessionMarkdown'],
    hostCommand: {} as RemoteBackendParts['hostCommand'],
    pluginManager: {} as RemoteBackendParts['pluginManager'],
    jobObservation: {} as RemoteBackendParts['jobObservation'],
    hostUserShell: {} as RemoteBackendParts['hostUserShell'],
    hostShellCompletion: {} as RemoteBackendParts['hostShellCompletion'],
    deliveredFileRead: {} as RemoteBackendParts['deliveredFileRead'],
    webAccess: {} as RemoteBackendParts['webAccess'],
    acpAccess: {} as RemoteBackendParts['acpAccess'],
    sessionWorkspaceFacts: {} as RemoteBackendParts['sessionWorkspaceFacts'],
    schedule: {} as RemoteBackendParts['schedule'],
    hostDirectoryBrowse: {} as RemoteBackendParts['hostDirectoryBrowse'],
    sessionPolicy: {} as RemoteBackendParts['sessionPolicy'],
    teamMode: {} as RemoteBackendParts['teamMode'],
    teamBoard: {} as RemoteBackendParts['teamBoard'],
    mcpServers: {} as RemoteBackendParts['mcpServers'],
    cuaAccess: {} as RemoteBackendParts['cuaAccess'],
    forwardedAnswerEligibility: () => eligible,
  }
  const backend = createRemoteBackend(parts) as typeof parts
  assert.deepEqual(backend.forwardedAnswerEligibility?.(), eligible)
})

test('BackendKind accepts remote while Direct stays the production default', () => {
  const kind: BackendKind = 'remote'
  assert.equal(kind, 'remote')
  assert.deepEqual([...DIRECT_IMPLEMENTED_CAPABILITIES].sort(), [...CAPABILITIES].sort())
})

/** A minimal structural runtime for the assembly wiring/barrier proof: every
 *  adapter is constructed (its behavior is covered by its own suite), and the
 *  settings read is the observable fact this test needs. */
function fakeRuntime(settingsDescribe: () => Promise<unknown>): {
  runtime: never
  describeCalls: () => number
} {
  let describeCalls = 0
  // A STABLE generation object: the fence compares identity, so a fresh
  // object per read would (correctly) never commit.
  const generationIdentity = { id: 'gen-1' }
  const generation = { getSnapshot: () => generationIdentity, subscribe: () => () => {} }
  const projections = { faceOf: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }) }
  const runtime = {
    sessions: {
      list: { getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready' }), subscribe: () => () => {} },
      refresh: async () => {},
      search: async () => ({ ok: true, value: { items: [], hasMore: false } }),
      binding: () => ({ session: { projections } }),
      scopeOf: () => undefined,
      retain: () => { throw new Error('not needed') },
      create: async () => ({ ok: true, value: { sessionId: 's' } }),
      fork: async () => ({ ok: true, value: { sessionId: 'f' } }),
    },
    remote: {
      session: { modelCatalog: async () => ({ ok: true, value: { default: { provider: 'p', model: 'm' }, routableProviders: [], groups: [], failures: [] } }), selectModel: async () => ({ ok: true, value: { selected: { provider: 'p', model: 'm' } } }), create: async () => ({ ok: true, value: { sessionId: 's' } }) },
      llm: { discoverModels: async () => ({ ok: true, value: [] }), listConfigurableProviders: async () => ({ ok: true, value: [] }) },
      agentPresets: { list: async () => ({ ok: true, value: { presets: [] } }), select: async () => ({ ok: true, value: 'preset' }) },
      skills: { list: async () => ({ ok: true, value: { skills: [] } }) },
      fileReferences: { list: async () => ({ ok: true, value: [] }) },
      commands: { execute: async () => ({ ok: true, value: undefined }) },
      subagents: { prompt: async () => ({ ok: true, value: { messageId: 'm' } }), interruptByUser: async () => ({ ok: true, value: {} }) },
      userQuestions: { attachWait: () => Object.assign((async function* () {})(), { dispose: () => {} }), answer: async () => ({ ok: true, value: true }) },
      // M5-U-A: the passive read-authority faces the assembly hands the ONE
      // facts adapter. The assembly never calls them during construction.
      state: async () => ({ ok: true, value: { running: false, pendingInput: [] } }),
      projections: async () => ({ ok: true, value: null }),
      pluginManager: {},
      settings: {
        describe: async () => { describeCalls += 1; return settingsDescribe() },
        update: async () => ({ ok: true, value: {} }),
        replace: async () => ({ ok: true, value: {} }),
        mutate: async () => ({ ok: true, value: {} }),
      },
      credentials: { describe: async () => ({ ok: true, value: {} }), set: async () => ({ ok: true, value: undefined }), unset: async () => ({ ok: true, value: undefined }) },
      permissionPresets: { catalog: async () => ({ ok: true, value: { options: [] } }) },
      $on: () => () => {},
      // M5-U-A: the generated `workspace` namespace the ONE facts adapter
      // follows. It lives at the `remote` level, never under `session`.
      workspace: { follow: () => Object.assign((async function* () {})(), { dispose: () => {} }) },
    },
    jobs: { state: { getSnapshot: () => ({ rows: {}, observed: {} }), subscribe: () => () => {} }, watchRows: () => () => {}, observe: () => () => {} },
    connection: { generation },
  }
  return { runtime: runtime as never, describeCalls: () => describeCalls }
}

test('the assembly performs the config FIRST mirror read as its readiness barrier', async () => {
  const fake = fakeRuntime(async () => ({
    ok: true,
    value: { writable: true, hasDocument: true, namespaces: [{ ns: 'pi-tui-preferences', value: { theme: 'auto' }, revision: 1, applies: 'live', secrets: [], autoGenerate: false, schema: {} }] },
  }))
  const runtime = await createRemoteBackendRuntime({
    runtime: fake.runtime,
    promptSerializer: { preflight: () => ({ kind: 'unsupported', reason: 'test' }), serialize: async () => ({ kind: 'unsupported', reason: 'test' }) },
    fetch: async () => new Response(null, { status: 404 }),
  })
  assert.equal(fake.describeCalls(), 1, 'the initial read happened exactly once during construction')
  assert.equal(runtime.backend.kind, 'remote')
  const config = runtime.backend.config as unknown as { readiness(): string; lastRefreshFailure(): unknown; tuiSettings?: unknown }
  assert.equal(config.readiness(), 'ready')
  assert.equal(config.lastRefreshFailure(), undefined)
  assert.ok(config.tuiSettings !== undefined, 'the tui-app namespace is readable right after construction')
  runtime.dispose()
})

test('a failing config first read is recorded and still yields a backend (never fabricated values)', async () => {
  const fake = fakeRuntime(async () => ({ ok: false, error: { code: 'gateway/unavailable', message: 'no host' } }))
  const runtime = await createRemoteBackendRuntime({
    runtime: fake.runtime,
    promptSerializer: { preflight: () => ({ kind: 'unsupported', reason: 'test' }), serialize: async () => ({ kind: 'unsupported', reason: 'test' }) },
    fetch: async () => new Response(null, { status: 404 }),
  })
  const config = runtime.backend.config as unknown as { readiness(): string; lastRefreshFailure(): unknown; tuiSettings?: unknown }
  assert.equal(config.readiness(), 'unavailable', 'no committed read: nothing authoritative to present, never "ready"')
  assert.ok(config.lastRefreshFailure() !== undefined, 'the failure is recorded, not swallowed')
  assert.equal(config.tuiSettings, undefined, 'no fabricated namespace is served')
  runtime.dispose()
})

test('the ONE composition uploader keeps Command receipt staging alive when a prompt serializer is injected', async () => {
  const fake = fakeRuntime(async () => ({
    ok: true,
    value: { writable: true, hasDocument: true, namespaces: [], revision: 1 },
  }))
  const requests: { readonly url: string; readonly bytes: number }[] = []
  const runtime = await createRemoteBackendRuntime({
    runtime: fake.runtime,
    // An injected serializer bypasses the production prompt serializer, but
    // must NOT remove the command path's official receipt capability.
    promptSerializer: {
      preflight: () => ({ kind: 'unsupported', reason: 'test' }),
      serialize: async () => ({ kind: 'unsupported', reason: 'test' }),
    },
    fetch: async (input, init) => {
      let bytes = 0
      const body = init?.body
      if (body !== undefined && body !== null) {
        const reader = (body as ReadableStream<Uint8Array>).getReader()
        try {
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) break
            bytes += chunk.value.byteLength
          }
        } finally {
          reader.releaseLock()
        }
      }
      requests.push({ url: String(input), bytes })
      return new Response(JSON.stringify({
        ok: true,
        value: { receiptId: 'receipt-remote', file: { attachmentId: 'att-remote', name: 'report.bin', bytes } },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  try {
    const file: import('../../src/runtime/prepared-prompt.ts').PreparedFile = {
      name: 'report.bin',
      byteLength: 4,
      source: {
        kind: 'client-stream',
        open: async function* () { yield new Uint8Array([1, 2, 3, 4]) },
      },
    }
    const staged = await runtime.backend.hostCommand.stageFileReceipt({
      sessionId: 'session-a',
      file,
      signal: new AbortController().signal,
    })
    assert.deepEqual(staged, { receiptId: 'receipt-remote' })
    assert.equal(requests.length, 1, 'the command staged through the official raw upload route exactly once')
    assert.match(requests[0]!.url, /\/api\/session\/uploadFileBinary\?sessionId=session-a&name=report\.bin/)
    assert.equal(requests[0]!.bytes, 4, 'the exact Client bytes reached the authenticated route')
  } finally {
    runtime.dispose()
  }
})

test('a post-adapter construction failure reverse-unwinds every constructed part (backend partial state does not survive)', async () => {
  // The injection lands EXACTLY in the "adapters already constructed, factory
  // has not returned" window: the final backend assembly reads the optional
  // `piTuiWebAccess` namespace AFTER the semantics bundle and the ConfigPort
  // (with its mirror subscriptions) are constructed, but BEFORE the backend
  // object is returned. A throwing getter there rejects the factory with both
  // parts alive (the composition-owned receipt uploader is a plain function
  // value and cannot throw).
  //
  // The unwind is observed through the REAL subscription lifecycle: the
  // fake runtime's `$on` hands out subscribes whose unsubscribes count —
  // `config.dispose()` releasing the mirror/credential listeners is the
  // observable proof that the config port's subscriptions did not survive.
  const fake = fakeRuntime(async () => ({
    ok: true,
    value: { writable: true, hasDocument: true, namespaces: [{ ns: 'pi-tui-preferences', value: { theme: 'auto' }, revision: 1, applies: 'live', secrets: [], autoGenerate: false, schema: {} }] },
  }))
  const induced = new Error('induced post-adapter construction failure')
  let activeSubscriptions = 0
  let totalSubscriptions = 0
  const runtime = fake.runtime as unknown as { remote: { $on: () => () => {}; piTuiWebAccess: unknown } }
  const originalOn = runtime.remote.$on
  runtime.remote.$on = (() => {
    activeSubscriptions += 1
    totalSubscriptions += 1
    return () => { activeSubscriptions -= 1 }
  }) as never
  Object.defineProperty(runtime.remote, 'piTuiWebAccess', {
    configurable: true,
    get(): never { throw induced },
  })
  try {
    await assert.rejects(
      createRemoteBackendRuntime({
        runtime: fake.runtime,
        promptSerializer: { preflight: () => ({ kind: 'unsupported', reason: 'test' }), serialize: async () => ({ kind: 'unsupported', reason: 'test' }) },
        fetch: async () => new Response(null, { status: 404 }),
      }),
      (error: unknown) => {
        assert.equal(error, induced, 'the original construction failure surfaces unmasked')
        return true
      },
    )
    assert.ok(totalSubscriptions >= 1, 'the config port installed its mirror subscriptions before the failure')
    assert.equal(activeSubscriptions, 0,
      'the reverse-unwind released every construction-time subscription (no surviving backend partial state)')
  } finally {
    runtime.remote.$on = originalOn
    delete (runtime.remote as { piTuiWebAccess?: unknown }).piTuiWebAccess
  }
})
