import assert from 'node:assert/strict'
import { join } from 'node:path'
import { afterEach, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { CompanionLaunchPayloadV1 } from '../../../src/app/companion/launch-payload.ts'

const mocked = vi.hoisted(() => ({
  calls: [] as string[],
  loaderReject: undefined as ((error: unknown) => void) | undefined,
  pendingLoader: false,
}))

vi.mock('../../../src/app/remote-process/local-transport.ts', () => ({
  installLocalTransport: async () => {
    mocked.calls.push('transport.install')
    return {
      connection: { generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} } },
      dispose: async () => { mocked.calls.push('installedTransport.dispose') },
    }
  },
  awaitLocalTransportReady: async () => {
    mocked.calls.push('transport.ready')
    return {
      authenticatedFetch: async () => { throw new Error('unused') },
      dispose: async () => { mocked.calls.push('transport.dispose') },
    }
  },
}))

vi.mock('../../../src/app/remote-process/client-bootstrap.ts', () => ({
  hostShellPathLiteralDialectOf: (host: { schema: number }) => {
    mocked.calls.push(`host.dialect:${String(host.schema)}`)
    return 'bash'
  },
  mountSurfaceClientDomainPrerequisites: async () => {
    mocked.calls.push('prerequisites.mount')
    return {
      remote: {},
      sessions: {},
      complete: async () => {
        mocked.calls.push('domains.complete')
        return { dispose: async () => { mocked.calls.push('domains.dispose') } }
      },
      dispose: async () => { mocked.calls.push('prerequisites.dispose') },
    }
  },
}))

vi.mock('../../../src/app/remote/client-ui-runtime.ts', () => ({
  createRemoteClientUiRuntime: async () => {
    mocked.calls.push('ui.create')
    return { dispose: async () => { mocked.calls.push('ui.dispose') } }
  },
}))

vi.mock('../../../src/app/remote/application-runtime.ts', () => ({
  createRemoteApplicationRuntimeFromClient: async () => {
    mocked.calls.push('application.create')
    return {
      selected: {
        backend: { sessionWorkspaceFacts: {} },
        disposeTransport: async () => { mocked.calls.push('application.disposeTransport') },
      },
      presentation: {},
      extensionService: {},
    }
  },
}))

vi.mock('../../../src/app/session/workspace-archive-observation.ts', () => ({
  WorkspaceArchiveObservation: class {
    start(): void { mocked.calls.push('archive.start') }
    dispose(): void { mocked.calls.push('archive.dispose') }
    archiveState(): 'current' { return 'current' }
    subscribe(): () => void { return () => {} }
    isTerminal(): boolean { return false }
  },
}))

vi.mock('../../../src/app/remote-process/client-interaction-delivery.ts', () => ({
  createSplitClientInteractionDelivery: () => {
    mocked.calls.push('delivery.create')
    return {
      bindArchiveEligibility: () => { mocked.calls.push('delivery.bindArchive') },
      dispose: () => { mocked.calls.push('delivery.dispose') },
    }
  },
}))

afterEach(() => {
  mocked.calls.length = 0
  mocked.loaderReject = undefined
  mocked.pendingLoader = false
  vi.restoreAllMocks()
})

class FakeStdin {
  isTTY = true
  paused = 0
  private readonly listeners = new Map<string, Set<() => void>>()
  on(event: 'end' | 'close', listener: () => void): unknown {
    let set = this.listeners.get(event)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
    return this
  }
  off(event: 'end' | 'close', listener: () => void): unknown {
    this.listeners.get(event)?.delete(listener)
    return this
  }
  emit(event: 'end' | 'close'): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener()
  }
  listenerCount(): number {
    let count = 0
    for (const set of this.listeners.values()) count += set.size
    return count
  }
  pause(): void { this.paused += 1 }
}

function payload(): CompanionLaunchPayloadV1 {
  return {
    v: 1,
    dshAnchor: '/anchor/package.json',
    dshHome: '/dsh-home',
    profile: 'pi-tui',
    hostInstanceId: 'host-1',
    target: {
      kind: 'subagent',
      parentSessionId: 'parent-1',
      childSessionId: 'child-1',
      mode: 'continuable',
      depth: 1,
      label: 'research',
      activity: 'running',
      theme: 'dark',
    },
  }
}

const diag = {
  debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {},
}

test('the subagent companion follows the six startup steps and disposes in reverse order', async () => {
  const stdin = new FakeStdin()
  let appExit: ((code: number) => void) | undefined
  let loaderDisposed = false
  const loader = {
    builtins: {} as Record<string, unknown>,
    create: async ({ name }: { name: string }) => {
      mocked.calls.push(`loader.create:${name}`)
    },
  }
  const Loader = class Loader {}
  const context = {
    plugin: (plugin: unknown, options?: unknown) => {
      if (plugin === Loader) {
        mocked.calls.push('loader.plugin')
        if (mocked.pendingLoader) {
          return Object.assign(new Promise<void>((_resolve, reject) => {
            mocked.loaderReject = reject
          }), { dispose: async () => { loaderDisposed = true } })
        }
        return Object.assign(Promise.resolve(), {
          dispose: async () => { mocked.calls.push('loaderFiber.dispose') },
        })
      }
      const callback = plugin as (ctx: unknown) => void
      callback({})
      return Object.assign(Promise.resolve(), {
        dispose: async () => { mocked.calls.push('runnerFiber.dispose') },
      })
    },
    get: (name: string) => {
      if (name === 'loader') return loader
      if (name === 'typert') return { contexts: { getClient: (client: string) => {
        mocked.calls.push(`typert.getClient:${client}`)
        return { scope: 'agent' }
      } } }
      return undefined
    },
    provide: (name: string, value: unknown) => {
      mocked.calls.push(`context.provide:${name}`)
      if (name === 'appExit') appExit = value as (code: number) => void
    },
    fiber: { dispose: async () => {} },
  } as unknown as Context
  const options = {
    payload: payload(),
    host: { identity: { schema: 2, origin: 'http://127.0.0.1:41001' } },
    scope: {},
    context,
    diag,
    startupAbort: new AbortController(),
    profileDir: '/profile',
    Loader,
    stdin,
    stdout: { isTTY: true },
    stderr: { write: () => {} },
    loadBootstrapModule: async () => {
      mocked.calls.push('bootstrap.load')
      return {
        applyRunnerWithRuntime: (
          _ctx: unknown,
          _config: unknown,
          _override: unknown,
          settlement: { surfaceReady(): void; companionSubagent?: unknown },
        ) => {
          mocked.calls.push('runner.apply')
          assert.equal((settlement.companionSubagent as { childSessionId: string }).childSessionId, 'child-1')
          settlement.surfaceReady()
          mocked.calls.push('surfaceReady')
          appExit?.(0)
          mocked.calls.push('appExit')
        },
      }
    },
  }
  const { runCompanionSubagentSession } = await import('../../../src/app/remote-process/companion-subagent-entry.ts')
  const code = await runCompanionSubagentSession(options as never)
  assert.equal(code, 0)
  assert.equal(loaderDisposed, false)
  assert.deepEqual(mocked.calls, [
    'loader.plugin',
    'loader.create:cordis:pi-tui-interaction-startup-gate',
    'transport.install',
    'prerequisites.mount',
    'delivery.create',
    'typert.getClient:agent',
    'transport.ready',
    'domains.complete',
    'ui.create',
    'host.dialect:2',
    'application.create',
    'archive.start',
    'delivery.bindArchive',
    'context.provide:appExit',
    'bootstrap.load',
    'runner.apply',
    'surfaceReady',
    'appExit',
    'runnerFiber.dispose',
    'ui.dispose',
    'application.disposeTransport',
    'delivery.dispose',
    'archive.dispose',
    'transport.dispose',
    'domains.dispose',
    'loaderFiber.dispose',
  ])
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
})

test('startup cancellation via stdin EOF or a process signal exits cleanly and removes listeners', async () => {
  const { runCompanionSubagentSession } = await import('../../../src/app/remote-process/companion-subagent-entry.ts')
  for (const source of ['EOF', 'SIGTERM', 'SIGHUP'] as const) {
    mocked.calls.length = 0
    mocked.pendingLoader = true
    const stdin = new FakeStdin()
    const loader = { builtins: {}, create: async () => {} }
    const Loader = class Loader {}
    const context = {
      plugin: (plugin: unknown) => {
        if (plugin === Loader) {
          mocked.calls.push('loader.plugin')
          return Object.assign(new Promise<void>((_resolve, reject) => {
            mocked.loaderReject = reject
          }), { dispose: async () => {} })
        }
        throw new Error('runner must not mount')
      },
      get: (name: string) => name === 'loader' ? loader : undefined,
      provide: () => {},
      fiber: { dispose: async () => {} },
    } as unknown as Context
    const options = {
      payload: payload(),
      host: { identity: { schema: 2, origin: 'http://127.0.0.1:41001' } },
      scope: {},
      context,
      diag,
      startupAbort: new AbortController(),
      profileDir: '/profile',
      Loader,
      stdin,
      stdout: { isTTY: true },
      stderr: { write: () => {} },
      loadBootstrapModule: async () => { throw new Error('bootstrap must not load') },
    }
    const before = new Set(source === 'EOF' ? [] : process.listeners(source))
    const pending = runCompanionSubagentSession(options as never)
    await vi.waitFor(() => assert.ok(mocked.loaderReject !== undefined))
    if (source === 'EOF') {
      stdin.emit('end')
    } else {
      const added = process.listeners(source).find(listener => !before.has(listener))
      assert.ok(added, `${source}: subagent session registered its listener`)
      ;(added as () => void)()
    }
    mocked.loaderReject?.(new Error('loader cancelled'))
    assert.equal(await pending, 0)
    assert.equal(stdin.paused, 1)
    assert.equal(stdin.listenerCount(), 0)
    if (source !== 'EOF') {
      assert.equal(process.listeners(source).length, before.size, `${source}: listener removed`)
    }
  }
})

test('a surfaceFailed startup error rejects after releasing the owned subagent resources', async () => {
  const stdin = new FakeStdin()
  const loader = { builtins: {}, create: async () => {} }
  const Loader = class Loader {}
  const context = {
    plugin: (plugin: unknown) => {
      if (plugin === Loader) {
        return Object.assign(Promise.resolve(), { dispose: async () => { mocked.calls.push('loaderFiber.dispose') } })
      }
      ;(plugin as (ctx: unknown) => void)({})
      return Object.assign(Promise.resolve(), { dispose: async () => { mocked.calls.push('runnerFiber.dispose') } })
    },
    get: (name: string) => {
      if (name === 'loader') return loader
      if (name === 'typert') return { contexts: { getClient: () => ({}) } }
      return undefined
    },
    provide: () => {},
    fiber: { dispose: async () => {} },
  } as unknown as Context
  const options = {
    payload: payload(),
    host: { identity: { schema: 2, origin: 'http://127.0.0.1:41001' } },
    scope: {},
    context,
    diag,
    startupAbort: new AbortController(),
    profileDir: '/profile',
    Loader,
    stdin,
    stdout: { isTTY: true },
    stderr: { write: () => {} },
    loadBootstrapModule: async () => ({
      applyRunnerWithRuntime: (
        _ctx: unknown,
        _config: unknown,
        _override: unknown,
        settlement: { surfaceFailed(error: unknown): void },
      ) => {
        settlement.surfaceFailed(new Error('companion child session was not opened'))
      },
    }),
  }
  const { runCompanionSubagentSession } = await import('../../../src/app/remote-process/companion-subagent-entry.ts')
  await assert.rejects(
    runCompanionSubagentSession(options as never),
    /companion child session was not opened/u,
  )
  assert.deepEqual(mocked.calls.slice(-8), [
    'runnerFiber.dispose',
    'ui.dispose',
    'application.disposeTransport',
    'delivery.dispose',
    'archive.dispose',
    'transport.dispose',
    'domains.dispose',
    'loaderFiber.dispose',
  ])
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
})
