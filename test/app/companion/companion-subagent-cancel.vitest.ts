import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { SessionPresentationEvent } from '../../../src/app/surface/session-presentation.ts'
import type {
  ViewerChildOpenTarget,
  ViewerChildView,
} from '../../../src/app/surface/viewer-runtime.ts'
import { waitFor } from '../../support/remote-application-fixture.ts'
import { mountRemoteRunner } from '../../support/runner-remote-presentation-fixture.ts'
import { testLifecycle } from '../../support/temp-lifecycle.ts'

test('cancelling startup while enterView is pending releases the handle without reporting surface failure', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  let openStarted = false
  let resolveOpen: ((view: ViewerChildView<SessionPresentationEvent>) => void) | undefined
  let openSignal: AbortSignal | undefined
  let releaseCalls = 0
  let surfaceReadyCalls = 0
  const surfaceFailures: unknown[] = []
  const fixture = await mountRemoteRunner(life, {
    startupSettlement: {
      surfaceReady: () => { surfaceReadyCalls += 1 },
      surfaceFailed: (error: unknown) => { surfaceFailures.push(error) },
      companionSubagent: {
        parentSessionId: 'parent-cancel',
        childSessionId: 'child-cancel',
        mode: 'continuable',
        depth: 1,
        label: 'cancelled child',
      },
    } as never,
    beforeRunnerMount: (presentation) => {
      const childView = presentation.childView as {
        open: (target: ViewerChildOpenTarget) => Promise<ViewerChildView<SessionPresentationEvent> | undefined>
      }
      const originalOpen = childView.open
      childView.open = async target => {
        openStarted = true
        openSignal = target.signal
        return await new Promise(resolve => { resolveOpen = resolve })
      }
      life.defer(() => { childView.open = originalOpen })
    },
  })
  await waitFor('the child viewer open is pending', () => openStarted, 20_000)
  assert.equal(surfaceReadyCalls, 0, 'surfaceReady waits for viewer commit')
  assert.equal(surfaceFailures.length, 0)

  await fixture.dispose()
  assert.equal(openSignal?.aborted, true, 'runner disposal aborts the pending child open')
  const handle: ViewerChildView<SessionPresentationEvent> = {
    childSessionId: 'child-cancel',
    parentSessionId: 'parent-cancel',
    snapshot: { durableEvents: [], liveInputs: [], activity: 'inactive', cwd: '', revision: 1 },
    rehydrate: async () => undefined,
    loadOlder: async () => {},
    currentActivity: () => 'inactive',
    subscribe: () => ({ dispose() {} }),
    release: () => { releaseCalls += 1 },
  }
  resolveOpen!(handle)
  await waitFor('the late acquired child handle is released', () => releaseCalls === 1, 10_000)
  assert.equal(releaseCalls, 1)
  assert.equal(surfaceReadyCalls, 0, 'a cancelled startup never reports surfaceReady')
  assert.equal(surfaceFailures.length, 0, 'cancellation is not misreported as surfaceFailed')
})
