/**
 * The shared "real Remote runner + TSP pane" boot harness.
 *
 * Runs the REAL composition root (`applyRunnerWithRuntime`) with the TSP opt-in
 * over the scripted pane installed as the process tty, backed by a REAL
 * in-process Remote Host/Client runtime (`createRemoteApplicationHostFixture` +
 * `createRemoteApplicationRuntime`).
 *
 * @module @xmoon76/dsh-pi-tui/test/support/tsp-runner-harness
 */

import { symbols } from '@deepseek-ai/cordis'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { Config as TuiConfigSchema } from '../../src/index.ts'
import { applyRunnerWithRuntime } from '../../src/app/bootstrap.ts'
import { createInputMemoryRecall } from '../../src/client/history/memory-recall.ts'
import type { RemoteApplicationOverride } from '../../src/app/application-runtime.ts'
import { TUI_STARTUP_SERVICE } from '../../src/startup.ts'
import { createRemoteApplicationRuntime } from './m3-inprocess/application-runtime.ts'
import { createRemoteApplicationHostFixture, testPromptSerializer } from './remote-application-fixture.ts'
import { launchProof } from './runner-remote-presentation-fixture.ts'
import { installTspPane, type TspPane } from './tsp-terminal-fixture.ts'

export async function waitUntil(label: string, predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** Fixed observation slice; not a business or resource settlement signal. */
export async function waitFixedSlice(millis = 600): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, millis))
}

/** The booted runner's observable surface (the pane + the Host session observer). */
export interface OwnedTspRunner {
  readonly pane: TspPane
  readonly harness: {
    readonly createdSessions: ReadonlyArray<{ snapshotEvents(): readonly unknown[] }>
    readonly retirementEvents: readonly string[]
    readonly promptAcceptance: { value: boolean }
  }
  readonly delivered: ReadonlyArray<{ readonly mode: 'queue' | 'steer'; readonly message: unknown; readonly sessionId: string }>
  setAgentStatus(status: 'idle' | 'running'): void
  readonly settle: () => Promise<void>
}

class TspHarnessLlmAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<{ provider: string; id: string; name: string }> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  override listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>> {
    if (provider === 'p') {
      return Promise.resolve([
        { provider: 'p', id: 'm1', name: 'Model 1' },
        { provider: 'p', id: 'm2', name: 'Model 2' },
      ])
    }
    return Promise.resolve([{ provider, id: 'smoke', name: 'Smoke' }])
  }

  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Mount the REAL Remote runner with the TSP opt-in over the scripted pane. */
export async function ownTspBoot(options: {
  readonly life: import('./temp-lifecycle.ts').TestLifecycle
  readonly home: string
  readonly logFile: string
  readonly session?: { readonly id: string } | readonly { readonly id: string }[]
  readonly resumeId?: string
  readonly provide?: (ctx: { provide(name: string, value: unknown): void }) => unknown
  readonly shell?: unknown
  readonly appExit?: () => void
  readonly acceptPrompts?: boolean
  readonly config?: Record<string, unknown>
  readonly whenIdleGate?: (sessionId: string) => Promise<void>
  readonly createGate?: () => Promise<unknown>
  readonly beforeMount?: (pane: TspPane) => void
  readonly modelPicker?: boolean
  readonly presetPicker?: boolean
  readonly webPicker?: boolean
  readonly modelQuick?: boolean
  readonly composerActions?: boolean
  readonly saveDefault?: (next: { provider: string; model: string; reasoningEffort?: string }) => Promise<unknown>
}): Promise<OwnedTspRunner> {
  const { life } = options
  const prevHome = process.env.DSH_HOME
  const prevLog = process.env.DSH_PI_TUI_LOG_FILE
  process.env.DSH_HOME = options.home
  process.env.DSH_PI_TUI_LOG_FILE = options.logFile
  life.defer(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevLog === undefined) delete process.env.DSH_PI_TUI_LOG_FILE
    else process.env.DSH_PI_TUI_LOG_FILE = prevLog
  })

  const pane = installTspPane({
    ...(options.modelPicker === true ? { modelPicker: true } : {}),
    ...(options.presetPicker === true ? { presetPicker: true } : {}),
    ...(options.webPicker === true ? { webPicker: true } : {}),
    ...(options.modelQuick === true ? { modelQuick: true } : {}),
    ...(options.composerActions === true ? { composerActions: true } : {}),
  })
  life.defer(() => pane.restore())
  // Set AFTER installTspPane (which clears DSH_PI_TUI_RENDERER on entry).
  process.env.DSH_PI_TUI_RENDERER = 'tsp'
  options.beforeMount?.(pane)

  let currentDefault: { provider: string; model: string; reasoningEffort?: string } = { provider: 'p', model: 'm1' }
  const defaultModelService = {
    currentSelection: () => currentDefault,
    saveSelection: async (next: { provider: string; model: string; reasoningEffort?: string }) => {
      if (options.saveDefault !== undefined) {
        await options.saveDefault(next)
      }
      currentDefault = next
    },
  }
  const adapter = new TspHarnessLlmAdapter()
  const host = await createRemoteApplicationHostFixture(life, 'tsp-boot-', {
    llmAdapter: adapter,
    beforeHostRuntime: async (ctx) => {
      const raw = ctx.get('agentDefaultModel') as Record<PropertyKey, unknown>
      const dm = (raw[symbols.original] ?? raw) as { currentSelection: unknown; saveSelection: unknown }
      dm.currentSelection = defaultModelService.currentSelection
      dm.saveSelection = defaultModelService.saveSelection
      ctx.llm.registerAdapter(['p'], adapter)
      if (options.saveDefault !== undefined) {
        ctx.provide('configEditor', {} as never)
        const rawLoader = ctx.get('loader' as never) as unknown as Record<PropertyKey, unknown>
        const loader = (rawLoader[symbols.original] ?? rawLoader) as { entries?: () => Iterable<unknown> }
        const origEntries = loader.entries?.bind(loader)
        loader.entries = () => [
          ...(origEntries === undefined ? [] : [...origEntries()]),
          { options: { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model' }, fiber: { state: 2 } },
        ]
      }
    },
  })

  const listCreatedSessions = (): ReadonlyArray<{ snapshotEvents(): readonly unknown[] }> =>
    [...host.ctx.sessions.list()] as unknown as ReadonlyArray<{ snapshotEvents(): readonly unknown[] }>

  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    ...(options.acceptPrompts === true ? {} : { promptSerializer: testPromptSerializer }),
    clientUiStartup: {
      ...(options.resumeId === undefined ? {} : { sessionId: options.resumeId }),
    },
  })
  life.defer(() => aggregate.selected.disposeTransport().catch(() => {}))
  await waitUntil('remote client connected', () => aggregate.wire.client.connection.generation.getSnapshot() !== undefined)
  if (options.acceptPrompts === true) {
    await aggregate.wire.client.remote.workspace.create({ path: process.cwd() })
  }

  const runnerCtx = host.ctx
  const exitFn = (): void => { options.appExit?.() }
  if (runnerCtx.get('appExit') === undefined) runnerCtx.provide('appExit', exitFn)
  else runnerCtx.set('appExit', exitFn)
  const startupValue = {
    sessionId: options.resumeId,
    shippedPresetRoot: host.workRoot,
  }
  if (runnerCtx.get(TUI_STARTUP_SERVICE) === undefined) runnerCtx.provide(TUI_STARTUP_SERVICE, startupValue)
  else runnerCtx.set(TUI_STARTUP_SERVICE, startupValue)

  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
  }

  const runnerFiber = runnerCtx.plugin(pluginCtx => {
    applyRunnerWithRuntime(
      pluginCtx,
      TuiConfigSchema({ fullscreen: 'off', sessionId: options.resumeId, ...(options.config ?? {}) } as never),
      override,
      undefined,
      launchProof(process.cwd()),
    )
  })
  if (options.beforeMount === undefined) await runnerFiber
  let settled = false
  const settle = async (): Promise<void> => {
    if (settled) return
    settled = true
    await runnerFiber.dispose()
    await aggregate.selected.disposeTransport().catch(() => {})
    await host.dispose()
    pane.restore()
  }
  life.defer(() => settle().catch(() => {}))

  return {
    pane,
    harness: {
      get createdSessions() { return listCreatedSessions() },
      retirementEvents: [],
      promptAcceptance: { value: options.acceptPrompts === true },
    },
    delivered: [],
    setAgentStatus: () => {},
    settle,
  }
}
