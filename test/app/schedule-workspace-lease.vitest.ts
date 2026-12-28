/**
 * The Schedule workspace's ONE mounted workspace-root lease.
 *
 * `/schedule` must reuse the repository's single `leaseWorkspaceScreen`
 * primitive: it is mutually exclusive with the Settings/Image/Job workspaces,
 * it closes exactly once through its own close path, a superseded handle can
 * never repaint, and the final teardown closes it (which is what disposes the
 * controller through `onClose`).
 *
 * @module @xmoon76/dsh-pi-tui/schedule-workspace-lease.vitest
 */

import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { stripTerminalSequences } from '@xmoon76/pi-tui'
import { TuiApp, type ScheduleWorkspaceBindings } from '../../src/tui-app.ts'
import { openScheduleWorkspace } from '../../src/app/schedule/runtime.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import type { SchedulePort } from '../../src/runtime/schedule-port.ts'
import type { SessionReader } from '../../src/runtime/session-reader-port.ts'
import type {
  ScheduleIntent,
  ScheduleWorkspaceSnapshot,
} from '../../src/app/schedule/presentation.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => { disposeStartedApps() })

function snapshot(overrides: Partial<ScheduleWorkspaceSnapshot> = {}): ScheduleWorkspaceSnapshot {
  const statusCounts = { active: 0, paused: 0, ended: 0 }
  for (const row of overrides.rows ?? []) statusCounts[row.status] += 1
  return {
    status: 'ready',
    filter: 'all',
    query: '',
    rows: [],
    total: 0,
    statusCounts,
    mode: 'list',
    sessions: [],
    sessionRosterState: 'unavailable',
    availableSessionIds: [],
    navigationPending: false,
    busy: false,
    pageEpoch: 0,
    ...overrides,
  }
}

function bindings(overrides: Partial<ScheduleWorkspaceBindings> & { readonly onClose?: () => void } = {}): {
  readonly bindings: ScheduleWorkspaceBindings
  readonly dispatches: ScheduleIntent[]
} {
  const dispatches: ScheduleIntent[] = []
  return {
    dispatches,
    bindings: {
      snapshot: () => snapshot(),
      dispatch: intent => { dispatches.push(intent) },
      ...overrides,
    },
  }
}

function startApp(): { readonly vt: VirtualTerminal; readonly app: TuiApp } {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

test('one Schedule lease owns the root; retired handles cannot affect its replacement, and disposal releases the current owner', async () => {
  const { vt, app } = startApp()
  let firstCloses = 0
  let secondCloses = 0
  const first = app.openScheduleWorkspace(bindings({ onClose: () => { firstCloses += 1 } }).bindings)
  await vt.waitForRender()
  assert.match(vt.getViewport().join('\n'), /Schedule · Tasks/u)
  assert.throws(() => app.openScheduleWorkspace(bindings().bindings), /a workspace screen is already leased/u)
  first.close()
  assert.equal(firstCloses, 1)
  const replacement = app.openScheduleWorkspace(bindings({ onClose: () => { secondCloses += 1 } }).bindings)
  await vt.waitForRender()
  first.update(snapshot({ status: 'stale', statusMessage: 'RETIRED LEASE UPDATE', mode: 'detail' }))
  first.close()
  await vt.waitForRender()
  const frame = vt.getViewport().map(stripTerminalSequences).join('\n')
  assert.match(frame, /Schedule · Tasks/u, 'the current list still owns the root')
  assert.doesNotMatch(frame, /RETIRED LEASE UPDATE|Schedule · Details/u)
  assert.equal(firstCloses, 1)
  assert.equal(secondCloses, 0)
  app.dispose()
  assert.equal(secondCloses, 1)
  replacement.close()
  assert.equal(secondCloses, 1)
})

test('a synchronous schedule subscription failure closes the mounted lease and allows a later open', async () => {
  const { vt, app } = startApp()
  const owned: Promise<void>[] = []
  let subscriptions = 0
  let unsubscribes = 0
  let listener: (() => void) | undefined
  const port = {
    catalog: async () => [],
    deliveryLimits: async () => ({ newSessionIntervalSeconds: 60 }),
    onChanged: (next: () => void) => {
      subscriptions += 1
      if (subscriptions === 1) throw new Error('schedule subscription failed')
      listener = next
      return () => {
        unsubscribes += 1
        listener = undefined
      }
    },
  } as unknown as SchedulePort
  const sessionReader = {
    list: async () => [],
    projectionBatch: async () => new Map(),
    searchStream: async function* () {
      yield { type: 'done', available: true, hasMore: false, complete: true } as const
    },
  } as unknown as SessionReader
  const open = () => openScheduleWorkspace({
    port,
    sessionReader,
    app: () => app,
    runOwned: (_label, task) => { owned.push(task()) },
    captureSessionSwitch: () => async () => ({ kind: 'failed', message: 'unused' }),
  })
  try {
    const failed = open()
    assert.equal(failed.kind, 'error')
    assert.match(failed.kind === 'error' ? failed.text : '', /schedule subscription failed/u)
    await vt.waitForRender()
    const failedFrame = vt.getViewport().map(stripTerminalSequences).join('\n')
    assert.doesNotMatch(failedFrame, /Schedule · Tasks|Loading scheduled tasks/u)
    assert.equal(owned.length, 0, 'the failed open started no Host read')

    assert.deepEqual(open(), { kind: 'success' })
    await Promise.all(owned)
    await vt.waitForRender()
    assert.match(vt.getViewport().map(stripTerminalSequences).join('\n'), /Schedule · Tasks/u)
    assert.equal(listener === undefined, false, 'the successful open owns one live subscription')
    vt.sendInput('\x1b')
    await vt.waitForRender()
    assert.doesNotMatch(vt.getViewport().map(stripTerminalSequences).join('\n'), /Schedule · Tasks/u)
    assert.equal(unsubscribes, 1)
    assert.equal(listener, undefined)
  } finally {
    app.dispose()
  }
})
