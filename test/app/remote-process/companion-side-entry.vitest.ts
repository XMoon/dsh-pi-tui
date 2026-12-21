/**
 * Tier-Conversation Side companion entry: the shared session composition keeps
 * the side target's hard admission, injects the mounted draft relay
 * capability, passes the locked side settlement, and tears down in reverse.
 *
 * @module @xmoon76/dsh-pi-tui/app/remote-process/companion-side-entry.test
 */

import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { CompanionLaunchPayloadV1 } from '../../../src/app/companion/launch-payload.ts'
import type { RemoteCompanionDraftCapability } from '../../../src/app/application-runtime.ts'

const draftCapability: RemoteCompanionDraftCapability = {
  watch: () => { throw new Error('unused') },
  ack: async () => ({ ok: true, value: undefined }),
  insertQuote: async () => ({ ok: true, value: { outcome: 'no-watcher' } }),
}

const mocked = vi.hoisted(() => ({
  calls: [] as string[],
  deliveryOptions: undefined as Record<string, unknown> | undefined,
  applicationInput: undefined as Record<string, unknown> | undefined,
  override: undefined as Record<string, unknown> | undefined,
  settlement: undefined as Record<string, unknown> | undefined,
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
  hostShellPathLiteralDialectOf: () => 'bash',
  mountSurfaceClientDomainPrerequisites: async () => {
    mocked.calls.push('prerequisites.mount')
    return {
      remote: {},
      sessions: {},
      complete: async () => {
        mocked.calls.push('domains.complete')
        return {
          remote: { piTuiCompanionDraft: draftCapability },
          dispose: async () => { mocked.calls.push('domains.dispose') },
        }
      },
      dispose: async () => { mocked.calls.push('prerequisites.dispose') },
    }
  },
}))

vi.mock('../../../src/app/remote/client-ui-runtime.ts', () => ({
  createRemoteClientUiRuntime: async () => ({
    dispose: async () => { mocked.calls.push('ui.dispose') },
  }),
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
  mocked.override = undefined
  mocked.settlement = undefined
  vi.restoreAllMocks()
})

class FakeStdin {
  isTTY = true
  paused = 0
  private readonly listeners = new Map<string, Set<() => void>>()
  on(event: 'end' | 'close', listener: () => void): unknown {
    const set = this.listeners.get(event) ?? new Set<() => void>()
    set.add(listener)
    this.listeners.set(event, set)
    return this
  }
  off(event: 'end' | 'close', listener: () => void): unknown {
    this.listeners.get(event)?.delete(listener)
    return this
  }
  pause(): void { this.paused += 1 }
  listenerCount(): number {
    let count = 0
    for (const set of this.listeners.values()) count += set.size
    return count
  }
}

function sidePayload(): CompanionLaunchPayloadV1 {
  return {
    v: 1,
    dshAnchor: '/anchor/package.json',
    dshHome: '/dsh-home',
    profile: 'pi-tui',
    hostInstanceId: 'host-1',
    target: {
      kind: 'side',
      parentSessionId: 'parent-1',
      sideSessionId: 'side-1',
      title: 'Side target',
      theme: 'light',
    },
  }
}

const diag = {
  debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {},
}

test('side companion admits only its locked side session, injects the draft relay, and disposes in reverse', async () => {
  const stdin = new FakeStdin()
  let appExit: ((code: number) => void) | undefined
  const loader = {
    builtins: {} as Record<string, unknown>,
    create: async ({ name }: { name: string }) => {
      mocked.calls.push(`loader.create:${name}`)
    },
  }
  const Loader = class Loader {}
  const context = {
    plugin: (plugin: unknown) => {
      if (plugin === Loader) {
        mocked.calls.push('loader.plugin')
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
      if (name === 'typert') return { contexts: { getClient: () => ({ scope: 'agent' }) } }
      return undefined
    },
    provide: (name: string, value: unknown) => {
      if (name === 'appExit') appExit = value as (code: number) => void
    },
    fiber: { dispose: async () => {} },
  } as unknown as Context
  const options = {
    payload: sidePayload(),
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
          override: Record<string, unknown>,
          settlement: Record<string, unknown>,
        ) => {
          mocked.calls.push('runner.apply')
          mocked.override = override
          mocked.settlement = settlement
          ;(settlement.surfaceReady as () => void)()
          mocked.calls.push('surfaceReady')
          appExit?.(0)
          mocked.calls.push('appExit')
        },
      }
    },
  }
  const { runCompanionConversationSession } = await import('../../../src/app/remote-process/companion-conversation-entry.ts')
  const code = await runCompanionConversationSession(options as never)
  assert.equal(code, 0)
  const admit = mocked.deliveryOptions?.admitSession as (sessionId: string) => boolean
  assert.equal(admit('side-1'), true)
  assert.equal(admit('parent-1'), false)
  assert.equal(admit('side-2'), false)
  assert.equal(mocked.override?.companionDraft, draftCapability,
    'the mounted piTuiCompanionDraft capability is forwarded to the side override')
  assert.equal((mocked.settlement?.companionSide as { sideSessionId: string }).sideSessionId, 'side-1')
  assert.equal('companionSubagent' in (mocked.settlement ?? {}), false)
  assert.equal('allocation' in (mocked.applicationInput ?? {}), false,
    'a side companion never claims main-view allocation')
  assert.deepEqual(mocked.calls, [
    'loader.plugin',
    'loader.create:cordis:pi-tui-interaction-startup-gate',
    'transport.install',
    'prerequisites.mount',
    'delivery.create',
    'transport.ready',
    'domains.complete',
    'application.create',
    'archive.start',
    'delivery.bindArchive',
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
