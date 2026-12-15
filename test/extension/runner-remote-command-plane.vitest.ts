/**
 * M3-4 PR4 Step 7 command/action L6 qualification (plan §7.4 scenarios
 * 1–6, 8, 11 and §7.5 negative instrumentation): the REAL Remote
 * application composition driving REAL submit gestures, with every
 * forbidden reachability proven absent by AUTHORITATIVE durable facts
 * (the official executor's `command/run` lifecycle rows) rather than by
 * test-internal flags.
 *
 * M3-6 PR1 rewrote the extension evidence (§FACT 2.8 correction): the
 * positive extension command and the collision registration are mounted by
 * a REAL Client plugin fiber on `aggregate.wire.client.context` through the
 * public extension service — the selected `override.extensionService` — so
 * the L6 below now proves genuine Client Context ownership, with a
 * simultaneously mounted Host-context extension service as the negative
 * control (present, distinct, and never the selected authority).
 *
 * Scenario coverage:
 * 1. TUI built-in  — the Client handler runs; ZERO Host `command/run`.
 * 2. Extension     — the CLIENT-CONTEXT callback runs (the selected Client
 *                    service); the simultaneously present Host-context
 *                    extension callback runs ZERO times; ZERO Host
 *                    `command/run`.
 * 3. Host command  — executes EXACTLY ONCE through HostCommandPort (one
 *                    `command/run` + one `command/done`).
 * 4. Collision     — the Host claim wins; the same-named CLIENT-CONTEXT
 *                    extension callback is never invoked.
 * 5. Sessionless   — a sessionless TUI built-in works without creating a
 *                    Session.
 * 6. /copy         — the newest assistant message OUTSIDE the initial
 *                    window is reached by paging (the observable OSC 52
 *                    clipboard payload, never the window-only refusal).
 *
 * The known/unknown tool-card L6 lives in the PR2 presentation suite, whose
 * fixture materializes durable events into the Client window (this suite's
 * lighter fixture does not).
 *
 * PRODUCTION PREREQUISITES REPRODUCED: the real rc.2 Host services + the
 * whole-log projection rows, the official Client/Gateway path over the real
 * in-process carrier, the REAL runner composition root and the production
 * Remote prompt serializer.
 *
 * TEST STAND-INS: the scripted streaming LLM adapter; the extension host is
 * mounted through its REAL public service (contribution registration) — on
 * the Client Context for the selected authority and on the Host Context
 * only as the negative control.
 *
 * @module @xmoon76/dsh-pi-tui/runner-remote-command-plane.test
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import type { Fiber } from '@deepseek-ai/cordis'
import { symbols } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands'
import { formatSessionMarkdown } from '@deepseek-ai/dsh-session-log-export'
import { Config as TuiConfigSchema } from '../../src/index.ts'
import { createInputMemoryRecall } from '../../src/client/history/memory-recall.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { applyRunnerWithRuntime } from '../../src/app/bootstrap.ts'
import type { RemoteApplicationOverride } from '../../src/app/application-runtime.ts'
import { createRemoteApplicationRuntime } from '../support/m3-inprocess/application-runtime.ts'
import { PI_TUI_EXTENSIONS_SERVICE } from '../../src/extensions.ts'
import { waitFor } from '../support/remote-application-fixture.ts'
import { ownTransportTeardown } from '../support/transport-teardown-ownership.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { wireNodes } from '../support/tsp-picker-wire.ts'

process.env.NO_COLOR = ''
process.env.FORCE_COLOR = ''

/** Unwrap a Cordis traceable service proxy to its implementation (service
 * identity comparisons in this suite compare the unwrapped instances). */
function unwrapService(value: unknown): unknown {
  const original = (value as Record<symbol, unknown>)[symbols.original]
  return original ?? value
}

class StubStreamingLlmAdapter extends LlmAdapter {
  override listModels(provider: string): Promise<Array<{ provider: string; id: string; name: string }>> {
    return Promise.resolve([{ provider, id: 'smoke', name: 'Smoke Model' }])
  }

  private held: Promise<void> | undefined

  override async *stream(): AsyncGenerator<never> {
    // A held stream never yields: the turn stays RUNNING until released.
    if (this.held !== undefined) await this.held
  }

  /** Hold every subsequent stream open until released (a running turn). */
  hold(): () => void {
    let release: () => void = () => {}
    this.held = new Promise<void>(resolve => { release = resolve })
    return release
  }
}

interface Fixture {
  host: Awaited<ReturnType<typeof import('../support/remote-application-fixture.ts')['createRemoteApplicationHostFixture']>>
  vt: VirtualTerminal
  app(): {
    setDraft(text: string): void
    submitDraft(request?: string): void
    getDraft(): string
    isShowingAutocompleteForTest(): boolean
    commandCompletionsForTest(): readonly { name: string; description: string; argumentHint?: string }[]
  }
  aggregate: Awaited<ReturnType<typeof createRemoteApplicationRuntime>>
  /** The raw stdout the client wrote (the OSC 52 clipboard leg rides it). */
  rawOutput(): string
  /** The durable rows of one session's log (the authoritative evidence). */
  events(sessionId: string): Array<{ type: string; data: unknown }>
  /** How many times the official executor entered a command handler. */
  hostCommandRuns(sessionId: string): number
  dispose(): Promise<void>
}

async function mountRunner(
  life: TestLifecycle,
  options: {
    readonly presetId?: string
    readonly resumeSessionId?: string
    readonly host?: Fixture['host']
    /** Register one CLIENT-CONTEXT extension command before the runner
     * mounts (M3-6 PR1: the fiber mounts on
     * `aggregate.wire.client.context` and reads the service through its OWN
     * plugin context — the selected authority). */
    readonly extensionCommands?: ReadonlyArray<{
      readonly id: string
      readonly name: string
      readonly sessionless?: boolean
      readonly handler: () => { kind: 'success'; text?: string } | { kind: 'error'; text: string }
    }>
    /** Register one HOST-CONTEXT extension command of the same identity as
     * the negative control (mounted on the ordinary Host Context; it must
     * never be the Remote runner's authority). */
    readonly hostExtensionCommands?: ReadonlyArray<{
      readonly id: string
      readonly name: string
      readonly sessionless?: boolean
      readonly handler: () => { kind: 'success'; text?: string } | { kind: 'error'; text: string }
    }>
    /** Register one HOST command before the runner mounts. */
    readonly hostCommands?: ReadonlyArray<{
      readonly name: string
      readonly description?: string
      readonly input?: { readonly hint: string; readonly attachments?: boolean }
      readonly handler: () => { kind: 'success'; text?: string } | Promise<{ kind: 'success'; text?: string }>
    }>
    readonly seed?: (append: (type: string, data: unknown, options?: { surfaceOp?: 'append' }) => void) => void
    /** A test-provided LLM adapter (e.g. one that can hold a turn RUNNING). */
    readonly llmAdapter?: StubStreamingLlmAdapter
    /** A test-provided appExit observer (the PR5 /exit-/quit parity test). */
    readonly appExit?: (code: number) => void
  } = {},
): Promise<Fixture> {
  const presetId = options.presetId ?? 'm3-4-pr4-cmd-preset'
  const { createRemoteApplicationHostFixture } = await import('../support/remote-application-fixture.ts')
  const host = options.host ?? await createRemoteApplicationHostFixture(life, presetId, {
    llmAdapter: options.llmAdapter ?? new StubStreamingLlmAdapter(),
  })
  // The SAME projection rows the PR2/PR4 presentation fixture mounts (the
  // proven Remote transcript/window prerequisite set).
  const TokenMeter = (await import('@deepseek-ai/dsh-token-meter')).default
  const toolTodo = await import('@deepseek-ai/dsh-tool-todo')
  const title = await import('@deepseek-ai/dsh-session-title')
  const goalUnit = await import('@deepseek-ai/dsh-goal')
  const turnOutline = await import('@deepseek-ai/dsh-session-turn-outline')
  await host.ctx.plugin(TokenMeter)
  await host.ctx.plugin(toolTodo, { allowParallelInProgress: false })
  await host.ctx.plugin(title.default as never, { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 } as never)
  await host.ctx.plugin(goalUnit.default as never, { defaultMaxGoalRounds: 5 } as never)
  await host.ctx.plugin(turnOutline)

  const sessionId = options.resumeSessionId
  if (sessionId !== undefined) {
    await host.harness.create(SessionId(sessionId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
    if (options.seed !== undefined) {
      const session = host.ctx.sessions.get(SessionId(sessionId)) as unknown as {
        append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
      }
      options.seed((type, data, appendOptions) => session.append(type, data, appendOptions))
    }
  }
  for (const command of options.hostCommands ?? []) {
    host.ctx.commands.register({
      name: command.name,
      description: command.description ?? `host ${command.name}`,
      ...(command.input === undefined ? {} : { input: command.input }),
      handler: command.handler,
    })
  }

  // The REAL Host runner tuiStartup (unchanged: the runner row still reads
  // the Host/profile Context — only the extension authority moved).
  const runnerCtx = host.ctx
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  runnerCtx.provide(TUI_STARTUP_SERVICE, { sessionId, shippedPresetRoot: host.workRoot })

  // THE aggregate FIRST (M3-6 PR1 §14.4 ordering): the Client UI subtree
  // mounts the extension host + builtins on the official Client Context.
  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    // The runner receives the same startup facts: the exact detached
    // sessionId copy (the runner startup carries no launch preset on this
    // fixture — `presetId` above is the Host fixture's preset name, not a
    // `--preset` fact).
    clientUiStartup: {
      ...(sessionId === undefined ? {} : { sessionId }),
    },
  })
  life.defer(ownTransportTeardown(aggregate.selected).runFallback)

  // HOST-NEGATIVE CONTROL: a Host-context extension service carrying the
  // SAME test identity, mounted only as the ignored authority. It must be
  // a distinct object from the aggregate's Client service.
  let hostService: { registerCommand(contribution: unknown): unknown } | undefined
  if (options.hostExtensionCommands !== undefined) {
    const extensionHostModule = await import('../../src/extensions.ts')
    await runnerCtx.plugin(extensionHostModule)
    hostService = runnerCtx.get(extensionHostModule.PI_TUI_EXTENSIONS_SERVICE) as typeof hostService
    for (const command of options.hostExtensionCommands) {
      hostService!.registerCommand({
        id: command.id,
        name: command.name,
        description: `host-ext ${command.name}`,
        ...command.sessionless === true ? { sessionless: true } : {},
        handler: command.handler,
      })
    }
  }

  // The CLIENT-CONTEXT extension contributions (the SELECTED authority):
  // a REAL Client plugin fiber reads the service through its OWN plugin
  // context and registers exactly like a real plugin — caller-fiber
  // ownership is preserved, and the outer test context never registers
  // directly on the service.
  let extensionFiber: Fiber | undefined
  if (options.extensionCommands !== undefined) {
    const contributions = options.extensionCommands
    extensionFiber = aggregate.wire.client.context.plugin(clientPluginCtx => {
      const service = clientPluginCtx.get(PI_TUI_EXTENSIONS_SERVICE) as {
        registerCommand(contribution: unknown): unknown
      } | undefined
      if (service === undefined) throw new Error('the Client plugin context did not see piTuiExtensions')
      for (const command of contributions) {
        service.registerCommand({
          id: command.id,
          name: command.name,
          description: `ext ${command.name}`,
          ...command.sessionless === true ? { sessionless: true } : {},
          handler: command.handler,
        })
      }
    })
    await extensionFiber
    // The test fiber unloads (AWAITED) BEFORE the aggregate transport
    // disposal (the lifecycle deferrals run in reverse registration order).
    life.defer(() => extensionFiber?.dispose())
  }

  const vt = new VirtualTerminal(110, 32)
  const restoreTerminal = await import('../support/runner-harness.ts').then(m => m.installVirtualProcessTerminal(vt))
  life.defer(restoreTerminal)
  // /copy's terminal-client leg writes the OSC 52 sequence to stdout: tee it
  // so the test can decode the EXACT clipboard payload the client produced.
  const stdoutChunks: string[] = []
  const originalIsTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
  life.defer(() => {
    if (originalIsTty === undefined) delete (process.stdout as { isTTY?: boolean }).isTTY
    else Object.defineProperty(process.stdout, 'isTTY', originalIsTty)
  })
  const originalStdoutWrite = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return (originalStdoutWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
  }) as typeof process.stdout.write
  life.defer(() => { process.stdout.write = originalStdoutWrite as typeof process.stdout.write })

  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.workRoot
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })

  runnerCtx.provide('appExit', (code: number) => { (options.appExit ?? ((c: number) => { void c }))(code) })
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
  }
  const apps: unknown[] = []
  const originalStart = TuiApp.prototype.start
  TuiApp.prototype.start = function patchedStart(this: unknown) {
    apps.push(this)
    return originalStart.call(this)
  }
  life.defer(() => { TuiApp.prototype.start = originalStart })
  const runnerFiber = runnerCtx.plugin(pluginCtx => {
    applyRunnerWithRuntime(pluginCtx, TuiConfigSchema({ fullscreen: 'off', sessionId } as never), override)
  })
  life.defer(() => runnerFiber.dispose())
  await runnerFiber
  await waitFor('remote runner mount', () => vt.getViewport().join('').length > 0, 20_000)

  await waitFor('mounted draft surface', () => apps.at(-1) instanceof TuiApp, 15_000)
  const app = apps.at(-1)!

  return {
    host,
    vt,
    app: () => app as never,
    aggregate,
    rawOutput: () => stdoutChunks.join(''),
    events: (id) => {
      const session = host.ctx.sessions.get(SessionId(id)) as unknown as {
        snapshotEvents(): Array<{ type: string; data: unknown }>
      }
      return session.snapshotEvents()
    },
    hostCommandRuns: (id) => {
      const session = host.ctx.sessions.get(SessionId(id)) as unknown as {
        snapshotEvents(): Array<{ type: string; data: unknown }>
      }
      return session.snapshotEvents().filter(event => event.type === 'command/run').length
    },
    dispose: async () => { await runnerFiber.dispose() },
  }
}

function submit(fixture: Fixture, text: string): void {
  const app = fixture.app()
  app.setDraft(text)
  app.submitDraft()
}

/** The rows painted BELOW the composer box: the editor's own completion
 *  dropdown. The transcript is above the box, so a candidate found here cannot
 *  be an accidental occurrence in history text. */
function completionRowsBelowComposer(vt: VirtualTerminal): string[] {
  const viewport = vt.getViewport()
  let bottom = -1
  for (let index = 0; index < viewport.length; index += 1) {
    if (/^─+$/u.test(viewport[index]!.trim())) bottom = index
  }
  return bottom === -1 ? [] : viewport.slice(bottom + 1)
}

/** Type through the REAL terminal input path, one decoded key per event. */
function typeInEditor(vt: VirtualTerminal, text: string): void {
  for (const character of text) vt.sendInput(character)
}

/** Wait until the live editor dropdown paints `needle` below the composer. */
async function waitForCompletionRow(fixture: Fixture, needle: string, label: string): Promise<void> {
  await waitFor(label, () => {
    const app = fixture.app()
    return app.isShowingAutocompleteForTest()
      && completionRowsBelowComposer(fixture.vt).join('\n').includes(needle)
  }, 20_000)
}

interface RouteMarkdownInput {
  readonly events: readonly SessionEvent[]
  readonly sourcePath?: string
}

/**
 * Observe the two Host services the official Markdown route reads. Both spies
 * are ONE-TO-ONE passthroughs: the exact `this`, arguments, resolved result
 * identity and rejection of every call are preserved, and nothing is rewritten.
 * The route is the only code that reads this Session during the export, so the
 * captured pair is proven to be the route's own inputs by requiring exactly one
 * read and exactly one stat for the Session (a background interleaving would
 * make the count ambiguous and fail loudly instead of picking a heuristic).
 */
function captureRouteMarkdownInput(
  life: TestLifecycle,
  hostCtx: Fixture['host']['ctx'],
  expectedSessionId: string,
): {
  assertRouteObserved(): RouteMarkdownInput
  laterStat(): Promise<{ readonly location?: { readonly path?: string } } | undefined>
} {
  const query = unwrapService(hostCtx.get('sessionQuery')) as {
    readSession(id: unknown): Promise<{ readonly events: readonly SessionEvent[] }>
  }
  const persistence = unwrapService(hostCtx.get('sessionPersistence')) as {
    stat(
      id: unknown,
      options?: { readonly signal?: AbortSignal },
    ): Promise<{ readonly location?: { readonly path?: string } } | undefined>
  }
  const originalRead = query.readSession
  const originalStat = persistence.stat
  let seq = 0
  let reads = 0
  let readSeq = -1
  let routeSnapshot: { readonly events: readonly SessionEvent[] } | undefined
  const routeStats: Array<{ seq: number; path: string | undefined; signal: AbortSignal | undefined }> = []

  query.readSession = function patchedReadSession(this: unknown, id: unknown): Promise<{ readonly events: readonly SessionEvent[] }> {
    if (String(id) !== expectedSessionId) return originalRead.call(this, id)
    reads += 1
    seq += 1
    readSeq = seq
    return originalRead.call(this, id).then(snapshot => {
      routeSnapshot = snapshot
      return snapshot
    })
  }
  persistence.stat = function patchedStat(
    this: unknown,
    id: unknown,
    statOptions?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly location?: { readonly path?: string } } | undefined> {
    if (String(id) !== expectedSessionId) return originalStat.call(this, id, statOptions)
    seq += 1
    const callSeq = seq
    return originalStat.call(this, id, statOptions).then(metadata => {
      routeStats.push({ seq: callSeq, path: metadata?.location?.path, signal: statOptions?.signal })
      return metadata
    })
  }
  life.defer(() => {
    query.readSession = originalRead
    persistence.stat = originalStat
  })
  return {
    assertRouteObserved: () => {
      assert.equal(reads, 1, 'the official Host route performed exactly one Session Query read')
      assert.ok(routeSnapshot !== undefined, 'the route-time Session Query snapshot was captured')
      assert.equal(routeStats.length, 1,
        'exactly one Host stat targets the Session during the export (a background stat would make the oracle ambiguous)')
      const stat = routeStats[0]
      assert.ok(stat !== undefined, 'the route-time stat was captured')
      assert.ok(stat.seq > readSeq, 'the captured stat follows the captured route read')
      assert.ok(stat.signal instanceof AbortSignal, 'the official route passes its request signal to stat')
      return { events: routeSnapshot.events, ...stat.path === undefined ? {} : { sourcePath: stat.path } }
    },
    // The witness's post-export observation calls the REAL service directly (the
    // spy only observes); it never feeds the route-time oracle.
    laterStat: () => originalStat.call(persistence, SessionId(expectedSessionId)),
  }
}

async function waitForCatalog(fixture: Fixture, name: string, description?: string): Promise<void> {
  await waitFor(`installed command ${name}`, () =>
    fixture.app().commandCompletionsForTest().some(command =>
      command.name === name && (description === undefined || command.description === description)), 20_000)
}

test('TUI built-in: the Client handler runs and the Host executor is NEVER entered', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-cmd-builtin'
  const fixture = await mountRunner(life, { resumeSessionId: mainId })
  submit(fixture, '/display compact')
  await waitFor('the Client handler applied the display preset', () => {
    const app = fixture.app() as unknown as { displayPreset?(): string }
    return app.displayPreset?.() === 'compact'
  }, 15_000)
  assert.equal(fixture.hostCommandRuns(mainId), 0,
    'a TUI built-in must never reach the Host command executor (zero command/run rows)')
})

test('sessionless /status is the real /settings alias and creates no session', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = await mountRunner(life)
  const before = fixture.host.ctx.sessions.list().length
  const app = fixture.app() as unknown as {
    setDraft(text: string): void
    submitDraft(request?: string): void
  }
  app.setDraft('/status')
  app.submitDraft()
  await waitFor('the sessionless /status alias opened Settings About', () => {
    const view = fixture.vt.getViewport().join('\n')
    return view.includes('Settings · Categories') && view.includes('> About')
  }, 15_000)
  assert.equal(fixture.host.ctx.sessions.list().length, before,
    'sessionless /status creates no session')
  assert.match(fixture.vt.getViewport().join('\n'), /No active session/u,
    'the shared About home states the sessionless fact')
})

/**
 * F1 (PR4-B2-A review): a TUI-owned command executing through the card-less
 * Client command registry must still publish its returned error text. The Direct
 * command plane appends the official `command/run`/`command/done` rows (the
 * transcript card); the Client registry appends none, so before the fix the user
 * saw only a restored draft.
 */
function recordNotifications(life: TestLifecycle): string[] {
  const notifications: string[] = []
  const originalNotify = TuiApp.prototype.notify
  TuiApp.prototype.notify = function patchedNotify(this: TuiApp, message: string, kind?: 'error' | 'info'): void {
    notifications.push(message)
    return originalNotify.call(this, message, kind)
  }
  life.defer(() => { TuiApp.prototype.notify = originalNotify })
  return notifications
}

  // A REAL conversation subject (one completed user turn, no assistant
  // answer) — the Remote runner only attaches a hydrated Session.
  const seedWithoutAnswer = (append: (type: string, data: unknown, options?: { surfaceOp?: 'append' }) => void): void => {
    append('turn/start', { turn: 1 })
    append('step/start', { turn: 1, step: 1 })
    append('user/message', {
      id: 'u-f1', role: 'user', content: [{ type: 'text', text: 'a conversation without an answer' }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    append('step/end', { turn: 1, step: 1 })
    append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  }

test('F-UX-02 Remote: a real /fork announces the adopted child exactly once and stays off the Host executor', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-cmd-fork'
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    seed: (append) => {
      // One COMPLETED turn WITH an assistant answer: the legal Host fork
      // boundary (the fork seed cuts at the latest completed prefix).
      append('turn/start', { turn: 1 })
      append('step/start', { turn: 1, step: 1 })
      append('user/message', {
        id: 'u-fork-1', role: 'user', content: [{ type: 'text', text: 'fork source prompt' }], source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      append('assistant/message', {
        turn: 1, step: 1,
        message: {
          id: 'a-fork-1', role: 'assistant', content: [{ type: 'text', text: 'fork source answer' }],
          source: { kind: 'model', provider: 'smoke', model: 'smoke' },
        },
        stream: [], usage: { inputTokens: 1, outputTokens: 1 },
      }, { surfaceOp: 'append' })
      append('step/end', { turn: 1, step: 1 })
      append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    },
  })
  await waitFor('the remote runner mount', () => fixture.vt.getViewport().join('').length > 0, 20_000)
  const notifications = recordNotifications(life)
  const clientSessions = clientSessionsOf(fixture)
  const sourcesBefore = clientSessionIds(clientSessions)
  submit(fixture, '/fork')
  await waitFor('the fork success notice', () => notifications.includes('Forked to a new session'), 20_000)
  await waitFor('the new child owns the main view', () => {
    const children = clientSessionIds(clientSessions).filter(id => !sourcesBefore.includes(id))
    return children.length === 1 && retainFacts(clientSessions, children[0]!).retainedBy.tuiMainView === 1
      && retainFacts(clientSessions, mainId).referenceCount === 0
  }, 20_000)

  const childIds = clientSessionIds(clientSessions).filter(id => !sourcesBefore.includes(id))
  assert.equal(childIds.length, 1, 'the Host fork created exactly one child Session')
  const childId = childIds[0]!
  assert.equal(childParentId(clientSessions, childId), undefined,
    'an rc.1 ordinary fork child is an independent Session (no Client parentId)')
  const childHeader = (fixture.host.ctx.sessions.get(SessionId(childId)) as unknown as {
    header: { readonly parentSession?: string; readonly isSeeded?: boolean }
  }).header
  assert.equal(childHeader.parentSession, undefined,
    'the Host child header carries no parentSession')
  assert.equal(childHeader.isSeeded, true, 'the Host child header must be seeded')
  // The adopted navigation: the TUI main view retains the CHILD and no longer
  // retains the source — the official Client retain bookkeeping, not a guess.
  assert.deepEqual(retainFacts(clientSessions, childId).retainedBy, { tuiMainView: 1 },
    'the TUI main view must retain the forked child')
  assert.deepEqual(retainFacts(clientSessions, mainId).retainedBy, {},
    'the source must no longer be the presented Session')
  assert.equal(notifications.filter(message => message === 'Forked to a new session').length, 1,
    `exactly one /fork success notice: ${JSON.stringify(notifications)}`)
  assert.equal(fixture.hostCommandRuns(mainId), 0,
    'the Remote /fork Client route produces no Host command/run row')
})

test('F-UX-05 Remote: a refused /fork keeps its failure feedback and never the success notice', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-cmd-fork-refused'
  // NO completed turn: the Host has no legal fork boundary.
  const fixture = await mountRunner(life, { resumeSessionId: mainId, seed: () => {} })
  await waitFor('the remote runner mount', () => fixture.vt.getViewport().join('').length > 0, 20_000)
  const notifications = recordNotifications(life)
  const sessionsBefore = fixture.host.ctx.sessions.list().length
  submit(fixture, '/fork')
  await waitFor('the fork refusal', () => notifications.some(message => message.includes('session/fork-unavailable')), 20_000)
  assert.ok(!notifications.includes('Forked to a new session'),
    `a refused fork must never announce success: ${JSON.stringify(notifications)}`)
  assert.equal(fixture.host.ctx.sessions.list().length, sessionsBefore,
    'a refused fork creates no child Session')
})

/** The official Client sessions face the retention/lineage reads need. */
interface ClientSessionsFace {
  list: { getSnapshot(): { ids: readonly string[]; byId: Record<string, { parentId?: string }> } }
  retainInfo(id: unknown): { getSnapshot(): { referenceCount: number; retainedBy: Readonly<Record<string, number>> } }
}

function clientSessionsOf(fixture: Fixture): ClientSessionsFace {
  return (fixture.aggregate.wire.client as unknown as { sessions: ClientSessionsFace }).sessions
}

function clientSessionIds(sessions: ClientSessionsFace): string[] {
  return [...sessions.list.getSnapshot().ids]
}

function childParentId(sessions: ClientSessionsFace, id: string): string | undefined {
  return sessions.list.getSnapshot().byId[id]?.parentId
}

/** The official local retain facts (`retainedBy` is handed out with a NULL
 *  prototype, so it is copied for `deepEqual`). */
function retainFacts(sessions: ClientSessionsFace, id: string): { referenceCount: number; retainedBy: Record<string, number> } {
  const snapshot = sessions.retainInfo(SessionId(id)).getSnapshot()
  return { referenceCount: snapshot.referenceCount, retainedBy: { ...snapshot.retainedBy } }
}

test('a card-less /copy failure is published once and produces no Host command row', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'b2a-f1-copy'
  const fixture = await mountRunner(life, { resumeSessionId: mainId, seed: seedWithoutAnswer })
  await waitFor('the remote runner mount', () => fixture.vt.getViewport().join('').length > 0, 20_000)
  const notifications = recordNotifications(life)
  submit(fixture, '/copy')
  await waitFor('the card-less copy refusal is published', () =>
    notifications.some(message => message.includes('no assistant message yet')), 20_000)
  assert.equal(
    notifications.filter(message => message.includes('no assistant message yet')).length, 1,
    'the card-less refusal is published EXACTLY once')
  assert.equal(fixture.hostCommandRuns(mainId), 0,
    'the Client registry route produced no Host command/run row (so no result card exists)')
})

test('a card-less /yolo unavailability is published, never reported as applied', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'b2a-f1-yolo'
  const fixture = await mountRunner(life, { resumeSessionId: mainId, seed: seedWithoutAnswer })
  await waitFor('the remote runner mount', () => fixture.vt.getViewport().join('').length > 0, 20_000)
  const notifications = recordNotifications(life)
  submit(fixture, '/yolo')
  await waitFor('the card-less permission refusal is published', () =>
    notifications.some(message => /unavailable/.test(message)), 20_000)
  assert.ok(!notifications.some(message => message.includes('approvals off')),
    'an unavailable permission writer is never reported as applied')
  assert.equal(fixture.hostCommandRuns(mainId), 0,
    'the Client registry route produced no Host command/run row')
})

test('a sessionless /logout with a stale roster opens the list ONCE instead of guessing', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  // No resumed Session: a sessionless command runs through the controller's
  // local-command path. The never-read (stale) authorization roster may not
  // decide a clear target, so an ambiguous/unknown argument opens the stored
  // credentials list (M6-1 F7B) instead of publishing a target error — and the
  // navigation is settled exactly once (no duplicate notification).
  const fixture = await mountRunner(life)
  await waitFor('the remote runner mount', () => fixture.vt.getViewport().join('').length > 0, 20_000)
  const notifications = recordNotifications(life)
  submit(fixture, '/logout No-Such-Route')
  await waitFor('the stale /logout opened the stored credentials list', () =>
    fixture.vt.getViewport().join('\n').includes('Stored credentials'), 20_000)
  assert.equal(
    notifications.filter(message => message.includes('unknown credential target')).length, 0,
    'a stale roster must not turn an ambiguous target into an error page')
})

/**
 * F1 Remote + TSP: the card-less route's error must reach the TSP Dock (the
 * same renderer-neutral sink, mounted through the real Remote composition).
 * Everything here is production except the scripted model and the TSP pane.
 */
/**
 * F4 (PR4-B2-A review): the result-presentation owner is FROZEN at dispatch.
 * The Host-origin catalog is live; re-deriving the owner at settlement could
 * hide a Client-route error or duplicate a Host-route one when the catalog
 * changes mid-flight. Both directions are driven deterministically below.
 */
test('a Client-route error is still published once when the Host catalog claims the name mid-flight', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'b2a-f4-client'
  const fixture = await mountRunner(life, { resumeSessionId: mainId, seed: seedWithoutAnswer })
  await waitForCatalog(fixture, 'copy')
  const notifications = recordNotifications(life)
  const reader = fixture.aggregate.presentation.presentationReader
  const read = reader.read.bind(reader)
  let entered = false
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  life.defer(release)
  reader.read = async (...args) => {
    const snapshot = await read(...args)
    if (args[0] === mainId && !entered) {
      entered = true
      await held
    }
    return snapshot
  }
  life.defer(() => { reader.read = read })
  submit(fixture, '/copy')
  await waitFor('the Client copy entered its assistant read', () => entered, 20_000)
  let hostCalls = 0
  fixture.host.ctx.commands.register({
    name: 'copy',
    description: 'late genuine Host copy claim',
    handler: () => { hostCalls += 1; return { kind: 'success', text: 'late host copy ran' } },
  })
  // The official skills/change stream invalidates the live command catalog.
  life.defer(fixture.host.ctx.skills.register({
    name: 'catalog-refresh-trigger',
    description: 'Host catalog change',
    content: '# catalog invalidation',
    source: 'runtime',
    invocation: { userInvocable: true, modelInvocable: false },
  }))
  await waitForCatalog(fixture, 'copy', 'late genuine Host copy claim')
  release()
  await waitFor('the Client-route refusal was published', () =>
    notifications.some(message => message.includes('no assistant message yet')), 20_000)
  assert.equal(notifications.filter(message => message.includes('no assistant message yet')).length, 1)
  assert.equal(hostCalls, 0, 'the in-flight invocation retains its Client route')
  assert.equal(fixture.hostCommandRuns(mainId), 0)
})

test('TSP: a card-less command failure reaches the TSP Dock', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'b2a-f1-tsp'
  const { createRemoteApplicationHostFixture } = await import('../support/remote-application-fixture.ts')
  const host = await createRemoteApplicationHostFixture(life, 'b2a-f1-tsp-preset', {
    llmAdapter: new StubStreamingLlmAdapter(),
  })
  const TokenMeter = (await import('@deepseek-ai/dsh-token-meter')).default
  const toolTodo = await import('@deepseek-ai/dsh-tool-todo')
  const title = await import('@deepseek-ai/dsh-session-title')
  const goalUnit = await import('@deepseek-ai/dsh-goal')
  const turnOutline = await import('@deepseek-ai/dsh-session-turn-outline')
  await host.ctx.plugin(TokenMeter)
  await host.ctx.plugin(toolTodo, { allowParallelInProgress: false })
  await host.ctx.plugin(title.default as never, { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 } as never)
  await host.ctx.plugin(goalUnit.default as never, { defaultMaxGoalRounds: 5 } as never)
  await host.ctx.plugin(turnOutline)
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const session = host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  seedWithoutAnswer((type, data, appendOptions) => session.append(type, data, appendOptions))

  const runnerCtx = host.ctx
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  runnerCtx.provide(TUI_STARTUP_SERVICE, { sessionId: mainId, shippedPresetRoot: host.workRoot })
  const aggregate = await createRemoteApplicationRuntime({
    hostContext: host.ctx,
    waitForHostPrerequisites: async () => {},
    clientUiStartup: { sessionId: mainId },
  })
  life.defer(ownTransportTeardown(aggregate.selected).runFallback)

  const { installTspPane } = await import('../support/tsp-terminal-fixture.ts')
  const pane = installTspPane({})
  life.defer(() => pane.restore())
  const previousRenderer = process.env.DSH_PI_TUI_RENDERER
  process.env.DSH_PI_TUI_RENDERER = 'tsp'
  life.defer(() => {
    if (previousRenderer === undefined) delete process.env.DSH_PI_TUI_RENDERER
    else process.env.DSH_PI_TUI_RENDERER = previousRenderer
  })
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = host.workRoot
  life.defer(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  runnerCtx.provide('appExit', () => {})
  const override: RemoteApplicationOverride = {
    selected: aggregate.selected,
    presentation: aggregate.presentation,
    extensionService: aggregate.clientUi.extensionService,
    inputRecall: createInputMemoryRecall(),
  }
  const runnerFiber = runnerCtx.plugin(pluginCtx => {
    applyRunnerWithRuntime(pluginCtx, TuiConfigSchema({ fullscreen: 'off', sessionId: mainId } as never), override)
  })
  life.defer(() => runnerFiber.dispose())
  await runnerFiber
  await waitFor('the TSP surface mounted over the Remote composition', () =>
    pane.output.text().includes('dock.composer'), 25_000)

  pane.input.type('/copy')
  await waitFor('the composer holds the command', () => {
    const composer = wireNodes(pane).find(node => node.id === 'dock.composer')
    return composer?.p.text === '/copy'
  }, 20_000)
  pane.input.type('\r')
  await waitFor('the card-less copy failure reaches the TSP Dock', () =>
    wireNodes(pane).some(node => node.id.startsWith('dock.notice-')
      && typeof node.p.text === 'string' && node.p.text.includes('no assistant message yet')), 25_000)
})

test('extension (M3-6 PR1): the CLIENT-CONTEXT callback runs through the selected Client service; the Host-context twin and the Host executor are NEVER entered', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-cmd-ext'
  let clientCalls = 0
  let hostExtensionCalls = 0
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    extensionCommands: [{
      id: 'pr4-ext',
      name: 'pr4ext',
      sessionless: true,
      handler: () => { clientCalls += 1; return { kind: 'success', text: 'client-ext ran' } },
    }],
    hostExtensionCommands: [{
      id: 'pr4-ext',
      name: 'pr4ext',
      sessionless: true,
      handler: () => { hostExtensionCalls += 1; return { kind: 'success', text: 'host-ext ran' } },
    }],
  })
  // Source → decision → sink identity precondition: the selected authority
  // is the aggregate's CLIENT service, and the Host-context twin is a
  // simultaneously mounted, DISTINCT service implementation.
  assert.equal(
    unwrapService(fixture.aggregate.clientUi.extensionService),
    unwrapService(fixture.aggregate.wire.client.context.get(PI_TUI_EXTENSIONS_SERVICE)),
    'the selected extension service IS the Client Context service')
  const hostTwin = fixture.host.ctx.get(PI_TUI_EXTENSIONS_SERVICE)
  assert.notEqual(hostTwin, undefined, 'the negative-control Host extension service is mounted')
  assert.notEqual(
    unwrapService(fixture.aggregate.clientUi.extensionService), unwrapService(hostTwin),
    'the Host-context extension service is a distinct implementation')

  submit(fixture, '/pr4ext')
  await waitFor('the CLIENT-context extension callback ran', () => clientCalls === 1, 15_000)
  assert.equal(hostExtensionCalls, 0,
    'the simultaneously present Host-context extension callback executed ZERO times (ignored authority)')
  assert.equal(fixture.hostCommandRuns(mainId), 0,
    'an extension callback must never reach the Host command executor')
})

test('Host command executes once and holds the next ordinary prompt until semantic settlement', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-cmd-host'
  let calls = 0
  const held = Promise.withResolvers<void>()
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    hostCommands: [{ name: 'pr4host', handler: async () => {
      calls += 1
      await held.promise
      return { kind: 'success', text: 'host ran' }
    } }],
  })
  life.defer(held.resolve)
  // Re-read the host catalog for the current session (the runner's refresh
  // installs the claims; the initial install is the startup prefetch).
  await waitForCatalog(fixture, 'pr4host')
  const app = fixture.app()
  // Drive the REAL editor completion: type the prefix through the terminal,
  // observe the live dropdown row, then accept it. The popup row itself proves
  // the installed Host descriptor reached the user surface (never a separate
  // readCommands answer).
  typeInEditor(fixture.vt, '/pr4h')
  await waitForCompletionRow(fixture, 'pr4host', 'the Host /pr4host candidate paints in the live editor')
  const popup = completionRowsBelowComposer(fixture.vt).join('\n')
  assert.match(popup, /host pr4host/u,
    'the live popup carries the bound Host descriptor description, not only the name')
  assert.equal(fixture.hostCommandRuns(mainId), 0,
    'typing the host prefix never executes the Host command')
  const beforeAccept = app.getDraft()
  fixture.vt.sendInput('\t')
  await waitFor('the completion acceptance edited only the draft', () => {
    const draft = app.getDraft()
    return draft !== beforeAccept && draft.trim() === '/pr4host'
  }, 10_000)
  assert.equal(fixture.hostCommandRuns(mainId), 0,
    'accepting the candidate only edits the draft and never runs the Host command')
  assert.equal(fixture.events(mainId).some(event => event.type === 'user/message'), false,
    'the completion gesture never wrote a user/message prompt')

  // The INDEPENDENT submit is the only gesture that reaches the Host executor.
  app.setDraft('/pr4host')
  app.submitDraft()
  await waitFor('the Host command entered its handler', () => calls === 1, 15_000)
  const binding = fixture.aggregate.wire.client.sessions.binding(SessionId(mainId))
  assert.ok(binding !== undefined)
  const sessionFace = binding.session
  const prototype = Object.getPrototypeOf(sessionFace) as { prompt: typeof sessionFace.prompt }
  const originalPrompt = prototype.prompt
  const promptCalls: Array<{ id: string; accepted?: boolean }> = []
  prototype.prompt = function (this: typeof sessionFace, ...args: Parameters<typeof originalPrompt>) {
    const call: { id: string; accepted?: boolean } = { id: this.sessionId }
    promptCalls.push(call)
    return originalPrompt.call(this, ...args).then(result => {
      call.accepted = result.ok
      return result
    })
  }
  life.defer(() => { prototype.prompt = originalPrompt })
  // The official Client journal's actual historical page read boundary.
  // Reading its already-loaded window and normal live ingress remain legal.
  const journal = (sessionFace as unknown as {
    events?: { readPage(...args: unknown[]): Promise<unknown> }
  }).events
  assert.ok(journal && typeof journal.readPage === 'function', 'the real open Client journal owns history reads')
  const originalReadPage = journal.readPage
  let historyReads = 0
  journal.readPage = function (this: unknown, ...args: unknown[]) {
    historyReads += 1
    return originalReadPage.apply(this, args)
  }
  life.defer(() => { journal.readPage = originalReadPage })
  const next = 'ordinary prompt after held Host command'
  submit(fixture, next)
  await fixture.vt.waitForRender()
  assert.equal(app.getDraft(), next, 'the held composer still owns the ordinary draft')
  assert.equal(promptCalls.length, 0, 'no ordinary prompt dispatch while the command is held')
  assert.equal(fixture.events(mainId).some(event => event.type === 'command/done'), false)
  held.resolve()
  await waitFor('the official lifecycle rows landed', () => {
    const kinds = fixture.events(mainId).map(event => event.type)
    return kinds.includes('command/run') && kinds.includes('command/done')
  }, 15_000)
  assert.equal(calls, 1, 'exactly one handler entry')
  assert.equal(fixture.hostCommandRuns(mainId), 1,
    'exactly ONE command/run row — the Host command is never auto-retried or double-dispatched')
  const nextRows = () => fixture.events(mainId).filter(event =>
    event.type === 'user/message' && JSON.stringify(event.data).includes(next))
  await waitFor('the next prompt reaches the official Client and durable Host', () =>
    promptCalls[0]?.accepted === true && nextRows().length === 1, 20_000)
  assert.deepEqual(promptCalls, [{ id: mainId, accepted: true }])
  const events = fixture.events(mainId)
  assert.ok(events.findIndex(event => event.type === 'command/done') < events.findIndex(event =>
    event.type === 'user/message' && JSON.stringify(event.data).includes(next)))
  assert.equal(historyReads, 0, 'the settled live gesture requested no historical journal page')
  assert.equal(nextRows().length, 1)
})

test('live Remote catalogs expose the scoped command winner and only human-invocable skill metadata', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm8-live-scoped-catalog'
  const fixture = await mountRunner(life, { resumeSessionId: mainId })
  const host = fixture.host.ctx
  const agent = host.agents.get(SessionId(mainId))
  assert.ok(agent)
  const handler = () => ({ kind: 'success' as const })
  life.defer(host.commands.register({
    definitionId: CommandDefinitionId('fixture/shadow-global'),
    name: 'fixture-shadow',
    description: 'Global shadow fixture command',
    input: { hint: '<global>' },
    handler,
  }))
  const scopedCommands = agent.ctx.get('commands')
  assert.ok(scopedCommands)
  life.defer(scopedCommands.register({
    definitionId: CommandDefinitionId('fixture/shadow-scoped'),
    name: 'fixture-shadow',
    description: 'Scoped shadow fixture command',
    input: { hint: '<scoped>', attachments: true },
    handler,
  }))
  for (const [scope, name, modelInvocable, userInvocable] of [
    [host, 'fixture-human-only', false, true],
    [agent.ctx, 'fixture-scoped-human-only', false, true],
    [host, 'fixture-model-only', true, false],
  ] as const) {
    const skills = scope.get('skills')
    assert.ok(skills)
    life.defer(skills.register({
      name,
      description: name,
      source: 'runtime',
      path: join(fixture.host.workRoot, name, 'SKILL.md'),
      content: 'Host-only skill body',
      invocation: { modelInvocable, userInvocable },
    }))
  }
  const commands = await fixture.aggregate.presentation.commandSource.readCommands(mainId)
  assert.ok(commands)
  assert.deepEqual(commands.filter(command => command.name === 'fixture-shadow'), [{
    definitionId: 'fixture/shadow-scoped',
    name: 'fixture-shadow',
    description: 'Scoped shadow fixture command',
    input: { hint: '<scoped>', attachments: true },
  }])
  const catalog = await fixture.aggregate.selected.backend.catalog.skills.listHumanSkills(mainId)
  assert.ok(catalog?.complete)
  assert.equal(catalog.skills.find(skill => skill.name === 'fixture-human-only')?.modelInvocable, false)
  assert.equal(catalog.skills.find(skill => skill.name === 'fixture-scoped-human-only')?.modelInvocable, false)
  assert.equal(catalog.skills.some(skill => skill.name === 'fixture-model-only'), false)
  assert.ok(catalog.skills.every(skill => !('path' in skill) && !('content' in skill)))
  assert.equal(fixture.hostCommandRuns(mainId), 0)
})

test('a live Remote Host /compact and /plan are visible candidates in the real editor', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm6-4-pr4-compact-plan-display'
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    hostCommands: [
      {
        name: 'compact',
        description: 'Compact the conversation from the Host',
        input: { hint: '[instructions]' },
        handler: () => ({ kind: 'success', text: 'compacted' }),
      },
      {
        name: 'plan',
        description: 'Toggle plan mode from the Host',
        handler: () => ({ kind: 'success', text: 'plan toggled' }),
      },
    ],
  })
  await waitForCatalog(fixture, 'compact', 'Compact the conversation from the Host')
  await waitForCatalog(fixture, 'plan', 'Toggle plan mode from the Host')
  typeInEditor(fixture.vt, '/comp')
  await waitForCompletionRow(fixture, 'compact', 'the Host /compact candidate paints in the live editor')
  const compactPopup = completionRowsBelowComposer(fixture.vt).join('\n')
  assert.match(compactPopup, /Compact the conversation from the Host/u,
    'the live /compact row carries the Host description')
  assert.match(compactPopup, /\[instructions\]/u,
    'the live /compact row carries the Host argument hint')
  assert.equal(fixture.hostCommandRuns(mainId), 0, 'typing /comp never executes /compact')

  fixture.app().setDraft('')
  typeInEditor(fixture.vt, '/pla')
  await waitForCompletionRow(fixture, 'plan', 'the Host /plan candidate paints in the live editor')
  const planPopup = completionRowsBelowComposer(fixture.vt).join('\n')
  assert.match(planPopup, /Toggle plan mode from the Host/u,
    'the live /plan row carries the Host description')
  assert.equal(fixture.hostCommandRuns(mainId), 0, 'typing /pla never executes /plan')
})

test('the Remote command catalogue routes Host /sessions to its real Host sink', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'b1-b-remote-sessions-command'
  let calls = 0
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    hostCommands: [{
      name: 'sessions',
      description: 'Host session picker from the Remote catalog',
      input: { hint: '<host query>' },
      handler: () => { calls += 1; return { kind: 'success', text: 'Remote Host /sessions ran' } },
    }],
  })
  await waitForCatalog(fixture, 'sessions', 'Host session picker from the Remote catalog')
  const catalog = await fixture.aggregate.presentation.commandSource.readCommands(mainId)
  assert.ok(catalog?.some(command => command.name === 'sessions'),
    'the genuine Remote Host /sessions descriptor is in the authoritative command catalogue')
  // The live popup shows the Host descriptor, never the TUI built-in's copy.
  typeInEditor(fixture.vt, '/sess')
  await waitForCompletionRow(fixture, 'sessions', 'the Host /sessions candidate paints in the live editor')
  const popup = completionRowsBelowComposer(fixture.vt).join('\n')
  assert.match(popup, /Host session picker from the Remote catalog/u,
    'the same-name row carries the Host description')
  assert.doesNotMatch(popup, /List, search, and switch persisted sessions/u,
    'the TUI built-in description never paints for a Host-owned name')
  const runsBefore = fixture.hostCommandRuns(mainId)
  fixture.app().setDraft('/sessions')
  fixture.app().submitDraft()
  await waitFor('the genuine Remote Host /sessions handler', () => calls === 1, 15_000)
  await waitFor('the official Remote /sessions lifecycle rows', () => {
    const kinds = fixture.events(mainId).map(event => event.type)
    return kinds.includes('command/run') && kinds.includes('command/done')
  }, 15_000)
  assert.equal(calls, 1, 'the Remote Host command handler ran exactly once')
  assert.equal(fixture.hostCommandRuns(mainId) - runsBefore, 1,
    'the Remote Host winner produced exactly one official command/run row')
})

test('collision (M3-6 PR1): the Host claim wins and the same-named CLIENT-CONTEXT extension callback is never invoked', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-cmd-collision'
  let hostCalls = 0
  let clientCalls = 0
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    hostCommands: [{ name: 'pr4collide', handler: () => { hostCalls += 1; return { kind: 'success', text: 'host wins' } } }],
    // A CLIENT-CONTEXT registration (M3-6 PR1): the extension side of the
    // collision is the selected Client service's contribution.
    extensionCommands: [{
      id: 'pr4-collide',
      name: 'pr4collide',
      sessionless: true,
      handler: () => { clientCalls += 1; return { kind: 'success', text: 'client' } },
    }],
  })
  await waitFor('the collision catalog was installed', () => {
    try { return readFileSync(join(fixture.host.workRoot, 'logs', 'pi-tui-runtime', 'client', `runtime-${process.pid}.log`), 'utf8').includes('catalog applied') } catch { return false }
  }, 20_000)
  assert.deepEqual([...fixture.app().commandCompletionsForTest()], [],
    'the Host/extension collision withdraws the whole displayed candidate set')
  submit(fixture, '/pr4collide')
  try {
    await waitFor('the Host command ran', () => hostCalls === 1, 15_000)
  } catch (error) {
    console.error('[collision-dump] hostCalls=', hostCalls, 'clientCalls=', clientCalls)
    console.error('[collision-dump] commandRuns=', fixture.hostCommandRuns(mainId))
    try {
      const names = (await fixture.aggregate.presentation.commandSource.readCommands(mainId))?.map(entry => entry.name)
      console.error('[collision-dump] command-source names=', JSON.stringify(names))
    } catch (probeError) {
      console.error('[collision-dump] command-source read failed:', probeError instanceof Error ? probeError.message : String(probeError))
    }
    console.error('[collision-dump] viewport:\n' + fixture.vt.getViewport().join('\n'))
    throw error
  }
  await waitFor('Host collision command settled', () => fixture.events(mainId).some(event => event.type === 'command/done'), 15_000)
  assert.equal(clientCalls, 0, 'the Host claim owns the line — the colliding Client callback never runs')
})

test('/copy reaches the newest assistant message OUTSIDE the initial window by paging', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-cmd-copy'
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    seed: (append) => {
      // Turn 1 carries the ONLY assistant message; the later turns are
      // completed-without-answer turns, so the tail window holds no
      // assistant/message and the paging loop must walk back to turn 1.
      append('turn/start', { turn: 1 })
      append('step/start', { turn: 1, step: 1 })
      append('user/message', {
        id: 'u-copy-1', role: 'user', content: [{ type: 'text', text: 'copy target prompt' }], source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      append('assistant/message', {
        turn: 1, step: 1,
        message: { id: 'a-copy-1', role: 'assistant', content: [{ type: 'text', text: 'COPY-TARGET-TEXT' }], source: { kind: 'model', provider: 'smoke', model: 'smoke' } },
        stream: [], usage: { inputTokens: 1, outputTokens: 1 },
      }, { surfaceOp: 'append' })
      append('step/end', { turn: 1, step: 1 })
      append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      for (let turn = 2; turn <= 20; turn += 1) {
        append('turn/start', { turn })
        append('step/start', { turn, step: 1 })
        append('user/message', {
          id: `u-copy-${turn}`, role: 'user', content: [{ type: 'text', text: `later prompt ${turn}` }], source: { kind: 'user' },
        }, { surfaceOp: 'append' })
        append('step/end', { turn, step: 1 })
        append('turn/end', { turn, reason: { kind: 'completed' } })
      }
    },
  })
  await waitFor('the bounded window hydrated', () => fixture.vt.getViewport().join('').length > 0, 20_000)
  submit(fixture, '/copy')
  // The OSC 52 clipboard payload proves the paging loop found the OLDER
  // message: a window-only read would refuse (the refusal is the failure
  // mode this scenario exists to catch).
  await waitFor('the copy produced a clipboard payload', () =>
    /\u001b\]52;c;([A-Za-z0-9+/=]+)\u0007/.test(fixture.rawOutput()), 20_000)
  const match = /\u001b\]52;c;([A-Za-z0-9+/=]+)\u0007/.exec(fixture.rawOutput())
  assert.ok(match !== null, 'the OSC 52 sequence carries the base64 payload')
  assert.equal(Buffer.from(match![1]!, 'base64').toString('utf8'), 'COPY-TARGET-TEXT',
    'the copied text is the last assistant message reached by paging')
})

test('a REAL Host `/export` claim wins over the same-named TUI built-in', async (t) => {
  // The frozen rc.2 `dsh-session-log-export` Host plugin registers `/export`
  // (a Web-only ZIP download) — the REAL production collision. The TUI also
  // owns a Client `/export` built-in. The §D3 precedence contract: the
  // AUTHORITATIVE HOST catalog resolves the name first — the line goes to
  // HostCommandPort (one official command/run row), and the Client built-in
  // never executes its artifact-save path for it.
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-cmd-export-claim'
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    seed: (append) => {
      // One completed turn so the session is a real conversation subject.
      append('turn/start', { turn: 1 })
      append('step/start', { turn: 1, step: 1 })
      append('user/message', {
        id: 'u-export', role: 'user', content: [{ type: 'text', text: 'export prompt' }], source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      append('assistant/message', {
        turn: 1, step: 1,
        message: { id: 'a-export', role: 'assistant', content: [{ type: 'text', text: 'answer' }], source: { kind: 'model', provider: 'smoke', model: 'smoke' } },
        stream: [], usage: { inputTokens: 1, outputTokens: 1 },
      }, { surfaceOp: 'append' })
      append('step/end', { turn: 1, step: 1 })
      append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    },
  })
  await waitForCatalog(fixture, 'export', 'Download this Session log as a ZIP archive')
  // The HOST catalog (the official plugin's registration) resolves /export.
  const resolves = await (async () => {
    const names = (await fixture.aggregate.presentation.commandSource.readCommands(mainId))?.map(entry => entry.name)
    return names?.includes('export') === true
  })()
  assert.equal(resolves, true,
    'the official dsh-session-log-export Host registration is in the authoritative catalog')
  // The DISPLAY row and live popup carry the Host descriptor, never the
  // same-named TUI built-in copy.
  const displayedExport = fixture.app().commandCompletionsForTest().find(command => command.name === 'export')
  assert.equal(displayedExport?.description, 'Download this Session log as a ZIP archive',
    'the installed display row uses the Host /export description')
  typeInEditor(fixture.vt, '/exp')
  await waitForCompletionRow(fixture, 'export', 'the Host /export candidate paints in the live editor')
  const popup = completionRowsBelowComposer(fixture.vt).join('\n')
  assert.match(popup, /Download this Session log as a ZIP archive/u,
    'the live popup carries the Host /export description')
  assert.doesNotMatch(popup, /Export this session as a full archive/u,
    'the TUI built-in /export description never paints for the Host-owned name')
  fixture.app().setDraft('/export')
  fixture.app().submitDraft()
  // The OFFICIAL executor's durable command/run row is the authority: the
  // Host claim owns the line (the Client /export CALLBACK never executes —
  // note the shared command settlement still triggers the TUI's own
  // startArtifactSave('export') AFTER the Host success, which is the
  // correct local-save flow, not a Client-command execution).
  await waitFor('the HOST /export lifecycle rows landed', () => {
    const kinds = fixture.events(mainId).map(event => event.type)
    return kinds.includes('command/run') && kinds.includes('command/done')
  }, 15_000)
  assert.equal(fixture.hostCommandRuns(mainId), 1,
    'the /export line executed through the OFFICIAL Host executor exactly once (the Host claim owns it)')
})

test('sessionless standing skill: a Remote Client without a confirmed Host Workspace reports the selection prompt and creates NO Session', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = await mountRunner(life, {})
  const before = fixture.host.ctx.sessions.list().length
  submit(fixture, '/reload')
  // `/reload` and the startup Host invalidation frame share the ONE coalescing
  // gate, so either path may carry the applied outcome; the invariant is the
  // selection notice itself, never a specific interleaving.
  await waitFor('the explicit standing selection prompt rendered', () =>
    fixture.vt.getViewport().join('').includes('Select a Host workspace to load skills'), 15_000)
  assert.equal(fixture.host.ctx.sessions.list().length, before,
    'the Remote standing refresh creates NO hidden Session')
  assert.equal(fixture.vt.getViewport().join('').includes('no sessionless standing skill catalog'), false,
    'the retired unconditional-unsupported copy must not be the sessionless answer any more')
})

test('L6: Remote /transcript writes the official Host Markdown to a Client-local file (real authenticated route)', async (t) => {
  await assertRemoteTranscriptRoute(t)
})

test('a missing export-time Session path omits Session file even when a later Host stat finds the artifact', async (t) => {
  // The fixture's Session is created and seeded but NOT flushed: DSH keeps it
  // pending (`stat` answers a header with no `location`) until a durability
  // barrier materializes the artifact. The export therefore observes a GENUINE
  // absent source path — nothing is rewritten — and the later barrier is what
  // makes a post-export `stat` disagree with the bytes already written.
  await assertRemoteTranscriptRoute(t, { materializeBeforeExport: false })
})

async function assertRemoteTranscriptRoute(
  t: TestContext,
  options: { readonly materializeBeforeExport?: boolean } = {},
): Promise<void> {
  // The REAL Remote composition: the Client-local `/transcript` command keeps
  // its Client dispatch, the post-success save opens the Client Save Location,
  // and the official authenticated `GET /api/session.markdown` route serves the
  // Host Session Query snapshot. The Host executor is never entered and the
  // saved bytes equal the official formatter output over the SAME route inputs.
  const life = testLifecycle({ after: t.onTestFinished })
  const materializeBefore = options.materializeBeforeExport !== false
  const mainId = `m3-4-pr4-transcript-${materializeBefore ? 'route-inputs' : 'absent-path'}`
  const outDir = life.tempDir('dsh-remote-transcript-')
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    // The path-present control seeds a real turn. The absent-path witness keeps
    // the Session NEVER-APPENDED: DSH holds a created-but-unwritten Session
    // pending (a `stat` header with no `location`) until an explicit durability
    // barrier, so the export observes a genuine absent path with no rewriting.
    ...(materializeBefore ? {
      seed: (append: (type: string, data: unknown, options?: { surfaceOp?: 'append' }) => void) => {
        // One completed turn: a real conversation subject, with the durable
        // append-origin markers the official formatter selects on.
        append('turn/start', { turn: 1 })
        append('step/start', { turn: 1, step: 1 })
        append('user/message', {
          id: 'u-transcript', role: 'user', content: [{ type: 'text', text: 'transcript prompt 汉字' }], source: { kind: 'user' },
        }, { surfaceOp: 'append' })
        append('assistant/message', {
          turn: 1, step: 1,
          message: { id: 'a-transcript', role: 'assistant', content: [{ type: 'text', text: 'official answer 🙂' }], source: { kind: 'model', provider: 'smoke', model: 'smoke' } },
          stream: [], usage: { inputTokens: 1, outputTokens: 1 },
        }, { surfaceOp: 'append' })
        append('step/end', { turn: 1, step: 1 })
        append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      },
    } : {}),
  })
  // The save prompt is CLIENT-local UI: patch the production prototype so the
  // test observes the REAL workflow's entry into the Client filesystem.
  let savePrompts = 0
  const originalAsk = TuiApp.prototype.askSaveLocation
  TuiApp.prototype.askSaveLocation = async function patchedAsk() {
    savePrompts += 1
    return { kind: 'selected', directory: outDir, overwrite: false }
  }
  life.defer(() => { TuiApp.prototype.askSaveLocation = originalAsk })
  const routeInput = captureRouteMarkdownInput(life, fixture.host.ctx, mainId)
  const sessions = unwrapService(fixture.host.ctx.get('sessions')) as {
    get(id: unknown): unknown
    flush(session: unknown): Promise<boolean>
  }
  const session = sessions.get(SessionId(mainId))
  assert.ok(session !== undefined, 'the command-origin Session is live for the durability barrier')
  if (materializeBefore) {
    // Deterministic path-present control: the barrier runs BEFORE the export, so
    // the official route genuinely observes the materialized artifact path.
    assert.equal(await sessions.flush(session), true,
      'the Host durability barrier materialized the artifact before the export')
  }
  await waitForCatalog(fixture, 'transcript')
  submit(fixture, '/transcript')
  const target = join(outDir, `dsh-session-${mainId}.md`)
  await waitFor('the Client-local Markdown file landed', () => existsSync(target), 15_000)
  assert.equal(savePrompts, 1, 'the Client Save Location opened exactly once')
  assert.equal(fixture.hostCommandRuns(mainId), 0,
    'the Client-local /transcript never reaches the Host command executor')
  const captured = routeInput.assertRouteObserved()
  const content = readFileSync(target, 'utf8')
  assert.equal(content, formatSessionMarkdown(captured.events, captured.sourcePath),
    'the Remote file bytes are the official formatter output over the actual Host route inputs')
  if (materializeBefore) {
    const sourcePath = captured.sourcePath
    assert.ok(typeof sourcePath === 'string', 'the route observed the materialized Host path')
    assert.match(content, /Session file:/u, 'the present source path is emitted in the official source block')
    assert.ok(content.includes(sourcePath), 'the Host artifact path appears verbatim in the Markdown')
    assert.match(content, /> transcript prompt 汉字/u, 'the human question is an official blockquote')
    assert.match(content, /official answer 🙂/u)
  } else {
    assert.equal(captured.sourcePath, undefined, 'the pending Session had no artifact path at export time')
    assert.doesNotMatch(content, /Session file:/u,
      'the saved bytes keep the legal export-time absence of the optional source block')
    // Only NOW materialize: a post-export stat disagrees with the bytes already
    // written, which is exactly why the retired later-stat oracle was wrong.
    assert.equal(await sessions.flush(session), true,
      'the post-export Host durability barrier materialized the Session artifact')
    const laterPath = (await routeInput.laterStat())?.location?.path
    assert.equal(typeof laterPath, 'string', 'the later Host stat sees a real artifact path')
    assert.notEqual(content, formatSessionMarkdown(captured.events, laterPath),
      'the retired post-export oracle would reject this official response')
  }
  assert.doesNotMatch(content, /^## (User|Assistant)$/mu, 'the retired Client-local format never ran')
  assert.equal(content.endsWith('\n'), true)
  // The save target is the CLIENT-selected directory, never the Host path.
  assert.ok(existsSync(join(outDir, `dsh-session-${mainId}.md`)))
}

test('stale catalog (M3-6 PR2): refresh A → Connection replacement → the old snapshot cannot commit and generation B AUTOMATICALLY re-reads the Host catalog without /reload', async (t) => {
  // The F2a install fence over the MOUNTED composition, plus the M3-6 PR2
  // automatic reconnect recovery. The stale payload is REAL by construction:
  // the gated read completes FIRST (its snapshot verifiably contains
  // `stale-cmd`), then holds; while held, the OFFICIAL Connection is
  // REPLACED (`reconnect()`) and `stale-cmd` is DISPOSED — so the held
  // wrapper returns a snapshot whose content is wrong for every later
  // state. Without the install fence that stale snapshot WOULD commit (the
  // counterfactual force); with it, the completion rows must never offer
  // the retired name. M3-6 PR2 then proves the DECISIVE new path: the new
  // defined generation B triggers the CommandSurface's own generation
  // subscription — NO user /reload — and the B catalog installs and serves
  // a mounted submission through the REAL Host handler exactly once.
  const life = testLifecycle({ after: t.onTestFinished })
  const sessionA = 'm3-4-pr4-catalog-stale-a'
  let bHostRuns = 0
  let staleClientRuns = 0
  const fixture = await mountRunner(life, {
    resumeSessionId: sessionA,
    // The RETIREMENT discriminator: `stale-cmd` is retired from the B Host
    // catalog, so once B replaces the Host truth there is NO Host-origin
    // claim for it — the bare-line Client twin owns the line and runs EXACTLY
    // ONCE through the Client registry. A stale-retained A claim would route
    // the line to the disposed Host command instead (no command/run either)
    // and the twin would never run.
    //
    // `b-fresh-cmd` stays HOST-ONLY: its installed display row is the real
    // Remote display witness below, and its mounted submission running the
    // real Host handler exactly once is the claim-install sink (a no-op B
    // install would leave it an ordinary prompt and run ZERO Host handlers).
    extensionCommands: [{
      id: 'pr2-stale-twin',
      name: 'stale-cmd',
      sessionless: true,
      handler: () => { staleClientRuns += 1; return { kind: 'success', text: 'retired name fell to the client twin' } },
    }],
  })

  // The Host command whose name only the STALE snapshot carries, plus a
  // SURVIVOR command that stays registered — the post-release positive
  // control must see the survivor and never the retired name. The B-side
  // Host command (`b-fresh-cmd`) registers here too, BEFORE any reconnect:
  // only the generation-B catalog can ever claim it, and its installed
  // display row is the real Remote reconnect display witness.
  const commands = fixture.host.ctx.commands as {
    register(def: { name: string; description: string; handler: () => { kind: 'success' } }): () => void
  }
  const disposeStale = commands.register({
    name: 'stale-cmd',
    description: 'the stale catalog entry',
    handler: () => ({ kind: 'success' }),
  })
  commands.register({
    name: 'live-cmd',
    description: 'the surviving catalog entry',
    handler: () => ({ kind: 'success' }),
  })
  commands.register({
    name: 'b-fresh-cmd',
    description: 'the B generation command',
    handler: () => { bHostRuns += 1; return { kind: 'success', text: 'b ran' } },
  })

  // GATE the REAL commands provider read: the read COMPLETES first, then
  // holds; the held wrapper returns the SAVED snapshot (never re-reads).
  let releaseRead: (() => void) | undefined
  const readGate = new Promise<void>(resolve => { releaseRead = resolve })
  const commandSource = fixture.aggregate.presentation.commandSource as {
    readCommands(sessionId: string, signal?: AbortSignal): Promise<readonly { name: string }[] | undefined>
  }
  const originalReadCommands = commandSource.readCommands.bind(commandSource)
  const postReleaseReads: Array<{ sessionId: string; names: readonly string[] | undefined }> = []
  let readCount = 0
  let heldRead = false
  commandSource.readCommands = async (sessionId, signal) => {
    readCount += 1
    const result = await originalReadCommands(sessionId, signal)
    if (readCount > 1) postReleaseReads.push({ sessionId, names: result?.map(entry => entry.name) })
    if (readCount === 1 && sessionId === sessionA) {
      // The stale payload is verified BEFORE the hold: this snapshot really
      // contains the command the later state will have disposed.
      assert.ok(result?.some(entry => entry.name === 'stale-cmd') === true,
        `the held snapshot must verifiably contain stale-cmd: ${JSON.stringify(result?.map(entry => entry.name))}`)
      heldRead = true
      await readGate
      return result
    }
    return result
  }

  // The OFFICIAL Connection face (the frozen admission token's generation
  // component is the identity this scenario kills).
  const connection = fixture.aggregate.wire.client.connection as unknown as {
    generation: { getSnapshot(): { readonly id: number } | undefined }
    reconnect(): void
  }
  const generationBefore = connection.generation.getSnapshot()?.id

  // The refresh gesture on A: the read completes and HOLDS with the saved
  // stale-cmd snapshot. (The /reload submit itself now waits inside the
  // refresh — the FIFO turn stays taken, so the replacement below must NOT
  // ride a submit gesture.)
  submit(fixture, '/reload')
  // A failure past this point must still release the gate, or the runner's
  // teardown waits forever on the held /reload submit turn.
  life.defer(() => releaseRead?.())
  await waitFor('the gated read holds the stale snapshot', () => heldRead, 10_000)

  // CONNECTION REPLACEMENT (plan scenario 14's second form — the /reload
  // submit's FIFO turn is held by the gated refresh, so a second submit
  // cannot run): the OFFICIAL reconnect replaces the Connection generation
  // while the read is still held. The rc.2 client publishes
  // generation=undefined SYNCHRONOUSLY on 'connecting' and only later a NEW
  // numeric id once reconnected — so the wait must demand a DEFINED and
  // DIFFERENT id: that proves both the old token's retirement AND that the
  // replacement Connection is actually established (a mere `!== old` would
  // pass while the client is still connecting with no generation at all).
  //
  // The readiness gate below reads the product's own APPLY report out of an
  // append-only log, so it must only accept a line written AFTER this
  // reconnect: the `skills/change` coalescer also applies with
  // `source=invalidation`, and an unanchored search accepts such an earlier
  // line and releases the submit before generation B's catalog is installed.
  // Take the offset NOW, while the generation-A read is still held and no
  // other refresh can apply.
  const logPath = join(fixture.host.workRoot, 'logs', 'pi-tui-runtime', 'client', `runtime-${process.pid}.log`)
  const logOffsetAtReconnect = readFileSync(logPath, 'utf8').length
  connection.reconnect()
  // While the old generation is gone (the client publishes `undefined`
  // synchronously on 'connecting'), the HOST TRUTH ITSELF CHANGES: the
  // stale-cmd registration is disposed before generation B ever appears, so
  // generation B's authoritative catalog legitimately no longer carries it
  // (the same offline-truth shape the presentation reconnect case uses).
  disposeStale()
  await waitFor('a NEW DEFINED Connection generation is established', () => {
    const current = connection.generation.getSnapshot()?.id
    return current !== undefined && current !== generationBefore
  }, 20_000)

  // Release the held A read: its snapshot (captured under generation A,
  // verifiably containing the retired name) settles after B exists.
  releaseRead?.()

  // The stale-read fence (AC3): the held generation-A snapshot cannot
  // install. The DISPLAY is now Host-first on Remote, so it is meaningful:
  // after B's catalog installs, the display must carry B's genuine Host row
  // and never the retired A row as a Host descriptor. The `stale-cmd` Client
  // twin may legitimately remain as a Client-owned row after B; the routing
  // assertions below distinguish that from a retained Host claim.

  // ── M3-6 PR2 DECISIVE PATH: the automatic reconnect refresh. NO /reload
  // is submitted after the reconnect; the CommandSurface's own generation
  // subscription must have read the B catalog against the CURRENT session
  // id and installed it. The mounted-visible proof rides BOTH the installed
  // completion DISPLAY (Host-first on Remote: the B descriptor row appears
  // and the retired A Host descriptor never does) and the CLAIM layer (which
  // lines the mounted submission still routes to the REAL Host executor).
  let liveRead: { sessionId: string; names: readonly string[] | undefined } | undefined
  try {
    await waitFor('the AUTOMATIC reconnect refresh settled a DEFINED post-retirement B read', () => {
      liveRead = postReleaseReads.find(read =>
        read.sessionId === sessionA
        && read.names !== undefined
        && read.names.includes('b-fresh-cmd')
        && !read.names.includes('stale-cmd'))
      return liveRead !== undefined
    }, 20_000)
  } catch (error) {
    console.error('[stale-dump] postReleaseReads=', JSON.stringify(postReleaseReads))
    throw error
  }
  const liveNames = liveRead!.names as readonly string[]
  assert.ok(liveNames.includes('live-cmd'),
    `the automatic B catalog read carries the surviving command: ${JSON.stringify(liveNames)}`)
  assert.equal(liveNames.includes('stale-cmd'), false,
    'the automatic B catalog read no longer carries the retired name')

  // The mounted submission routes the B Host command to the REAL Host
  // handler EXACTLY ONCE (the sink of the PR2 source→decision→sink chain:
  // wire.connection.generation → RemoteCommandSource subscription →
  // CommandSurface reconnect decision → CatalogRefreshCoordinator → real
  // Host command catalog B → Host-origin classifier → mounted submission →
  // official executor). A no-op install of the automatic B refresh would
  // leave the line an ordinary prompt and run ZERO Host handlers, so this
  // block fails instead of passing vacuously.
  const commandRunsBefore = fixture.hostCommandRuns(sessionA)
  // Readiness is the APPLY, not the read: the automatic refresh's authoritative
  // read settles a few milliseconds before the coordinator installs it
  // (measured: read at T, `catalog applied … source=invalidation` at T+3ms), so
  // submitting on the read alone races the install and lets the Client twin
  // claim the line. A user submits what the INSTALLED catalog serves, so wait
  // for the product's own apply report for the reconnect refresh before the
  // single submit below — searched only in the log written after the
  // reconnect, so an earlier refresh's apply cannot satisfy the gate.
  await waitFor('the automatic reconnect refresh APPLIED its catalog', () => {
    try {
      return readFileSync(logPath, 'utf8')
        .slice(logOffsetAtReconnect)
        .split('\n')
        .some(line => line.includes('catalog applied') && line.includes('source=invalidation'))
    } catch {
      return false
    }
  }, 15_000)
  // The REAL installed display after the reconnect: B's Host metadata is
  // present, the surviving Host row keeps its metadata, and the stale A Host
  // descriptor never paints. (`stale-cmd` may remain as its Client twin row;
  // routing below proves that it is not a retained Host claim.)
  const displayed = new Map(fixture.app().commandCompletionsForTest().map(command => [command.name, command]))
  assert.equal(displayed.get('b-fresh-cmd')?.description, 'the B generation command',
    'the automatic B install carries the B Host descriptor into the live display')
  assert.equal(displayed.get('live-cmd')?.description, 'the surviving catalog entry',
    'the surviving Host row keeps its Host metadata')
  assert.notEqual(displayed.get('stale-cmd')?.description, 'the stale catalog entry',
    'the held generation-A Host descriptor never installs into the display')
  submit(fixture, '/b-fresh-cmd')
  await waitFor('the B Host command entered its real handler', () => bHostRuns === 1, 15_000)
  await waitFor('B command settled', () => fixture.events(sessionA).some(event => event.type === 'command/done'), 15_000)
  assert.equal(bHostRuns, 1, 'exactly one B Host handler entry (no auto-retry, no double dispatch)')
  assert.equal(fixture.hostCommandRuns(sessionA) - commandRunsBefore, 1,
    'exactly ONE new official command/run row for the B Host command')

  // NEGATIVE control on the same claim layer — the RETIREMENT discriminator.
  // Once B replaces the Host truth there is no Host-origin claim for the
  // retired name, so the bare-line CLIENT twin definition owns `/stale-cmd`
  // and its handler runs exactly once through the Client registry, with no
  // official command/run row. A stale-retained A claim would route the line
  // to the disposed Host command instead (no command/run either — the
  // registration is gone) and the twin would NEVER run: the twin count is
  // what makes "the retired claim was actually removed" falsifiable.
  const runsAfterB = fixture.hostCommandRuns(sessionA)
  submit(fixture, '/stale-cmd')
  await waitFor('the retired name fell to its Client twin', () => staleClientRuns === 1, 15_000)
  assert.equal(staleClientRuns, 1,
    'the retired Host command is absent from the installed B claims — the Client twin now owns the line')
  assert.equal(fixture.hostCommandRuns(sessionA), runsAfterB,
    'no Host executor run for the retired name (the B claims are the authority)')
})

/* ── PR5 supplement: Client self-claim reachability under running + steer ── */

test('TUI local commands stay reachable while the session RUNS and busy delivery resolves to STEER (the PR4 self-claim regression)', async (t) => {
  // The PR4 regression shape: this Client's own TUI registrations appear in
  // the effective claim union, and the retired line-claim discriminator
  // read them as Host territory — so /status under a running session with a
  // steer-resolved gesture was STEERED as agent input instead of reaching
  // its Client handler. The PR5 authority correction makes
  // `hostCatalogResolves` the only Host-NAME discriminator, so the local
  // line takes the queue placeholder and the handler RUNS.
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr5-reach-status'
  const llm = new StubStreamingLlmAdapter()
  const release = llm.hold()
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    llmAdapter: llm,
    seed: (append) => {
      append('turn/start', { turn: 1 })
      append('step/start', { turn: 1, step: 1 })
      append('user/message', {
        id: 'u-reach', role: 'user', content: [{ type: 'text', text: 'reach opener' }], source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      append('step/end', { turn: 1, step: 1 })
      append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    },
  })
  // Register the release AFTER mountRunner's disposers: `testLifecycle` runs
  // deferred callbacks in reverse registration order, so a failing assertion
  // must release the held stream BEFORE the fixture teardown waits on it.
  life.defer(release)
  // This fixture does not mount the Host subagentCatalog projection, so the
  // UNRELATED Task Browser refresh would spin on its unavailable read while
  // the turn is held. Stub that empty read (the command-reachability contract
  // below does not consume the Task Browser) so the held turn stays stable.
  const taskSource = fixture.aggregate.presentation.task as unknown as {
    readDescendants: (parentSessionId: string, signal?: AbortSignal) => Promise<undefined>
  }
  taskSource.readDescendants = async () => undefined
  // Start a REAL running turn (the held stream keeps it open).
  submit(fixture, 'hold this turn open')
  await waitFor('the session is running', () =>
    fixture.aggregate.presentation.sessionFacts.running(mainId) === true, 20_000)
  // busyEnter defaults to queue ⇒ the ACCELERATED chord resolves to STEER
  // (the composer-policy opposite). /status must still reach its Client
  // handler (the Settings/About workspace opens), never steer.
  const app = fixture.app() as unknown as {
    setDraft(text: string): void
    submitDraft(request?: string): void
    openSettingsWorkspace: TuiApp['openSettingsWorkspace']
  }
  const originalOpen = app.openSettingsWorkspace
  let opened = 0
  app.openSettingsWorkspace = (...args: Parameters<TuiApp['openSettingsWorkspace']>) => {
    const result = originalOpen.apply(app, args)
    opened += 1
    return result
  }
  app.setDraft('/status')
  app.submitDraft('accelerated')
  await waitFor('the /status Client handler opened Settings', () => opened === 1, 15_000)
  // The steer counterfactual: the literal line must NOT appear as agent
  // input (no inbox splice carries it), and no Host command/run row exists.
  const spliced = fixture.events(mainId).some(event =>
    event.type === 'agent/inbox/spliced' && JSON.stringify(event.data).includes('/status'))
  assert.equal(spliced, false, '/status was never steered into the agent inbox')
  assert.equal(fixture.hostCommandRuns(mainId), 0, 'a TUI built-in never reaches the Host executor')
  release()
})

test('/copy under running + steer copies (the OSC 52 leg runs), never steers', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr5-reach-copy'
  const llm = new StubStreamingLlmAdapter()
  const release = llm.hold()
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    llmAdapter: llm,
    seed: (append) => {
      append('turn/start', { turn: 1 })
      append('step/start', { turn: 1, step: 1 })
      append('user/message', {
        id: 'u-copy-r', role: 'user', content: [{ type: 'text', text: 'copy reach prompt' }], source: { kind: 'user' },
      }, { surfaceOp: 'append' })
      append('assistant/message', {
        turn: 1, step: 1,
        message: { id: 'a-copy-r', role: 'assistant', content: [{ type: 'text', text: 'REACH-COPY-TEXT' }], source: { kind: 'model', provider: 'smoke', model: 'smoke' } },
        stream: [], usage: { inputTokens: 1, outputTokens: 1 },
      }, { surfaceOp: 'append' })
      append('step/end', { turn: 1, step: 1 })
      append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    },
  })
  await waitFor('the window hydrated', () => fixture.vt.getViewport().join('').includes('REACH-COPY-TEXT'), 20_000)
  life.defer(release)
  submit(fixture, 'hold this turn open')
  await waitFor('the session is running', () =>
    fixture.aggregate.presentation.sessionFacts.running(mainId) === true, 20_000)
  const app = fixture.app() as unknown as { setDraft(text: string): void; submitDraft(request?: string): void }
  app.setDraft('/copy')
  app.submitDraft('accelerated')
  await waitFor('the clipboard payload landed', () =>
    /\u001b\]52;c;([A-Za-z0-9+/=]+)\u0007/.test(fixture.rawOutput()), 20_000)
  const match = /\u001b\]52;c;([A-Za-z0-9+/=]+)\u0007/.exec(fixture.rawOutput())
  assert.equal(Buffer.from(match![1]!, 'base64').toString('utf8'), 'REACH-COPY-TEXT',
    'the copy ran through its Client handler while the session was running under steer delivery')
  const spliced = fixture.events(mainId).some(event =>
    event.type === 'agent/inbox/spliced' && JSON.stringify(event.data).includes('/copy'))
  assert.equal(spliced, false, '/copy was never steered into the agent inbox')
  release()
})

test('/transcript while running + steer still saves the committed cut locally and never steers', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr5-reach-transcript'
  const outDir = life.tempDir('dsh-remote-transcript-running-')
  const llm = new StubStreamingLlmAdapter()
  const release = llm.hold()
  const fixture = await mountRunner(life, { resumeSessionId: mainId, llmAdapter: llm, seed: () => {} })
  // Register the release AFTER mountRunner's disposers: `testLifecycle` runs
  // deferred callbacks in reverse registration order, so a failing assertion
  // must release the held stream BEFORE the fixture teardown waits on it.
  life.defer(release)
  try {
    submit(fixture, 'hold this turn open')
    // The authoritative running fact is the durable open turn PLUS the live
    // Client projection: a load-stretched projection is waited out, never
    // mistaken for a finished turn.
    await waitFor('the session is running with the committed prompt', () =>
      fixture.aggregate.presentation.sessionFacts.running(mainId) === true
      && fixture.events(mainId).some(event =>
        event.type === 'user/message' && JSON.stringify(event.data).includes('hold this turn open')), 30_000)
    let savePrompts = 0
    const originalAsk = TuiApp.prototype.askSaveLocation
    TuiApp.prototype.askSaveLocation = async function patchedAsk() {
      savePrompts += 1
      return { kind: 'selected', directory: outDir, overwrite: false }
    }
    life.defer(() => { TuiApp.prototype.askSaveLocation = originalAsk })
    const app = fixture.app() as unknown as { setDraft(text: string): void; submitDraft(request?: string): void }
    app.setDraft('/transcript')
    app.submitDraft('accelerated')
    const target = join(outDir, `dsh-session-${mainId}.md`)
    await waitFor('the committed-cut Markdown file landed', () => existsSync(target), 30_000)
    assert.equal(savePrompts, 1, 'the Client Save Location opened exactly once for the running command')
    const content = readFileSync(target, 'utf8')
    // The committed cut contains the user's prompt; the still-streaming model
    // output is NOT invented into the transcript.
    assert.match(content, /> hold this turn open/u, 'the committed user message is exported')
    assert.doesNotMatch(content, /^## (User|Assistant)$/mu, 'the retired Client-local format is gone')
    const spliced = fixture.events(mainId).some(event =>
      event.type === 'agent/inbox/spliced' && JSON.stringify(event.data).includes('/transcript'))
    assert.equal(spliced, false, '/transcript was never steered into the agent inbox')
    assert.equal(fixture.hostCommandRuns(mainId), 0,
      'the running+steer /transcript stays a Client-local command')
  } finally {
    release()
  }
})

test('negative controls: agent-facing and Host-owned lines keep their delivery under the same condition', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr5-reach-neg'
  let hostRuns = 0
  const llm = new StubStreamingLlmAdapter()
  const release = llm.hold()
  const fixture = await mountRunner(life, {
    resumeSessionId: mainId,
    llmAdapter: llm,
    hostCommands: [{ name: 'pr5host', handler: () => { hostRuns += 1; return { kind: 'success', text: 'host ran' } } }],
    seed: () => {},
  })
  life.defer(release)
  await waitForCatalog(fixture, 'pr5host')
  submit(fixture, 'hold this turn open')
  await waitFor('the session is running', () =>
    fixture.aggregate.presentation.sessionFacts.running(mainId) === true, 20_000)
  const app = fixture.app() as unknown as { setDraft(text: string): void; submitDraft(request?: string): void }
  // (a) A plain prompt under the accelerated (steer) chord STILL steers.
  app.setDraft('plain steer probe')
  app.submitDraft('accelerated')
  await waitFor('the plain prompt steered', () => fixture.events(mainId).some(event =>
    event.type === 'agent/inbox/spliced' && JSON.stringify(event.data).includes('plain steer probe')), 20_000)
  // (b) A REAL Host command still executes through Host authority exactly
  // once (the authoritative catalog resolves its name).
  app.setDraft('/pr5host')
  app.submitDraft('accelerated')
  await waitFor('the Host command ran', () => hostRuns === 1, 15_000)
  await waitFor('Host command settled', () => fixture.events(mainId).some(event => event.type === 'command/done'), 15_000)
  assert.equal(hostRuns, 1, 'the Host command executed exactly once')
  release()
})

test('/exit and /quit request the exit with NO session creation (sessionless alias parity)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const exits: number[] = []
  const fixture = await mountRunner(life, { appExit: code => { exits.push(code) } })
  const countSessions = (): number =>
    (fixture.host.ctx.sessions as unknown as { list(): unknown[] }).list().length
  assert.equal(countSessions(), 0, 'the runner started sessionless')
  submit(fixture, '/quit')
  await waitFor('/quit requested the exit', () => exits.length === 1, 15_000)
  assert.equal(countSessions(), 0, '/quit exits without creating a session')
})

test('/exit (the canonical alias) behaves identically sessionless', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const exits: number[] = []
  const fixture = await mountRunner(life, { appExit: code => { exits.push(code) } })
  const countSessions = (): number =>
    (fixture.host.ctx.sessions as unknown as { list(): unknown[] }).list().length
  submit(fixture, '/exit')
  await waitFor('/exit requested the exit', () => exits.length === 1, 15_000)
  assert.equal(countSessions(), 0, '/exit exits without creating a session (alias parity with /quit)')
})
