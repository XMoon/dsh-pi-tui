import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { createApplicationEvents } from '../../../src/app/surface/application-events.ts'
import {
  createViewerRuntime,
  type ViewerChildSource,
  type ViewerChildView,
} from '../../../src/app/surface/viewer-runtime.ts'
import type { SessionPresentationEvent } from '../../../src/app/surface/session-presentation.ts'
import type { SurfaceRuntime } from '../../../src/app/surface/runtime.ts'
import { TuiApp } from '../../../src/tui-app.ts'
import { runOwned } from '../../../src/runtime/process/tasks.ts'
import { createDiag } from '../../../src/runtime/process/diagnostics.ts'
import { DraftImageStore } from '../../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../../src/client/media/attachment/file-draft.ts'
import { toolSummaryKeys } from '../../../src/tui/transcript/tool-presentation.ts'
import { displaySeamStub } from '../../support/display-seam-stub.ts'
import { createAppLifecycleGuard } from '../../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../../support/virtual-terminal.ts'

const { started, disposeAll } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeAll() })

const PARENT = 'session-parent'
const CHILD = 'session-child'
const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })

function mountLockedViewer(options: { readonly promptThrows?: boolean } = {}) {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  started.add(app)
  let cleanedUp = false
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
    isCleanedUp: () => cleanedUp,
    summaryKeys: toolSummaryKeys,
    currentSessionId: () => undefined,
    viewerParentSessionId: () => PARENT,
    liveParentSessionId: () => PARENT,
    childView,
    refreshStatus: () => {},
    restoreMainTranscriptAnchor: () => {},
    runDetached: () => {},
  })
  let exitRequests = 0
  let permissionCycles = 0
  let releases = 0
  let active = 0
  let writerSectionCalls = 0
  let steers = 0
  const notices: string[] = []
  const prompts: Array<{ parentSessionId: string; childSessionId: string; text: string }> = []
  const steerSubject = { session: { id: CHILD } }
  const deps = {
    lockedViewer: true,
    archiveEligibility: () => 'current' as const,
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
      withWriterSection: () => Promise.reject(new Error('the locked viewer must not require the main writer section')),
    },
    queueManager: { open: () => {} },
    viewer,
    surface: {
      app,
      display: { getViewerGeneration: () => app.getViewerGeneration() },
      handleTerminalFocus: () => {},
      noteUserInput: () => {},
      openTasksBrowser: () => {},
    },
    status: { cyclePermission: () => { permissionCycles += 1 } },
    settings: { busyEnter: () => false },
    client: {},
    drafts: { images: new DraftImageStore(), files: new DraftFileStore() },
    imageLimits: () => undefined,
    rewind: {},
    subagentDelivery: {
      queueSubjectFor: (childId: string) =>
        viewer.viewedQueueAuthority()?.childSessionId === childId ? steerSubject : undefined,
      pendingInputReader: {
        snapshot: () => ({
          running: true,
          items: [{ id: 'queued-1', placement: 'queued' }],
        }) as never,
      },
      writer: {
        prompt: async () => { throw new Error('must not prompt the parent') },
        updateQueue: async () => {
          steers += 1
          return { kind: 'committed' }
        },
      },
      writerSection: async <T>(task: () => Promise<T>): Promise<T> => {
        writerSectionCalls += 1
        return await task()
      },
      subagent: {
        prompt: async (request: {
          parentSessionId: string
          childSessionId: string
          content: Array<{ text?: string }>
        }) => {
          if (options.promptThrows === true) throw new Error('rejected by Host')
          prompts.push({
            parentSessionId: request.parentSessionId,
            childSessionId: request.childSessionId,
            text: request.content.map(part => part.text ?? '').join(''),
          })
          return { kind: 'ok' as const, messageId: 'msg-1' }
        },
      },
      hostFile: { canonicalizeMentions: async (_scope: unknown, text: string) => text },
    },
    lifecycle: {
      runOwned: <T>(label: string, task: () => T | Promise<T>, owned?: {
        onResult?: (value: T) => void
        onError?: (error: unknown) => void
        onCancel?: (error: unknown) => void
      }): void => {
        runOwned(label, task, { diag, ...owned })
      },
      isCleanedUp: () => cleanedUp,
      requestExit: () => { exitRequests += 1 },
      liveAgent: () => ({ session: { id: PARENT } }),
      generation: () => 1,
      currentSessionId: () => undefined,
      viewerParentSessionId: () => PARENT,
      navigationEpoch: () => 1,
      signal: () => new AbortController().signal,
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
  const originalNotify = app.notify.bind(app)
  app.notify = (text, kind) => { notices.push(text); originalNotify(text, kind) }
  return {
    app,
    vt,
    viewer,
    events,
    notices,
    prompts,
    exitRequests: () => exitRequests,
    permissionCycles: () => permissionCycles,
    releases: () => releases,
    active: () => active,
    writerSectionCalls: () => writerSectionCalls,
    steers: () => steers,
    cleanup: () => {
      cleanedUp = true
      viewer.dispose()
      app.dispose()
    },
  }
}

test('viewer subject changes notify subscribers and accept the locked parent session', async () => {
  const h = mountLockedViewer()
  const changes: number[] = []
  const throwingListener = (): void => { throw new Error('subscriber failed') }
  h.viewer.subscribeSubjectChange(throwingListener)
  const unsubscribe = h.viewer.subscribeSubjectChange(() => { changes.push(1) })
  await h.viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  assert.equal(h.viewer.read()?.access, 'interactive-direct-child')
  assert.equal(h.viewer.viewedQueueAuthority()?.parentSessionId, PARENT)
  assert.equal(h.viewer.viewedQueueAuthority()?.childSessionId, CHILD)
  assert.equal(changes.length, 1, 'committing the viewing state wakes subscribers, even when one throws')
  assert.equal(h.viewer.exitView(), true)
  assert.equal(changes.length, 2, 'clearing the viewing state wakes subscribers')
  assert.equal(h.viewer.viewedQueueAuthority(), undefined)
  await h.viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  h.viewer.dispose()
  assert.equal(changes.length, 4, 'dispose wakes subscribers after releasing the viewing state')
  unsubscribe()
  h.cleanup()
})

test('locked viewer Escape and back request process exit while permission cycling is inert', async () => {
  const h = mountLockedViewer()
  assert.equal(h.events.lockedViewer, true)
  await h.viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  assert.equal(h.events.onSingleEscape?.(), true)
  assert.equal(h.exitRequests(), 1)
  assert.equal(h.viewer.isViewing(), true, 'the locked viewer does not exit locally; the process detach owns exit')
  h.events.onViewerBack?.()
  assert.equal(h.exitRequests(), 2)
  h.events.onCyclePermission?.()
  assert.equal(h.permissionCycles(), 0)
  h.cleanup()
})

test('locked viewer Ctrl+C and Ctrl+D request process exit in both viewer modes', async () => {
  for (const mode of ['continuable', 'one-shot'] as const) {
    const vt = new VirtualTerminal(80, 24)
    let exits = 0
    const app = new TuiApp(vt, {
      onSubmit: () => {},
      onExit: () => { exits += 1 },
      onSingleEscape: () => true,
      lockedViewer: true,
    })
    app.start()
    started.add(app)
    app.setViewerMode({
      parentSessionId: PARENT,
      childSessionId: CHILD,
      label: 'child',
      mode,
      activity: mode === 'continuable' ? 'running' : 'inactive',
    })
    await vt.waitForRender()
    vt.sendInput('\x03')
    await vt.waitForRender()
    assert.equal(exits, 1, `${mode}: Ctrl+C exits the locked viewer`)
    vt.sendInput('\x04')
    await vt.waitForRender()
    assert.equal(exits, 2, `${mode}: Ctrl+D exits the locked viewer`)
    app.dispose()
  }
})

test('locked viewer follow-up accepts the viewer parent and passes the writer section through', async () => {
  const h = mountLockedViewer()
  await h.viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  h.app.setEditorText('')
  h.events.onSubagentSubmit!({
    parentSessionId: PARENT,
    childSessionId: CHILD,
    text: 'follow this child',
    gesture: 'enter',
  })
  await vi.waitFor(() => assert.equal(h.releases(), 1))
  assert.deepEqual(h.prompts, [{
    parentSessionId: PARENT,
    childSessionId: CHILD,
    text: 'follow this child',
  }])
  assert.equal(h.active(), 0)
  h.events.onSubagentSubmit!({
    parentSessionId: PARENT,
    childSessionId: CHILD,
    text: '',
    gesture: 'accelerated',
  })
  await vi.waitFor(() => assert.equal(h.steers(), 1))
  await vi.waitFor(() => assert.equal(h.releases(), 2))
  assert.ok(h.writerSectionCalls() >= 1, 'the locked writer section is a direct pass-through')
  assert.equal(h.active(), 0)
  h.cleanup()
})

test('locked viewer rejected follow-up restores the child draft through the viewer parent', async () => {
  const h = mountLockedViewer({ promptThrows: true })
  await h.viewer.enterView(CHILD, 'child', 'continuable', PARENT, 'inactive', 1)
  h.app.setEditorText('')
  h.events.onSubagentSubmit!({
    parentSessionId: PARENT,
    childSessionId: CHILD,
    text: 'restore me',
    gesture: 'enter',
  })
  await vi.waitFor(() => assert.equal(h.releases(), 1))
  assert.equal(h.app.getDraft(), 'restore me')
  assert.ok(h.notices.some(text => text.includes('could not send to child')), JSON.stringify(h.notices))
  h.cleanup()
})
