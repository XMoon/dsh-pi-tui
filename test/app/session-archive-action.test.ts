/**
 * SB-3: the Session Browser archive action owner.
 *
 * One gesture, one dispatch. These cases prove the frozen target admission
 * (view revision + proven archive state), the current-A unresolved-content
 * pre-check, the single confirmed Stop-and-Archive path, the operation-scoped
 * notices, and that a stale or unprovable target dispatches nothing.
 *
 * @module @xmoon76/dsh-pi-tui/session-archive-action.test
 */

import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import {
  SESSION_ARCHIVED_NOTICE,
  SESSION_ARCHIVE_BUSY_NOTICE,
  SESSION_ARCHIVE_RESOLVE_DRAFT_NOTICE,
  SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE,
  SESSION_ARCHIVE_STOP_REQUESTED_NOTICE,
  SESSION_ARCHIVE_UNKNOWN_NOTICE,
  SESSION_ARCHIVE_UNAVAILABLE_NOTICE,
  SESSION_PINNED_NOTICE,
  SESSION_PIN_BUSY_NOTICE,
  SESSION_PIN_STATE_UNKNOWN_NOTICE,
  SESSION_PIN_UNKNOWN_NOTICE,
  SESSION_RENAMED_NOTICE,
  SESSION_RENAME_BUSY_NOTICE,
  SESSION_RENAME_UNKNOWN_NOTICE,
  SESSION_RENAME_UNAVAILABLE_NOTICE,
  SESSION_PIN_UNAVAILABLE_NOTICE,
  SESSION_UNPINNED_NOTICE,
  SESSION_UNPIN_UNKNOWN_NOTICE,
  SESSION_UNARCHIVED_NOTICE,
  SessionArchiveActionOwner,
} from '../../src/app/command/session-archive-action.ts'
import type { SessionArchiveMutationPort, SessionArchiveMutationResult } from '../../src/runtime/session-archive-mutation-port.ts'
import type {
  SelectedSessionTitleAdmission,
  SelectedSessionTitleAuthority,
  SelectedSessionTitleOutcome,
  SelectedSessionTitlePort,
} from '../../src/runtime/selected-session-title-port.ts'
import type {
  SessionRenameIntent,
  SessionRenameTarget,
} from '../../src/app/command/session-archive-action.ts'
import { SESSION_ARCHIVE_DIRECT_CURRENT_NOTICE } from '../../src/app/command/session-archive-action.ts'
import { WorkspaceArchiveObservation } from '../../src/app/session/workspace-archive-observation.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import type {
  SessionWorkspaceFactsPort,
  WorkspaceFactsFrame,
  WorkspaceFactsHandle,
} from '../../src/runtime/session-workspace-facts-port.ts'

const TARGET = 'session-archive-target'
const CURRENT = 'session-current'
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

interface Scripted {
  readonly port: SessionWorkspaceFactsPort
  readonly handle: () => WorkspaceFactsHandle & { push(frame: WorkspaceFactsFrame): void }
}

/** The root observation needs ONE follow; the archive view it publishes is
 *  driven explicitly by each case. */
function scriptedFacts(): Scripted {
  const queue: WorkspaceFactsFrame[] = []
  let resolveNext: ((result: IteratorResult<WorkspaceFactsFrame>) => void) | undefined
  let ended = false
  let disposed = false
  const end = (): void => {
    if (ended) return
    ended = true
    queue.length = 0
    const resolve = resolveNext
    resolveNext = undefined
    resolve?.({ done: true, value: undefined })
  }
  const handle: WorkspaceFactsHandle & { push(frame: WorkspaceFactsFrame): void } = {
    push: (frame) => {
      if (ended) return
      const resolve = resolveNext
      if (resolve !== undefined) {
        // A waiting consumer receives this frame exactly once; it must not
        // also remain queued for the next iterator turn.
        resolveNext = undefined
        resolve({ done: false, value: frame })
        return
      }
      queue.push(frame)
    },
    isCurrent: () => !ended && !disposed,
    dispose: () => {
      if (disposed) return
      disposed = true
      end()
    },
    async *[Symbol.asyncIterator](): AsyncIterator<WorkspaceFactsFrame> {
      while (!ended) {
        const queued = queue.shift()
        if (queued !== undefined) {
          yield queued
          continue
        }
        const next = await new Promise<IteratorResult<WorkspaceFactsFrame>>((resolve) => { resolveNext = resolve })
        if (ended || next.done === true) return
        yield next.value
      }
    },
  }
  return {
    handle: () => handle,
    port: {
      readActivity: async () => [],
      observeActivity: () => ({
        setRoster: () => {},
        getSnapshot: () => ({ rosterRevision: 0, revision: 0, facts: [] }),
        subscribe: () => () => {},
        dispose: () => {},
      }),
      followWorkspaces: () => handle,
    },
  }
}

interface Harness {
  readonly owner: SessionArchiveActionOwner
  readonly observation: WorkspaceArchiveObservation
  readonly calls: Array<{ readonly op: string; readonly sessionId: string; readonly stopActivity: boolean }>
  readonly pinCalls: Array<{ readonly op: 'pin' | 'unpin'; readonly sessionId: string }>
  readonly revision: () => number
  readonly publish: (archive: readonly string[], pinned?: readonly string[]) => Promise<void>
}

function harness(options: {
  readonly mutation?: Omit<SessionArchiveMutationPort, 'pin' | 'unpin'>
  readonly pin?: SessionArchiveMutationPort['pin']
  readonly unpin?: SessionArchiveMutationPort['unpin']
  readonly unresolved?: (sessionId: string) => boolean
  readonly current?: () => string | undefined
  readonly selectedTitle?: SelectedSessionTitlePort
  readonly admitCurrent?: (sessionId: string) => SelectedSessionTitleAdmission
  readonly currentRename?: (intent: import('../../src/app/command/session-archive-action.ts').SessionRenameStoredIntent, title: string) => Promise<SelectedSessionTitleOutcome>
} = {}): Harness {
  const facts = scriptedFacts()
  const controller = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({ facts: facts.port, signal: controller.signal, diag })
  let pending: Array<() => void> = []
  observation.subscribe(() => {
    const release = pending
    pending = []
    for (const resolve of release) resolve()
  })
  observation.start()
  cleanups.push(() => {
    controller.abort()
    observation.dispose()
    diag.dispose()
  })
  const calls: Harness['calls'] = []
  const pinCalls: Harness['pinCalls'] = []
  const base: Omit<SessionArchiveMutationPort, 'pin' | 'unpin'> = options.mutation ?? {
    archiveCurrentSupported: true,
    archive: async (sessionId, archiveOptions) => {
      calls.push({ op: 'archive', sessionId, stopActivity: archiveOptions?.stopActivity === true })
      return { kind: 'archived', stopRequested: archiveOptions?.stopActivity === true }
    },
    unarchive: async (sessionId) => {
      calls.push({ op: 'unarchive', sessionId, stopActivity: false })
      return { kind: 'unarchived' }
    },
  }
  const mutation: SessionArchiveMutationPort = {
    ...base,
    pin: options.pin ?? (async (sessionId) => {
      pinCalls.push({ op: 'pin', sessionId })
      return { kind: 'pinned' }
    }),
    unpin: options.unpin ?? (async (sessionId) => {
      pinCalls.push({ op: 'unpin', sessionId })
      return { kind: 'unpinned' }
    }),
  }
  const owner = new SessionArchiveActionOwner({
    mutation,
    observation,
    hasUnresolvedContent: options.unresolved ?? (() => false),
    currentSessionId: options.current ?? (() => CURRENT),
    ...(options.selectedTitle === undefined ? {} : { selectedTitle: options.selectedTitle }),
    ...(options.admitCurrent === undefined ? {} : { admitCurrent: options.admitCurrent }),
    ...(options.currentRename === undefined ? {} : { currentRename: options.currentRename }),
    diag,
  })
  const publish = async (archived: readonly string[], pinned: readonly string[] = []): Promise<void> => {
    const changed = new Promise<void>(resolve => { pending.push(resolve) })
    facts.handle().push({
      type: 'baseline',
      items: [{ workspaceId: 'ws-a', path: '/ws', title: 'A', sessionIds: [TARGET, CURRENT] }],
      archivedSessionIds: archived,
      pinnedSessionIds: pinned,
    })
    await changed
  }
  return {
    owner,
    observation,
    calls,
    pinCalls,
    revision: () => observation.revision(),
    publish,
  }
}

test('one normal archive dispatches once and reports the plain notice', async () => {
  const h = harness()
  await h.publish([])
  const outcome = await h.owner.archive({ sessionId: TARGET, viewRevision: h.revision() })
  assert.deepEqual(outcome, { kind: 'archived', stopRequested: false, notice: SESSION_ARCHIVED_NOTICE })
  assert.deepEqual(h.calls, [{ op: 'archive', sessionId: TARGET, stopActivity: false }])
})

test('the current Session with unresolved content is blocked before any dispatch', async () => {
  const h = harness({ unresolved: sessionId => sessionId === CURRENT })
  await h.publish([])
  const outcome = await h.owner.archive({ sessionId: CURRENT, viewRevision: h.revision() })
  assert.deepEqual(outcome, { kind: 'blocked-draft', notice: SESSION_ARCHIVE_RESOLVE_DRAFT_NOTICE })
  assert.deepEqual(h.calls, [], 'the draft pre-check dispatches nothing')
})

test('a non-current target keeps its archive right even when the current Session has a draft', async () => {
  const h = harness({ unresolved: () => true })
  await h.publish([])
  const outcome = await h.owner.archive({ sessionId: TARGET, viewRevision: h.revision() })
  assert.equal(outcome.kind, 'archived')
  assert.equal(h.calls.length, 1)
})

test('Direct refuses the actual current archive and stop; a sibling still archives and Unarchive stays free', async () => {
  const calls: Array<{ readonly op: string; readonly sessionId: string; readonly stopActivity: boolean }> = []
  const directMutation: Omit<SessionArchiveMutationPort, 'pin' | 'unpin'> = {
    archiveCurrentSupported: false,
    archive: async (sessionId, archiveOptions): Promise<SessionArchiveMutationResult> => {
      calls.push({ op: 'archive', sessionId, stopActivity: archiveOptions?.stopActivity === true })
      return { kind: 'archived', stopRequested: archiveOptions?.stopActivity === true }
    },
    unarchive: async (sessionId): Promise<SessionArchiveMutationResult> => {
      calls.push({ op: 'unarchive', sessionId, stopActivity: false })
      return { kind: 'unarchived' }
    },
  }
  const h = harness({ mutation: directMutation, current: () => CURRENT })
  await h.publish([])
  const archive = await h.owner.archive({ sessionId: CURRENT, viewRevision: h.revision() })
  assert.deepEqual(archive, { kind: 'refused', notice: SESSION_ARCHIVE_DIRECT_CURRENT_NOTICE })
  const stop = await h.owner.confirmStop({ sessionId: CURRENT, viewRevision: h.revision() })
  assert.deepEqual(stop, { kind: 'refused', notice: SESSION_ARCHIVE_DIRECT_CURRENT_NOTICE })
  assert.deepEqual(calls, [], 'Direct current archive and its confirmed stop write nothing')

  const sibling = await h.owner.archive({ sessionId: TARGET, viewRevision: h.revision() })
  assert.equal(sibling.kind, 'archived', 'a non-current sibling keeps its archive right')
  assert.deepEqual(calls, [{ op: 'archive', sessionId: TARGET, stopActivity: false }])

  await h.publish([CURRENT])
  const unarchive = await h.owner.unarchive({ sessionId: CURRENT, viewRevision: h.revision() })
  assert.equal(unarchive.kind, 'unarchived', 'Unarchive is not restricted by the Direct current capability')
  assert.deepEqual(calls.at(-1), { op: 'unarchive', sessionId: CURRENT, stopActivity: false })
})

test('a stale painted revision and an unprovable archive view dispatch nothing', async () => {
  const h = harness()
  await h.publish([])
  const paintedRevision = h.revision()
  await h.publish([]) // a newer accepted view invalidates the painted frame
  assert.deepEqual(await h.owner.archive({ sessionId: TARGET, viewRevision: paintedRevision }), { kind: 'stale' })

  const unknown = harness()
  const outcome = await unknown.owner.archive({ sessionId: TARGET, viewRevision: unknown.revision() })
  assert.deepEqual(outcome, { kind: 'unavailable', notice: SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE })
  assert.deepEqual(unknown.calls, [])
})

test('a typed active refusal offers the confirmation and the confirmed call is ONE stop dispatch', async () => {
  const dispatches: Array<{ readonly sessionId: string; readonly stopActivity: boolean }> = []
  const h = harness({
    mutation: {
      archiveCurrentSupported: true,
      archive: async (sessionId, archiveOptions) => {
        dispatches.push({ sessionId, stopActivity: archiveOptions?.stopActivity === true })
        return archiveOptions?.stopActivity === true
          ? { kind: 'archived' as const, stopRequested: true }
          : { kind: 'active-refusal' as const, activity: [{ kind: 'turn' }] }
      },
      unarchive: async () => ({ kind: 'unarchived' as const }),
    },
  })
  await h.publish([])
  const first = await h.owner.archive({ sessionId: TARGET, viewRevision: h.revision() })
  assert.deepEqual(first, { kind: 'needs-confirmation', activity: [{ kind: 'turn' }] })
  assert.deepEqual(dispatches, [{ sessionId: TARGET, stopActivity: false }],
    'the typed active refusal is the result of exactly ONE normal (no-stop) request')
  // Cancel/back is a ZERO-dispatch path: no confirmation reaches the mutation
  // owner. A stale painted target is the same proof at the admission layer.
  const paintedRevision = h.revision()
  await h.publish([]) // a dismissed confirmation: the painted frame is superseded
  assert.deepEqual(
    await h.owner.confirmStop({ sessionId: TARGET, viewRevision: paintedRevision }),
    { kind: 'stale' },
  )
  assert.deepEqual(dispatches, [{ sessionId: TARGET, stopActivity: false }],
    'a cancelled/stale confirmation dispatches zero additional stop')
  const confirmed = await h.owner.confirmStop({ sessionId: TARGET, viewRevision: h.revision() })
  assert.deepEqual(confirmed, {
    kind: 'archived',
    stopRequested: true,
    notice: SESSION_ARCHIVE_STOP_REQUESTED_NOTICE,
  })
  assert.deepEqual(dispatches, [
    { sessionId: TARGET, stopActivity: false },
    { sessionId: TARGET, stopActivity: true },
  ], 'the explicit confirmation is exactly ONE stopActivity dispatch, and the ACK notice never claims "stopped"')
})

test('unarchive requires a proven archived target and reports the unarchive notice', async () => {
  const h = harness()
  await h.publish([])
  assert.deepEqual(await h.owner.unarchive({ sessionId: TARGET, viewRevision: h.revision() }), { kind: 'stale' })
  await h.publish([TARGET])
  const outcome = await h.owner.unarchive({ sessionId: TARGET, viewRevision: h.revision() })
  assert.deepEqual(outcome, { kind: 'unarchived', notice: SESSION_UNARCHIVED_NOTICE })
  assert.deepEqual(h.calls, [{ op: 'unarchive', sessionId: TARGET, stopActivity: false }])
})

test('one archive-family mutation in flight refuses every second entry and admits the next after settlement', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const dispatches: string[] = []
  const h = harness({
    mutation: {
      archiveCurrentSupported: true,
      archive: async () => {
        dispatches.push('archive')
        await gate
        return { kind: 'archived', stopRequested: false }
      },
      unarchive: async () => {
        dispatches.push('unarchive')
        await gate
        return { kind: 'unarchived' }
      },
    },
  })
  await h.publish([TARGET])
  const target = { sessionId: TARGET, viewRevision: h.revision() }
  const first = h.owner.unarchive(target)
  assert.deepEqual(await h.owner.unarchive(target), { kind: 'busy', notice: SESSION_ARCHIVE_BUSY_NOTICE })
  assert.deepEqual(await h.owner.archive(target), { kind: 'busy', notice: SESSION_ARCHIVE_BUSY_NOTICE },
    'the primary and the menu share the SAME operation-lifetime admission')
  assert.equal(dispatches.length, 1, 'only the first entry dispatched')
  release()
  assert.deepEqual(await first, { kind: 'unarchived', notice: SESSION_UNARCHIVED_NOTICE })
  assert.deepEqual(await h.owner.unarchive(target), { kind: 'unarchived', notice: SESSION_UNARCHIVED_NOTICE },
    'settlement releases the admission for a legal follow-up')
  assert.equal(dispatches.length, 2)
})

test('refused and indeterminate settlements keep operation-scoped truthful notices', async () => {
  const refused = harness({
    mutation: {
      archiveCurrentSupported: true,
      archive: async () => ({ kind: 'refused' as const, code: 'session/not-found', message: 'gone' }),
      unarchive: async () => ({ kind: 'refused' as const, code: 'session/not-found', message: 'gone' }),
    },
  })
  await refused.publish([])
  assert.deepEqual(await refused.owner.archive({ sessionId: TARGET, viewRevision: refused.revision() }), {
    kind: 'refused',
    notice: 'Not archived · gone',
  })

  const unarchiveRefused = harness({
    mutation: {
      archiveCurrentSupported: true,
      archive: async () => ({ kind: 'archived' as const, stopRequested: false }),
      unarchive: async () => ({ kind: 'refused' as const, code: 'session/not-found', message: 'gone' }),
    },
  })
  await unarchiveRefused.publish([TARGET])
  assert.deepEqual(await unarchiveRefused.owner.unarchive({ sessionId: TARGET, viewRevision: unarchiveRefused.revision() }), {
    kind: 'refused',
    notice: 'Not unarchived · gone',
  })

  const unknown = harness({
    mutation: {
      archiveCurrentSupported: true,
      archive: async () => ({ kind: 'indeterminate' as const, message: 'transport lost' }),
      unarchive: async () => ({ kind: 'indeterminate' as const, message: 'transport lost' }),
    },
  })
  await unknown.publish([])
  assert.deepEqual(await unknown.owner.archive({ sessionId: TARGET, viewRevision: unknown.revision() }), {
    kind: 'indeterminate',
    notice: SESSION_ARCHIVE_UNKNOWN_NOTICE,
  })
})

test('an absent mutation capability stays unavailable instead of faking a result', async () => {
  const facts = scriptedFacts()
  const controller = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({ facts: facts.port, signal: controller.signal, diag })
  observation.start()
  cleanups.push(() => { controller.abort(); observation.dispose(); diag.dispose() })
  const owner = new SessionArchiveActionOwner({
    mutation: undefined,
    observation,
    hasUnresolvedContent: () => false,
    currentSessionId: () => CURRENT,
    diag,
  })
  assert.deepEqual(await owner.archive({ sessionId: TARGET, viewRevision: 0 }), {
    kind: 'unavailable',
    notice: SESSION_ARCHIVE_UNAVAILABLE_NOTICE,
  })
  assert.equal((await owner.unarchive({ sessionId: TARGET, viewRevision: 0 })).kind, 'unavailable')
})

test('the confirmed stop re-reads the exact current target and unresolved content before dispatch', async () => {
  let unresolved = false
  let stopDispatches = 0
  const h = harness({
    current: () => TARGET,
    unresolved: sessionId => sessionId === TARGET && unresolved,
    mutation: {
      archiveCurrentSupported: true,
      archive: async (_sessionId, archiveOptions) => {
        if (archiveOptions?.stopActivity !== true) {
          return { kind: 'active-refusal' as const, activity: [{ kind: 'turn' }] }
        }
        stopDispatches += 1
        return { kind: 'archived' as const, stopRequested: true }
      },
      unarchive: async () => ({ kind: 'unarchived' as const }),
    },
  })
  await h.publish([])
  const first = await h.owner.archive({ sessionId: TARGET, viewRevision: h.revision() })
  assert.deepEqual(first, { kind: 'needs-confirmation', activity: [{ kind: 'turn' }] })

  unresolved = true
  const refused = await h.owner.confirmStop({ sessionId: TARGET, viewRevision: h.revision() })
  assert.deepEqual(refused, { kind: 'blocked-draft', notice: SESSION_ARCHIVE_RESOLVE_DRAFT_NOTICE })
  assert.equal(stopDispatches, 0, 'a late draft refuses the confirm with zero stop dispatch')

  unresolved = false
  const confirmed = await h.owner.confirmStop({ sessionId: TARGET, viewRevision: h.revision() })
  assert.equal(confirmed.kind, 'archived')
  assert.equal(stopDispatches, 1, 'the cleared target dispatches the ONE explicit stop')
})

test('pin and unpin dispatch ONE metadata verb each and ignore the archive-only draft precheck', async () => {
  const h = harness({ unresolved: () => true, current: () => TARGET })
  await h.publish([])
  const pinned = await h.owner.pin({ sessionId: TARGET, viewRevision: h.revision() })
  assert.deepEqual(pinned, { kind: 'pinned', notice: SESSION_PINNED_NOTICE })
  assert.deepEqual(h.pinCalls, [{ op: 'pin', sessionId: TARGET }],
    'the current Session with a nonempty draft still admits Pin: it is metadata, not a writer or archive')
  await h.publish([], [TARGET])
  const unpinned = await h.owner.unpin({ sessionId: TARGET, viewRevision: h.revision() })
  assert.deepEqual(unpinned, { kind: 'unpinned', notice: SESSION_UNPINNED_NOTICE })
  assert.deepEqual(h.pinCalls, [
    { op: 'pin', sessionId: TARGET },
    { op: 'unpin', sessionId: TARGET },
  ])
  assert.deepEqual(h.calls, [], 'pin/unpin never dispatches an archive write')
})

test('pin requires the accepted view to prove the exact opposite state on a current unarchived row', async () => {
  const h = harness()
  await h.publish([], [TARGET])
  assert.deepEqual(await h.owner.pin({ sessionId: TARGET, viewRevision: h.revision() }), { kind: 'stale' },
    'an already pinned row offers Unpin, not a second Pin')
  const painted = h.revision()
  await h.publish([], [])
  assert.deepEqual(await h.owner.unpin({ sessionId: TARGET, viewRevision: painted }), { kind: 'stale' },
    'a newer accepted view invalidates the captured pin verb')
  assert.deepEqual(h.pinCalls, [], 'no stale pin/unpin dispatched')

  const archivedHarness = harness()
  await archivedHarness.publish([TARGET], [TARGET])
  assert.deepEqual(await archivedHarness.owner.pin({ sessionId: TARGET, viewRevision: archivedHarness.revision() }),
    { kind: 'stale' }, 'archive takes precedence over a stale pin frame')
  assert.deepEqual(await archivedHarness.owner.unpin({ sessionId: TARGET, viewRevision: archivedHarness.revision() }),
    { kind: 'stale' })
  assert.deepEqual(archivedHarness.pinCalls, [])

  const unknown = harness()
  assert.deepEqual(await unknown.owner.pin({ sessionId: TARGET, viewRevision: unknown.revision() }), {
    kind: 'unavailable',
    notice: SESSION_PIN_STATE_UNKNOWN_NOTICE,
  })
  assert.deepEqual(await unknown.owner.unpin({ sessionId: TARGET, viewRevision: unknown.revision() }), {
    kind: 'unavailable',
    notice: SESSION_PIN_STATE_UNKNOWN_NOTICE,
  })
  assert.deepEqual(unknown.pinCalls, [], 'an unprovable Workspace state dispatches no pin write')
})

test('pin shares the ONE per-target in-flight latch with archive and releases it at settlement', async () => {
  let release!: (result: { readonly kind: 'pinned' }) => void
  const gate = new Promise<{ readonly kind: 'pinned' }>(resolve => { release = resolve })
  let dispatches = 0
  const h = harness({
    pin: async () => {
      dispatches += 1
      return await gate
    },
  })
  await h.publish([])
  const target = { sessionId: TARGET, viewRevision: h.revision() }
  const first = h.owner.pin(target)
  assert.deepEqual(await h.owner.pin(target), { kind: 'busy', notice: SESSION_PIN_BUSY_NOTICE })
  assert.deepEqual(await h.owner.unpin(target), { kind: 'busy', notice: SESSION_PIN_BUSY_NOTICE })
  assert.deepEqual(await h.owner.archive(target), { kind: 'busy', notice: SESSION_ARCHIVE_BUSY_NOTICE },
    'the archive verb keeps its own busy wording while sharing the SAME per-target latch')
  assert.equal(dispatches, 1, 'only the first pin entry dispatched')
  release({ kind: 'pinned' })
  assert.deepEqual(await first, { kind: 'pinned', notice: SESSION_PINNED_NOTICE })
  await h.publish([], [TARGET])
  assert.deepEqual(await h.owner.unpin({ sessionId: TARGET, viewRevision: h.revision() }), {
    kind: 'unpinned',
    notice: SESSION_UNPINNED_NOTICE,
  }, 'the real settlement releases the admission for a legal follow-up')
})

test('refused and indeterminate pin settlements keep verb-scoped truthful notices', async () => {
  const refused = harness({
    pin: async () => ({ kind: 'refused', code: 'session/not-found', message: 'gone' }),
    unpin: async () => ({ kind: 'refused', code: 'gateway/bad-request', message: 'archived' }),
  })
  await refused.publish([])
  assert.deepEqual(await refused.owner.pin({ sessionId: TARGET, viewRevision: refused.revision() }), {
    kind: 'refused',
    notice: 'Pin refused: gone',
  })
  await refused.publish([], [TARGET])
  assert.deepEqual(await refused.owner.unpin({ sessionId: TARGET, viewRevision: refused.revision() }), {
    kind: 'refused',
    notice: 'Unpin refused: archived',
  })

  const unknown = harness({
    pin: async () => ({ kind: 'indeterminate', message: 'transport lost' }),
    unpin: async () => ({ kind: 'indeterminate', message: 'transport lost' }),
  })
  await unknown.publish([])
  assert.deepEqual(await unknown.owner.pin({ sessionId: TARGET, viewRevision: unknown.revision() }), {
    kind: 'indeterminate',
    notice: SESSION_PIN_UNKNOWN_NOTICE,
  })
  await unknown.publish([], [TARGET])
  assert.deepEqual(await unknown.owner.unpin({ sessionId: TARGET, viewRevision: unknown.revision() }), {
    kind: 'indeterminate',
    notice: SESSION_UNPIN_UNKNOWN_NOTICE,
  })
})

test('an absent mutation capability keeps pin unavailable instead of faking a result', async () => {
  const facts = scriptedFacts()
  const controller = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({ facts: facts.port, signal: controller.signal, diag })
  observation.start()
  cleanups.push(() => { controller.abort(); observation.dispose(); diag.dispose() })
  const owner = new SessionArchiveActionOwner({
    mutation: undefined,
    observation,
    hasUnresolvedContent: () => false,
    currentSessionId: () => CURRENT,
    diag,
  })
  assert.deepEqual(await owner.pin({ sessionId: TARGET, viewRevision: 0 }), {
    kind: 'unavailable',
    notice: SESSION_PIN_UNAVAILABLE_NOTICE,
  })
  assert.equal((await owner.unpin({ sessionId: TARGET, viewRevision: 0 })).kind, 'unavailable')
})


test('rename routes the current target through the existing writer closure and a non-current target through one selected operation', async () => {
  const calls: Array<{ readonly op: string; readonly sessionId: string; readonly title: string }> = []
  const selectedTitle: SelectedSessionTitlePort = {
    admitCurrent: () => ({ kind: 'editable', authority: { kind: 'current', sessionId: CURRENT } }),
    admitNonCurrent: request => ({ kind: 'editable', authority: { kind: 'non-current', sessionId: request.sessionId } }),
    renameCurrent: async (sessionId, title, authority) => {
      calls.push({ op: 'current', sessionId, title })
      assert.equal(authority.sessionId, sessionId)
      return { kind: 'committed', title }
    },
    renameNonCurrent: async (request) => {
      calls.push({ op: 'selected', sessionId: request.sessionId, title: request.title })
      return { kind: 'committed', title: request.title, seq: 7 }
    },
  }
  const h = harness({
    selectedTitle,
    admitCurrent: sessionId => selectedTitle.admitCurrent!(sessionId),
    currentRename: (intent, title) => selectedTitle.renameCurrent(intent.target.sessionId, title, intent.authority),
  })
  await h.publish([])
  const revision = h.revision()
  assert.equal(h.owner.renameAvailable, true)

  const currentAdmission = h.owner.renameAdmission({ sessionId: CURRENT, viewRevision: revision })
  assert.equal(currentAdmission.kind, 'editable')
  if (currentAdmission.kind !== 'editable') assert.fail('current admission')
  const current = await h.owner.rename(currentAdmission.intent, '  current title ', undefined, { kind: 'empty' })
  assert.deepEqual(current, { kind: 'renamed', title: '  current title ', notice: SESSION_RENAMED_NOTICE })
  const siblingAdmission = h.owner.renameAdmission({ sessionId: TARGET, viewRevision: revision, formatStatus: 'current' })
  assert.equal(siblingAdmission.kind, 'editable')
  if (siblingAdmission.kind !== 'editable') assert.fail('sibling admission')
  const sibling = await h.owner.rename(siblingAdmission.intent, 'sibling title', undefined, { kind: 'empty' })
  assert.deepEqual(sibling, { kind: 'renamed', title: 'sibling title', notice: SESSION_RENAMED_NOTICE })
  assert.deepEqual(calls, [
    { op: 'current', sessionId: CURRENT, title: '  current title ' },
    { op: 'selected', sessionId: TARGET, title: 'sibling title' },
  ], 'the current closure and the non-current selected operation are distinct and dispatch once each')
  assert.deepEqual(await h.owner.rename(siblingAdmission.intent, 'no exact witness'), { kind: 'stale' })
  assert.equal(calls.length, 2, 'no selected sink is reached without the exact original title witness')
})

test('rename refuses a migration-required or unknown non-current format before any acquisition', async () => {
  let calls = 0
  const selectedTitle: SelectedSessionTitlePort = {
    admitCurrent: () => ({ kind: 'editable', authority: { kind: 'current', sessionId: CURRENT } }),
    admitNonCurrent: () => ({ kind: 'unavailable', message: 'format unknown' }),
    renameCurrent: async () => ({ kind: 'committed', title: 'x' }),
    renameNonCurrent: async () => { calls += 1; return { kind: 'committed', title: 'x' } },
  }
  const h = harness({
    selectedTitle,
    admitCurrent: sessionId => selectedTitle.admitCurrent!(sessionId),
    currentRename: (intent, title) => selectedTitle.renameCurrent(intent.target.sessionId, title, intent.authority),
  })
  await h.publish([])
  const revision = h.revision()
  assert.deepEqual(h.owner.renameAdmission({ sessionId: TARGET, viewRevision: revision, formatStatus: 'migration-required' }),
    { kind: 'unavailable', notice: 'Rename unavailable — open this session to complete migration' })
  assert.deepEqual(h.owner.renameAdmission({ sessionId: TARGET, viewRevision: revision }),
    { kind: 'unavailable', notice: 'Rename unavailable — open this session to complete migration' })
  assert.equal(calls, 0, 'no selected operation is acquired for an unknown/migration-required format')
})

test('rename maps stale, busy, open-required, indeterminate and cleanup-issue outcomes truthfully', async () => {
  let release!: (outcome: SelectedSessionTitleOutcome) => void
  const selectedTitle: SelectedSessionTitlePort = {
    admitCurrent: () => ({ kind: 'editable', authority: { kind: 'current', sessionId: CURRENT } }),
    admitNonCurrent: request => ({ kind: 'editable', authority: { kind: 'non-current', sessionId: request.sessionId } }),
    renameCurrent: async () => ({ kind: 'committed', title: 'x' }),
    renameNonCurrent: async (request) => {
      if (request.sessionId === 'kind-open') return { kind: 'open-required', message: 'Open this session before renaming (Direct mode)' }
      if (request.sessionId === 'kind-indeterminate') return { kind: 'indeterminate', message: 'lost' }
      if (request.sessionId === 'kind-cleanup') return { kind: 'committed-with-cleanup-issue', title: 'kept', seq: 2, message: 'release failed' }
      return await new Promise<SelectedSessionTitleOutcome>(resolve => { release = resolve })
    },
  }
  const h = harness({
    selectedTitle,
    admitCurrent: sessionId => selectedTitle.admitCurrent!(sessionId),
    currentRename: (intent, title) => selectedTitle.renameCurrent(intent.target.sessionId, title, intent.authority),
  })
  await h.publish([])
  const revision = h.revision()
  const staleAdmission = h.owner.renameAdmission({ sessionId: TARGET, viewRevision: revision, formatStatus: 'current' })
  assert.equal(staleAdmission.kind, 'editable')
  if (staleAdmission.kind !== 'editable') assert.fail('stale admission')
  await h.publish([])
  assert.deepEqual(await h.owner.rename(staleAdmission.intent, 'stale', undefined, { kind: 'empty' }), { kind: 'stale' })

  const firstAdmission = h.owner.renameAdmission({ sessionId: TARGET, viewRevision: h.revision(), formatStatus: 'current' })
  const secondAdmission = h.owner.renameAdmission({ sessionId: TARGET, viewRevision: h.revision(), formatStatus: 'current' })
  assert.equal(firstAdmission.kind, 'editable')
  assert.equal(secondAdmission.kind, 'editable')
  if (firstAdmission.kind !== 'editable' || secondAdmission.kind !== 'editable') assert.fail('busy admissions')
  const first = h.owner.rename(firstAdmission.intent, 'one', undefined, { kind: 'empty' })
  assert.deepEqual(await h.owner.rename(secondAdmission.intent, 'two', undefined, { kind: 'empty' }),
    { kind: 'busy', notice: SESSION_RENAME_BUSY_NOTICE })
  release!({ kind: 'committed', title: 'one' })
  assert.equal((await first).kind, 'renamed')

  for (const [sessionId, expected] of [
    ['kind-open', { kind: 'open-required', notice: 'Open this session before renaming (Direct mode)' }],
    ['kind-indeterminate', { kind: 'indeterminate', notice: SESSION_RENAME_UNKNOWN_NOTICE }],
    ['kind-cleanup', { kind: 'committed-with-cleanup-issue', title: 'kept', notice: 'Session renamed · cleanup issue' }],
  ] as const) {
    const admission = h.owner.renameAdmission({ sessionId, viewRevision: h.revision(), formatStatus: 'current' })
    assert.equal(admission.kind, 'editable')
    if (admission.kind !== 'editable') assert.fail(`${sessionId} admission`)
    assert.deepEqual(await h.owner.rename(admission.intent, 'outcome', undefined, { kind: 'empty' }), expected)
  }
})

test('rename keeps the selected capability unavailable when the composition installs none', async () => {
  const h = harness()
  await h.publish([])
  assert.equal(h.owner.renameAvailable, false)
  assert.deepEqual(h.owner.renameAdmission({ sessionId: TARGET, viewRevision: h.revision(), formatStatus: 'current' }),
    { kind: 'unavailable', notice: SESSION_RENAME_UNAVAILABLE_NOTICE })
})

test('rename admission distinguishes current, parked/editable, cold and migration-required before the editor', async () => {
  const selectedTitle: SelectedSessionTitlePort = {
    admitCurrent: sessionId => ({ kind: 'editable', authority: { kind: 'current', sessionId } }),
    admitNonCurrent: request => request.sessionId === 'parked'
      ? { kind: 'editable', authority: { kind: 'non-current', sessionId: request.sessionId } }
      : { kind: 'open-required', message: 'Open this session before renaming (Direct mode)' },
    renameCurrent: async () => ({ kind: 'committed', title: 'x' }),
    renameNonCurrent: async () => ({ kind: 'committed', title: 'x' }),
  }
  const h = harness({
    selectedTitle,
    admitCurrent: sessionId => selectedTitle.admitCurrent!(sessionId),
    currentRename: (intent, title) => selectedTitle.renameCurrent(intent.target.sessionId, title, intent.authority),
  })
  await h.publish([])
  const revision = h.revision()
  assert.equal(h.owner.renameAdmission({ sessionId: CURRENT, viewRevision: revision }).kind, 'editable')
  assert.equal(h.owner.renameAdmission({ sessionId: 'parked', viewRevision: revision, formatStatus: 'current' }).kind, 'editable')
  assert.deepEqual(h.owner.renameAdmission({ sessionId: 'cold', viewRevision: revision, formatStatus: 'current' }),
    { kind: 'open-required', notice: 'Open this session before renaming (Direct mode)' })
  assert.deepEqual(h.owner.renameAdmission({ sessionId: 'cold', viewRevision: revision, formatStatus: 'migration-required' }),
    { kind: 'unavailable', notice: 'Rename unavailable — open this session to complete migration' })
  assert.deepEqual(h.owner.renameAdmission({ sessionId: 'cold', viewRevision: revision }),
    { kind: 'unavailable', notice: 'Rename unavailable — open this session to complete migration' })
  assert.deepEqual(h.owner.renameAdmission({ sessionId: 'cold', viewRevision: revision - 1, formatStatus: 'current' }), { kind: 'stale' })
})
