/**
 * The PRODUCTION-level acquisition / handoff / cancellation guards.
 *
 * Everything here runs the REAL composition root (`mountRunner` → `applyRunner`
 * → `startRunner`) with the TSP opt-in over the scripted pane installed as the
 * process tty, so the shipped SDK `connect`, `productionTspConnector`,
 * `selectRendererMount`, `SurfaceRuntime`, `SurfaceLifecycle`, `ExitController`
 * and the runner's fatal path all execute for real. Only the tty boundary (and,
 * where a case needs one, a single Host stand-in service) is simulated; the
 * Cordis fiber unload is the real HMR disposal.
 *
 * Ownership: the pane, the Cordis context and the mounted fiber are owned BEFORE
 * the boot, so ANY failure path releases a held handshake, awaits the real
 * context/fiber cleanup and only then restores the process streams/env — never
 * leaving an SDK or a held reply running after the harness is restored.
 * @module @xmoon76/dsh-pi-tui/tern-tsp-runner-teardown.test
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'

import { waitUntil } from '../support/tsp-runner-harness.ts'
import { wireNodes } from '../support/tsp-picker-wire.ts'

interface Owned {
  readonly pane: TspPane
  /** The Cordis context: the official Host event plane the runner consumes. */
  readonly ctx: { emit(type: string, ...args: unknown[]): void }
  /**
   * Release any held gate, await the REAL context/fiber cleanup, then restore the
   * process streams/env. Idempotent: the happy path and the registered safety net
   * run the same ordered teardown.
   */
  readonly releaseAndDispose: () => Promise<void>
  /** The REAL Cordis/fiber disposal ALONE (no gate release, no restore). */
  readonly beginDisposal: () => Promise<void>
}

/**
 * Own the pane + context + fiber BEFORE the boot, then mount the REAL runner.
 * Everything is registered on the CASE's own `TestLifecycle`, so the existing
 * "every disposer runs before the temp dirs are removed" guarantee covers it.
 */
async function ownTspBoot(options: {
  readonly life: import('../support/temp-lifecycle.ts').TestLifecycle
  readonly home: string
  readonly logFile: string
  /** A standing session the runner RESUMES and owns live (the live-increment case). */
  readonly session?: { readonly id: string }
  readonly provide?: (ctx: { provide(name: string, value: unknown): void }) => void
  /** Runs with the owned pane before the connector can probe it. */
  readonly beforeMount?: (pane: TspPane) => void
  readonly appExit: () => void
}): Promise<Owned> {
  const life = options.life
  const { makeHarness, mountRunner, disposeContext } = await import('../support/runner-harness.ts')
  const pane = installTspPane()
  options.beforeMount?.(pane)
  const { Context } = await import('@deepseek-ai/cordis')
  const ctx = new Context()
  options.provide?.(ctx)
  process.env.DSH_PI_TUI_RENDERER = 'tsp'
  process.env.DSH_PI_TUI_LOG = options.logFile
  const harness = makeHarness(options.home, options.session as never)
  let fiber: { dispose(): Promise<void> } | undefined
  let disposal: Promise<void> | undefined
  const beginDisposal = (): Promise<void> => {
    disposal ??= (async () => {
      await disposeContext(ctx)
      await fiber?.dispose()
    })()
    return disposal
  }
  // ONE cached settlement for every caller (concurrent and repeated callers get the
  // SAME outcome, failures included — never an early "already done").
  let settlement: Promise<void> | undefined
  const releaseAndDispose = (): Promise<void> => {
    settlement ??= (async () => {
      pane.releaseHandshake()
      try {
        await beginDisposal()
      } finally {
        // Restore the process streams/env after the cleanup ATTEMPT, and never
        // swallow a cleanup failure: the caller (and the temp lifecycle) must see it.
        pane.restore()
      }
    })()
    return settlement
  }
  // Registered BEFORE the boot and RETURNING the real cleanup promise, so the temp
  // lifecycle AWAITS it (a disposer that starts an async chain and returns undefined
  // would let the hook finish while the SDK is still live).
  life.defer(() => releaseAndDispose())
  fiber = await mountRunner(
    ctx, options.home, harness,
    options.session === undefined ? {} : { sessionId: options.session.id },
    options.session === undefined ? {} : { sessionId: options.session.id },
    options.appExit,
  )
  return { pane, ctx: ctx as unknown as Owned['ctx'], releaseAndDispose, beginDisposal }
}

test('TSP runner: a queued Ctrl+C in the handshake batch exits with the tty restored and no fatal', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const { liveTuiCountForTest } = await import('../../src/tui/process-slot.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('pr3a-tsp-runner-')
  const logFile = join(home, 'diag.log')

  const order: string[] = []
  let rawAtExit: boolean | undefined
  let paneRef: TspPane | undefined
  const owned = await ownTspBoot({
    life,
    home,
    logFile,
    // The legal quit intent (Ctrl+C) is decoded from the SAME read as the hello
    // reply: the SDK owns the tty before the application ownership transfer.
    beforeMount: pane => { paneRef = pane; pane.queueWithHandshake('\u0003') },
    appExit: () => {
      order.push('appExit')
      rawAtExit = paneRef === undefined ? undefined : paneRef.input.raw.at(-1)
    },
  })
  try {
    await waitUntil('the exit to complete', () => order.includes('appExit'))
    await owned.releaseAndDispose()
    // The SETTLED record — the cleanup/startup aftermath lands AFTER the request.
    const log = readFileSync(logFile, 'utf8')
    assert.ok(log.includes('tsp renderer selected'),
      `the real connector produced a renderer mount (log: ${log.slice(0, 500)})`)
    assert.equal(owned.pane.closeFrames(), 1, 'the acquired session was closed exactly ONCE')
    assert.equal(rawAtExit, false, 'raw mode was restored BEFORE hint/appExit')
    assert.ok(!log.includes('fatal'), `no startup fatal on a legal cancellation (log: ${log.slice(0, 400)})`)
    assert.equal(liveTuiCountForTest(), 0,
      'no live PiTui TuiApp remains AT SETTLEMENT (a live-app count, not a "never created" tally)')
  } finally {
    await owned.releaseAndDispose()
  }
})

test('TSP runner: a real PRE-SELECTION failure completes the fatal teardown (no stage without a producer)', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('pr3a-tsp-preselect-')
  const logFile = join(home, 'diag.log')

  let exits = 0
  // A REAL pre-selection failure that runs AFTER the surface lifecycle exists: the
  // extension host attach reads the service ledger FIRST, so a service whose
  // ledger throws fails the composition before the renderer attempt.
  const owned = await ownTspBoot({
    life,
    home,
    logFile,
    appExit: () => { exits += 1 },
    provide: ctx => {
      ctx.provide('piTuiExtensions', {
        _ledger: () => { throw new Error('injected extension attach failure') },
        detachSurface: () => {},
      })
    },
  })
  try {
    try {
      await waitUntil('the fatal teardown to finish', () => exits > 0)
    } catch {
      throw new Error(`the fatal never completed — log: ${readFileSync(logFile, 'utf8').slice(0, 900)}`)
    }
    await owned.releaseAndDispose()
    const log = readFileSync(logFile, 'utf8')
    assert.ok(log.includes('injected extension attach failure'),
      `the real pre-selection failure reached the fatal path (log: ${log.slice(0, 400)})`)
    assert.ok(!log.includes('the surface is not mounted'),
      'the pre-mount teardown never read an unmounted surface')
    assert.ok(!log.includes('TSP renderer disposal'),
      'a pre-attempt failure never produced an acquisition release attempt')
    assert.equal(owned.pane.probed(), false, 'the renderer attempt never started (connector calls: 0)')
  } finally {
    await owned.releaseAndDispose()
  }
})

test('TSP runner: a real fiber unload during a HELD handshake waits for the acquired renderer', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('pr3a-tsp-hmr-')
  const logFile = join(home, 'diag.log')

  const owned = await ownTspBoot({
    life,
    home,
    logFile,
    beforeMount: pane => pane.holdHandshake(),
    appExit: () => {},
  })
  try {
    await waitUntil('the SDK probe', () => owned.pane.probed())
    // The REAL HMR disposal while the handshake is held: the old disposer must not
    // complete before the acquired renderer is released.
    let disposalSettled = false
    const disposal = owned.beginDisposal().then(() => { disposalSettled = true })
    // A real held handshake cannot releaseAndDispose the disposer until the acquisition
    // completes; yield the event loop to let the unload reach its first await.
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(disposalSettled, false, 'the disposer WAITS for the held handshake')
    assert.equal(owned.pane.closeFrames(), 0, 'nothing was released yet')

    owned.pane.releaseHandshake()
    await disposal
    assert.equal(owned.pane.closeFrames(), 1, 'the acquired renderer was released exactly ONCE after the handshake')
    assert.ok(!readFileSync(logFile, 'utf8').includes('fatal'), 'the unload is not a startup fatal')
  } finally {
    await owned.releaseAndDispose()
  }
})

test('TSP runner: a held handshake that DECLINES after a fiber unload never starts PiTui', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const { liveTuiCountForTest } = await import('../../src/tui/process-slot.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('pr3a-tsp-decline-')
  const logFile = join(home, 'diag.log')

  const owned = await ownTspBoot({
    life,
    home,
    logFile,
    beforeMount: pane => pane.holdHandshake(),
    appExit: () => {},
  })
  try {
    await waitUntil('the SDK probe', () => owned.pane.probed())
    const disposal = owned.beginDisposal()
    owned.pane.decline() // the SDK gets no reply: it declines after its own timeout
    await disposal
    assert.equal(owned.pane.closeFrames(), 0, 'a declined handshake owns no session to close')
    assert.equal(liveTuiCountForTest(), 0,
      'no live PiTui TuiApp remains at settlement (a live-app count, not a "never created" tally; the selection log line is not a mount)')
    assert.ok(!readFileSync(logFile, 'utf8').includes('fatal'), 'a cancellation is not a fatal')
  } finally {
    await owned.releaseAndDispose()
  }
})

test('TSP runner: an acquired release failure reaches the ROOT cleanup outcome (Error)', async (t) => {
  await assertAcquiredReleaseFailure(t, new Error('acquired close exploded'))
})

test('TSP runner: an acquired release rejecting `undefined` is STILL a root cleanup failure', async (t) => {
  await assertAcquiredReleaseFailure(t, undefined)
})

/**
 * Drive the real cancellation path with the FIRST `x` close write failing: the
 * acquired tty owner's release rejects with the EXACT injected value, so the
 * published teardown transaction must reject — the ROOT records the cleanup
 * failure, not just a leaf warning.
 */
async function assertAcquiredReleaseFailure(t: TestContext, failure: unknown): Promise<void> {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('pr3a-tsp-release-')
  const logFile = join(home, 'diag.log')

  const order: string[] = []
  const owned = await ownTspBoot({
    life,
    home,
    logFile,
    beforeMount: pane => {
      pane.failCloseWrite(failure)
      pane.queueWithHandshake('\u0003')
    },
    appExit: () => { order.push('appExit') },
  })
  try {
    await waitUntil('the exit to complete', () => order.includes('appExit'))
    await owned.releaseAndDispose()
    const log = readFileSync(logFile, 'utf8')
    assert.ok(log.includes('tsp renderer: release failed after a cancelled startup'),
      `the leaf diagnostic records the failed acquired release (log: ${log.slice(0, 700)})`)
    assert.ok(log.includes('cleanup failed'),
      'the ROOT cleanup failure is observed — the shared outcome rejected instead of reporting success')
    assert.ok(!log.includes('fatal'), 'a cancellation is not a startup fatal')
  } finally {
    await owned.releaseAndDispose()
  }
}

test('TSP runner: the REAL composition consumes a LIVE session increment into the SDK pane', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const { fakeSession, event, sessionEvents } = await import('../support/runner-harness.ts')
  const { MessageId } = await import('@deepseek-ai/dsh-llm')
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('pr3a-tsp-live-')
  const logFile = join(home, 'diag.log')
  // A standing session with history: the initial events occupy indices 0..5, so the
  // next event index is 6. The composition RESUMES it and the increment below
  // continues from 6 — the shape the other runner suites use.
  const session = fakeSession({
    id: 'pr3a-live',
    header: { id: 'pr3a-live', cwd: home, createdAt: 0, version: 1 },
    events: sessionEvents('pr3a hydrated state'),
  })
  const marker = 'pr3a live increment'
  const owned = await ownTspBoot({ life, home, logFile, session, appExit: () => {} })
  try {
    // Wait until the composition has actually PAINTED the hydrated session: the SDK
    // probe happens during `connect`, well before the post-mount wiring exists.
    await waitUntil('the hydrated state on the SDK pane',
      () => wireNodes(owned.pane).some(node => String(node.p.text ?? '').includes('pr3a hydrated state')), 15_000)
    assert.ok(!owned.pane.output.text().includes(marker), 'the marker is not a replay of the initial state')
    const framesBefore = owned.pane.frameCount()

    // The OFFICIAL Host event plane, with a NEW token: a real increment on the session
    // the composition owns live.
    const base = 6
    owned.ctx.emit('session/event', session, event('turn/start', { turn: 1 }, base))
    owned.ctx.emit('session/event', session, event('step/start', { turn: 1, step: 0 }, base + 1))
    owned.ctx.emit('session/event', session, event('assistant/message', {
      turn: 1,
      step: 0,
      message: {
        id: MessageId('pr3a-live-message'),
        role: 'assistant',
        content: [{ type: 'text', text: marker }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
      usage: { inputTokens: 3, outputTokens: 1 },
      stream: [],
    }, base + 2, 'append'))
    owned.ctx.emit('session/event', session, event('step/end', { turn: 1, step: 0 }, base + 3))
    owned.ctx.emit('session/event', session, event('turn/end', { turn: 1, reason: { kind: 'completed' } }, base + 4))

    try {
      await waitUntil('the live increment on the SDK pane', () => wireNodes(owned.pane).some(node => String(node.p.text ?? '').includes(marker)), 15_000)
    } catch {
      throw new Error(`live increment never arrived; diag: ${readFileSync(logFile, 'utf8').slice(0, 600)}`)
    }
    assert.ok(owned.pane.frameCount() > framesBefore, 'the increment produced NEW frames on the wire')
    const during = owned.pane.output.text()
    assert.ok(!during.includes('\u001b]0;'), 'no unmanaged OSC 0 title while SDK owns tty')
    assert.ok(!/\u001b\]9;|\u001b\]777;/.test(during), 'no unmanaged completion notification')
    assert.ok(!/\u001b\[\?1004[hl]/.test(during), 'no unmanaged focus-reporting mode')
    await owned.releaseAndDispose()
    assert.ok(!/\u001b\[\?1004[hl]/.test(owned.pane.output.text()), 'exit also leaves focus reporting to SDK')
    assert.ok(!readFileSync(logFile, 'utf8').includes('fatal'), 'a live increment is not a fatal path')
  } finally {
    await owned.releaseAndDispose()
  }
})

test('notification stack: the REAL completion trigger writes OSC 9 when permitted and nothing when the gate is suspended', async () => {
  const { createTerminalOutputGate } = await import('../../src/app/bootstrap/terminal-output.ts')
  const { createNotificationRuntime } = await import('../../src/app/surface/notification-runtime.ts')
  const { createTerminalNotificationPresentation } = await import('../../src/tui/notification/runtime.ts')
  // The real components the composition pairs: the product's gate, the real
  // presentation/notifier and the real controller. The writer wrapper is the
  // composition's exact wiring — the gate admits application-side terminal writes
  // only while PiTui owns the tty.
  const run = (suspended: boolean): string => {
    const gate = createTerminalOutputGate()
    if (suspended) gate.suspend()
    let written = ''
    const presentation = createTerminalNotificationPresentation({
      writer: {
        write: (sequence: string) => {
          if (gate.applicationOwnsTerminal()) written += sequence
        },
      },
    })
    const runtime = createNotificationRuntime({
      presentation,
      notificationMode: 'always',
      notificationMethod: 'osc9',
    })
    // The authoritative settled boundary: running -> idle on the SAME live agent.
    runtime.setCompletionOwner('session-gate')
    runtime.onAgentStatus('session-gate', 'running')
    runtime.onAgentStatus('session-gate', 'idle')
    return written
  }

  // Positive control: the trigger IS observable when the application owns the tty,
  // so the suspended case is a real suppression rather than a silent no-op.
  const permitted = run(false)
  assert.ok(permitted.includes('\u001b]9;'),
    `the permitted completion writes the OSC 9 notification (got ${JSON.stringify(permitted)})`)
  assert.equal(run(true), '',
    'while the SDK owns the tty the SAME trigger writes nothing (OSC/BEL suppressed by the gate)')
})
