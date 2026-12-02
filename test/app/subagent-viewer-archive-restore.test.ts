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
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { toolSummaryKeys } from '../../src/tui/transcript/tool-presentation.ts'
import { displaySeamStub } from '../support/display-seam-stub.ts'

const { started, disposeAll } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeAll() })

const PARENT = 'session-parent'
const CHILD = 'session-child'

function mountViewer(): {
  readonly vt: VirtualTerminal
  readonly app: TuiApp
  readonly viewer: ReturnType<typeof createViewerRuntime<SessionPresentationEvent>>
  readonly events: ReturnType<typeof createApplicationEvents>['events']
  readonly notices: string[]
  readonly prompts: Array<{ parentSessionId: string; childSessionId: string; delivery: string; text: string }>
  readonly releases: () => number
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
        let released = false
        return () => { if (!released) { released = true; releases += 1 } }
      },
    },
    lifecycle: {
      isCleanedUp: () => false,
      currentSessionId: () => PARENT,
      liveAgent: () => ({ session: { id: PARENT } }),
      signal: new AbortController().signal,
      runOwned: (label: string, task: () => unknown, options?: { onResult?: (value: unknown) => void }) => {
        void Promise.resolve().then(task).then(value => options?.onResult?.(value))
      },
    },
    subagentDelivery: {
      subagent: {
        prompt: async (request: { parentSessionId: string; childSessionId: string; delivery: string; content: Array<{ text: string }> }) => {
          prompts.push({
            parentSessionId: request.parentSessionId,
            childSessionId: request.childSessionId,
            delivery: request.delivery,
            text: request.content.map(part => part.text).join(''),
          })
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
  return { vt, app, viewer, events, notices, prompts, releases: () => releases, setArchive }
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
