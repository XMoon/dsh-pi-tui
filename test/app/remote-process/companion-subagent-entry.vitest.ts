import assert from 'node:assert/strict'
import { join } from 'node:path'
import { afterEach, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { CompanionLaunchPayloadV1 } from '../../../src/app/companion/launch-payload.ts'
import type { ClientHostTarget } from '../../../src/app/remote-process/client-bootstrap.ts'

const mocked = vi.hoisted(() => ({
  calls: [] as string[],
  deliveryOptions: undefined as Record<string, unknown> | undefined,
  applicationInput: undefined as Record<string, unknown> | undefined,
  uiInput: undefined as Record<string, unknown> | undefined,
  loaderPending: false,
  completeDomains: undefined as
    | ((options: { readonly signal?: AbortSignal } | undefined) => Promise<unknown>)
    | undefined,
  awaitTransportReady: undefined as
    | ((options: { readonly signal?: AbortSignal } | undefined) => Promise<unknown>)
    | undefined,
}))

vi.mock('../../../src/app/remote-process/local-transport.ts', () => ({
  installLocalTransport: async () => {
    mocked.calls.push('transport.install')
    return {
      connection: { generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} } },
      dispose: async () => { mocked.calls.push('installedTransport.dispose') },
    }
  },
  awaitLocalTransportReady: async (_installed: unknown, options?: { readonly signal?: AbortSignal }) => {
    if (mocked.awaitTransportReady !== undefined) return await mocked.awaitTransportReady(options)
    mocked.calls.push('transport.ready')
    return {
      authenticatedFetch: async () => { throw new Error('unused') },
      dispose: async () => { mocked.calls.push('transport.dispose') },
    }
  },
}))

vi.mock('../../../src/app/remote-process/client-bootstrap.ts', () => ({
  hostShellPathLiteralDialectOf: (host: ClientHostTarget) => {
    mocked.calls.push(`host.dialect:${String(host.kind === 'local' ? host.record.schema : host.identity.hostPlatform)}`)
    return 'bash'
  },
  mountSurfaceClientDomainPrerequisites: async () => {
    mocked.calls.push('prerequisites.mount')
    return {
      remote: {},
      sessions: {},
      complete: async (options?: { readonly signal?: AbortSignal }) => {
        if (mocked.completeDomains !== undefined) return await mocked.completeDomains(options)
        mocked.calls.push('domains.complete')
        return { dispose: async () => { mocked.calls.push('domains.dispose') } }
      },
      dispose: async () => { mocked.calls.push('prerequisites.dispose') },
    }
  },
}))

vi.mock('../../../src/app/remote/client-ui-runtime.ts', () => ({
  createRemoteClientUiRuntime: async (input: Record<string, unknown>) => {
    mocked.calls.push('ui.create')
    mocked.uiInput = input
    return { dispose: async () => { mocked.calls.push('ui.dispose') } }
  },
}))

vi.mock('../../../src/app/remote/application-runtime.ts', () => ({
  createRemoteApplicationRuntimeFromClient: async (input: Record<string, unknown>) => {
    mocked.calls.push('application.create')
    mocked.applicationInput = input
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
  createSplitClientInteractionDelivery: (options: Record<string, unknown>) => {
    mocked.calls.push('delivery.create')
    mocked.deliveryOptions = options
    return {
      bindArchiveEligibility: () => { mocked.calls.push('delivery.bindArchive') },
      dispose: () => { mocked.calls.push('delivery.dispose') },
    }
  },
}))

afterEach(() => {
  mocked.calls.length = 0
  mocked.deliveryOptions = undefined
  mocked.applicationInput = undefined
  mocked.uiInput = undefined
  mocked.loaderPending = false
  mocked.completeDomains = undefined
  mocked.awaitTransportReady = undefined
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

test('the subagent companion follows the six startup steps, scopes admission, and disposes in reverse order', async () => {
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
  const admitSession = mocked.deliveryOptions?.admitSession
  assert.equal(typeof admitSession, 'function', 'the companion delivery carries the hard target admission')
  const admits = admitSession as (sessionId: string) => boolean
  assert.equal(admits('child-1'), true, 'the locked child is admitted')
  assert.equal(admits('parent-1'), false, 'the parent session is refused')
  assert.equal(admits('child-2'), false, 'sibling sessions are refused')
  const applicationInput = mocked.applicationInput!
  assert.equal('allocation' in applicationInput, false, 'the companion never supplies an allocation owner')
  assert.equal(applicationInput.trustedHostOrigin, 'http://127.0.0.1:41001')
  assert.equal(applicationInput.hostShellPathLiteralDialect, 'bash')
  assert.deepEqual(mocked.uiInput?.startup, {}, 'the UI runtime starts without extension activation')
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
    const stdin = new FakeStdin()
    const startupAbort = new AbortController()
    const stderrLines: string[] = []
    mocked.loaderPending = false
    const loader = { builtins: {}, create: async () => {} }
    const Loader = class Loader {}
    const context = {
      plugin: (plugin: unknown) => {
        if (plugin === Loader) {
          mocked.calls.push('loader.plugin')
          return Object.assign(new Promise<void>((_resolve, reject) => {
            mocked.loaderPending = true
            startupAbort.signal.addEventListener('abort', () => reject(startupAbort.signal.reason), { once: true })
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
      startupAbort,
      profileDir: '/profile',
      Loader,
      stdin,
      stdout: { isTTY: true },
      stderr: { write: (text: string) => { stderrLines.push(text) } },
      loadBootstrapModule: async () => { throw new Error('bootstrap must not load') },
    }
    const before = new Set(source === 'EOF' ? [] : process.listeners(source))
    const pending = runCompanionSubagentSession(options as never)
    await vi.waitFor(() => assert.equal(mocked.loaderPending, true))
    if (source === 'EOF') {
      stdin.emit('end')
    } else {
      const added = process.listeners(source).find(listener => !before.has(listener))
      assert.ok(added, `${source}: subagent session registered its listener`)
      ;(added as () => void)()
    }
    assert.equal(await pending, 0)
    assert.deepEqual(stderrLines, [], `${source}: a clean cancellation writes no error line`)
    assert.equal(stdin.paused, 1)
    assert.equal(stdin.listenerCount(), 0)
    if (source !== 'EOF') {
      assert.equal(process.listeners(source).length, before.size, `${source}: listener removed`)
    }
  }
})

test('a real startup failure after host abort is rejected instead of exiting cleanly', async () => {
  const stdin = new FakeStdin()
  const startupAbort = new AbortController()
  let waiting!: () => void
  const readyWaiting = new Promise<void>(resolve => { waiting = resolve })
  mocked.awaitTransportReady = async options => {
    waiting()
    await new Promise<void>(resolve => {
      options?.signal?.addEventListener('abort', () => resolve(), { once: true })
    })
    throw new Error('the official Client domain readiness failed')
  }
  const loader = { builtins: {}, create: async () => {} }
  const Loader = class Loader {}
  const context = {
    plugin: (plugin: unknown) => {
      if (plugin === Loader) {
        return Object.assign(Promise.resolve(), {
          dispose: async () => { mocked.calls.push('loaderFiber.dispose') },
        })
      }
      throw new Error('runner must not mount')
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
    startupAbort,
    profileDir: '/profile',
    Loader,
    stdin,
    stdout: { isTTY: true },
    stderr: { write: () => {} },
    loadBootstrapModule: async () => { throw new Error('bootstrap must not load after the abort') },
  }
  const { runCompanionSubagentSession } = await import('../../../src/app/remote-process/companion-subagent-entry.ts')
  const pending = runCompanionSubagentSession(options as never)
  await readyWaiting
  stdin.emit('end')
  await assert.rejects(pending, /the official Client domain readiness failed/u)
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
})

test('an abort whose AggregateError cause carries an independent failure keeps a non-zero exit', async () => {
  const stdin = new FakeStdin()
  const startupAbort = new AbortController()
  let waiting!: () => void
  const completeWaiting = new Promise<void>(resolve => { waiting = resolve })
  mocked.completeDomains = async options => {
    waiting()
    await new Promise<void>(resolve => {
      options?.signal?.addEventListener('abort', () => resolve(), { once: true })
    })
    throw new Error('remote client runtime: aborted before initial readiness', {
      cause: new AggregateError(
        [options?.signal?.reason, new Error('contribution disposer failed')],
        'remote composition: aggregated failure causes',
      ),
    })
  }
  const loader = { builtins: {}, create: async () => {} }
  const Loader = class Loader {}
  const context = {
    plugin: (plugin: unknown) => {
      if (plugin === Loader) {
        return Object.assign(Promise.resolve(), {
          dispose: async () => { mocked.calls.push('loaderFiber.dispose') },
        })
      }
      throw new Error('runner must not mount')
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
    startupAbort,
    profileDir: '/profile',
    Loader,
    stdin,
    stdout: { isTTY: true },
    stderr: { write: () => {} },
    loadBootstrapModule: async () => { throw new Error('bootstrap must not load after the abort') },
  }
  const { runCompanionSubagentSession } = await import('../../../src/app/remote-process/companion-subagent-entry.ts')
  const pending = runCompanionSubagentSession(options as never)
  await completeWaiting
  stdin.emit('end')
  await assert.rejects(pending, /aborted before initial readiness/u)
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
})

test('a settled nonzero companion exit is not overridden by a concurrent host abort', async () => {
  const stdin = new FakeStdin()
  const startupAbort = new AbortController()
  let appExit: ((code: number) => void) | undefined
  const loader = { builtins: {}, create: async () => {} }
  const Loader = class Loader {}
  const context = {
    plugin: (plugin: unknown) => {
      if (plugin === Loader) {
        return Object.assign(Promise.resolve(), {
          dispose: async () => { mocked.calls.push('loaderFiber.dispose') },
        })
      }
      ;(plugin as (ctx: unknown) => void)({})
      return Object.assign(Promise.resolve(), {
        dispose: async () => { mocked.calls.push('runnerFiber.dispose') },
      })
    },
    get: (name: string) => {
      if (name === 'loader') return loader
      if (name === 'typert') return { contexts: { getClient: () => ({}) } }
      return undefined
    },
    provide: (name: string, value: unknown) => {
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
    startupAbort,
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
        settlement: { surfaceReady(): void },
      ) => {
        settlement.surfaceReady()
        appExit?.(1)
        stdin.emit('end')
      },
    }),
  }
  const { runCompanionSubagentSession } = await import('../../../src/app/remote-process/companion-subagent-entry.ts')
  assert.equal(await runCompanionSubagentSession(options as never), 1)
  assert.equal(stdin.paused, 1)
  assert.equal(stdin.listenerCount(), 0)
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
