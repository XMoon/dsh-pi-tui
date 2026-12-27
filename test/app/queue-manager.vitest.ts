/**
 * The Queue manager controller contract (PR-Q): the ONE application-level owner
 * of the per-occurrence queue panel.
 *
 * These tests drive the REAL controller over a fake Host projection and a fake
 * semantic writer: the raw content admission (never the display summary), the
 * exact occurrence id write target, the owner/scope fences, the settlement
 * vocabulary (committed/rejected/indeterminate/cancelled) and the local panel
 * state machine. The UI is covered separately by the panel/Dock/TSP suites.
 *
 * @module @xmoon76/dsh-pi-tui/queue-manager.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { QueueManagerController, type QueueManagerPresentation } from '../../src/app/queue/manager.ts'
import { queueTextOf } from '../../src/app/surface/pending-presentation.ts'
import { SessionArchivedAdmissionError, SESSION_ARCHIVED_NOTICE } from '../../src/app/session/archive-admission.ts'
import { TransitionInProgressError } from '../../src/app/session/operation-barrier.ts'
import type { PendingInputItem, PendingInputReader, PendingInputSnapshot } from '../../src/runtime/pending-input-reader-port.ts'
import type { SessionWriter, WriteOutcome } from '../../src/runtime/session-writer-port.ts'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

const DIAG = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {} }

interface HarnessOptions {
  readonly items?: readonly PendingInputItem[]
  readonly unavailable?: boolean
  readonly sessionId?: string | undefined
  readonly viewing?: boolean
  readonly running?: boolean
  readonly supportsResume?: boolean
}

interface WriteRecord {
  readonly sessionId: string
  readonly id: string
  readonly kind: 'edit' | 'remove' | 'steer'
  readonly content?: readonly unknown[]
}

function item(id: string, content: readonly unknown[], placement: 'queued' | 'steering' | 'context' = 'queued'): PendingInputItem {
  return { id, placement, content }
}

function harness(options: HarnessOptions = {}) {
  let items = options.items ?? []
  let sessionId: string | undefined = 'sessionId' in options ? options.sessionId : 'session-a'
  let unavailable = options.unavailable === true
  let viewing = options.viewing === true
  let running = options.running ?? true
  const writes: WriteRecord[] = []
  const resumes: string[] = []
  const notices: string[] = []
  let refreshes = 0
  const presents: number[] = []
  const tasks: Promise<void>[] = []
  let outcome: WriteOutcome = { kind: 'committed', value: undefined }
  let writerError: unknown
  let writeGate: {
    readonly promise: Promise<void>
    readonly started: Promise<void>
    readonly markStarted: () => void
    readonly release: () => void
  } | undefined
  let writerAdmissionGate: {
    readonly promise: Promise<void>
    readonly entered: Promise<void>
    readonly release: () => void
    readonly markEntered: () => void
  } | undefined
  const reader: PendingInputReader = {
    snapshot(id: string): PendingInputSnapshot | undefined {
      if (unavailable) return undefined
      assert.equal(id, sessionId)
      return { running, items }
    },
  }
  const writer: SessionWriter = {
    prompt: async () => ({ kind: 'committed', value: undefined }),
    updateQueue: async (id, itemId, action) => {
      writes.push(action.kind === 'edit'
        ? { sessionId: id, id: itemId, kind: 'edit', content: action.content }
        : { sessionId: id, id: itemId, kind: action.kind })
      if (writeGate !== undefined) {
        const gate = writeGate
        gate.markStarted()
        await gate.promise
      }
      return outcome
    },
    ...(options.supportsResume === false ? {} : {
      resumeQueue: async (id: string) => {
        resumes.push(id)
        if (writeGate !== undefined) {
          const gate = writeGate
          gate.markStarted()
          await gate.promise
        }
        return outcome
      },
    }),
    cancel: async () => ({ kind: 'committed', value: undefined }),
    rename: async () => ({ kind: 'committed', value: { title: 't' } }),
    refreshTitle: async () => ({ kind: 'unsupported', reason: 'none' }),
  }
  const controller = new QueueManagerController({
    reader,
    writer,
    captureSessionId: () => sessionId,
    captureSubject: () => ({ owner: sessionId }),
    isSubjectCurrent: (token) => (token as { owner?: string } | undefined)?.owner === sessionId,
    captureScope: () => (sessionId === undefined ? undefined : ({ sessionId } as never)),
    isScopeCurrent: () => true,
    isViewing: () => viewing,
    withWriter: async (_scope, task) => {
      if (writerError !== undefined) throw writerError
      // The writer admission can be held BEFORE the task runs, which is the
      // only way to prove the post-barrier viewer re-check.
      const gate = writerAdmissionGate
      if (gate !== undefined) {
        gate.markEntered()
        await gate.promise
      }
      return task()
    },
    beginClientWrite: () => () => {},
    runOwned: (_label, task) => { tasks.push(task()) },
    refreshPendingInput: () => { refreshes += 1 },
    notify: (message) => { notices.push(message) },
    textOf: content => queueTextOf(content as readonly ContentBlock[]),
  })
  const presentation: QueueManagerPresentation = {
    present: () => { presents.push(controller.view().mode === 'closed' ? 0 : 1) },
    retire: () => {},
  }
  controller.attach(presentation)
  const drain = async (): Promise<void> => {
    while (tasks.length > 0) await tasks.shift()
  }
  return {
    controller,
    writes,
    resumes,
    notices,
    presents,
    drain,
    setItems(next: readonly PendingInputItem[]) { items = next },
    setUnavailable(next: boolean) { unavailable = next },
    setRunning(next: boolean) { running = next },
    switchSession(next: string | undefined) { sessionId = next },
    setOutcome(next: WriteOutcome) { outcome = next },
    setWriterError(next: unknown) { writerError = next },
    setViewing(next: boolean) { viewing = next },
    diag: DIAG,
    refreshes: () => refreshes,
    holdWriterAdmission(): { readonly entered: Promise<void>; readonly release: () => void } {
      let release!: () => void
      let markEntered!: () => void
      const promise = new Promise<void>(resolve => { release = resolve })
      const entered = new Promise<void>(resolve => { markEntered = resolve })
      writerAdmissionGate = { promise, entered, release, markEntered }
      return {
        entered,
        release: () => {
          writerAdmissionGate = undefined
          release()
        },
      }
    },
    holdWrites(): { readonly started: Promise<void>; readonly release: () => void } {
      let release!: () => void
      let markStarted!: () => void
      const promise = new Promise<void>(resolve => { release = resolve })
      const started = new Promise<void>(resolve => { markStarted = resolve })
      writeGate = { promise, started, markStarted, release }
      return {
        started,
        release: () => {
          writeGate = undefined
          release()
        },
      }
    },
  }
}

test('a text-only occurrence opens Edit with the official textOf projection and writes one official edit', async () => {
  const h = harness({
    items: [
      item('occ-1', [{ type: 'text', text: 'first ' }, { type: 'text', text: ' second' }]),
      item('occ-2', [{ type: 'text', text: 'other' }]),
    ],
  })
  assert.deepEqual(h.controller.open(), { opened: true })
  const view = h.controller.view()
  assert.equal(view.mode, 'browse')
  assert.equal(view.count, 2)
  assert.equal(view.selectedId, 'occ-1')
  assert.equal(view.selected?.text, 'first   second')
  assert.equal(view.selected?.textOnly, true)

  h.controller.startEdit()
  assert.equal(h.controller.view().mode, 'edit')
  assert.equal(h.controller.view().draft, 'first  second')
  h.controller.setDraft('edited text')
  h.controller.save()
  await h.drain()

  assert.deepEqual(h.writes, [{
    sessionId: 'session-a',
    id: 'occ-1',
    kind: 'edit',
    content: [{ type: 'text', text: 'edited text' }],
  }])
  assert.equal(h.controller.view().mode, 'browse')
  assert.equal(h.controller.view().selectedId, 'occ-1')
})

test('an attachment-bearing occurrence refuses edit but supports exact remove', async () => {
  const h = harness({
    items: [{ ...item('occ-file', [
      { type: 'text', text: '📄 not a real file block' },
      { type: 'file', attachment: { attachmentId: 'a1', name: 'report.pdf', bytes: 128 * 1024 } },
    ]), rpcId: 'req-file' }],
  })
  h.controller.open()
  assert.equal(h.controller.view().rows[0]?.textOnly, false)
  h.controller.startEdit()
  assert.equal(h.controller.view().mode, 'browse', 'the edit page must not open')
  assert.equal(h.controller.view().notice?.text, 'Contains attachments · Editing unavailable')
  assert.deepEqual(h.writes, [])
  h.controller.startDelete()
  assert.equal(h.controller.view().mode, 'confirm-delete')
  h.controller.confirmDelete()
  await h.drain()
  assert.deepEqual(h.writes, [{ sessionId: 'session-a', id: 'occ-file', kind: 'remove' }])
  assert.equal(h.controller.view().mode, 'browse')
})

test('only queued occurrences are addressable: steering and context never enter the panel', () => {
  const h = harness({
    items: [
      item('q', [{ type: 'text', text: 'queued' }]),
      item('s', [{ type: 'text', text: 'steer' }], 'steering'),
      item('c', [{ type: 'text', text: 'context' }], 'context'),
    ],
  })
  h.controller.open()
  assert.deepEqual(h.controller.view().rows.map(row => row.id), ['q'])
  assert.equal(h.controller.view().count, 1)
})

test('a Side queue panel captures the Side session/scope, writes Side only, and retires on a subject switch', async () => {
  const sideId = 'side-1'
  const sideScope = { sessionId: sideId } as never
  const sideToken = { owner: sideId }
  let activeSessionId: string | undefined = sideId
  const items = [item('side-q', [{ type: 'text', text: 'queued side input' }])]
  const writes: Array<{ sessionId: string; id: string; kind: string }> = []
  const writerScopes: string[] = []
  const tasks: Promise<void>[] = []
  const controller = new QueueManagerController({
    reader: { snapshot: (id: string) => id === sideId ? { running: true, items } : { running: false, items: [] } },
    writer: {
      updateQueue: async (id: string, itemId: string, action: { kind: string }) => {
        writes.push({ sessionId: id, id: itemId, kind: action.kind })
        return { kind: 'committed' as const, value: undefined }
      },
    } as never,
    captureSessionId: () => activeSessionId,
    captureSubject: () => sideToken,
    isSubjectCurrent: token => token === sideToken && activeSessionId === sideId,
    captureScope: () => activeSessionId === sideId ? sideScope : undefined,
    isScopeCurrent: scope => activeSessionId === sideId && scope === sideScope,
    isViewing: () => false,
    withWriter: async <T,>(scope: { sessionId?: string }, task: () => Promise<T> | T): Promise<T> => {
      writerScopes.push(scope.sessionId ?? '')
      return await task()
    },
    beginClientWrite: () => () => {},
    runOwned: (_label, task) => { tasks.push(Promise.resolve(task())) },
    refreshPendingInput: () => {},
    notify: () => {},
    textOf: content => queueTextOf(content as readonly ContentBlock[]),
  })
  controller.attach({ present: () => {}, retire: () => {} })
  assert.deepEqual(controller.open(), { opened: true })
  assert.equal(controller.view().rows[0]?.text, 'queued side input')
  controller.startDelete()
  controller.confirmDelete()
  while (tasks.length > 0) await tasks.shift()
  assert.deepEqual(writes, [{ sessionId: sideId, id: 'side-q', kind: 'remove' }])
  assert.deepEqual(writerScopes, [sideId])
  activeSessionId = 'main-1'
  controller.retireIfStale()
  assert.equal(controller.view().mode, 'closed', 'leaving the Side retires its queue panel')
})

test('an empty queue and an unavailable projection are different states', () => {
  const empty = harness({ items: [] })
  empty.controller.open()
  assert.equal(empty.controller.view().list, 'ready')
  assert.equal(empty.controller.view().count, 0)
  assert.equal(empty.controller.view().mode, 'browse')

  const unavailable = harness({ unavailable: true })
  unavailable.controller.open()
  assert.equal(unavailable.controller.view().list, 'unavailable')
  assert.equal(unavailable.controller.view().count, 0)
})

test('a sessionless open states No active session and never creates a session', () => {
  const h = harness({ sessionId: undefined, items: [] })
  assert.deepEqual(h.controller.open(), { opened: true })
  assert.equal(h.controller.view().list, 'no-session')
  assert.equal(h.controller.view().mode, 'browse')
  assert.deepEqual(h.writes, [])
})

test('a blank draft is refused before any Host write', async () => {
  const h = harness({ items: [item('occ-1', [{ type: 'text', text: 'hello' }])] })
  h.controller.open()
  h.controller.startEdit()
  h.controller.setDraft('   \n ')
  h.controller.save()
  await h.drain()
  assert.deepEqual(h.writes, [])
  assert.equal(h.controller.view().mode, 'edit', 'the local draft stays editable')
  assert.match(h.controller.view().notice?.text ?? '', /non-whitespace/u)
})

test('a cross-client edit between open and save is refused instead of overwriting the newer text', async () => {
  const h = harness({ items: [item('occ-1', [{ type: 'text', text: 'version A' }])] })
  h.controller.open()
  h.controller.startEdit()
  h.controller.setDraft('my local edit')
  h.setItems([item('occ-1', [{ type: 'text', text: 'version B' }])])
  h.controller.save()
  await h.drain()
  assert.deepEqual(h.writes, [], 'the stale draft never reaches the Host')
  assert.equal(h.controller.view().mode, 'edit')
  assert.match(h.controller.view().notice?.text ?? '', /changed/u)
})

test.each([
  [{ kind: 'rejected', error: { code: 'gateway/bad-request', message: 'nope' } }, /Could not update.*nope/u],
  [{ kind: 'indeterminate', error: { code: 'gateway/unknown', message: 'unknown' } }, /unknown/u],
  [{ kind: 'cancelled' }, /cancelled/u],
] as const)('a %s settlement preserves the edit and does not retry', async (outcome, notice) => {
  const h = harness({ items: [item('occ-1', [{ type: 'text', text: 'hello' }])] })
  h.setOutcome(outcome)
  h.controller.open()
  h.controller.startEdit()
  h.controller.setDraft('new text')
  h.controller.save()
  await h.drain()
  assert.equal(h.writes.length, 1)
  assert.equal(h.controller.view().mode, 'edit')
  assert.equal(h.controller.view().draft, 'new text')
  assert.match(h.controller.view().notice?.text ?? '', notice)
})

test('a second intent while a write is in flight is refused (one writer call)', async () => {
  const h = harness({ items: [item('occ-1', [{ type: 'text', text: 'hello' }])] })
  h.setOutcome({ kind: 'committed', value: undefined })
  h.controller.open()
  h.controller.startEdit()
  h.controller.setDraft('one')
  const write = h.holdWrites()
  h.controller.save()
  h.controller.save()
  write.release()
  await h.drain()
  assert.equal(h.writes.length, 1)
})

test('cross-client deletion before confirmation reports no-longer-queued and never removes another row', async () => {
  const h = harness({ items: [item('occ-1', [{ type: 'text', text: 'one' }])] })
  h.controller.open()
  h.controller.startDelete()
  h.setItems([item('occ-2', [{ type: 'text', text: 'two' }])])
  h.controller.confirmDelete()
  await h.drain()
  assert.deepEqual(h.writes, [], 'the stale occurrence id is never re-pointed at the new row')
  assert.equal(h.controller.view().mode, 'browse')
  assert.equal(h.controller.view().notice?.text, 'This message is no longer queued')
})

test('entering a subagent viewer retires the open queue panel', () => {
  const h = harness({ items: [item('occ-1', [{ type: 'text', text: 'hello' }])] })
  h.controller.open()
  h.controller.startEdit()
  assert.equal(h.controller.view().mode, 'edit')
  h.setViewing(true)
  h.controller.retireIfStale()
  assert.equal(h.controller.view().mode, 'closed', 'the viewer is a newer display owner')
})

test('a viewer entered AFTER writer admission still blocks the parent EDIT (post-barrier fence)', async () => {
  const h = harness({ items: [item('occ-1', [{ type: 'text', text: 'hello' }])] })
  h.controller.open()
  h.controller.startEdit()
  h.controller.setDraft('edited')
  const gate = h.holdWriterAdmission()
  // Start the owned task while the viewer is still absent: it enters
  // withWriter and waits BEFORE the fence/body run.
  h.controller.save()
  const running = h.drain()
  await gate.entered
  h.setViewing(true)
  gate.release()
  await running
  assert.deepEqual(h.writes, [], 'the post-barrier isViewing fence refuses the parent queue edit')
  assert.equal(h.controller.view().mode, 'closed')
})

test('a viewer entered AFTER writer admission still blocks the parent REMOVE (post-barrier fence)', async () => {
  const h = harness({ items: [item('occ-1', [{ type: 'text', text: 'hello' }])] })
  h.controller.open()
  h.controller.startDelete()
  const gate = h.holdWriterAdmission()
  h.controller.confirmDelete()
  const running = h.drain()
  await gate.entered
  h.setViewing(true)
  gate.release()
  await running
  assert.deepEqual(h.writes, [], 'the post-barrier isViewing fence refuses the parent queue remove')
  assert.equal(h.controller.view().mode, 'closed')
})

test('a session-owner change retires the panel and a stale result never notifies the new subject', async () => {
  const h = harness({ items: [item('occ-1', [{ type: 'text', text: 'hello' }])] })
  h.controller.open()
  h.controller.startEdit()
  h.controller.setDraft('edited')
  h.switchSession('session-b')
  assert.equal(h.controller.view().mode, 'closed')
  // A save from the now-retired page cannot write to the replacement Session.
  h.controller.save()
  await h.drain()
  assert.deepEqual(h.writes, [])
})

test('the Dock preselection uses the exact Host id and a vanished id opens Browse with a notice', () => {
  const h = harness({
    items: [item('a', [{ type: 'text', text: 'a' }]), item('b', [{ type: 'text', text: 'b' }])],
  })
  h.controller.open({ initialItemId: 'b' })
  assert.equal(h.controller.view().selectedId, 'b')
  assert.equal(h.controller.view().notice, undefined)
  h.controller.open({ initialItemId: 'gone' })
  assert.equal(h.controller.view().mode, 'browse')
  assert.equal(h.controller.view().selectedId, undefined, 'a stale click never falls back to the first live row')
  assert.equal(h.controller.view().notice?.text, 'This message is no longer queued')
  // Enter/D with no selection perform no target operation at all.
  h.controller.startEdit()
  assert.equal(h.controller.view().mode, 'browse')
  assert.equal(h.controller.view().notice?.text, 'Select a queued message')
  h.controller.startDelete()
  assert.equal(h.controller.view().mode, 'browse')
  assert.deepEqual(h.writes, [])
  // The user's explicit selection re-enables the normal browse fallbacks.
  h.controller.select('a')
  assert.equal(h.controller.view().selectedId, 'a')
})

test('a write settling after the panel was closed never repaints or reopens it', async () => {
  const h = harness({ items: [item('occ-1', [{ type: 'text', text: 'hello' }])] })
  const write = h.holdWrites()
  h.controller.open()
  h.controller.startEdit()
  h.controller.setDraft('edited')
  h.controller.save()
  h.controller.close()
  const presentsAfterClose = [...h.presents]
  assert.equal(h.controller.view().mode, 'closed')
  write.release()
  await h.drain()
  assert.equal(h.controller.view().mode, 'closed', 'the closed panel stays closed after the Host write settles')
  assert.deepEqual(h.presents, presentsAfterClose, 'no presentation is re-emitted for the retired panel')
  assert.equal(h.refreshes(), 1, 'the shared Host projection is still refreshed after a committed retired write')
  assert.equal(h.writes.length, 1)
})

test('a Dock row preselection moves the open Browse selection instead of closing it', () => {
  const h = harness({
    items: [item('a', [{ type: 'text', text: 'a' }]), item('b', [{ type: 'text', text: 'b' }])],
  })
  h.controller.open()
  h.controller.open({ initialItemId: 'b' })
  assert.equal(h.controller.view().mode, 'browse')
  assert.equal(h.controller.view().selectedId, 'b')
  h.controller.startEdit()
  assert.equal(h.controller.view().mode, 'edit')
  // A row click while an edit page is open never discards the local draft.
  h.controller.open({ initialItemId: 'a' })
  assert.equal(h.controller.view().mode, 'edit')
  assert.equal(h.controller.view().selectedId, 'b')
})

test('a repeated open toggles the panel closed and Esc backs out one level', () => {
  const h = harness({ items: [item('occ-1', [{ type: 'text', text: 'hello' }])] })
  h.controller.open()
  h.controller.open()
  assert.equal(h.controller.view().mode, 'closed')
  h.controller.open()
  h.controller.startEdit()
  h.controller.cancelBack()
  assert.equal(h.controller.view().mode, 'browse')
  h.controller.cancelBack()
  assert.equal(h.controller.view().mode, 'closed')
})

test('a viewer refuses to open the manager and notifies instead', () => {
  const h = harness({ viewing: true, items: [item('occ-1', [{ type: 'text', text: 'hello' }])] })
  const result = h.controller.open()
  assert.equal(result.opened, false)
  assert.match(result.message ?? '', /subagent viewer/u)
  assert.equal(h.controller.view().mode, 'closed')
  assert.deepEqual(h.notices, ['Queue management is unavailable in a subagent viewer'])
})

test('steers the selected second occurrence once without touching the first or replacing its payload', async () => {
  const h = harness({
    items: [
      item('occ-a', [{ type: 'text', text: 'first queued' }]),
      item('occ-b', [
        { type: 'text', text: 'second queued' },
        { type: 'file', attachment: { attachmentId: 'host-file-b', name: 'report.pdf', bytes: 128 } },
      ]),
    ],
  })
  assert.deepEqual(h.controller.open(), { opened: true })
  h.controller.select('occ-b')
  assert.equal(h.controller.view().running, true)
  assert.equal(h.controller.view().selected?.textOnly, false, 'an attachment occurrence is steerable even though Edit is not')
  h.controller.steer()
  assert.equal(h.controller.view().pending, true)
  assert.equal(h.controller.view().mode, 'browse', 'Steer has no extra confirmation page')
  await h.drain()
  assert.deepEqual(h.writes, [{ sessionId: 'session-a', id: 'occ-b', kind: 'steer' }])
  assert.equal(Object.hasOwn(h.writes[0]!, 'content'), false, 'Steer moves the occurrence without rewriting its payload')
  assert.equal(h.controller.view().mode, 'browse')
  assert.equal(h.controller.view().pending, false)
  assert.equal(h.controller.view().selectedId, 'occ-b')
  assert.deepEqual(h.controller.view().rows.map(row => row.id), ['occ-a', 'occ-b'])
  assert.equal(h.refreshes(), 1)
})

test('a committed steer refreshes and moves selection to the next row when the steered occurrence leaves the queue', async () => {
  const h = harness({
    items: [
      item('occ-a', [{ type: 'text', text: 'first' }]),
      item('occ-b', [{ type: 'text', text: 'second' }]),
      item('occ-c', [{ type: 'text', text: 'third' }]),
    ],
  })
  h.controller.open()
  h.controller.select('occ-b')
  const write = h.holdWrites()
  h.controller.steer()
  const running = h.drain()
  await write.started
  h.setItems([
    item('occ-a', [{ type: 'text', text: 'first' }]),
    item('occ-c', [{ type: 'text', text: 'third' }]),
  ])
  write.release()
  await running
  assert.deepEqual(h.writes, [{ sessionId: 'session-a', id: 'occ-b', kind: 'steer' }])
  assert.equal(h.controller.view().mode, 'browse')
  assert.equal(h.controller.view().selectedId, 'occ-c', 'the ordinary Browse policy selects the row now at the same position')
  assert.equal(h.controller.view().notice, undefined)
  assert.equal(h.refreshes(), 1)
})

test('a second queue mutation while steer is pending is refused and only one write is sent', async () => {
  const h = harness({
    items: [
      item('occ-a', [{ type: 'text', text: 'first' }]),
      item('occ-b', [{ type: 'text', text: 'second' }]),
    ],
  })
  h.controller.open()
  h.controller.select('occ-b')
  const write = h.holdWrites()
  h.controller.steer()
  h.controller.steer()
  h.controller.startDelete()
  assert.equal(h.controller.view().pending, true)
  assert.equal(h.controller.view().mode, 'browse')
  assert.equal(h.controller.view().notice?.text, 'A queue write is in progress')
  write.release()
  await h.drain()
  assert.deepEqual(h.writes, [{ sessionId: 'session-a', id: 'occ-b', kind: 'steer' }])
  assert.equal(h.controller.view().pending, false)
})

test('idle and unavailable projections refuse steer without a writer call and state why', async () => {
  const idle = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
  idle.controller.open()
  assert.equal(idle.controller.view().running, false)
  idle.controller.steer()
  await idle.drain()
  assert.deepEqual(idle.writes, [])
  assert.equal(idle.controller.view().mode, 'browse')
  assert.equal(idle.controller.view().pending, false)
  assert.equal(idle.controller.view().notice?.text, 'Steering requires a running session')

  const unavailable = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])] })
  unavailable.controller.open()
  unavailable.setUnavailable(true)
  unavailable.controller.steer()
  await unavailable.drain()
  assert.deepEqual(unavailable.writes, [])
  assert.equal(unavailable.controller.view().notice?.text, 'Queue unavailable')
})

test('unselected, sessionless and vanished targets refuse steer without a writer call', async () => {
  const unselected = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])] })
  unselected.controller.open({ initialItemId: 'gone' })
  unselected.controller.steer()
  await unselected.drain()
  assert.deepEqual(unselected.writes, [])
  assert.equal(unselected.controller.view().notice?.text, 'Select a queued message')

  const sessionless = harness({ sessionId: undefined, items: [item('occ-a', [{ type: 'text', text: 'hello' }])] })
  sessionless.controller.open()
  sessionless.controller.steer()
  await sessionless.drain()
  assert.deepEqual(sessionless.writes, [])
  assert.equal(sessionless.controller.view().notice?.text, 'No active session')

  const vanished = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])] })
  vanished.controller.open()
  vanished.setItems([])
  vanished.controller.steer()
  await vanished.drain()
  assert.deepEqual(vanished.writes, [])
  assert.equal(vanished.controller.view().notice?.text, 'This message is no longer queued')
})

test('a running change, missing occurrence or non-queued placement after writer admission refuses before updateQueue', async () => {
  for (const change of ['idle', 'missing', 'steering'] as const) {
    const h = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])] })
    h.controller.open()
    const gate = h.holdWriterAdmission()
    h.controller.steer()
    const running = h.drain()
    await gate.entered
    if (change === 'idle') h.setRunning(false)
    if (change === 'missing') h.setItems([])
    if (change === 'steering') h.setItems([item('occ-a', [{ type: 'text', text: 'hello' }], 'steering')])
    gate.release()
    await running
    assert.deepEqual(h.writes, [], `${change}: the post-barrier re-read refuses before updateQueue`)
    assert.equal(h.controller.view().pending, false)
    if (change === 'idle') {
      assert.equal(h.controller.view().notice?.text, 'Steering requires a running session')
    } else {
      assert.equal(h.controller.view().notice?.text, 'This message is no longer queued')
    }
  }
})

test('a viewer or session replacement after writer admission fences a steer before any write', async () => {
  const viewing = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])] })
  viewing.controller.open()
  const viewGate = viewing.holdWriterAdmission()
  viewing.controller.steer()
  const viewingRun = viewing.drain()
  await viewGate.entered
  viewing.setViewing(true)
  viewGate.release()
  await viewingRun
  assert.deepEqual(viewing.writes, [])
  assert.equal(viewing.controller.view().mode, 'closed')

  const switched = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])] })
  switched.controller.open()
  const switchGate = switched.holdWriterAdmission()
  switched.controller.steer()
  const switchedRun = switched.drain()
  await switchGate.entered
  switched.switchSession('session-b')
  switchGate.release()
  await switchedRun
  assert.deepEqual(switched.writes, [])
  assert.equal(switched.controller.view().mode, 'closed')
})

test('a later state change never rewrites a dispatched committed or unknown steer settlement', async () => {
  const committed = harness({
    items: [
      item('occ-a', [{ type: 'text', text: 'first' }]),
      item('occ-b', [{ type: 'text', text: 'second' }]),
    ],
  })
  committed.setOutcome({ kind: 'committed', value: undefined })
  committed.controller.open()
  committed.controller.select('occ-b')
  const committedWrite = committed.holdWrites()
  committed.controller.steer()
  const committedRun = committed.drain()
  await committedWrite.started
  committed.setRunning(false)
  committed.setItems([item('occ-a', [{ type: 'text', text: 'first' }])])
  committedWrite.release()
  await committedRun
  assert.deepEqual(committed.writes, [{ sessionId: 'session-a', id: 'occ-b', kind: 'steer' }])
  assert.equal(committed.controller.view().notice, undefined, 'the committed write is not reinterpreted from later state')
  assert.equal(committed.controller.view().selectedId, 'occ-a')
  assert.equal(committed.refreshes(), 1)

  const unknown = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])] })
  unknown.setOutcome({ kind: 'indeterminate', error: { code: 'gateway/unknown', message: 'unknown' } })
  unknown.controller.open()
  const unknownWrite = unknown.holdWrites()
  unknown.controller.steer()
  const unknownRun = unknown.drain()
  await unknownWrite.started
  unknown.setRunning(false)
  unknownWrite.release()
  await unknownRun
  assert.deepEqual(unknown.writes, [{ sessionId: 'session-a', id: 'occ-a', kind: 'steer' }])
  assert.match(unknown.controller.view().notice?.text ?? '', /unknown/u)
  assert.equal(unknown.refreshes(), 0, 'an unknown steer does not pretend a refresh proves an outcome')
  assert.equal(unknown.controller.view().pending, false)
})

test('a non-committed steer settlement preserves the queue and never retries', async () => {
  const cases = [
    [{ kind: 'rejected', error: { code: 'session/steer-unavailable', message: 'not running' } }, /Could not steer.*not running/u],
    [{ kind: 'indeterminate', error: { code: 'gateway/unknown', message: 'unknown' } }, /unknown/u],
    [{ kind: 'cancelled' }, /cancelled/u],
  ] as const
  for (const [outcome, notice] of cases) {
    const h = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])] })
    h.setOutcome(outcome)
    h.controller.open()
    h.controller.steer()
    await h.drain()
    assert.deepEqual(h.writes, [{ sessionId: 'session-a', id: 'occ-a', kind: 'steer' }])
    assert.equal(h.controller.view().mode, 'browse')
    assert.equal(h.controller.view().selectedId, 'occ-a')
    assert.match(h.controller.view().notice?.text ?? '', notice)
    assert.equal(h.controller.view().pending, false)
  }
})

test('an edit target that disappears keeps the local draft and refuses save without writing', async () => {
  const h = harness({ items: [item('occ-a', [{ type: 'text', text: 'original' }])] })
  h.controller.open()
  h.controller.startEdit()
  h.controller.setDraft('my unsaved edit')
  h.setItems([item('occ-b', [{ type: 'text', text: 'replacement' }])])
  h.controller.save()
  await h.drain()
  assert.deepEqual(h.writes, [])
  assert.equal(h.controller.view().mode, 'edit')
  assert.equal(h.controller.view().draft, 'my unsaved edit')
  assert.match(h.controller.view().notice?.text ?? '', /no longer queued/u)
  assert.equal(h.controller.view().selectedId, 'occ-a')
})

// ── Stopped queue recovery (`resumeQueue`) ──────────────────────────────────

test('canResume is true only for an authoritative idle queue with at least one queued row', () => {
  const idle = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
  idle.controller.open()
  assert.equal(idle.controller.view().canResume, true)

  const running = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: true })
  running.controller.open()
  assert.equal(running.controller.view().canResume, false)

  const steeringOnly = harness({
    items: [item('occ-a', [{ type: 'text', text: 'hello' }], 'steering')],
    running: false,
  })
  steeringOnly.controller.open()
  assert.equal(steeringOnly.controller.view().canResume, false)

  const empty = harness({ items: [], running: false })
  empty.controller.open()
  assert.equal(empty.controller.view().canResume, false)

  const unavailable = harness({ unavailable: true, running: false })
  unavailable.controller.open()
  assert.equal(unavailable.controller.view().canResume, false)

  const sessionless = harness({ sessionId: undefined, items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
  sessionless.controller.open()
  assert.equal(sessionless.controller.view().canResume, false)
})

test('resume wakes an idle stopped queue once without requiring a selected row and reports admission only', async () => {
  const h = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
  h.controller.open({ initialItemId: 'gone' })
  assert.equal(h.controller.view().selectedId, undefined, 'the lost preselection stays unselected')
  assert.equal(h.controller.view().canResume, true)
  h.controller.resume()
  assert.equal(h.controller.view().pending, true)
  await h.drain()
  assert.deepEqual(h.resumes, ['session-a'], 'the whole stopped queue resumes with one writer call')
  assert.equal(h.controller.view().pending, false)
  assert.equal(h.controller.view().mode, 'browse')
  assert.equal(h.controller.view().selectedId, undefined, 'resume never invents a row selection')
  assert.deepEqual(h.controller.view().notice, { text: 'Queue resume requested', kind: 'info' },
    'the notice states Host admission, never terminal completion')
  assert.equal(h.refreshes(), 1)
  assert.deepEqual(h.writes, [])
})

test('resume refuses running, empty, unavailable and sessionless projections synchronously', async () => {
  const cases = [
    {
      label: 'running',
      harness: harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: true }),
      notice: 'Session is already running',
      kind: 'info',
    },
    {
      label: 'empty',
      harness: harness({ items: [], running: false }),
      notice: 'No queued messages to resume',
      kind: 'info',
    },
    {
      label: 'unavailable',
      harness: harness({ unavailable: true, running: false }),
      notice: 'Queue unavailable',
      kind: 'error',
    },
    {
      label: 'sessionless',
      harness: harness({ sessionId: undefined, items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false }),
      notice: 'No active session',
      kind: 'info',
    },
  ] as const
  for (const entry of cases) {
    entry.harness.controller.open()
    assert.equal(entry.harness.controller.view().canResume, false, entry.label)
    entry.harness.controller.resume()
    await entry.harness.drain()
    assert.deepEqual(entry.harness.resumes, [], `${entry.label}: no writer call`)
    assert.equal(entry.harness.controller.view().pending, false)
    assert.equal(entry.harness.controller.view().mode, 'browse')
    assert.deepEqual(entry.harness.controller.view().notice, { text: entry.notice, kind: entry.kind })
  }
})

test('a pending queue resume refuses concurrent resume, steer and delete with one writer call', async () => {
  const h = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
  h.controller.open()
  const write = h.holdWrites()
  h.controller.resume()
  const running = h.drain()
  await write.started
  assert.equal(h.controller.view().pending, true)
  h.controller.resume()
  h.controller.steer()
  h.controller.startDelete()
  assert.equal(h.controller.view().notice?.text, 'A queue write is in progress')
  assert.equal(h.controller.view().mode, 'browse')
  assert.deepEqual(h.resumes, ['session-a'])
  write.release()
  await running
  assert.equal(h.controller.view().pending, false)
  assert.equal(h.controller.view().notice?.text, 'Queue resume requested')
  assert.deepEqual(h.resumes, ['session-a'])
  assert.deepEqual(h.writes, [])
})

test('post-barrier running, empty, unavailable, viewer and session-switch states refuse resume before dispatch', async () => {
  {
    const h = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
    h.controller.open()
    const gate = h.holdWriterAdmission()
    h.controller.resume()
    const running = h.drain()
    await gate.entered
    h.setRunning(true)
    gate.release()
    await running
    assert.deepEqual(h.resumes, [])
    assert.equal(h.refreshes(), 0)
    assert.equal(h.controller.view().pending, false)
    assert.equal(h.controller.view().mode, 'browse')
    assert.deepEqual(h.controller.view().notice, { text: 'Session is already running', kind: 'info' })
  }
  {
    const h = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
    h.controller.open()
    const gate = h.holdWriterAdmission()
    h.controller.resume()
    const running = h.drain()
    await gate.entered
    h.setItems([item('occ-a', [{ type: 'text', text: 'hello' }], 'steering')])
    gate.release()
    await running
    assert.deepEqual(h.resumes, [])
    assert.equal(h.refreshes(), 1, 'a vanished queued row refreshes the shared projection')
    assert.equal(h.controller.view().pending, false)
    assert.equal(h.controller.view().mode, 'browse')
    assert.deepEqual(h.controller.view().notice, { text: 'No queued messages to resume', kind: 'info' })
  }
  {
    const h = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
    h.controller.open()
    const gate = h.holdWriterAdmission()
    h.controller.resume()
    const running = h.drain()
    await gate.entered
    h.setUnavailable(true)
    gate.release()
    await running
    assert.deepEqual(h.resumes, [])
    assert.equal(h.refreshes(), 0)
    assert.equal(h.controller.view().pending, false)
    assert.equal(h.controller.view().mode, 'browse')
    assert.deepEqual(h.controller.view().notice, { text: 'Queue unavailable', kind: 'error' })
  }
  {
    const viewing = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
    viewing.controller.open()
    const gate = viewing.holdWriterAdmission()
    viewing.controller.resume()
    const running = viewing.drain()
    await gate.entered
    viewing.setViewing(true)
    gate.release()
    await running
    assert.deepEqual(viewing.resumes, [])
    assert.equal(viewing.controller.view().mode, 'closed')
    assert.equal(viewing.controller.view().pending, false)
  }
  {
    const switched = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
    switched.controller.open()
    const gate = switched.holdWriterAdmission()
    switched.controller.resume()
    const running = switched.drain()
    await gate.entered
    switched.switchSession('session-b')
    gate.release()
    await running
    assert.deepEqual(switched.resumes, [])
    assert.equal(switched.controller.view().mode, 'closed')
    assert.equal(switched.controller.view().pending, false)
  }
})

test('resume reports archive, transition and unexpected admission errors without writing', async () => {
  const archived = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
  archived.setWriterError(new SessionArchivedAdmissionError('session-a', 'archived'))
  archived.controller.open()
  archived.controller.resume()
  await archived.drain()
  assert.deepEqual(archived.resumes, [])
  assert.equal(archived.controller.view().pending, false)
  assert.equal(archived.controller.view().mode, 'browse')
  assert.deepEqual(archived.controller.view().notice, { text: SESSION_ARCHIVED_NOTICE, kind: 'error' })

  const transition = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
  transition.setWriterError(new TransitionInProgressError())
  transition.controller.open()
  transition.controller.resume()
  await transition.drain()
  assert.deepEqual(transition.resumes, [])
  assert.equal(transition.controller.view().pending, false)
  assert.deepEqual(transition.controller.view().notice, {
    text: 'A session transition is in progress — try again in a moment',
    kind: 'info',
  })

  const faulted = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
  faulted.setWriterError(new Error('barrier fault'))
  faulted.controller.open()
  faulted.controller.resume()
  await faulted.drain()
  assert.deepEqual(faulted.resumes, [])
  assert.equal(faulted.controller.view().pending, false)
  assert.deepEqual(faulted.controller.view().notice, {
    text: 'Could not resume the queue: barrier fault',
    kind: 'error',
  })
})

test('a writer without resumeQueue reports unsupported honestly and never retries', async () => {
  const h = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false, supportsResume: false })
  h.controller.open()
  h.controller.resume()
  await h.drain()
  assert.deepEqual(h.resumes, [])
  assert.equal(h.controller.view().pending, false)
  assert.equal(h.controller.view().mode, 'browse')
  assert.deepEqual(h.controller.view().notice, {
    text: 'Queue resume is not supported: queue resumption is not supported by this session writer',
    kind: 'error',
  })
})

test('non-committed resume settlements surface honestly without refresh or automatic retry', async () => {
  const cases = [
    [{ kind: 'rejected', error: { code: 'session/not-found', message: 'gone' } }, 'Could not resume the queue: gone'],
    [{ kind: 'cancelled' }, 'Queue resume was cancelled'],
    [{ kind: 'indeterminate', error: { code: 'gateway/internal', message: 'unknown' } },
      'The queue resume result is unknown — check the queue before retrying'],
  ] as const
  for (const [outcome, notice] of cases) {
    const h = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
    h.setOutcome(outcome)
    h.controller.open()
    h.controller.resume()
    await h.drain()
    assert.deepEqual(h.resumes, ['session-a'], 'the stopped queue write is dispatched exactly once')
    assert.equal(h.controller.view().notice?.text, notice)
    assert.equal(h.controller.view().notice?.kind, 'error')
    assert.equal(h.controller.view().pending, false)
    assert.equal(h.controller.view().mode, 'browse')
    assert.equal(h.refreshes(), 0, 'a non-committed resume never pretends a refresh proves an outcome')
  }
})

test('a resume settling after the panel closed still refreshes without reopening', async () => {
  const h = harness({ items: [item('occ-a', [{ type: 'text', text: 'hello' }])], running: false })
  h.controller.open()
  const write = h.holdWrites()
  h.controller.resume()
  const running = h.drain()
  await write.started
  h.controller.close()
  const presentsAfterClose = [...h.presents]
  write.release()
  await running
  assert.equal(h.controller.view().mode, 'closed', 'the closed panel stays closed')
  assert.deepEqual(h.presents, presentsAfterClose, 'no presentation is re-emitted for the retired panel')
  assert.equal(h.refreshes(), 1, 'the shared Host projection is still refreshed after a committed retired resume')
  assert.deepEqual(h.resumes, ['session-a'])
})
