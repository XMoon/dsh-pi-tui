/**
 * Session Browser action admission and operation settlement.
 *
 * One gesture, one dispatch. These cases prove the frozen target admission
 * (view revision + proven archive state), the current-A unresolved-content
 * pre-check, the single confirmed Stop-and-Archive path, the operation-scoped
 * notices, and that a stale or unprovable target dispatches nothing.
 *
 * @module @xmoon76/dsh-pi-tui/session-archive-action.test
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { createWorkspaceNextIntentOwner } from '../../src/app/session/workspace-next-intent.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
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
  WORKSPACE_ACTION_BUSY_NOTICE,
  WORKSPACE_ACTION_UNAVAILABLE_NOTICE,
  WORKSPACE_ACTION_UNKNOWN_NOTICE,
  WORKSPACE_ARCHIVED_ALL_EMPTY_NOTICE,
  WORKSPACE_ENVIRONMENT_UPDATED_NOTICE,
  WORKSPACE_REMOVED_NOTICE,
  WORKSPACE_RENAMED_NOTICE,
  SessionArchiveActionOwner,
} from '../../src/app/command/session-archive-action.ts'
import type {
  SessionArchiveMutationPort,
  SessionArchiveMutationResult,
  WorkspaceMutationResult,
} from '../../src/runtime/session-archive-mutation-port.ts'
import type { WorkspaceNextIntentOwner } from '../../src/app/session/workspace-next-intent.ts'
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
  SessionWorkspaceFact,
  SessionWorkspaceFactsPort,
  WorkspaceEnvironmentFact,
  WorkspaceEnvironmentResource,
  WorkspaceFactsFrame,
  WorkspaceFactsHandle,
} from '../../src/runtime/session-workspace-facts-port.ts'

const TARGET = 'session-archive-target'
const CURRENT = 'session-current'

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
  readonly publish: (
    archive: readonly string[],
    pinned?: readonly string[],
    environments?: readonly WorkspaceEnvironmentFact[],
  ) => Promise<void>
  readonly pushFrame: (frame: WorkspaceFactsFrame) => Promise<void>
}

function harness(t: TestContext, options: {
  /** The archive verbs each case scripts. The Folder verbs are not under
   *  test here and stay refused unless a case installs `beginClientWrite`. */
  readonly mutation?: Pick<SessionArchiveMutationPort, 'archiveCurrentSupported' | 'archive' | 'unarchive'>
  /** SB-5: the registered-Folder verbs a case scripts. */
  readonly folderMutation?: Partial<Pick<SessionArchiveMutationPort,
    | 'renameWorkspace'
    | 'removeWorkspace'
    | 'moveWorkspace'
    | 'archiveAllWorkspaceSessions'
    | 'updateWorkspaceEnvironment'
    | 'checkWorkspaceEnvironmentResources'
  >>
  readonly pin?: SessionArchiveMutationPort['pin']
  readonly unpin?: SessionArchiveMutationPort['unpin']
  readonly unresolved?: (sessionId: string) => boolean
  readonly current?: () => string | undefined
  readonly selectedTitle?: SelectedSessionTitlePort
  readonly admitCurrent?: (sessionId: string) => SelectedSessionTitleAdmission
  readonly currentRename?: (intent: import('../../src/app/command/session-archive-action.ts').SessionRenameStoredIntent, title: string) => Promise<SelectedSessionTitleOutcome>
  readonly workspaceNextIntent?: Pick<WorkspaceNextIntentOwner, 'revokeRemovedWorkspace'>
  readonly beginClientWrite?: () => () => void
  readonly publishItems?: readonly SessionWorkspaceFact[]
} = {}): Harness {
  const life = testLifecycle({ after: t.onTestFinished })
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
  life.defer(() => {
    controller.abort()
    observation.dispose()
    diag.dispose()
  })
  const calls: Harness['calls'] = []
  const pinCalls: Harness['pinCalls'] = []
  const base: Pick<SessionArchiveMutationPort, 'archiveCurrentSupported' | 'archive' | 'unarchive'> = options.mutation ?? {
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
  const folderRefused = async (): Promise<WorkspaceMutationResult> =>
    ({ kind: 'refused', code: 'workspace/not-found', message: 'the Folder verbs are not under test' })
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
    renameWorkspace: options.folderMutation?.renameWorkspace ?? folderRefused,
    removeWorkspace: options.folderMutation?.removeWorkspace ?? folderRefused,
    moveWorkspace: options.folderMutation?.moveWorkspace ?? folderRefused,
    archiveAllWorkspaceSessions: options.folderMutation?.archiveAllWorkspaceSessions ?? folderRefused,
    ...(options.folderMutation?.updateWorkspaceEnvironment === undefined
      ? {}
      : { updateWorkspaceEnvironment: options.folderMutation.updateWorkspaceEnvironment }),
    ...(options.folderMutation?.checkWorkspaceEnvironmentResources === undefined
      ? {}
      : { checkWorkspaceEnvironmentResources: options.folderMutation.checkWorkspaceEnvironmentResources }),
  }
  const owner = new SessionArchiveActionOwner({
    mutation,
    observation,
    hasUnresolvedContent: options.unresolved ?? (() => false),
    currentSessionId: options.current ?? (() => CURRENT),
    ...(options.selectedTitle === undefined ? {} : { selectedTitle: options.selectedTitle }),
    ...(options.admitCurrent === undefined ? {} : { admitCurrent: options.admitCurrent }),
    ...(options.currentRename === undefined ? {} : { currentRename: options.currentRename }),
    ...(options.workspaceNextIntent === undefined ? {} : { workspaceNextIntent: options.workspaceNextIntent }),
    ...(options.beginClientWrite === undefined ? {} : { beginClientWrite: options.beginClientWrite }),
    diag,
  })
  const defaultItems: readonly SessionWorkspaceFact[] = [
    { workspaceId: 'ws-a', path: '/ws', title: 'A', sessionIds: [TARGET, CURRENT] },
  ]
  const publish = async (
    archived: readonly string[],
    pinned: readonly string[] = [],
    environments?: readonly WorkspaceEnvironmentFact[],
  ): Promise<void> => {
    const changed = new Promise<void>(resolve => { pending.push(resolve) })
    facts.handle().push({
      type: 'baseline',
      items: options.publishItems ?? defaultItems,
      ...(environments === undefined ? {} : { environments }),
      archivedSessionIds: archived,
      pinnedSessionIds: pinned,
    })
    await changed
  }
  /** Push ONE real official frame through the root observation and wait for
   *  its accepted publication (the Move witness subscribes to these). */
  const pushFrame = async (frame: WorkspaceFactsFrame): Promise<void> => {
    const changed = new Promise<void>(resolve => { pending.push(resolve) })
    facts.handle().push(frame)
    await changed
  }
  return {
    owner,
    observation,
    calls,
    pinCalls,
    revision: () => observation.revision(),
    publish,
    pushFrame,
  }
}

test('an unresolved current draft blocks only its own archive; a sibling archives once', async (t) => {
  const h = harness(t, { unresolved: sessionId => sessionId === CURRENT })
  await h.publish([])
  assert.deepEqual(await h.owner.archive({ sessionId: CURRENT, viewRevision: h.revision() }),
    { kind: 'blocked-draft', notice: SESSION_ARCHIVE_RESOLVE_DRAFT_NOTICE })
  assert.deepEqual(h.calls, [])
  assert.deepEqual(await h.owner.archive({ sessionId: TARGET, viewRevision: h.revision() }),
    { kind: 'archived', stopRequested: false, notice: SESSION_ARCHIVED_NOTICE })
  assert.deepEqual(h.calls, [{ op: 'archive', sessionId: TARGET, stopActivity: false }])
})

test('Direct refuses the actual current archive and stop; a sibling still archives and Unarchive stays free', async (t) => {
  const calls: Array<{ readonly op: string; readonly sessionId: string; readonly stopActivity: boolean }> = []
  const directMutation: Pick<SessionArchiveMutationPort, 'archiveCurrentSupported' | 'archive' | 'unarchive'> = {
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
  const h = harness(t, { mutation: directMutation, current: () => CURRENT })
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

test('a stale painted revision and an unprovable archive view dispatch nothing', async (t) => {
  const h = harness(t)
  await h.publish([])
  const paintedRevision = h.revision()
  await h.publish([]) // a newer accepted view invalidates the painted frame
  assert.deepEqual(await h.owner.archive({ sessionId: TARGET, viewRevision: paintedRevision }), { kind: 'stale' })

  const unknown = harness(t)
  const outcome = await unknown.owner.archive({ sessionId: TARGET, viewRevision: unknown.revision() })
  assert.deepEqual(outcome, { kind: 'unavailable', notice: SESSION_ARCHIVE_STATE_UNKNOWN_NOTICE })
  assert.deepEqual(unknown.calls, [])
})

test('a typed active refusal offers the confirmation and the confirmed call is ONE stop dispatch', async (t) => {
  const dispatches: Array<{ readonly sessionId: string; readonly stopActivity: boolean }> = []
  const h = harness(t, {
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
  // A stale painted confirmation must not reach the mutation owner.
  const paintedRevision = h.revision()
  await h.publish([]) // the painted frame is superseded
  assert.deepEqual(
    await h.owner.confirmStop({ sessionId: TARGET, viewRevision: paintedRevision }),
    { kind: 'stale' },
  )
  assert.deepEqual(dispatches, [{ sessionId: TARGET, stopActivity: false }],
    'a stale confirmation dispatches zero additional stop')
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

test('unarchive requires a proven archived target and reports the unarchive notice', async (t) => {
  const h = harness(t)
  await h.publish([])
  assert.deepEqual(await h.owner.unarchive({ sessionId: TARGET, viewRevision: h.revision() }), { kind: 'stale' })
  await h.publish([TARGET])
  const outcome = await h.owner.unarchive({ sessionId: TARGET, viewRevision: h.revision() })
  assert.deepEqual(outcome, { kind: 'unarchived', notice: SESSION_UNARCHIVED_NOTICE })
  assert.deepEqual(h.calls, [{ op: 'unarchive', sessionId: TARGET, stopActivity: false }])
})

test('one archive-family mutation in flight refuses every second entry and admits the next after settlement', async (t) => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const dispatches: string[] = []
  const h = harness(t, {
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

test('refused and indeterminate settlements keep operation-scoped truthful notices', async (t) => {
  const refused = harness(t, {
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

  const unarchiveRefused = harness(t, {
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

  const unknown = harness(t, {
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

test('an absent mutation capability stays unavailable instead of faking a result', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const facts = scriptedFacts()
  const controller = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({ facts: facts.port, signal: controller.signal, diag })
  observation.start()
  life.defer(() => { controller.abort(); observation.dispose(); diag.dispose() })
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
  assert.deepEqual(await owner.pin({ sessionId: TARGET, viewRevision: 0 }), { kind: 'unavailable', notice: SESSION_PIN_UNAVAILABLE_NOTICE })
  assert.equal((await owner.unpin({ sessionId: TARGET, viewRevision: 0 })).kind, 'unavailable')
})

test('the confirmed stop re-reads the exact current target and unresolved content before dispatch', async (t) => {
  let unresolved = false
  let stopDispatches = 0
  const h = harness(t, {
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

test('pin and unpin dispatch ONE metadata verb each and ignore the archive-only draft precheck', async (t) => {
  const h = harness(t, { unresolved: () => true, current: () => TARGET })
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

test('pin requires the accepted view to prove the exact opposite state on a current unarchived row', async (t) => {
  const h = harness(t)
  await h.publish([], [TARGET])
  assert.deepEqual(await h.owner.pin({ sessionId: TARGET, viewRevision: h.revision() }), { kind: 'stale' },
    'an already pinned row offers Unpin, not a second Pin')
  const painted = h.revision()
  await h.publish([], [])
  assert.deepEqual(await h.owner.unpin({ sessionId: TARGET, viewRevision: painted }), { kind: 'stale' },
    'a newer accepted view invalidates the captured pin verb')
  assert.deepEqual(h.pinCalls, [], 'no stale pin/unpin dispatched')

  const archivedHarness = harness(t)
  await archivedHarness.publish([TARGET], [TARGET])
  assert.deepEqual(await archivedHarness.owner.pin({ sessionId: TARGET, viewRevision: archivedHarness.revision() }),
    { kind: 'stale' }, 'archive takes precedence over a stale pin frame')
  assert.deepEqual(await archivedHarness.owner.unpin({ sessionId: TARGET, viewRevision: archivedHarness.revision() }),
    { kind: 'stale' })
  assert.deepEqual(archivedHarness.pinCalls, [])

  const unknown = harness(t)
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

test('pin shares the ONE per-target in-flight latch with archive and releases it at settlement', async (t) => {
  let release!: (result: { readonly kind: 'pinned' }) => void
  const gate = new Promise<{ readonly kind: 'pinned' }>(resolve => { release = resolve })
  let dispatches = 0
  const h = harness(t, {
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

test('refused and indeterminate pin settlements keep verb-scoped truthful notices', async (t) => {
  const refused = harness(t, {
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

  const unknown = harness(t, {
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

test('rename routes the current target through the existing writer closure and a non-current target through one selected operation', async (t) => {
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
  const h = harness(t, {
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
  const current = await h.owner.rename(currentAdmission.intent, '  current title ', undefined)
  assert.deepEqual(current, { kind: 'renamed', title: '  current title ', notice: SESSION_RENAMED_NOTICE })
  const siblingAdmission = h.owner.renameAdmission({ sessionId: TARGET, viewRevision: revision, formatStatus: 'current' })
  assert.equal(siblingAdmission.kind, 'editable')
  if (siblingAdmission.kind !== 'editable') assert.fail('sibling admission')
  const sibling = await h.owner.rename(siblingAdmission.intent, 'sibling title', undefined)
  assert.deepEqual(sibling, { kind: 'renamed', title: 'sibling title', notice: SESSION_RENAMED_NOTICE })
  assert.deepEqual(calls, [
    { op: 'current', sessionId: CURRENT, title: '  current title ' },
    { op: 'selected', sessionId: TARGET, title: 'sibling title' },
  ], 'the current closure and the non-current selected operation are distinct and dispatch once each')
})

test('rename maps stale, busy, open-required, indeterminate and cleanup-issue outcomes truthfully', async (t) => {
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
  const h = harness(t, {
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
  assert.deepEqual(await h.owner.rename(staleAdmission.intent, 'stale', undefined), { kind: 'stale' })

  const firstAdmission = h.owner.renameAdmission({ sessionId: TARGET, viewRevision: h.revision(), formatStatus: 'current' })
  const secondAdmission = h.owner.renameAdmission({ sessionId: TARGET, viewRevision: h.revision(), formatStatus: 'current' })
  assert.equal(firstAdmission.kind, 'editable')
  assert.equal(secondAdmission.kind, 'editable')
  if (firstAdmission.kind !== 'editable' || secondAdmission.kind !== 'editable') assert.fail('busy admissions')
  const first = h.owner.rename(firstAdmission.intent, 'one', undefined)
  assert.deepEqual(await h.owner.rename(secondAdmission.intent, 'two', undefined),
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
    assert.deepEqual(await h.owner.rename(admission.intent, 'outcome', undefined), expected)
  }
})

test('rename keeps the selected capability unavailable when the composition installs none', async (t) => {
  const h = harness(t)
  await h.publish([])
  assert.equal(h.owner.renameAvailable, false)
  assert.deepEqual(h.owner.renameAdmission({ sessionId: TARGET, viewRevision: h.revision(), formatStatus: 'current' }),
    { kind: 'unavailable', notice: SESSION_RENAME_UNAVAILABLE_NOTICE })
})

test('rename admission distinguishes current, parked/editable, cold and migration-required before the editor', async (t) => {
  const admissions: string[] = []
  const selectedTitle: SelectedSessionTitlePort = {
    admitCurrent: sessionId => ({ kind: 'editable', authority: { kind: 'current', sessionId } }),
    admitNonCurrent: request => {
      admissions.push(request.sessionId)
      return request.sessionId === 'parked'
        ? { kind: 'editable', authority: { kind: 'non-current', sessionId: request.sessionId } }
        : { kind: 'open-required', message: 'Open this session before renaming (Direct mode)' }
    },
    renameCurrent: async () => ({ kind: 'committed', title: 'x' }),
    renameNonCurrent: async () => ({ kind: 'committed', title: 'x' }),
  }
  const h = harness(t, {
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
  assert.deepEqual(admissions, ['parked', 'cold'], 'unknown, migration-required and stale rows never acquire an editor witness')
})

// Registered Workspace rename, remove and move

/** Three official Folders in raw Host order A, B, C. The Current/Next
 *  promotion a renderer applies never enters these raw-order cases. */
const FOLDERS: readonly SessionWorkspaceFact[] = [
  { workspaceId: 'ws-a', path: '/a', title: 'A', sessionIds: [] },
  { workspaceId: 'ws-b', path: '/b', title: 'B', sessionIds: [TARGET] },
  { workspaceId: 'ws-c', path: '/c', title: 'C', sessionIds: [CURRENT] },
]

interface FolderHarness {
  readonly h: Harness
  readonly moves: Array<{ readonly workspaceId: string; readonly beforeWorkspaceId: string | undefined }>
  readonly removes: string[]
  readonly archivesAll: string[]
  readonly renames: Array<{ readonly workspaceId: string; readonly title: string }>
  readonly nextIntent: ReturnType<typeof createWorkspaceNextIntentOwner>
  /** The reload-gate counter the composition's `beginClientWrite` drives. */
  readonly unsettled: () => number
}

function folderHarness(t: TestContext, options: {
  readonly move?: SessionArchiveMutationPort['moveWorkspace']
  readonly remove?: SessionArchiveMutationPort['removeWorkspace']
  readonly rename?: SessionArchiveMutationPort['renameWorkspace']
  readonly archiveAll?: SessionArchiveMutationPort['archiveAllWorkspaceSessions']
  readonly withNextIntent?: boolean
} = {}): FolderHarness {
  const moves: FolderHarness['moves'] = []
  const removes: string[] = []
  const archivesAll: string[] = []
  const renames: FolderHarness['renames'] = []
  const nextIntent = createWorkspaceNextIntentOwner(undefined)
  nextIntent.setResolvedWorkspace('ws-b', '/b')
  let unsettled = 0
  const h = harness(t, {
    publishItems: FOLDERS,
    beginClientWrite: () => { unsettled += 1; return () => { unsettled -= 1 } },
    ...(options.withNextIntent === false ? {} : {
      workspaceNextIntent: nextIntent,
    }),
    folderMutation: {
      moveWorkspace: options.move ?? (async (workspaceId, beforeWorkspaceId) => {
        moves.push({ workspaceId, beforeWorkspaceId })
        const order = FOLDERS.map(folder => folder.workspaceId).filter(id => id !== workspaceId)
        const at = beforeWorkspaceId === undefined ? order.length : order.indexOf(beforeWorkspaceId)
        return { kind: 'moved', workspaceIds: [...order.slice(0, at), workspaceId, ...order.slice(at)] }
      }),
      removeWorkspace: options.remove ?? (async (workspaceId) => {
        removes.push(workspaceId)
        return { kind: 'removed', workspaceId }
      }),
      renameWorkspace: options.rename ?? (async (workspaceId, title) => {
        renames.push({ workspaceId, title })
        return { kind: 'renamed', workspaceId, title }
      }),
      archiveAllWorkspaceSessions: options.archiveAll ?? (async (workspaceId) => {
        archivesAll.push(workspaceId)
        return {
          kind: 'archived-all',
          workspaceId,
          archivedSessionIds: [TARGET],
          newlyArchivedSessionIds: [TARGET],
        }
      }),
    },
  })
  return { h, moves, removes, archivesAll, renames, nextIntent, unsettled: () => unsettled }
}

const folderTarget = (h: Harness, workspaceId: string) => ({ workspaceId, viewRevision: h.revision() })

test('a Folder move derives its anchor from the raw Host order, not from a visual row index', async (t) => {
  const f = folderHarness(t)
  await f.h.publish([])
  const { owner } = f.h
  assert.deepEqual(owner.workspaceMoveAnchor(folderTarget(f.h, 'ws-b'), 'up'),
    { beforeWorkspaceId: 'ws-a', crossesWorkspaceId: 'ws-a', hostPosition: 2, hostCount: 3 }, 'up lands before (and crosses) the predecessor')
  assert.deepEqual(owner.workspaceMoveAnchor(folderTarget(f.h, 'ws-b'), 'down'),
    { beforeWorkspaceId: undefined, crossesWorkspaceId: 'ws-c', hostPosition: 2, hostCount: 3 }, 'down from the middle crosses its successor; at the end the anchor is omitted (append)')
  assert.deepEqual(owner.workspaceMoveAnchor(folderTarget(f.h, 'ws-a'), 'down'),
    { beforeWorkspaceId: 'ws-c', crossesWorkspaceId: 'ws-b', hostPosition: 1, hostCount: 3 }, 'down crosses the successor and inserts before the Folder AFTER it, never before the successor itself')
  assert.equal(owner.workspaceMoveAnchor(folderTarget(f.h, 'ws-a'), 'up'), undefined, 'the first Folder has no legal up anchor')
  assert.equal(owner.workspaceMoveAnchor(folderTarget(f.h, 'ws-c'), 'down'), undefined, 'the last Folder has no legal down anchor')

  const moved = await owner.moveWorkspace(folderTarget(f.h, 'ws-a'), 'down')
  assert.equal(moved.kind, 'moved')
  assert.deepEqual(f.moves, [{ workspaceId: 'ws-a', beforeWorkspaceId: 'ws-c' }])
  const edge = await owner.moveWorkspace(folderTarget(f.h, 'ws-a'), 'up')
  assert.deepEqual(edge, { kind: 'stale' }, 'an edge dispatches nothing')
  assert.equal(f.moves.length, 1)
})

test('a Folder move whose ACK order the follow already presented is settled at once', async (t) => {
  let release!: (result: WorkspaceMutationResult) => void
  const f = folderHarness(t, {
    move: async (workspaceId, beforeWorkspaceId) => {
      f.moves.push({ workspaceId, beforeWorkspaceId })
      return await new Promise<WorkspaceMutationResult>(resolve => { release = resolve })
    },
  })
  await f.h.publish([])
  const { owner } = f.h
  // The official follow lands BEFORE the ACK: the real new order is accepted
  // while the dispatch is still pending, then the ACK arrives.
  const moving = owner.moveWorkspace(folderTarget(f.h, 'ws-a'), 'down')
  await f.h.pushFrame({ type: 'order', workspaceIds: ['ws-b', 'ws-a', 'ws-c'] })
  release({ kind: 'moved', workspaceIds: ['ws-b', 'ws-a', 'ws-c'] })
  const outcome = await moving
  assert.equal(outcome.kind, 'moved')
  if (outcome.kind !== 'moved') assert.fail('moved')
  assert.equal(outcome.settled, true, 'the acknowledged order was really accepted during the gesture')
  assert.deepEqual(outcome.workspaceIds, ['ws-b', 'ws-a', 'ws-c'])
  assert.equal(await outcome.followed, 'order-observed')
  assert.equal(f.unsettled(), 0)
})

test('a Folder move whose follow lands AFTER the ACK stays a real success and settles only on the real order', async (t) => {
  const f = folderHarness(t)
  await f.h.publish([])
  const { owner } = f.h
  const outcome = await owner.moveWorkspace(folderTarget(f.h, 'ws-a'), 'down')
  if (outcome.kind !== 'moved') assert.fail('moved')
  assert.equal(outcome.settled, false, 'the follow has not landed yet; the ACK is still a real success')
  assert.equal(f.moves.length, 1, 'nothing is replayed while waiting')
  let followed = false
  void outcome.followed.then(() => { followed = true })
  await new Promise<void>(resolve => { setImmediate(resolve) })
  assert.equal(followed, false, 'an unrelated archive frame is not the order')
  await f.h.pushFrame({ type: 'archived', archivedSessionIds: [TARGET] })
  assert.equal(followed, false)
  // An external reorder that does NOT match the ACK is a newer real order: it
  // ends the wait without ever claiming the ACK order was presented.
  await f.h.pushFrame({ type: 'order', workspaceIds: ['ws-c', 'ws-a', 'ws-b'] })
  await new Promise<void>(resolve => { setImmediate(resolve) })
  assert.equal(followed, false, 'a different real order does not prove the acknowledged one')
  await f.h.pushFrame({ type: 'order', workspaceIds: ['ws-b', 'ws-a', 'ws-c'] })
  assert.equal(await outcome.followed, 'order-observed')
})

test('a Folder move whose follow is interleaved with a member upsert still settles and releases its observer', async (t) => {
  const f = folderHarness(t)
  await f.h.publish([])
  const listenerCount = (): number =>
    (f.h.observation as unknown as { listeners: Set<unknown> }).listeners.size
  const beforeListeners = listenerCount()
  const outcome = await f.h.owner.moveWorkspace(folderTarget(f.h, 'ws-a'), 'down')
  if (outcome.kind !== 'moved') assert.fail('moved')
  assert.equal(outcome.settled, false, 'the follow has not landed yet')
  await f.h.pushFrame({
    type: 'upsert',
    workspace: { workspaceId: 'ws-new', path: '/new', title: 'New', sessionIds: [] },
  })
  await f.h.pushFrame({ type: 'order', workspaceIds: ['ws-b', 'ws-a', 'ws-c'] })
  assert.equal(await outcome.followed, 'order-observed',
    'an interleaved member upsert cannot make the acknowledged order unmatchable')
  assert.equal(listenerCount(), beforeListeners,
    'the completed follow releases its observation subscription')
})

test('a Folder move whose target disappears or whose proof is lost while waiting settles truthfully', async (t) => {
  const gone = folderHarness(t)
  await gone.h.publish([])
  const goneOutcome = await gone.h.owner.moveWorkspace(folderTarget(gone.h, 'ws-a'), 'down')
  if (goneOutcome.kind !== 'moved') assert.fail('moved')
  await gone.h.pushFrame({ type: 'remove', workspaceId: 'ws-a' })
  assert.equal(await goneOutcome.followed, 'target-gone')

  const lost = folderHarness(t)
  await lost.h.publish([])
  const lostOutcome = await lost.h.owner.moveWorkspace(folderTarget(lost.h, 'ws-a'), 'down')
  if (lostOutcome.kind !== 'moved') assert.fail('moved')
  await lost.h.pushFrame({ type: 'invalidated', reason: 'reconnecting' })
  assert.equal(await lostOutcome.followed, 'invalidated', 'loss of actual root proof terminates only the follow wait')
  assert.equal(lost.unsettled(), 0)

})

test('an unrelated root revision change never stales a Folder gesture; a missing Folder or a changed painted Move relation does', async (t) => {
  const f = folderHarness(t)
  await f.h.publish([])
  const painted = f.h.revision()
  // Another Session's archive bumps the root revision without touching any
  // Folder: the user's Rename/Remove/Move stay legitimate (the root revision
  // is only the renderer's late-event token, never the business authority).
  await f.h.publish(['session-archived-somewhere'])
  assert.notEqual(f.h.revision(), painted)
  assert.ok(f.h.owner.workspaceMoveAnchor({ workspaceId: 'ws-b', viewRevision: painted }, 'up') !== undefined,
    'the raw-order anchor probe reads the current accepted order, not the painted revision')
  const renamed = await f.h.owner.renameWorkspace({ workspaceId: 'ws-b', viewRevision: painted }, 'x')
  assert.equal(renamed.kind, 'renamed', 'the edit is not dropped by an unrelated archive')
  const moved = await f.h.owner.moveWorkspace({ workspaceId: 'ws-b', viewRevision: painted }, 'down')
  assert.equal(moved.kind, 'moved')
  assert.deepEqual(f.moves, [{ workspaceId: 'ws-b', beforeWorkspaceId: undefined }])

  // A Move committed against a neighbour relation an external reorder already
  // changed is refused instead of being silently re-anchored: B's "up" anchor
  // was A, an external reorder put C in front of B.
  await f.h.pushFrame({ type: 'order', workspaceIds: ['ws-a', 'ws-c', 'ws-b'] })
  const staleAnchor = await f.h.owner.moveWorkspace(
    { workspaceId: 'ws-b', viewRevision: f.h.revision(), expectedAnchor: { beforeWorkspaceId: 'ws-a', crossesWorkspaceId: 'ws-a' } }, 'up')
  assert.deepEqual(staleAnchor, { kind: 'stale' }, 'the real neighbour (ws-c) is no longer the committed anchor (ws-a)')
  assert.equal(f.moves.length, 1, 'nothing was dispatched for the changed relation')
  // With the CURRENT neighbour committed, the same move is legitimate.
  const legit = await f.h.owner.moveWorkspace(
    { workspaceId: 'ws-b', viewRevision: f.h.revision(), expectedAnchor: { beforeWorkspaceId: 'ws-c', crossesWorkspaceId: 'ws-c' } }, 'up')
  assert.equal(legit.kind, 'moved')
  assert.deepEqual(f.moves.at(-1), { workspaceId: 'ws-b', beforeWorkspaceId: 'ws-c' })
  // [A,B,C,D]: B's painted "down" crosses C and anchors before D. An external
  // insert [A,B,X,D] keeps before=D but the crossed neighbour is now X: the
  // painted decision is no longer the real relation, so the move is refused
  // even though the insertBefore anchor alone still matches.
  await f.h.pushFrame({ type: 'baseline', archivedSessionIds: [], pinnedSessionIds: [], items: [
    ...FOLDERS, { workspaceId: 'ws-d', path: '/d', title: 'D', sessionIds: [] },
  ] })
  const paintedDown = f.h.owner.workspaceMoveAnchor({ workspaceId: 'ws-b', viewRevision: f.h.revision() }, 'down')!
  assert.deepEqual({ before: paintedDown.beforeWorkspaceId, crosses: paintedDown.crossesWorkspaceId }, { before: 'ws-d', crosses: 'ws-c' })
  await f.h.pushFrame({ type: 'upsert', workspace: { workspaceId: 'ws-x', path: '/x', title: 'X', sessionIds: [] } })
  await f.h.pushFrame({ type: 'order', workspaceIds: ['ws-a', 'ws-b', 'ws-x', 'ws-d', 'ws-c'] })
  const movedX = await f.h.owner.moveWorkspace({ workspaceId: 'ws-b', viewRevision: f.h.revision(), expectedAnchor: { beforeWorkspaceId: 'ws-d', crossesWorkspaceId: 'ws-c' } }, 'down')
  assert.deepEqual(movedX, { kind: 'stale' }, 'the same anchor with a different crossed neighbour is a different decision')
  assert.equal(f.moves.length, 2, 'nothing was dispatched for the changed relation')
  // The newly painted decision (crossing X) is legitimate.
  const fresh = f.h.owner.workspaceMoveAnchor({ workspaceId: 'ws-b', viewRevision: f.h.revision() }, 'down')!
  const legitX = await f.h.owner.moveWorkspace({ workspaceId: 'ws-b', viewRevision: f.h.revision(), expectedAnchor: { beforeWorkspaceId: fresh.beforeWorkspaceId, crossesWorkspaceId: fresh.crossesWorkspaceId } }, 'down')
  assert.equal(legitX.kind, 'moved')
  assert.deepEqual(f.moves.at(-1), { workspaceId: 'ws-b', beforeWorkspaceId: 'ws-d' })

  // A really missing Folder or an unknown root proves nothing.
  assert.deepEqual(await f.h.owner.renameWorkspace({ workspaceId: 'ws-missing', viewRevision: f.h.revision() }, 'x'), { kind: 'stale' })
  assert.deepEqual(await f.h.owner.removeWorkspace({ workspaceId: 'ws-missing', viewRevision: f.h.revision() }), { kind: 'stale' })
  assert.deepEqual(await f.h.owner.moveWorkspace({ workspaceId: 'ws-missing', viewRevision: f.h.revision() }, 'up'), { kind: 'stale' })
  assert.equal(f.renames.length, 1, 'only the legitimate rename dispatched')
  assert.equal(f.moves.length, 3, 'only the legitimately anchored moves dispatched')

  const unknown = folderHarness(t)
  assert.deepEqual(await unknown.h.owner.renameWorkspace({ workspaceId: 'ws-b', viewRevision: 0 }, 'x'), { kind: 'stale' },
    'an unknown root view proves no registered Folder')
  assert.deepEqual(unknown.renames, [])
})

test('a Rename reports the official title and keeps a real name conflict as a refusal', async (t) => {
  const f = folderHarness(t, {
    rename: async (workspaceId, title) => {
      if (title === 'A') return { kind: 'refused', code: 'workspace/name-conflict', message: 'name in use' }
      return { kind: 'renamed', workspaceId, title: title.trim() }
    },
  })
  await f.h.publish([])
  const refused = await f.h.owner.renameWorkspace(folderTarget(f.h, 'ws-b'), 'A')
  assert.deepEqual(refused, { kind: 'refused', notice: 'Not renamed · name in use', code: 'workspace/name-conflict' })
  const renamed = await f.h.owner.renameWorkspace(folderTarget(f.h, 'ws-b'), '  B2  ')
  assert.deepEqual(renamed, { kind: 'renamed', workspaceId: 'ws-b', title: 'B2', notice: WORKSPACE_RENAMED_NOTICE })
})

test('a proved delete ACK revokes the exact next-create selection; an unknown outcome never claims a deletion', async (t) => {
  const removes: string[] = []
  let release!: (result: WorkspaceMutationResult) => void
  const f = folderHarness(t, {
    remove: async (workspaceId) => {
      removes.push(workspaceId)
      return await new Promise<WorkspaceMutationResult>(resolve => { release = resolve })
    },
  })
  await f.h.publish([])
  const removing = f.h.owner.removeWorkspace(folderTarget(f.h, 'ws-b'))
  assert.deepEqual(f.nextIntent.capture()?.intent, { kind: 'workspace-id', workspaceId: 'ws-b' }, 'nothing is revoked before the ACK')
  release({ kind: 'indeterminate', message: 'transport lost' })
  assert.deepEqual(await removing, { kind: 'indeterminate', notice: WORKSPACE_ACTION_UNKNOWN_NOTICE })
  assert.deepEqual(f.nextIntent.capture()?.intent, { kind: 'workspace-id', workspaceId: 'ws-b' }, 'a lost ACK is never a deletion')
  assert.deepEqual(removes, ['ws-b'], 'the dispatched call is not replayed')

  const acked = folderHarness(t)
  await acked.h.publish([])
  assert.deepEqual(await acked.h.owner.removeWorkspace(folderTarget(acked.h, 'ws-b')), {
    kind: 'removed', workspaceId: 'ws-b', notice: WORKSPACE_REMOVED_NOTICE,
  })
  assert.equal(acked.nextIntent.capture(), undefined, 'the proved delete revokes the exact next-create intent')
  assert.equal(acked.removes.length, 1, 'nothing is replayed')
})

test('the Folder verbs are unavailable without the Controller or the write seam, and Remove also needs the revocation seam', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const facts = scriptedFacts()
  const controller = new AbortController()
  const diag = createDiag({ stderrLevel: 'off' })
  const observation = new WorkspaceArchiveObservation({ facts: facts.port, signal: controller.signal, diag })
  observation.start()
  life.defer(() => { controller.abort(); observation.dispose(); diag.dispose() })
  const bare = new SessionArchiveActionOwner({
    mutation: {
      archiveCurrentSupported: true,
      archive: async () => ({ kind: 'archived', stopRequested: false }),
      unarchive: async () => ({ kind: 'unarchived' }),
      pin: async () => ({ kind: 'pinned' }),
      unpin: async () => ({ kind: 'unpinned' }),
      renameWorkspace: async () => ({ kind: 'renamed', workspaceId: 'x', title: 'x' }),
      removeWorkspace: async (id) => ({ kind: 'removed', workspaceId: id }),
      moveWorkspace: async () => ({ kind: 'moved', workspaceIds: [] }),
      archiveAllWorkspaceSessions: async (id) => ({ kind: 'archived-all', workspaceId: id, archivedSessionIds: [], newlyArchivedSessionIds: [] }),
    },
    observation,
    hasUnresolvedContent: () => false,
    currentSessionId: () => CURRENT,
    diag,
  })
  assert.equal(bare.workspaceActionsAvailable, false)
  assert.equal(bare.workspaceRemoveAvailable, false)
  assert.deepEqual(await bare.renameWorkspace({ workspaceId: 'ws-b', viewRevision: 0 }, 'x'), { kind: 'unavailable', notice: WORKSPACE_ACTION_UNAVAILABLE_NOTICE })
  assert.deepEqual(await bare.moveWorkspace({ workspaceId: 'ws-b', viewRevision: 0 }, 'up'), { kind: 'unavailable', notice: WORKSPACE_ACTION_UNAVAILABLE_NOTICE })
  assert.deepEqual(await bare.removeWorkspace({ workspaceId: 'ws-b', viewRevision: 0 }), { kind: 'unavailable', notice: WORKSPACE_ACTION_UNAVAILABLE_NOTICE })
  assert.deepEqual(await bare.archiveAllWorkspaceSessions({ workspaceId: 'ws-b', viewRevision: 0 }), { kind: 'unavailable', notice: WORKSPACE_ACTION_UNAVAILABLE_NOTICE })
  // With the write seam but without the revocation seam, Rename/Move work and
  // Remove stays unavailable (a deleted next-create target must not survive).
  const noRevoke = new SessionArchiveActionOwner({
    mutation: {
      archiveCurrentSupported: true,
      archive: async () => ({ kind: 'archived', stopRequested: false }),
      unarchive: async () => ({ kind: 'unarchived' }),
      pin: async () => ({ kind: 'pinned' }),
      unpin: async () => ({ kind: 'unpinned' }),
      renameWorkspace: async () => ({ kind: 'renamed', workspaceId: 'x', title: 'x' }),
      removeWorkspace: async (id) => ({ kind: 'removed', workspaceId: id }),
      moveWorkspace: async () => ({ kind: 'moved', workspaceIds: [] }),
      archiveAllWorkspaceSessions: async (id) => ({ kind: 'archived-all', workspaceId: id, archivedSessionIds: [], newlyArchivedSessionIds: [] }),
    },
    observation,
    hasUnresolvedContent: () => false,
    currentSessionId: () => CURRENT,
    beginClientWrite: () => () => {},
    diag,
  })
  assert.equal(noRevoke.workspaceActionsAvailable, true)
  assert.equal(noRevoke.workspaceRemoveAvailable, false)
  assert.deepEqual(await noRevoke.removeWorkspace({ workspaceId: 'ws-b', viewRevision: 0 }), { kind: 'unavailable', notice: WORKSPACE_ACTION_UNAVAILABLE_NOTICE })
})

// ── Batch archive of one registered Workspace ──────────────────────────────

test('Archive all sessions reports the official archive counts and keeps the Folder registration', async (t) => {
  const passed: string[] = []
  const f = folderHarness(t, {
    archiveAll: async (workspaceId) => {
      passed.push(workspaceId)
      return { kind: 'archived-all', workspaceId, archivedSessionIds: [TARGET, CURRENT], newlyArchivedSessionIds: [TARGET, CURRENT] }
    },
  })
  await f.h.publish([])
  const outcome = await f.h.owner.archiveAllWorkspaceSessions(folderTarget(f.h, 'ws-b'))
  assert.deepEqual(outcome, {
    kind: 'archived-all',
    workspaceId: 'ws-b',
    archivedSessionIds: [TARGET, CURRENT],
    newlyArchivedSessionIds: [TARGET, CURRENT],
    notice: 'Archived 2 sessions',
  })
  assert.deepEqual(passed, ['ws-b'])
  assert.equal(f.unsettled(), 0, 'the settlement releases the reload gate')

  const single = folderHarness(t, {
    archiveAll: async workspaceId => ({ kind: 'archived-all', workspaceId, archivedSessionIds: [TARGET], newlyArchivedSessionIds: [TARGET] }),
  })
  await single.h.publish([])
  const singleOutcome = await single.h.owner.archiveAllWorkspaceSessions(folderTarget(single.h, 'ws-b'))
  if (singleOutcome.kind !== 'archived-all') assert.fail('expected archived-all')
  assert.equal(singleOutcome.notice, 'Archived 1 session')

  const noop = folderHarness(t, {
    archiveAll: async workspaceId => ({ kind: 'archived-all', workspaceId, archivedSessionIds: [TARGET], newlyArchivedSessionIds: [] }),
  })
  await noop.h.publish([])
  const idempotent = await noop.h.owner.archiveAllWorkspaceSessions(folderTarget(noop.h, 'ws-b'))
  assert.equal(idempotent.kind, 'archived-all')
  assert.equal(idempotent.notice, WORKSPACE_ARCHIVED_ALL_EMPTY_NOTICE)
})

test('Archive all sessions maps a Host sessions-active refusal to a proved refusal with the active count', async (t) => {
  const f = folderHarness(t, {
    archiveAll: async () => ({ kind: 'active-refusal', activeSessionCount: 2, message: '2 sessions are running' }),
  })
  await f.h.publish([])
  assert.deepEqual(await f.h.owner.archiveAllWorkspaceSessions(folderTarget(f.h, 'ws-b')), {
    kind: 'refused',
    notice: 'Not archived · 2 active sessions in this workspace',
  })
  assert.equal(f.unsettled(), 0)

  const one = folderHarness(t, {
    archiveAll: async () => ({ kind: 'active-refusal', activeSessionCount: 1, message: 'one is running' }),
  })
  await one.h.publish([])
  assert.deepEqual(await one.h.owner.archiveAllWorkspaceSessions(folderTarget(one.h, 'ws-b')), {
    kind: 'refused',
    notice: 'Not archived · 1 active session in this workspace',
  })

  const noCount = folderHarness(t, {
    archiveAll: async () => ({ kind: 'active-refusal', activeSessionCount: 0, message: 'Host reports active work' }),
  })
  await noCount.h.publish([])
  assert.deepEqual(await noCount.h.owner.archiveAllWorkspaceSessions(folderTarget(noCount.h, 'ws-b')), {
    kind: 'refused',
    notice: 'Not archived · Host reports active work',
  })
})

test('Archive all sessions never retries an indeterminate result and shares the Folder stale/busy guards', async (t) => {
  let calls = 0
  let release!: (result: WorkspaceMutationResult) => void
  const f = folderHarness(t, {
    archiveAll: async () => {
      calls += 1
      return await new Promise<WorkspaceMutationResult>(resolve => { release = resolve })
    },
  })
  await f.h.publish([])
  const target = folderTarget(f.h, 'ws-b')
  const pending = f.h.owner.archiveAllWorkspaceSessions(target)
  assert.deepEqual(await f.h.owner.archiveAllWorkspaceSessions(target), { kind: 'busy', notice: WORKSPACE_ACTION_BUSY_NOTICE })
  assert.deepEqual(await f.h.owner.removeWorkspace(target), { kind: 'busy', notice: WORKSPACE_ACTION_BUSY_NOTICE })
  assert.deepEqual(await f.h.owner.renameWorkspace(target, 'x'), { kind: 'busy', notice: WORKSPACE_ACTION_BUSY_NOTICE })
  release({ kind: 'indeterminate', message: 'carrier lost' })
  assert.deepEqual(await pending, { kind: 'indeterminate', notice: WORKSPACE_ACTION_UNKNOWN_NOTICE })
  assert.equal(calls, 1, 'an indeterminate outcome is never retried')
  assert.deepEqual(await f.h.owner.archiveAllWorkspaceSessions({ workspaceId: 'ws-missing', viewRevision: f.h.revision() }), { kind: 'stale' })
  assert.equal(calls, 1)
})

test('one dispatched Folder write holds the reload gate until its official settlement and never while waiting for the follow', async (t) => {
  let releaseMove!: (result: WorkspaceMutationResult) => void
  const f = folderHarness(t, {
    move: async () => await new Promise<WorkspaceMutationResult>(resolve => { releaseMove = resolve }),
  })
  await f.h.publish([])
  assert.equal(f.unsettled(), 0, 'reads and a painted menu hold no write')
  const moving = f.h.owner.moveWorkspace(folderTarget(f.h, 'ws-a'), 'down')
  assert.equal(f.unsettled(), 1, 'the dispatched write blocks reload')
  releaseMove({ kind: 'moved', workspaceIds: ['ws-b', 'ws-a', 'ws-c'] })
  const outcome = await moving
  if (outcome.kind !== 'moved') assert.fail('moved')
  assert.equal(f.unsettled(), 0, 'the official settlement releases the gate even though the follow has not landed')
  assert.equal(outcome.settled, false)
  assert.ok(outcome.abandon)
  outcome.abandon()
  assert.equal(await outcome.followed, 'abandoned', 'a retired page ends the follow wait, not the committed write')
  assert.equal(outcome.kind, 'moved')
  assert.equal(f.unsettled(), 0)

  const refused = folderHarness(t, { rename: async () => ({ kind: 'refused', code: 'gateway/bad-request', message: 'blank' }) })
  await refused.h.publish([])
  assert.equal((await refused.h.owner.renameWorkspace(folderTarget(refused.h, 'ws-b'), ' ')).kind, 'refused')
  assert.equal(refused.unsettled(), 0, 'a refusal releases the gate too')
})

test('one Folder write in flight refuses competing Folder verbs without blocking an independent Session', async (t) => {
  let release!: (result: WorkspaceMutationResult) => void
  const f = folderHarness(t, {
    rename: async (id, title) => {
      f.renames.push({ workspaceId: id, title })
      return await new Promise<WorkspaceMutationResult>(resolve => { release = resolve })
    },
  })
  await f.h.publish([])
  const target = folderTarget(f.h, 'ws-b')
  const first = f.h.owner.renameWorkspace(target, 'one')
  assert.deepEqual(await f.h.owner.renameWorkspace(target, 'two'), { kind: 'busy', notice: WORKSPACE_ACTION_BUSY_NOTICE })
  assert.deepEqual(await f.h.owner.removeWorkspace(target), { kind: 'busy', notice: WORKSPACE_ACTION_BUSY_NOTICE })
  assert.deepEqual(await f.h.owner.moveWorkspace(target, 'up'), { kind: 'busy', notice: WORKSPACE_ACTION_BUSY_NOTICE })
  assert.equal(f.renames.length, 1, 'only the first entry dispatched')
  const session = await f.h.owner.pin({ sessionId: TARGET, viewRevision: f.h.revision() })
  assert.equal(session.kind, 'pinned')
  assert.equal(f.unsettled(), 1, 'the independent pin does not settle the held Folder write')
  release({ kind: 'renamed', workspaceId: 'ws-b', title: 'one' })
  assert.equal((await first).kind, 'renamed')
})

const ENV_FOLDERS: readonly SessionWorkspaceFact[] = [
  { workspaceId: 'ws-a', path: '/a', title: 'A', sessionIds: [], defaultEnvironmentId: 'env-a' },
  { workspaceId: 'ws-b', path: '/b', title: 'B', sessionIds: [TARGET], defaultEnvironmentId: 'env-b' },
]
const ENV_A: WorkspaceEnvironmentFact = {
  environmentId: 'env-a',
  resources: [{ kind: 'dir', path: '/a' }],
}
const ENV_RESOURCES: readonly WorkspaceEnvironmentResource[] = [
  { kind: 'dir', path: '/a-new' },
  { kind: 'dir', path: '/a-extra' },
]

test('environment capabilities are getters over the real adapter methods and refuse without them', async (t) => {
  const bare = harness(t)
  await bare.publish([])
  assert.equal(bare.owner.workspaceEnvironmentAvailable, false)
  assert.equal(bare.owner.workspaceEnvironmentCheckAvailable, false)
  assert.deepEqual(
    await bare.owner.updateWorkspaceEnvironment({ workspaceId: 'ws-a', viewRevision: bare.revision() }, 'env-a', ENV_RESOURCES),
    { kind: 'unavailable', notice: WORKSPACE_ACTION_UNAVAILABLE_NOTICE },
  )
  assert.equal((await bare.owner.checkWorkspaceEnvironmentResources(ENV_RESOURCES)).kind, 'unavailable')

  const withWrite = harness(t, {
    folderMutation: { updateWorkspaceEnvironment: async () => ({ kind: 'environment-updated', environment: ENV_A }) },
    beginClientWrite: () => () => {},
  })
  assert.equal(withWrite.owner.workspaceEnvironmentAvailable, true)
  assert.equal(withWrite.owner.workspaceEnvironmentCheckAvailable, false)

  const withCheck = harness(t, {
    folderMutation: { checkWorkspaceEnvironmentResources: async () => ({ kind: 'ok', unavailablePaths: [] }) },
  })
  assert.equal(withCheck.owner.workspaceEnvironmentAvailable, false)
  assert.equal(withCheck.owner.workspaceEnvironmentCheckAvailable, true)
})

test('updateWorkspaceEnvironment shares the Folder busy latch and client-write gate until settlement', async (t) => {
  const calls: Array<{ readonly environmentId: string; readonly resources: readonly WorkspaceEnvironmentResource[] }> = []
  let release!: (result: WorkspaceMutationResult) => void
  let unsettled = 0
  const h = harness(t, {
    publishItems: ENV_FOLDERS,
    beginClientWrite: () => { unsettled += 1; return () => { unsettled -= 1 } },
    folderMutation: {
      updateWorkspaceEnvironment: async (environmentId, resources) => {
        calls.push({ environmentId, resources })
        return await new Promise<WorkspaceMutationResult>(resolve => { release = resolve })
      },
    },
  })
  await h.publish([], [], [ENV_A])
  const target = { workspaceId: 'ws-a', viewRevision: h.revision() }
  const pending = h.owner.updateWorkspaceEnvironment(target, 'env-a', ENV_RESOURCES)
  assert.equal(unsettled, 1, 'the dispatched environment write holds the reload gate')
  assert.deepEqual(await h.owner.updateWorkspaceEnvironment(target, 'env-a', ENV_RESOURCES),
    { kind: 'busy', notice: WORKSPACE_ACTION_BUSY_NOTICE })
  assert.deepEqual(await h.owner.renameWorkspace(target, 'Renamed'),
    { kind: 'busy', notice: WORKSPACE_ACTION_BUSY_NOTICE })
  assert.deepEqual(calls, [{ environmentId: 'env-a', resources: ENV_RESOURCES }])
  const updated: WorkspaceEnvironmentFact = { environmentId: 'env-a', resources: ENV_RESOURCES }
  release({ kind: 'environment-updated', environment: updated })
  assert.deepEqual(await pending, {
    kind: 'environment-updated',
    workspaceId: 'ws-a',
    environment: updated,
    notice: WORKSPACE_ENVIRONMENT_UPDATED_NOTICE,
  })
  assert.equal(unsettled, 0, 'the settlement releases the gate')
})

test('updateWorkspaceEnvironment refuses stale, mismatched, empty and live-seat-lost gestures with zero RPC', async (t) => {
  let calls = 0
  const h = harness(t, {
    publishItems: ENV_FOLDERS,
    beginClientWrite: () => () => {},
    folderMutation: {
      updateWorkspaceEnvironment: async () => {
        calls += 1
        return { kind: 'environment-updated', environment: ENV_A }
      },
    },
  })
  assert.deepEqual(
    await h.owner.updateWorkspaceEnvironment({ workspaceId: 'ws-a', viewRevision: 0 }, 'env-a', ENV_RESOURCES),
    { kind: 'stale' },
  )
  await h.publish([], [], [ENV_A])
  const target = { workspaceId: 'ws-a', viewRevision: h.revision() }
  assert.deepEqual(await h.owner.updateWorkspaceEnvironment(target, 'env-b', ENV_RESOURCES), { kind: 'stale' },
    'a mismatched defaultEnvironmentId dispatches nothing')
  assert.deepEqual(await h.owner.updateWorkspaceEnvironment({ workspaceId: 'ws-missing', viewRevision: h.revision() }, 'env-a', ENV_RESOURCES),
    { kind: 'stale' })
  const empty = await h.owner.updateWorkspaceEnvironment(target, 'env-a', [])
  assert.equal(empty.kind, 'refused')
  assert.equal((empty as { code?: string }).code, 'workspace/environment-resources-invalid')
  assert.deepEqual(await h.owner.updateWorkspaceEnvironment(target, 'env-a', ENV_RESOURCES, () => false), { kind: 'stale' })
  assert.equal(calls, 0)
})

test('updateWorkspaceEnvironment preserves a real Host refusal code for the renderer', async (t) => {
  for (const code of ['workspace/environment-not-found', 'workspace/environment-resources-invalid']) {
    const h = harness(t, {
      publishItems: ENV_FOLDERS,
      beginClientWrite: () => () => {},
      folderMutation: {
        updateWorkspaceEnvironment: async () => ({ kind: 'refused', code, message: 'Host refused folders' }),
      },
    })
    await h.publish([], [], [ENV_A])
    const outcome = await h.owner.updateWorkspaceEnvironment(
      { workspaceId: 'ws-a', viewRevision: h.revision() },
      'env-a',
      ENV_RESOURCES,
    )
    assert.deepEqual(outcome, { kind: 'refused', notice: 'Not updated · Host refused folders', code })
  }
})

test('checkWorkspaceEnvironmentResources forwards the pure read and does not take the write latch', async (t) => {
  const checks: Array<{ readonly resources: readonly WorkspaceEnvironmentResource[]; readonly signal: AbortSignal | undefined }> = []
  let releaseUpdate!: (result: WorkspaceMutationResult) => void
  let unsettled = 0
  const h = harness(t, {
    publishItems: ENV_FOLDERS,
    beginClientWrite: () => { unsettled += 1; return () => { unsettled -= 1 } },
    folderMutation: {
      updateWorkspaceEnvironment: async () => await new Promise<WorkspaceMutationResult>(resolve => { releaseUpdate = resolve }),
      checkWorkspaceEnvironmentResources: async (resources, signal) => {
        checks.push({ resources, signal })
        return { kind: 'ok', unavailablePaths: ['/a-missing'] }
      },
    },
  })
  await h.publish([], [], [ENV_A])
  const controller = new AbortController()
  assert.deepEqual(await h.owner.checkWorkspaceEnvironmentResources(ENV_RESOURCES, controller.signal), {
    kind: 'ok',
    unavailablePaths: ['/a-missing'],
  })
  assert.equal(checks[0]?.resources, ENV_RESOURCES)
  assert.equal(checks[0]?.signal, controller.signal)
  assert.equal(unsettled, 0, 'the read occupies no write gate')

  const updating = h.owner.updateWorkspaceEnvironment(
    { workspaceId: 'ws-a', viewRevision: h.revision() },
    'env-a',
    ENV_RESOURCES,
  )
  assert.equal(unsettled, 1)
  assert.equal((await h.owner.checkWorkspaceEnvironmentResources([])).kind, 'ok',
    'the availability read stays available while an environment write is in flight')
  assert.equal(unsettled, 1, 'the read never changes the write latch')
  releaseUpdate({ kind: 'environment-updated', environment: ENV_A })
  await updating
  assert.equal(unsettled, 0)
})
