/**
 * The accepted rewind write owns the reload gate from its exact detail read
 * through fork settlement. The real application-event and submission owners
 * run with controlled read/write dependencies and the real reload command.
 */
import assert from 'node:assert/strict'
import { onTestFinished, test } from 'vitest'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { createApplicationEvents, type ApplicationEventsDeps } from '../../src/app/surface/application-events.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { createClientReloadCommandRequest } from '../../src/app/command/client-reload.ts'
import { registerReloadClientCommand, CLIENT_RELOAD_REFUSAL_NOTICES } from '../../src/tui/commands/utility.ts'
import { createClientReloadLifetimeOwner } from '../support/client-reload-lifetime-owner.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { runOwned as runOwnedReal, type OwnedTaskOptions } from '../../src/runtime/process/tasks.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { DraftFileStore } from '../../src/client/media/attachment/file-draft.ts'
import type { SessionForkOutcome } from '../../src/app/session/runtime.ts'

type ForkError = Extract<SessionForkOutcome, { kind: 'error' }>
type NavigationIdentity = ForkError['notificationNavigation']
type TerminalMode = 'success' | 'undefined' | 'throw' | 'abort' | 'superseded' | keyof typeof forkErrors

const hostRefusal: ForkError = {
  kind: 'error', reason: 'host-refused', text: 'fork refused by Host (gateway/internal)',
  notificationNavigation: { sessionId: 'session-a', navigationEpoch: 1 },
}
const cancellation: ForkError = {
  kind: 'error', reason: 'navigation-changed-before-dispatch', text: 'cancel detected at admission',
  notificationNavigation: { sessionId: 'session-a', navigationEpoch: 2 },
}
const forkErrors = {
  'fork-error': { outcome: hostRefusal, liveEpoch: 1, notices: [{ text: hostRefusal.text, kind: 'error' }] },
  'fork-error-stale': { outcome: hostRefusal, liveEpoch: 2, notices: [] },
  'fork-cancelled': { outcome: cancellation, liveEpoch: 2, notices: [{ text: 'session changed — rewind cancelled', kind: 'info' }] },
  'fork-cancelled-stale': { outcome: cancellation, liveEpoch: 3, notices: [] },
}

function event(type: string, data: Record<string, unknown>, seq: number): never {
  return { type, seq: SessionSeq(seq), time: 1, data } as never
}

/** Two completed human turns: the row value 6 is turn 2's start; its
 *  candidate forks at the first turn/end (seq 5) and restores prompt B. */
function loadedWindow(): readonly never[] {
  return [
    event('turn/start', { turn: 1 }, 0),
    event('user/message', { id: MessageId('u-1'), role: 'user', content: [{ type: 'text', text: 'A' }], source: { kind: 'user' } }, 2),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 5),
    event('turn/start', { turn: 2 }, 6),
    event('user/message', { id: MessageId('u-2'), role: 'user', content: [{ type: 'text', text: 'B' }], source: { kind: 'user' } }, 8),
    event('turn/end', { turn: 2, reason: { kind: 'completed' } }, 11),
  ]
}

interface Harness {
  readonly controller: ReturnType<typeof createClientReloadLifetimeOwner>['controller']
  readonly notices: Array<{ text: string; kind: string | undefined }>
  readonly draft: { value: string }
  readonly forkCalls: { value: number }
  readonly forkAtSeq: { value: number | undefined }
  readonly forkPending: { value: boolean }
  readonly checkedNavigations: NavigationIdentity[]
  setLiveNavigation(identity: NavigationIdentity): void
  open(): void
  select(value: string): void
  cancel(): void
  resolveLoad(): void
  rejectLoad(error: unknown): void
  resolveFork(outcome: SessionForkOutcome): void
  readonly requests: number
  reload(): Promise<{ kind: string; text?: string }>
  drain(): Promise<void>
}

function setup(mode: TerminalMode): Harness {
  const owner = createClientReloadLifetimeOwner()
  const notices: Array<{ text: string; kind: string | undefined }> = []
  const draft = { value: '' }
  const forkCalls = { value: 0 }
  const forkAtSeq: { value: number | undefined } = { value: undefined }
  const forkPending = { value: false }
  let liveNavigation: NavigationIdentity = { sessionId: 'session-a', navigationEpoch: 0 }
  const checkedNavigations: NavigationIdentity[] = []
  let picker: { onSelect: (value: string) => void; onCancel: () => void } | undefined
  const app = {
    getDraft: () => draft.value,
    setDraft: (text: string) => { draft.value = text },
    setEditorText: (text: string) => { draft.value = text },
    notify: (text: string, kind?: string) => { notices.push({ text, kind }) },
    openPicker: (rows: unknown, onSelect: (value: string) => void, onCancel: () => void) => {
      assert.ok(Array.isArray(rows) && rows.length === 1, 'the real outline produced exactly one rewind row')
      picker = { onSelect, onCancel }
    },
  }
  let resolveLoad!: () => void
  let rejectLoadGate!: (error: unknown) => void
  const loadGate = new Promise<void>((resolve, reject) => { resolveLoad = resolve; rejectLoadGate = reject })
  let resolveFork!: (outcome: SessionForkOutcome) => void
  const forkGate = new Promise<SessionForkOutcome>(resolve => { resolveFork = resolve })
  const controller = new AbortController()
  const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })
  const owned: Promise<void>[] = []

  const deps = {
    submission: owner.controller,
    viewer: {}, status: {}, settings: {}, subagentDelivery: {},
    surface: {
      app,
      display: { getViewerGeneration: () => 0 },
      get composer() { return { getDraft: () => draft.value } },
      handleTerminalFocus: () => {},
      noteUserInput: () => {},
      openTasksBrowser: () => {},
    },
    client: { readClipboardImage: async () => ({ kind: 'unavailable' }) },
    drafts: { images: new DraftImageStore(), files: new DraftFileStore() },
    imageLimits: () => undefined,
    lifecycle: {
      runOwned: <T>(label: string, task: () => T | Promise<T>, options: Omit<OwnedTaskOptions<T>, 'diag'> | undefined): void => {
        let taskPromise: Promise<T>
        try {
          taskPromise = Promise.resolve(task())
        } catch (error) {
          taskPromise = Promise.reject(error)
        }
        runOwnedReal(label, () => taskPromise, { ...options, diag })
        owned.push(taskPromise.then(() => undefined, () => undefined))
      },
      isCleanedUp: () => false,
      requestExit: () => {},
      liveAgent: () => ({ session: { id: 'session-a' } }),
      generation: () => 1,
      currentSessionId: () => liveNavigation.sessionId,
      navigationEpoch: () => liveNavigation.navigationEpoch,
      signal: () => controller.signal,
    },
    rewind: {
      turnOutline: () => [
        { turn: 1, seq: 0, prompt: 'A', response: 'a' },
        { turn: 2, seq: 6, prompt: 'B', response: 'b' },
      ],
      captureSelectionIdentity: () => ({}),
      isSelectionCurrent: () => mode !== 'superseded',
      loadThrough: () => {
        if (mode === 'undefined') {
          return Promise.resolve(undefined)
        }
        return loadGate.then(() => loadedWindow())
      },
      forkSession: (_source: string, atSeq: number, onAdopted: () => void): Promise<SessionForkOutcome> => {
        forkCalls.value += 1
        forkAtSeq.value = atSeq
        forkPending.value = true
        const pending = forkGate.then(outcome => {
          forkPending.value = false
          if (outcome.kind === 'success') onAdopted()
          return outcome
        })
        return pending
      },
      isNavigationCurrent: (identity: NavigationIdentity) => {
        checkedNavigations.push(identity)
        return mode !== 'superseded' && identity.sessionId === liveNavigation.sessionId && identity.navigationEpoch === liveNavigation.navigationEpoch
      },
    },
  } as unknown as ApplicationEventsDeps
  const ownerEvents = createApplicationEvents(deps)
  onTestFinished(async () => {
    resolveLoad()
    resolveFork({
      kind: 'error', reason: 'fork-failed', text: 'fixture teardown',
      notificationNavigation: { sessionId: 'session-a', navigationEpoch: 0 },
    })
    await Promise.all(owned)
  })
  const registry = createClientCommandRegistry(parseCommand)
  let requests = 0
  const gate = createClientReloadCommandRequest({
    facts: {
      supported: () => true,
      capable: () => true,
      ready: () => true,
      draftText: () => draft.value,
      stagedImageCount: () => 0,
      stagedFileCount: () => 0,
      hasUnsettledUserWrite: () => owner.controller.hasUnsettledClientWrite(),
      hasUnsettledInteraction: () => false,
      hasUnsettledTransition: () => forkPending.value,
    },
    request: () => {
      requests += 1
      return { kind: 'accepted' }
    },
  })
  registerReloadClientCommand({
    runner: { requestClientReload: gate },
    registerTuiCommand: (spec) => { registry.register({ name: spec.name, description: spec.description, handler: spec.handler }) },
    recordCommandDraftDisposition: () => {},
  })
  const reloadCommand = registry.get('reload-client')
  assert.ok(reloadCommand !== undefined)
  return {
    controller: owner.controller,
    notices,
    draft,
    forkCalls,
    forkAtSeq,
    forkPending,
    checkedNavigations,
    setLiveNavigation: identity => { liveNavigation = identity },
    open: () => ownerEvents.openRewindPicker(),
    select: (value) => {
      assert.ok(picker !== undefined, 'the real rewind picker opened')
      picker.onSelect(value)
    },
    cancel: () => {
      assert.ok(picker !== undefined)
      picker.onCancel()
    },
    resolveLoad: () => {
      if (mode === 'abort') {
        rejectLoadGate(new DOMException('aborted', 'AbortError'))
        return
      }
      resolveLoad()
    },
    rejectLoad: (error) => { rejectLoadGate(error) },
    resolveFork: (outcome) => { resolveFork(outcome) },
    get requests() { return requests },
    reload: async () => await (reloadCommand.handler as unknown as (i: { commandId: string; rawInput: string; signal: AbortSignal }) => { kind: string; text?: string })({
      commandId: 'cmd-reload',
      rawInput: '',
      signal: controller.signal,
    }),
    drain: async (): Promise<void> => {
      for (const task of owned) await task
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for the rewind lifetime/gate')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('the rewind selection holds the reload gate from loadThrough through the fork settlement', async () => {
  const harness = setup('success')
  harness.open()
  harness.select('6')
  assert.equal(harness.controller.hasUnsettledClientWrite(), true, 'the selection registers synchronously')
  assert.equal(harness.forkPending.value, false, 'no fork is pending during the pre-fork read')
  assert.equal(harness.forkCalls.value, 0)

  const preForkRefusal = await harness.reload()
  assert.equal(preForkRefusal.kind, 'error')
  assert.equal(preForkRefusal.text, CLIENT_RELOAD_REFUSAL_NOTICES.submission)
  assert.equal(harness.requests, 0)

  harness.resolveLoad()
  await waitFor(() => harness.forkCalls.value === 1)
  assert.equal(harness.forkAtSeq.value, 5, 'the candidate forks at the predecessor turn end')
  assert.equal(harness.forkPending.value, true)
  assert.equal(harness.controller.hasUnsettledClientWrite(), true, 'the lifetime covers the fork too')

  const forkRefusal = await harness.reload()
  assert.equal(forkRefusal.kind, 'error')
  assert.equal(forkRefusal.text, CLIENT_RELOAD_REFUSAL_NOTICES.submission)
  assert.equal(harness.requests, 0)

  harness.setLiveNavigation({ sessionId: 'session-a', navigationEpoch: 1 })
  harness.resolveFork({ kind: 'success', adoptedNavigation: { sessionId: 'session-a', navigationEpoch: 1 } })
  await harness.drain()
  assert.equal(harness.controller.hasUnsettledClientWrite(), false)
  assert.equal(harness.draft.value, 'B', 'the adoption restored the exact prompt')
  assert.equal(harness.forkCalls.value, 1, 'no duplicate fork')
  assert.equal(harness.notices.some(notice => notice.text === 'rewound to turn 2'), true)

  // The restored prompt is real unsent input: the gate refuses for the draft
  // while the rewind lifetime is already released. Clear it (the user's edit)
  // and the SAME gate accepts.
  const draftRefusal = await harness.reload()
  assert.equal(draftRefusal.kind, 'error')
  assert.equal(draftRefusal.text, CLIENT_RELOAD_REFUSAL_NOTICES['draft-text'])
  harness.draft.value = ''
  const accepted = await harness.reload()
  assert.equal(accepted.kind, 'success')
  assert.equal(harness.requests, 1)
  assert.equal(harness.controller.hasUnsettledClientWrite(), false, '/reload-client never counts itself')
})

test.each(['undefined', 'throw', 'abort', 'superseded', 'fork-error', 'fork-error-stale', 'fork-cancelled', 'fork-cancelled-stale'] as const)(
  'rewind %s releases the exact accepted-write lifetime without restoring a draft',
  async (mode) => {
    const harness = setup(mode)
    harness.open()
    harness.select('6')
    assert.equal(harness.controller.hasUnsettledClientWrite(), true, 'registered at acceptance')
    const settlement = mode in forkErrors ? forkErrors[mode as keyof typeof forkErrors] : undefined
    if (mode === 'throw') {
      harness.rejectLoad(new Error('loadThrough failed'))
    } else if (mode === 'undefined') {
      // loadThrough resolves undefined immediately.
    } else if (settlement !== undefined) {
      harness.resolveLoad()
      await waitFor(() => harness.forkCalls.value === 1)
      assert.equal(harness.forkPending.value, true)
      assert.equal(harness.controller.hasUnsettledClientWrite(), true, 'the lifetime covers the fork')
      const noticesBefore = harness.notices.length
      const checksBefore = harness.checkedNavigations.length
      harness.setLiveNavigation({ sessionId: 'session-a', navigationEpoch: settlement.liveEpoch })
      harness.resolveFork(settlement.outcome)
      await harness.drain()
      assert.deepEqual(harness.checkedNavigations.slice(checksBefore), [settlement.outcome.notificationNavigation])
      assert.deepEqual(harness.notices.slice(noticesBefore), settlement.notices)
    } else {
      harness.resolveLoad()
    }
    await harness.drain()
    assert.equal(harness.controller.hasUnsettledClientWrite(), false)
    const accepted = await harness.reload()
    assert.equal(accepted.kind, 'success', 'no leaked lifetime')
    assert.equal(harness.requests, 1)
    assert.equal(harness.forkCalls.value, settlement !== undefined ? 1 : 0, 'exact dispatch count')
    assert.equal(harness.draft.value, '', 'no erroneous editor restoration')
    assert.equal(harness.notices.some(notice => notice.text.startsWith('rewound to turn')), false)
    assert.equal(harness.forkPending.value, false)
    if (mode === 'throw') {
      assert.ok(harness.notices.some(notice => notice.text === 'loadThrough failed'))
    }
  },
)

test('cancelling the unaccepted rewind picker never opens the reload gate lifetime', async () => {
  const harness = setup('success')
  harness.open()
  harness.cancel()
  assert.equal(harness.controller.hasUnsettledClientWrite(), false)
  assert.equal((await harness.reload()).kind, 'success')
  assert.equal(harness.requests, 1)
  assert.equal(harness.forkCalls.value, 0)
})
