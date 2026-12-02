/**
 * SB-3 C4: the REAL viewer application route refuses a child prompt while the
 * Session is archived and restores the EXACT child draft through the real
 * viewer runtime and TuiApp editor. The successful control dispatches the same
 * content once to the semantic prompt port and keeps the editor cleared.
 *
 * Evidence level: headless application integration. The Host wire and physical
 * terminal are out of scope here (their owners cover them).
 * @module @xmoon76/dsh-pi-tui/subagent-viewer-archive-restore.test
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { createApplicationEvents } from '../../src/app/surface/application-events.ts'
import { createViewerRuntime, type ViewerChildSource, type ViewerChildView } from '../../src/app/surface/viewer-runtime.ts'
import type { SessionPresentationEvent } from '../../src/app/surface/session-presentation.ts'
import type { SurfaceRuntime } from '../../src/app/surface/runtime.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { cancellationError, runOwned } from '../../src/runtime/process/tasks.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { toolSummaryKeys } from '../../src/tui/transcript/tool-presentation.ts'
import { displaySeamStub } from '../support/display-seam-stub.ts'

const { started, disposeAll } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeAll() })

const PARENT = 'session-parent'
const CHILD = 'session-child'

function mountViewer(options: { readonly realRunOwned?: boolean; readonly cancelUpdateQueue?: boolean; readonly cancelPrompt?: boolean } = {}): {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly viewer: ReturnType<typeof createViewerRuntime<SessionPresentationEvent>>
  readonly events: ReturnType<typeof createApplicationEvents>['events']
  readonly notices: string[]
  readonly prompts: Array<{ parentSessionId: string; childSessionId: string; delivery: string; text: string }>
  readonly releases: () => number
  readonly active: () => number
  readonly steers: () => number
  readonly setArchive: (state: 'current' | 'archived' | 'unknown') => void
} {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  started.add(app)
  const notices: string[] = []
  const originalNotify = app.notify.bind(app)
  app.notify = (text, kind) => { notices.push(text); originalNotify(text, kind) }
  const prompts: Array<{ parentSessionId: string; childSessionId: string; delivery: string; text: string }> = []
  let releases = 0
  let active = 0
  let steers = 0
  // The steer's writer-subject identity is the exact object captured by the
  // gesture: a fresh object per read would (correctly) fail the TOCTOU check.
  const steerSubject = { session: { id: CHILD } }
  const view: ViewerChildView<SessionPresentationEvent> = {
    childSessionId: CHILD,
    parentSessionId: PARENT,
    snapshot: { durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '', revision: 1 },
    rehydrate: async () => undefined,
    loadOlder: async () => {},
    currentActivity: () => 'inactive',
    subscribe: () => ({ dispose() {} }),
    release: () => {},
  }
  const childView: ViewerChildSource<SessionPresentationEvent> = {
    open: async () => view,
    childWriterSubject: () => undefined,
  }
  const surface = {
    app,
    routeSessionEvent: () => {},
    repaint: () => {},
    refreshPendingInput: () => {},
    display: displaySeamStub(),
    restoreMainTranscriptAnchor: () => {},
  } as unknown as SurfaceRuntime<SessionPresentationEvent>
  const viewer = createViewerRuntime<SessionPresentationEvent>({
    surface,
    isCleanedUp: () => false,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => PARENT,
    liveParentSessionId: () => PARENT,
    childView,
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    runDetached: () => {},
  })
  let archive: 'current' | 'archived' | 'unknown' = 'archived'
  const setArchive = (state: 'current' | 'archived' | 'unknown'): void => { archive = state }
  const deps = {
    surface: { app },
    viewer,
    settings: { busyEnter: () => false },
    archiveEligibility: () => archive,
    submission: {
      beginClientWrite: () => {
        active += 1
        let released = false
        return () => {
          if (released) return
          released = true
          active -= 1
          releases += 1
        }
      },
    },
    lifecycle: {
      isCleanedUp: () => false,
      currentSessionId: () => PARENT,
      liveAgent: () => ({ session: { id: PARENT } }),
      signal: new AbortController().signal,
      runOwned: options.realRunOwned === true
        ? (label: string, task: () => unknown, owned?: { onResult?: (value: unknown) => void; onError?: (error: unknown) => void; onCancel?: (error: unknown) => void }) => {
          runOwned(label, task, { diag: createDiag({ stderrLevel: 'off' }), ...owned })
        }
        : (label: string, task: () => unknown, owned?: { onResult?: (value: unknown) => void }) => {
          void Promise.resolve().then(task).then(value => owned?.onResult?.(value))
        },
    },
    subagentDelivery: {
      queueSubjectFor: () => steerSubject,
      pendingInputReader: {
        snapshot: () => ({ running: true, items: [{ id: 'queued-1', placement: 'queued' }] }) as never,
      },
      writer: {
        prompt: async () => { throw new Error('the empty steer gesture must not send a prompt') },
        updateQueue: async () => {
          steers += 1
          return options.cancelUpdateQueue === true ? { kind: 'cancelled' } : { kind: 'committed' }
        },
      },
      writerSection: async (task: () => Promise<unknown>) => task(),
      subagent: {
        prompt: async (request: { parentSessionId: string; childSessionId: string; delivery: string; content: Array<{ text: string }> }) => {
          prompts.push({
            parentSessionId: request.parentSessionId,
            childSessionId: request.childSessionId,
            delivery: request.delivery,
            text: request.content.map(part => part.text).join(''),
          })
          if (options.cancelPrompt === true) throw cancellationError('child prompt cancelled')
          return { kind: 'ok', messageId: 'msg-1' }
        },
      },
      hostFile: { canonicalizeMentions: async (_scope: unknown, text: string) => text },
    },
  }
  const inert: unknown = new Proxy(function () {}, {
    get: (_target, key) => key === 'then' ? undefined : inert,
    apply: () => inert,
  })
  const full = new Proxy(deps as object, {
    get: (target, key) => key in target ? (target as Record<PropertyKey, unknown>)[key] : inert,
  }) as unknown as Parameters<typeof createApplicationEvents>[0]
  const events = createApplicationEvents(full).events
  return { vt, app, viewer, events, notices, prompts, releases: () => releases, active: () => active, steers: () => steers, setArchive }
}

async function enterChild(app: TuiApp, viewer: ReturnType<typeof createViewerRuntime<SessionPresentationEvent>>): Promise<void> {
  await viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive')
  app.setEditorText('exact child draft')
}

function submit(events: ReturnType<typeof createApplicationEvents>['events'], text: string): void {
  // The real TuiApp submit path clears the visible child draft before the
  // event carries the text; the restore contract is what this file exercises.
  events.onSubagentSubmit!({ parentSessionId: PARENT, childSessionId: CHILD, text, gesture: 'enter' })
}

test('an archived viewer child prompt restores the EXACT child draft and dispatches nothing', async () => {
  const h = mountViewer()
  await enterChild(h.app, h.viewer)
  h.app.setEditorText('')
  submit(h.events, 'exact child draft')
  assert.equal(h.prompts.length, 0, 'an archived child prompt reaches no semantic port')
  assert.equal(h.app.getDraft(), 'exact child draft', 'the real child editor restores the exact submitted text')
  assert.ok(h.notices.includes('Session archived — resolve or unarchive'),
    `the real viewer notice states the archive refusal: ${JSON.stringify(h.notices)}`)
  assert.equal(h.releases(), 0, 'the refusal is after the gate, so no write lease was taken')
  h.viewer.dispose()
  h.app.dispose()
})

test('a known-current viewer child prompt dispatches the same content once and keeps the editor cleared', async () => {
  const h = mountViewer()
  h.setArchive('current')
  await enterChild(h.app, h.viewer)
  h.app.setEditorText('')
  submit(h.events, 'exact child draft')
  for (let attempt = 0; attempt < 200 && h.prompts.length === 0; attempt += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.deepEqual(h.prompts, [{
    parentSessionId: PARENT,
    childSessionId: CHILD,
    delivery: 'queue',
    text: 'exact child draft',
  }], 'the same handler dispatches the exact official prompt once')
  assert.equal(h.releases(), 1, 'the accepted prompt releases its one write lease at settlement')
  assert.equal(h.app.getDraft(), '', 'the accepted child prompt never restores or duplicates the draft')
  assert.ok(!h.notices.includes('Session archived — resolve or unarchive'),
    `the positive control never states an archive refusal: ${JSON.stringify(h.notices)}`)
  h.viewer.dispose()
  h.app.dispose()
})

test('a cancelled child queue steer releases its write lease through the real owned cancellation path', async () => {
  const h = mountViewer({ realRunOwned: true, cancelUpdateQueue: true })
  h.setArchive('current')
  await enterChild(h.app, h.viewer)
  h.app.setEditorText('')
  const viewed = h.viewer.read()
  assert.deepEqual(
    { id: viewed?.id, parent: viewed?.parentSessionId, mode: viewed?.mode, access: viewed?.access },
    { id: CHILD, parent: PARENT, mode: 'continuable', access: 'interactive-direct-child' },
    'precondition: the viewer exposes the interactive direct child',
  )
  h.events.onSubagentSubmit!({ parentSessionId: PARENT, childSessionId: CHILD, text: '', gesture: 'accelerated' })
  for (let attempt = 0; attempt < 200 && h.releases() === 0; attempt += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(h.steers(), 1, 'the empty accelerated gesture reached the official queue writer once')
  assert.equal(h.releases(), 1, 'the real runOwned onCancel released the one write lease')
  assert.equal(h.active(), 0, 'the outer write aggregate is back to zero after cancellation')
  h.viewer.dispose()
  h.app.dispose()
})

test('a cancelled viewer child prompt settles and releases its lease through the real owned cancellation path', async () => {
  const h = mountViewer({ realRunOwned: true, cancelPrompt: true })
  h.setArchive('current')
  await enterChild(h.app, h.viewer)
  h.app.setEditorText('')
  h.events.onSubagentSubmit!({ parentSessionId: PARENT, childSessionId: CHILD, text: 'exact child draft', gesture: 'enter' })
  for (let attempt = 0; attempt < 200 && h.releases() === 0; attempt += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(h.prompts.length, 1, 'the follow-up reached the official prompt port once')
  assert.equal(h.releases(), 1, 'the real runOwned onCancel released the one write lease')
  assert.equal(h.active(), 0, 'the outer write aggregate is back to zero after cancellation')
  assert.equal(h.app.getDraft(), 'exact child draft', 'the cancelled follow-up restores the exact child draft')
  h.viewer.dispose()
  h.app.dispose()
})
