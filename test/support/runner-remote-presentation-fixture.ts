import { statSync } from 'node:fs'
import { vi } from 'vitest'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as toolTodo from '@deepseek-ai/dsh-tool-todo'
import { Config as TuiConfigSchema } from '../../src/index.ts'
import { createInputMemoryRecall } from '../../src/client/history/memory-recall.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { applyRunnerWithRuntime } from '../../src/app/bootstrap.ts'
import type { LaunchWorkspaceVerdict } from '../../src/app/remote-process/local-workspace-equivalence.ts'
import type { RemoteApplicationOverride, RunnerStartupSettlement } from '../../src/app/application-runtime.ts'
import { TUI_STARTUP_SERVICE } from '../../src/startup.ts'
import { createRemoteApplicationRuntime } from './m3-inprocess/application-runtime.ts'
import { testPromptSerializer, waitFor } from './remote-application-fixture.ts'
import type { TestLifecycle } from './temp-lifecycle.ts'
import { VirtualTerminal } from './virtual-terminal.ts'
import { installTspPane, type TspPane } from './tsp-terminal-fixture.ts'

function applyNoColorEnv(life: TestLifecycle): void {
  const previousNoColor = process.env.NO_COLOR
  const previousForceColor = process.env.FORCE_COLOR
  process.env.NO_COLOR = ''
  process.env.FORCE_COLOR = ''
  life.defer(() => {
    if (previousNoColor === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = previousNoColor
    if (previousForceColor === undefined) delete process.env.FORCE_COLOR
    else process.env.FORCE_COLOR = previousForceColor
  })
}

/** One scripted provider turn: a single text block with a finish. */
export function* scriptedTextTurn(text: string): Generator<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** The LLM endpoint stand-in: a real adapter whose stream yields real text.
 *  `hold()` keeps the turn OPEN (the Host agent stays `running`) until the
 *  returned release runs — the busy/queued/steering evidence needs a running
 *  session. */
export class StubStreamingLlmAdapter extends LlmAdapter {
  private gate: Promise<void> | undefined
  private openGate: (() => void) | undefined
  private heldSessionId: string | undefined
  private heldStreams = 0

  /** How many model requests actually ENTERED the held gate (a witness that a
   *  test asserting a held step is not merely observing `step/start`, which the
   *  Agent can append before the model request is issued). */
  get heldStreamCount(): number {
    return this.heldStreams
  }

  /** Hold every subsequent turn open, or only one exact Session when named. */
  hold(sessionId?: string): () => void {
    this.gate = new Promise<void>(resolve => { this.openGate = resolve })
    this.heldSessionId = sessionId
    return () => {
      const open = this.openGate
      this.gate = undefined
      this.openGate = undefined
      this.heldSessionId = undefined
      open?.()
    }
  }

  override listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>> {
    // The model CONTRACT is the shared fixture's: the Host default selection
    // is `smoke/smoke` (agentDefaultModel below), so the streaming catalog
    // must expose `smoke` — a divergent id here surfaces as a first-turn
    // model resolution failure, not a completion list. The SECOND row
    // (`smoke-alt`) exists for the PR5 picker tests: a directory model whose
    // name never matches the `current` badge text, so a marker assertion
    // cannot pass on the model name alone.
    return Promise.resolve([
      { provider, id: 'smoke', name: 'Smoke Model' },
      { provider, id: 'smoke-alt', name: 'Alt Model' },
    ])
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    // HOLD before the FIRST frame: the Host turn stays OPEN (the agent
    // officially `running`) with no output until the test releases it — a
    // hold after `block-end` would already have let the runtime settle the
    // step. The held gate honors the CALLER's cancellation (the production
    // LLM contract): an aborted request wakes with the abort reason instead
    // of parking the Host teardown's whenIdle() forever.
    const gate = this.gate
    if (gate !== undefined && (this.heldSessionId === undefined || String(options.sessionId) === this.heldSessionId)) {
      this.heldStreams += 1
      const signal = options.signal
      if (signal === undefined) {
        await gate
      } else {
        await new Promise<void>((resolve, reject) => {
          const onAbort = (): void => {
            cleanup()
            reject(signal.reason instanceof Error ? signal.reason : new Error('LLM stream aborted'))
          }
          const cleanup = (): void => { signal.removeEventListener('abort', onAbort) }
          signal.addEventListener('abort', onAbort, { once: true })
          gate.then(() => { cleanup(); resolve() }, error => { cleanup(); reject(error) })
        })
      }
    }
    options.signal?.throwIfAborted()
    yield* scriptedTextTurn('remote reply')
  }
}

export interface RemoteRunnerFixture {
  host: Awaited<ReturnType<typeof mountRemotePresentationHost>>
  runnerFiber: Fiber
  vt: VirtualTerminal
  pane?: TspPane
  runnerApp(): unknown
  override: RemoteApplicationOverride
  aggregate: Awaited<ReturnType<typeof createRemoteApplicationRuntime>>
  dispose(): Promise<void>
}

/** The Host fixture: the shared rc.2 base plus the projection rows PR2 reads. */
export async function mountRemotePresentationHost(
  life: TestLifecycle,
  presetId: string,
  options: {
    readonly llmAdapter?: LlmAdapter
    readonly pluginManagerProfile?: boolean
    readonly beforeHostRuntime?: (ctx: Context) => Promise<void>
    readonly presetProfile?: readonly { readonly id: string; readonly name?: string }[]
  } = {},
) {
  applyNoColorEnv(life)
  const { createRemoteApplicationHostFixture } = await import('./remote-application-fixture.ts')
  // The streaming stand-in rides the shared fixture's `smoke` route; the
  // official projection rows (TokenMeter/tool-todo) mount after the base.
  const base = await createRemoteApplicationHostFixture(life, presetId, {
    llmAdapter: options.llmAdapter ?? new StubStreamingLlmAdapter(),
    ...(options.pluginManagerProfile === true ? { pluginManagerProfile: true } : {}),
    ...(options.beforeHostRuntime === undefined ? {} : { beforeHostRuntime: options.beforeHostRuntime }),
    ...(options.presetProfile === undefined ? {} : { presetProfile: options.presetProfile }),
  })
  await base.ctx.plugin(TokenMeter)
  await base.ctx.plugin(toolTodo, { allowParallelInProgress: false })
  // The `title` and `goal` projection units: the CURRENT-VALUE facts a bounded
  // window cannot own (their source events may precede the window), so the L6
  // fixture mounts the official rows that produce them.
  const title = await import('@deepseek-ai/dsh-session-title')
  await base.ctx.plugin(title.default as never, {
    fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80,
  } as never)
  const goalUnit = await import('@deepseek-ai/dsh-goal')
  await base.ctx.plugin(goalUnit.default as never, { defaultMaxGoalRounds: 5 } as never)
  // PR4 §4/§3: the whole-log turnOutline + sessionStats projection rows —
  // the Remote /rewind picker and /status lifetime authorities. The same
  // official rows the production base patch mounts.
  const turnOutline = await import('@deepseek-ai/dsh-session-turn-outline')
  await base.ctx.plugin(turnOutline)
  const sessionStats = await import('@deepseek-ai/dsh-session-stats')
  await base.ctx.plugin(sessionStats)
  return base
}

/** An in-process VERIFIED launch proof for composition tests. The REAL
 * classifier's evidence is validated by its own unit contract and the packed
 * OS lane; this fixture only needs a legal sessionless Workspace target. */
export function launchProof(cwd: string): LaunchWorkspaceVerdict {
  const evidence = statSync(cwd, { bigint: true })
  return {
    kind: 'verified',
    launchCwd: cwd,
    instanceId: 'in-process-fixture-host',
    hostPid: process.pid,
    device: evidence.dev.toString(),
    inode: evidence.ino.toString(),
    revalidate: async () => true,
  }
}

/**
 * Mount the REAL runner with a pre-selected Remote aggregate over the real
 * Host. The runner consumes only the aggregate's selected core + the
 * presentation-source bundle — no Direct graph is ever constructed.
 */
export async function mountRemoteRunner(
  life: TestLifecycle,
  options: {
    presetId?: string
    resumeSessionId?: string
    cwd?: string
    /** A pre-seeded host fixture (the resume tests seed BEFORE the aggregate). */
    host?: Awaited<ReturnType<typeof mountRemotePresentationHost>>
    /** A test-provided LLM endpoint (e.g. one that can hold a turn open). */
    llmAdapter?: LlmAdapter
    /** Use the PRODUCTION prompt serializer (a live turn must actually
     *  submit — the default test stand-in refuses serialization). */
    productionSerializer?: boolean
    /** PR5 §3.5: the launch `--preset` the startup service carries beside
     *  `--session` (the resume launch-preset apply path). */
    launchPresetId?: string
    /** Extra preset ids registered on the Host roster (PR5 §3.5 needs a
     *  second selectable preset). */
    extraPresetIds?: readonly string[]
    /** Invoked with the Remote presentation bundle BEFORE the runner fiber
     *  mounts: a suite that must hold the startup hydration wraps the
     *  presentation reader here (the runner reads it lazily at call time). */
    beforeRunnerMount?: (
      presentation: RemoteApplicationOverride['presentation'],
      aggregate: Awaited<ReturnType<typeof createRemoteApplicationRuntime>>,
    ) => void | Promise<void>
    /** Mount the production TSP renderer over the scripted pane instead of PiTui. */
    renderer?: 'pi-tui' | 'tsp'
    /** Advertise the TSP native composer + model picker/quick kinds. The base
     *  pane does not negotiate them, so a model-entry test must opt in exactly
     *  as the real client does. */
    modelControls?: boolean
    /** Advertise the TSP Session Browser presenter (for /sessions and /resume). */
    sessionBrowser?: boolean
    /** Advertise native image + blobs when the TSP renderer is selected. */
    nativeImages?: boolean
    /** Advertise the native chart kind when the TSP renderer is selected. */
    nativeChart?: boolean
    /** M4 PR4: the split Client's internal process startup settlement (the
     *  ONE process-owned manual-reload capability). Absent keeps the Direct
     *  pending behavior. */
    startupSettlement?: RunnerStartupSettlement
    /** M6 compatible-cross-build UX: the process-local daemon administration
     *  port. A pure connection notice must never call it; a counting fake can
     *  witness that. */
    profileDaemonAdmin?: RemoteApplicationOverride['profileDaemonAdmin']
    /** PR2: the public CLI Session launch intent carried by `tuiStartup`. */
    sessionLaunch?: { readonly kind: 'lookup' | 'browse' | 'continue'; readonly query?: string }
    /** Optional launch-workspace verdict override (defaults to verified `process.cwd()`). */
    launchWorkspace?: LaunchWorkspaceVerdict
    /** Optional exit observer for `/exit` / ExitIntentCoordinator proofs. */
    onExit?: (code: number) => void
    /** Mount the official profile/credentials prerequisite (Owner peer). */
    readonly hostPluginManagerProfile?: boolean
  } = {},
): Promise<RemoteRunnerFixture> {
  const presetId = options.presetId ?? 'm3-4-pr2-preset'
  const host = options.host ?? await mountRemotePresentationHost(life, presetId, {
    ...options.llmAdapter === undefined ? {} : { llmAdapter: options.llmAdapter },
    ...(options.hostPluginManagerProfile === true ? { pluginManagerProfile: true } : {}),
  })
  for (const extra of options.extraPresetIds ?? []) {
    await host.ctx.get('agentPresets')!.register({ id: extra, name: `preset ${extra}`, plugins: [] })
  }
  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    ...(options.productionSerializer === true ? {} : { promptSerializer: testPromptSerializer }),
    // The runner receives the same startup facts (M3-6 PR1): the exact
    // `--session`/`--preset` copy the Host runner tuiStartup carries.
    clientUiStartup: {
      ...(options.resumeSessionId === undefined ? {} : { sessionId: options.resumeSessionId }),
      ...(options.launchPresetId === undefined ? {} : { presetId: options.launchPresetId }),
    },
  })
  life.defer(() => aggregate.selected.disposeTransport().catch(() => {}))
  if (options.sessionLaunch !== undefined) {
    // The split Client process mounts and awaits its official Client domains
    // BEFORE the runner starts; this in-process fixture creates the aggregate
    // asynchronously, so wait for the SAME official Client session-list baseline
    // before handing the runner the CLI launch intent. This is fixture setup,
    // not a second read: the adapter's own `list()` below still performs the
    // one production read under the runner's lifecycle signal.
    const deadline = Date.now() + 20_000
    for (;;) {
      const rows = await aggregate.selected.backend.sessionReader.list(undefined)
      if (rows !== undefined) break
      if (Date.now() > deadline) throw new Error('timed out waiting for the official Client session-list baseline')
      await new Promise<void>(resolve => setTimeout(resolve, 20))
    }
  }

  const vt = new VirtualTerminal(100, 30)
  let pane: TspPane | undefined
  let tspInputBound = false
  const previousRenderer = process.env.DSH_PI_TUI_RENDERER
  life.defer(() => {
    if (previousRenderer === undefined) delete process.env.DSH_PI_TUI_RENDERER
    else process.env.DSH_PI_TUI_RENDERER = previousRenderer
  })
  if (options.renderer === 'tsp') {
    pane = installTspPane({
      nativeImages: options.nativeImages,
      nativeChart: options.nativeChart,
      sessionBrowser: options.sessionBrowser,
      ...(options.modelControls === true ? { composerActions: true, modelPicker: true, modelQuick: true } : {}),
    })
    life.defer(() => pane?.restore())
    process.env.DSH_PI_TUI_RENDERER = 'tsp'
    // A painted frame can precede the real input bind. Observe that bind on
    // the production renderer, without replacing the connector or its input.
    const tsp = await import('../../src/tui/tsp/session.ts')
    const connect = tsp.connectTspRenderer
    const spy = vi.spyOn(tsp, 'connectTspRenderer').mockImplementation(async options => {
      const renderer = await connect(options)
      if (renderer !== undefined) {
        const bind = renderer.bindInput
        renderer.bindInput = function (handlers) {
          bind.call(this, handlers)
          tspInputBound = true
        }
      }
      return renderer
    })
    life.defer(() => spy.mockRestore())
  } else {
    const restoreTerminal = await import('./runner-harness.ts').then(m => m.installVirtualProcessTerminal(vt))
    life.defer(restoreTerminal)
  }

  // The runner mounts on the SAME Host Context (the production shape: the
  // TUI is a Host plugin row; the Remote graph composes beside it in this
  // same process). A separate Context would starve the runner of the Host
  // services its startup consumes (agents/sessions/commands/loader).
  const runnerCtx = host.ctx
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.workRoot
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })

  const exitFn = (code: number): void => { options.onExit?.(code) }
  if (runnerCtx.get('appExit') === undefined) runnerCtx.provide('appExit', exitFn)
  else runnerCtx.set('appExit', exitFn)
  const startupValue = {
    sessionId: options.resumeSessionId,
    ...(options.launchPresetId === undefined ? {} : { presetId: options.launchPresetId }),
    ...(options.sessionLaunch === undefined ? {} : { sessionLaunch: options.sessionLaunch }),
    shippedPresetRoot: host.workRoot,
  }
  if (runnerCtx.get(TUI_STARTUP_SERVICE) === undefined) runnerCtx.provide(TUI_STARTUP_SERVICE, startupValue)
  else runnerCtx.set(TUI_STARTUP_SERVICE, startupValue)
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
    ...(options.profileDaemonAdmin === undefined ? {} : { profileDaemonAdmin: options.profileDaemonAdmin }),
  }
  const aggregateRef = aggregate
  // The mounted TuiApp instance, captured exactly like the Direct runner
  // suites' probe (a `start()` patch pushing `this`) — installed BEFORE the
  // runner fiber so the surface's `createProcessTui`/`start()` call lands inside it.
  const apps: unknown[] = []
  const originalStart = TuiApp.prototype.start
  TuiApp.prototype.start = function patchedStart(this: unknown) {
    apps.push(this)
    return originalStart.call(this)
  }
  life.defer(() => { TuiApp.prototype.start = originalStart })
  const beforeMount = options.beforeRunnerMount?.(override.presentation, aggregate)
  if (beforeMount !== undefined) await beforeMount
  const runnerFiber = runnerCtx.plugin(pluginCtx => {
    applyRunnerWithRuntime(
      pluginCtx,
      TuiConfigSchema({ fullscreen: 'off', sessionId: options.resumeSessionId } as never),
      override,
      options.startupSettlement,
      // The REAL classifier is proven by its own unit contract and the packed
      // OS lane; this in-process composition only needs a sessionless first
      // create to have a legal Host Workspace target.
      options.launchWorkspace ?? launchProof(process.cwd()),
    )
  })
  await runnerFiber
  const dispose = async (): Promise<void> => {
    await runnerFiber.dispose()
  }
  life.defer(dispose)
  await waitFor('remote runner mount', () => pane === undefined
    ? vt.getViewport().join('').length > 0
    : pane.frameCount() > 0 && tspInputBound, 20_000)
  return {
    host,
    runnerFiber,
    vt,
    ...(pane === undefined ? {} : { pane }),
    runnerApp: (): unknown => apps.at(-1),
    override,
    /** The Remote application aggregate (the official Client faces for
     *  test-driven official gestures, e.g. beginSubmission). */
    aggregate: aggregateRef,
    dispose,
  }
}

export function hostEventTexts(
  host: Awaited<ReturnType<typeof mountRemotePresentationHost>>,
  sessionId: string,
  type: string,
): string[] {
  const session = host.ctx.sessions.get(SessionId(sessionId)) as unknown as {
    snapshotEvents(): readonly { readonly type: string; readonly data?: unknown }[]
  }
  return session.snapshotEvents().filter(event => event.type === type).map(event => JSON.stringify(event.data ?? {}))
}

export function mountedEditor(fixture: RemoteRunnerFixture): {
  setDraft(text: string): void
  getDraft(): string
  getInputHistory(): readonly string[]
  submitDraft(request?: 'enter'): void
  notifyTextForTest(): string
} {
  return fixture.runnerApp() as unknown as ReturnType<typeof mountedEditor>
}

/** Seed N short completed turns on a Host session (transcript rows). */
export function seedTurns(
  session: { append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void },
  from: number,
  to: number,
  label: string,
): void {
  for (let turn = from; turn <= to; turn++) {
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    session.append('user/message', {
      id: `u-${label}-${turn}`, role: 'user', content: [{ type: 'text', text: `${label} prompt ${turn}` }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn, step: 1,
      message: { id: `a-${label}-${turn}`, role: 'assistant', content: [{ type: 'text', text: `${label} answer ${turn}` }], source: { kind: 'model', provider: 'smoke', model: 'smoke' } },
      stream: [], usage: { inputTokens: 1, outputTokens: 1 },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
}

export function testGate(): { readonly promise: Promise<void>; readonly open: () => void; readonly entered: () => boolean } {
  let settled = false
  let open!: () => void
  const promise = new Promise<void>(resolve => {
    open = () => {
      if (settled) return
      settled = true
      resolve()
    }
  })
  return { promise, open, entered: () => settled }
}

export async function waitForGate(gate: ReturnType<typeof testGate>, label: string): Promise<void> {
  await waitFor(label, () => gate.entered(), 20_000)
}

/** Patch the REAL official Host controller create (the ONE create the Host
 *  allocation service delegates). The Client no longer calls
 *  `ClientSessions.create`, so a create-control must observe/mutate THIS seam. */
export function patchHostSessionCreate(
  life: TestLifecycle,
  host: RemoteRunnerFixture['host'],
  onCall: (request: unknown) => void | Promise<void>,
): void {
  const controller = host.ctx.get('sessionController') as unknown as {
    create(request: unknown): Promise<{ readonly sessionId: string }>
  }
  const original = controller.create
  controller.create = async function patched(this: unknown, request: unknown) {
    await onCall(request)
    return await original.call(this, request)
  }
  life.defer(() => { controller.create = original })
}
