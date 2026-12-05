/**
 * M3-2 L6: the generic `app/session` runtime over REAL Remote owner services —
 * retain NEW → commit NEW → release OLD ordering, supersession, same-id
 * generation rollover, Remote fork publication→open adoption, and exit/fatal
 * release proof. The semantic lifecycle is a Remote-shaped fake (exact-binding
 * reference model); the owner services under test are the production module.
 * No TUI mount, no Remote product backend.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import type { Diag } from '../../src/runtime/process/diagnostics.ts'
import { createRemoteSessionOwnerServices } from '../../src/app/remote/session-owners.ts'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import { createWorkspaceNextIntentOwner } from '../../src/app/session/workspace-next-intent.ts'
import { bindSessionRuntime, type SessionRuntimeSurface } from '../../src/app/session/runtime.ts'
import { bindSubmissionRuntime } from '../../src/app/submission/runtime.ts'
import type { SessionOwnerRef } from '../../src/app/session/subject.ts'
import type { SessionOwnerRetirement } from '../../src/app/session/owner-access.ts'
import {
  createSessionScopeAuthority,
  SessionScopeSupersededError,
  type SessionScope,
  type SessionScopeAuthority,
  type SessionScopeLive,
} from '../../src/app/session/scope.ts'
import type {
  CreateResult,
  ForkResult,
  OpenResult,
  SessionHandle,
  SessionLifecycle,
} from '../../src/runtime/session-lifecycle-port.ts'
import type { ClientSessionOwner } from '../../src/runtime/session-lifecycle-port.ts'
import { LifecycleError } from '../../src/runtime/session-lifecycle-port.ts'
import type { RemoteConnectionGenerationSource } from '../../src/runtime/remote/session-reader-remote.ts'
import type { RemoteResultLike } from '../../src/runtime/remote/session-writer-remote.ts'

const fakeDiag: Diag = {
  debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, dispose: () => {},
}

/** One binding generation in the fake Client model. */
interface FakeBinding {
  readonly sessionId: string
  readonly session: {
    getSnapshot(): { readonly running: boolean }
    subscribe(fn: () => void): () => void
    cancel(): Promise<RemoteResultLike<{ readonly accepted: true }>>
  }
  setRunning(running: boolean): void
  setCancelResult(result: RemoteResultLike<{ readonly accepted: true }>): void
  cancelCalls(): number
}

function makeBinding(sessionId: string): FakeBinding {
  const listeners = new Set<() => void>()
  let running = false
  let cancels = 0
  let cancelResult: RemoteResultLike<{ readonly accepted: true }> = { ok: true, value: { accepted: true } }
  return {
    sessionId,
    session: {
      getSnapshot: (): { readonly running: boolean } => ({ running }),
      subscribe: (fn: () => void): (() => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
      cancel: async (): Promise<RemoteResultLike<{ readonly accepted: true }>> => {
        cancels += 1
        return cancelResult
      },
    },
    setRunning: (next: boolean): void => {
      running = next
      for (const fn of [...listeners]) fn()
    },
    setCancelResult: (result): void => { cancelResult = result },
    cancelCalls: (): number => cancels,
  }
}

interface OpenArm {
  /** Runs inside the fake open AFTER the retain; the open still succeeds (the
   *  supersession is then observed by the RUNTIME's fence, not the adapter). */
  duringOpen?: () => Promise<void> | void
  /** The adapter-level supersession contract: release the new reference and
   *  report a superseded open. */
  supersede?: boolean
  /** Model an open that REACHED the Host and produced a handle, but whose
   *  local surface was already superseded: the target may be active. */
  openedSupersede?: boolean
  /** Fail the open with `unavailable` before retaining. */
  fail?: boolean
}

function harness(options: {
  retirement?: Partial<SessionOwnerRetirement>
  /** A probe run at the START of every retirement call, before the backend
   *  retirement runs: the gate-workflow membership proof. */
  onRetire?: (gateBusy: boolean) => void
  /** SB-3: the Client-root archive fact for the open admission. */
  archive?: (sessionId: string) => import('../../src/runtime/session-workspace-facts-port.ts').SessionArchiveEligibility
  /** SB-4C: map a Direct-shaped fork handle to this owner through the existing
   *  owner registry so the runtime's real park path is observable; Remote
   *  publication-only handles (no `direct`) stay ownerless. */
  directOwner?: SessionOwnerRef
} = {}) {
  const events: string[] = []
  const diagnostics: Array<{ readonly message: string; readonly fields?: Record<string, unknown> }> = []
  const diag: Diag = {
    ...fakeDiag,
    error: (message, fields) => { diagnostics.push({ message, fields }) },
  }
  const calls = {
    forks: 0,
    opens: [] as string[],
    creates: 0,
    fromHandle: 0,
    openings: 0,
    openingIds: [] as string[],
  }
  const live = new Map<string, { binding: FakeBinding; refs: number }>()
  const arms = new Map<string, OpenArm>()
  let forkHook: (() => void) | undefined
  /** A test-owned hold before the fork settlement (the exit-race window). */
  let forkGate: Promise<void> | undefined
  /** A test-owned override of the Host fork settlement (a refusal shape). */
  let forkOutcomeOverride: ForkResult['outcome'] | undefined
  let nextChildId = 0

  const retain = (sessionId: string): ClientSessionOwner => {
    const existing = live.get(sessionId)
    if (existing === undefined) {
      const binding = makeBinding(sessionId)
      live.set(sessionId, { binding, refs: 1 })
      return wrapOwner(sessionId, binding)
    }
    existing.refs += 1
    return wrapOwner(sessionId, existing.binding)
  }

  const lastWrapperBySession = new Map<string, ClientSessionOwner>()
  const wrapOwner = (sessionId: string, binding: FakeBinding): ClientSessionOwner => {
    let released = false
    const wrapper: ClientSessionOwner = {
      bindingIdentity: binding,
      release: (): void => {
        if (released) return
        released = true
        // Record the core's CURRENT session at release time: the ownership
        // handoff ordering proof (the core must already point at NEW when OLD
        // is released).
        events.push(`release:${sessionId}@current=${core.currentSessionId() ?? '(none)'}`)
        const entry = live.get(sessionId)
        if (entry === undefined) return
        entry.refs -= 1
        if (entry.refs <= 0) live.delete(sessionId)
      },
    }
    lastWrapperBySession.set(sessionId, wrapper)
    return wrapper
  }

  let generationState: { id: number } | undefined = { id: 1 }
  const generation: RemoteConnectionGenerationSource = {
    getSnapshot: () => generationState,
    subscribe: () => () => {},
  }
  const services = createRemoteSessionOwnerServices({
    binding: (id: string) => live.get(id)?.binding,
  }, generation)
  let failCompletionIdentity = false
  let currentScope = true
  let scopeAuthority: SessionScopeAuthority | undefined
  let failNextSessionId = false
  let sessionIdCalls = 0
  let throwOnSessionIdCall = 0
  /** Every queue-recall settlement, with the transition state at settle time
   *  (the deferred-recall restoration must happen AFTER the gate cleared). */
  const recallSettlements: Array<{ committed: boolean; inTransition: boolean; gateBusy: boolean }> = []
  /** A test probe run after each settlement — the place to model a pull-back
   *  writer that finishes exactly at a transition boundary. */
  let recallSettleObserver: ((entry: { committed: boolean; inTransition: boolean; gateBusy: boolean }) => void) | undefined
  const countingOwners = {
    owners: {
      ...services.owners,
      fromHandle: (handle: SessionHandle): SessionOwnerRef | undefined => {
        calls.fromHandle += 1
        if (options.directOwner !== undefined && handle.direct !== undefined) return options.directOwner
        return services.owners.fromHandle(handle)
      },
      sessionId: (owner: SessionOwnerRef): string => {
        sessionIdCalls += 1
        if (failNextSessionId) {
          failNextSessionId = false
          throw new Error('sessionId exploded before the fork commit')
        }
        if (throwOnSessionIdCall === sessionIdCalls) {
          throwOnSessionIdCall = 0
          throw new Error('sessionId re-read after the publication snapshot')
        }
        return services.owners.sessionId(owner)
      },
      completionIdentity: (owner: SessionOwnerRef): string | undefined => {
        if (failCompletionIdentity) {
          failCompletionIdentity = false
          throw new Error('completionIdentity exploded after publication')
        }
        return services.owners.completionIdentity(owner)
      },
    },
    retirement: services.retirement,
  }

  const lifecycle: SessionLifecycle = {
    resolveWorkspace: async (intent) => ({ workspaceId: 'ws-a', path: intent.kind === 'host-path' ? intent.path : '/workspace' }),
    create: async (request): Promise<CreateResult> => {
      if (request.capture !== undefined || request.sessionId === undefined) throw new Error('fixture expects a fresh create')
      calls.creates += 1
      const wrapper = retain(request.sessionId)
      return {
        ownership: 'current',
        outcome: { kind: 'created', handle: { session: { id: request.sessionId }, client: wrapper } },
      }
    },
    open: async (request): Promise<OpenResult> => {
      calls.opens.push(request.sessionId)
      events.push(`open:${request.sessionId}`)
      const arm = arms.get(request.sessionId)
      if (arm?.fail === true) {
        return { ownership: 'current', outcome: { kind: 'unavailable', message: `session "${request.sessionId}" is not available in Client state` } }
      }
      const wrapper = retain(request.sessionId)
      if (arm?.duringOpen !== undefined) await arm.duringOpen()
      if (arm?.supersede === true) {
        wrapper.release()
        return { ownership: 'superseded', outcome: { kind: 'cancelled' } }
      }
      if (arm?.openedSupersede === true) {
        wrapper.release()
        return {
          ownership: 'superseded',
          outcome: { kind: 'opened', handle: { session: { id: request.sessionId }, client: wrapper } },
        }
      }
      return {
        ownership: 'current',
        outcome: {
          kind: 'opened',
          handle: {
            session: { id: request.sessionId },
            client: wrapper,
            // The adapter-owned open-operation currentness read.
            archiveCurrent: () => (options.archive ?? (() => 'current'))(request.sessionId) === 'current',
          },
        },
      }
    },
    fork: async (request): Promise<ForkResult> => {
      calls.forks += 1
      if (forkGate !== undefined) await forkGate
      forkHook?.()
      if (forkOutcomeOverride !== undefined) {
        const outcome = forkOutcomeOverride
        forkOutcomeOverride = undefined
        return { ownership: 'current', outcome }
      }
      nextChildId += 1
      // Publication only: catalogued identity, NO retain, NO binding.
      return { ownership: 'current', outcome: { kind: 'forked', handle: { session: { id: `child-${nextChildId}` } } } }
    },
  }

  // The REAL queue-recall ledger (its defer/settle pair), so a test can hold a
  // deferred recall across an aborted navigation exactly like an admitted
  // Alt+Up pull-back would.
  const queueRecalls = bindSubmissionRuntime({ surface: {} as never })
  let disposed = false
  let failNextCatalog = false
  let notReadyNextInit = false
  const surface: SessionRuntimeSurface = {
    warnRetirement: () => {},
    warnRetirementSkipped: () => {},
    isSurfaceDisposed: (): boolean => disposed,
    beginOpening: (sessionId) => { calls.openings += 1; calls.openingIds.push(sessionId); return { sessionId } },
    clearOpening: () => {},
    settlePendingQueueRecalls: (committed) => {
      events.push(`recalls:${committed}`)
      const entry = {
        committed,
        inTransition: core.barrier.inTransition,
        gateBusy: core.gate.busy,
      }
      recallSettlements.push(entry)
      queueRecalls.settleQueueRecalls(committed)
      recallSettleObserver?.(entry)
    },
    settleLocalSubmitAck: () => {},
    resetSubmitLatency: () => {},
    setCompletionOwner: (identity) => { events.push(`completion:${String(identity)}`) },
    initLiveSession: async (owner, readiness) => {
      events.push(`init:${services.owners.sessionId(owner)}`)
      if (notReadyNextInit) {
        notReadyNextInit = false
        readiness?.notReady('controlled uncommitted hydrate')
      }
    },
    refreshLiveCatalog: async (owner, readiness) => {
      const sessionId = services.owners.sessionId(owner)
      events.push(`catalog:${sessionId}`)
      if (failNextCatalog) {
        failNextCatalog = false
        throw new Error('controlled catalog refresh failure')
      }
    },
    reportSwitch: (from, to) => { events.push(`switch:${from ?? '(none)'}->${services.owners.sessionId(to)}`) },
    clearUnpinnedDrafts: () => {},
    dropOutgoingActiveDraft: () => { events.push('dropDraft') },
    beginInputHistoryScope: (owner) => { events.push(`inputHistoryScope:${owner}`) },
    bindInputRecallScope: () => {},
    retireStaleModelPicker: () => {},
    retireStaleHistorySeat: () => {},
    withdrawReplacedPresentation: () => { events.push('withdrawReplacedPresentation') },
    reportSwitchFailure: (sessionId, message) => { events.push(`switchfail:${sessionId}:${message}`) },
    warnCommittedDurability: (sessionId, error) => { events.push(`committedDurability:${sessionId}:${error}`) },
    launchComposition: async () => ({ composition: {} }),
    setResumeFailure: () => {},
    clearResumeFailure: () => {},
    reportFirstSessionCreateFailure: (message) => { events.push(`firstfail:${message}`) },
    notifyResumeFailure: () => {},
    awaitPendingDefaultWrite: async () => {},
    newSessionId: () => 'session-first',
    initialWorkspaceIntent: () => ({ kind: 'host-path', path: '/workspace' }),
    currentOpening: () => undefined,
    resetOpening: () => {},
  }

  let explodeNextGenerationReset = false
  const core = createSessionOwnershipCore({
    isSurfaceDisposed: (): boolean => disposed,
    resetForGeneration: (): void => {
      if (explodeNextGenerationReset) {
        explodeNextGenerationReset = false
        throw new Error('generation reset exploded after the bump')
      }
    },
  })
  const controller = new AbortController()
  const retirement: SessionOwnerRetirement = { ...services.retirement, ...options.retirement }
  if (options.onRetire !== undefined) {
    const retire = retirement.retire.bind(retirement)
    retirement.retire = async (owner, mode) => {
      options.onRetire!(core.gate.busy)
      return retire(owner, mode)
    }
  }
  const runtime = bindSessionRuntime(core, {
    owners: countingOwners.owners,
    retirement,
    lifecycle,
    lifecycleSignal: controller.signal,
    surface,
    isScopeCurrent: (scope) => scopeAuthority?.isCurrent(scope) ?? currentScope,
    archiveEligibility: options.archive ?? (() => 'current'),
    captureScope: () => scopeAuthority?.capture() ?? ({ sessionId: core.currentSessionId() } as SessionScope),
    diag,
  })

  /** Publish one retained session as the current owner (the startup-resume shape). */
  const publishRetained = (sessionId: string): { owner: SessionOwnerRef; wrapper: ClientSessionOwner } => {
    const wrapper = retain(sessionId)
    runtime.publishResumedOwner({ session: { id: sessionId }, client: wrapper }, () => undefined)
    const owner = core.owner()
    assert.ok(owner !== undefined, `publishing ${sessionId} must set a current owner`)
    return { owner, wrapper }
  }

  /** Make the NEXT commit section throw before publication (the
   *  resetSubmitLatency seam runs before bumpGeneration/publishOwner in both
   *  the ordinary and fork commit orders). */
  const failNextCommitBeforePublication = (): void => {
    const original = surface.resetSubmitLatency
    surface.resetSubmitLatency = (): void => {
      surface.resetSubmitLatency = original
      throw new Error('commit seam exploded before publication')
    }
  }

  /** Make the NEXT setCompletionOwner seam throw AFTER the owner publication
   *  (it is the last seam in both commit orders). */
  const failNextCompletionOwnerAfterPublication = (): void => {
    const original = surface.setCompletionOwner
    surface.setCompletionOwner = (identity: string | undefined): void => {
      surface.setCompletionOwner = original
      original(identity)
      throw new Error('completion seam exploded after publication')
    }
  }

  /**
   * PR3-B §7.3 (B2 F1, publication atomicity): make the NEXT
   * `dropOutgoingActiveDraft` seam throw SYNCHRONOUSLY — the shape a
   * throwing renderer render inside the drop would produce. The recorded
   * `droppedBeforeThrow` fact lets a test prove the OLD draft's clear
   * was attempted before the publication (the exact hazard under test).
   */
  const failNextDropWithSideEffect = (): { droppedBeforeThrow(): boolean } => {
    let dropped = false
    const original = surface.dropOutgoingActiveDraft
    surface.dropOutgoingActiveDraft = (): void => {
      surface.dropOutgoingActiveDraft = original
      dropped = true
      throw new Error('drop seam exploded (render IO) before publication')
    }
    return { droppedBeforeThrow: () => dropped }
  }

  return {
    events,
    calls,
    core,
    runtime,
    services,
    controller,
    arms,
    publishRetained,
    retain,
    bindingOf: (id: string): FakeBinding | undefined => live.get(id)?.binding,
    lastWrapper: (id: string): ClientSessionOwner | undefined => lastWrapperBySession.get(id),
    isLive: (id: string): boolean => live.has(id),
    countRefs: (id: string): number => live.get(id)?.refs ?? 0,
    disposeSurface: (): void => { disposed = true },
    setForkHook: (hook: (() => void) | undefined): void => { forkHook = hook },
    setForkGate: (gate: Promise<void> | undefined): void => { forkGate = gate },
    setForkOutcome: (outcome: ForkResult['outcome']): void => { forkOutcomeOverride = outcome },
    failNextGenerationReset: (): void => { explodeNextGenerationReset = true },
    failNextCommitBeforePublication,
    failNextCompletionOwnerAfterPublication,
    failNextDropWithSideEffect,
    failNextCompletionIdentity: (): void => { failCompletionIdentity = true },
    failNextSessionId: (): void => { failNextSessionId = true },
    setScopeCurrent: (current: boolean): void => { currentScope = current },
    setScopeAuthority: (authority: SessionScopeAuthority): void => { scopeAuthority = authority },
    failNextCatalogRefresh: (): void => { failNextCatalog = true },
    reportNextInitNotReady: (): void => { notReadyNextInit = true },
    diagnostics,
    queueRecalls,
    recallSettlements,
    setRecallSettleObserver: (observer: typeof recallSettleObserver): void => { recallSettleObserver = observer },
    setGeneration: (next: { id: number } | undefined): void => { generationState = next },
    sessionIdCallCount: (): number => sessionIdCalls,
    throwOnSessionIdCall: (call: number): void => { throwOnSessionIdCall = call },
  }
}

test('an exact-binding create reuse keeps the current generation and refreshes the live catalog', async () => {
  const h = harness()
  const current = h.publishRetained('session-a')
  h.events.length = 0
  const generation = h.core.generation()
  const result = await h.runtime.transitionTo({
    target: { header: { cwd: '/workspace' } },
    create: async () => ({ session: { id: 'session-a' }, client: current.wrapper }),
  })
  assert.equal(result.ok, true)
  assert.equal(h.core.generation(), generation)
  assert.equal(h.calls.openings, 0, 'same-binding reuse must not open a journal entry')
  assert.equal(h.countRefs('session-a'), 1)
  assert.deepEqual(h.events, ['recalls:false', 'catalog:session-a'], 'same-binding reuse restores recalls and refreshes the live catalog without replacement work')
})

test('an actual-id replacement opens the returned identity before publication', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.events.length = 0
  const next = h.retain('session-host-chosen')
  const result = await h.runtime.transitionTo({
    target: { header: { cwd: '/workspace' } },
    create: async () => ({ session: { id: 'session-host-chosen' }, client: next }),
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(h.core.currentSessionId(), 'session-host-chosen')
  assert.deepEqual(h.calls.openingIds, ['session-host-chosen'])
  assert.equal(h.countRefs('session-a'), 0)
  assert.equal(h.countRefs('session-host-chosen'), 1)
  assert.ok(h.events.includes('release:session-a@current=session-host-chosen'))
})

test('an actual-id first owner uses first-publication ordering without target idle or draft drop', async () => {
  let idleCalls = 0
  const h = harness({ retirement: {
    whenIdleOrAbort: async () => { idleCalls += 1; return false },
  } })
  const beforeGeneration = h.core.generation()
  const next = h.retain('session-first')
  const result = await h.runtime.transitionTo({
    target: { header: { cwd: '/workspace' } },
    create: async () => ({ session: { id: 'session-first' }, client: next }),
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.ok && result.ownerReplaced, false)
  assert.equal(h.core.currentSessionId(), 'session-first')
  assert.ok(h.core.generation() > beforeGeneration)
  assert.deepEqual(h.calls.openingIds, ['session-first'])
  assert.equal(h.countRefs('session-first'), 1)
  assert.equal(idleCalls, 0, 'explicit Remote first-owner New never waits for target idle')
  assert.equal(h.events.includes('dropDraft'), false)
  assert.equal(h.events.includes('switch:undefined->session-first'), false)
  assert.ok(h.events.includes('init:session-first'))
  assert.ok(h.events.includes('catalog:session-first'))
})

test('an actual-id first owner with a normal-return uncommitted hydrate reports degraded, not ready', async () => {
  const h = harness()
  h.reportNextInitNotReady()
  const next = h.retain('session-first')
  const result = await h.runtime.transitionTo({
    target: { header: { cwd: '/workspace' } },
    create: async () => ({ session: { id: 'session-first' }, client: next }),
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.ok && result.degraded, true, 'a committed but non-ready hydrate must carry degraded')
  assert.equal(h.core.currentSessionId(), 'session-first', 'the committed owner still stands')
  assert.ok(h.events.includes('init:session-first'))
  assert.ok(h.events.includes('catalog:session-first'))
})

test('an actual-id acquisition stale before owner mapping is released without commit', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const beforeMap = h.calls.fromHandle
  const next = h.retain('session-host-chosen')
  let failure: unknown
  try {
    await h.runtime.transitionTo({
      target: { header: { cwd: '/workspace' } },
      isCommitCurrent: () => false,
      create: async () => ({ session: { id: 'session-host-chosen' }, client: next }),
    })
  } catch (error) {
    failure = error
  }
  assert.ok(failure instanceof LifecycleError)
  assert.equal(failure.ownership, 'superseded')
  assert.equal(failure.publishedSessionId, 'session-host-chosen')
  assert.equal(h.calls.fromHandle, beforeMap, 'a stale acquisition is never mapped into the owner registry')
  assert.equal(h.core.currentSessionId(), 'session-a')
  assert.equal(h.countRefs('session-a'), 1)
  assert.equal(h.countRefs('session-host-chosen'), 0)
  assert.equal(h.events.some(entry => entry.startsWith('init:') || entry.startsWith('catalog:') || entry.startsWith('switch:')), false)
})

test('an actual-id replacement stale after owner mapping releases only the uncommitted new owner', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const beforeMap = h.calls.fromHandle
  const next = h.retain('session-host-chosen')
  let checks = 0
  let failure: unknown
  try {
    await h.runtime.transitionTo({
      target: { header: { cwd: '/workspace' } },
      isCommitCurrent: () => { checks += 1; return checks === 1 },
      create: async () => ({ session: { id: 'session-host-chosen' }, client: next }),
    })
  } catch (error) {
    failure = error
  }
  assert.ok(failure instanceof LifecycleError)
  assert.equal(failure.ownership, 'superseded')
  assert.equal(h.calls.fromHandle, beforeMap + 1)
  assert.equal(h.core.currentSessionId(), 'session-a')
  assert.equal(h.countRefs('session-a'), 1)
  assert.equal(h.countRefs('session-host-chosen'), 0)
  assert.equal(h.events.some(entry => entry.startsWith('init:') || entry.startsWith('catalog:') || entry.startsWith('switch:')), false)
})

test('an actual-id same-owner transfer stale after mapping leaves the current wrapper to normal retirement', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const beforeMap = h.calls.fromHandle
  const next = h.retain('session-a')
  let checks = 0
  let failure: unknown
  try {
    await h.runtime.transitionTo({
      target: { header: { cwd: '/workspace' } },
      isCommitCurrent: () => { checks += 1; return checks === 1 },
      create: async () => ({ session: { id: 'session-a' }, client: next }),
    })
  } catch (error) {
    failure = error
  }
  assert.ok(failure instanceof LifecycleError)
  assert.equal(failure.ownership, 'superseded')
  assert.equal(h.calls.fromHandle, beforeMap + 1)
  assert.equal(h.core.currentSessionId(), 'session-a')
  assert.equal(h.countRefs('session-a'), 1, 'the transferred current wrapper is not retired by the stale operation')
  assert.equal(h.events.filter(entry => entry === 'release:session-a@current=session-a').length, 1,
    'fromHandle releases only the replaced wrapper')
  assert.equal(h.events.some(entry => entry.startsWith('init:') || entry.startsWith('catalog:') || entry.startsWith('switch:')), false)
})

test('ordinary switch = retain NEW → commit NEW → release OLD → post-handoff init', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const beforeMap = h.calls.fromHandle
  assert.equal(await h.runtime.switchSession('session-b'), undefined)
  // NEW was opened exactly once and the owner was mapped exactly once for the
  // transition (the resume publication is the +1 before).
  assert.deepEqual(h.calls.opens, ['session-b'])
  assert.equal(h.calls.fromHandle - beforeMap, 1, 'the committed handle is mapped to an owner exactly once')
  // The EXACT event order: retain/open NEW → release OLD (with the core
  // already committed to NEW) → post-handoff init → catalog → switch report.
  const order = ['open:session-b', 'release:session-a@current=session-b', 'init:session-b', 'catalog:session-b', 'switch:session-a->session-b']
  let previous = -1
  for (const marker of order) {
    const index = h.events.indexOf(marker)
    assert.ok(index > previous, `expected "${marker}" after "${order[order.indexOf(marker) - 1] ?? 'start'}" in ${JSON.stringify(h.events)}`)
    previous = index
  }
  assert.equal(h.countRefs('session-a'), 0, 'the OLD generation is fully released')
  assert.equal(h.core.currentSessionId(), 'session-b')
  assert.ok(h.isLive('session-b'), 'the NEW generation stays retained')
})

test('a committed switch survives a post-commit catalog failure and reports it', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.failNextCatalogRefresh()

  assert.equal(await h.runtime.switchSession('session-b'), undefined,
    'the post-commit catalog failure does not turn a committed switch into a refusal')
  assert.equal(h.core.currentSessionId(), 'session-b', 'the published child remains current')
  assert.equal(h.countRefs('session-a'), 0, 'the old owner is still retired')
  assert.deepEqual(h.calls.opens, ['session-b'])
  const catalogIndex = h.events.indexOf('catalog:session-b')
  const reportIndex = h.events.indexOf('switch:session-a->session-b')
  assert.ok(catalogIndex >= 0 && reportIndex > catalogIndex,
    'switch reporting follows the attempted catalog refresh')
  const failure = h.diagnostics.find((entry) => entry.message === 'transition retire failed (child committed)')
  assert.deepEqual(failure?.fields?.['failures'], ['catalog refresh: controlled catalog refresh failure'],
    'the post-commit failure is recorded with its truthful catalog phase')
})

test('the drop rides the publication commit — BEFORE the new session\'s init/catalog', async () => {
  // The external review's probe-886 shape: the OLD draft must be gone
  // BEFORE the new session becomes editable (its hydration lifts the input
  // fence) — i.e. before ANY post-commit await (init/catalog), never after
  // the whole transition settles. Witnessed on the real runtime's event
  // order: the drop event must precede BOTH the new session's init and its
  // catalog refresh.
  const h = harness()
  h.publishRetained('session-a')
  assert.equal(h.events.some(entry => entry.startsWith('inputHistoryScope')), false,
    'the resume publication opens NO scope: the mounted app\'s sessionless pool is already open')
  await h.runtime.switchSession('session-b')
  const dropIndex = h.events.indexOf('dropDraft')
  const initIndex = h.events.findIndex(event => event === 'init:session-b')
  const catalogIndex = h.events.findIndex(event => event === 'catalog:session-b')
  assert.ok(dropIndex !== -1, 'the drop fired')
  assert.ok(initIndex !== -1 && dropIndex < initIndex,
    `the drop precedes the new session's init (drop@${dropIndex}, init@${initIndex})`)
  assert.ok(catalogIndex !== -1 && dropIndex < catalogIndex,
    `the drop precedes the new session's catalog refresh (drop@${dropIndex}, catalog@${catalogIndex})`)
  // The editor-recall scope of the PUBLISHED owner opens at the SAME commit,
  // carrying that owner's id: the new session's hydration reseeds ↕ recall
  // afterwards, and an input accepted in between must survive that reseed.
  const scopeIndex = h.events.indexOf('inputHistoryScope:session-b')
  assert.ok(scopeIndex !== -1 && scopeIndex < initIndex,
    `the editor-recall scope opens before the new session's hydration (scope@${scopeIndex}, init@${initIndex})`)
})

test('a THROWING drop seam is a pre-publication failure — OLD owner/draft stand, NEW is released', async () => {
  // The external review's publication-atomicity probe: the drop used to
  // carry renderer render IO, so a synchronous throw left the OLD draft
  // already cleared while the publication was rolled back to a
  // pre-publication failure (the user stayed on A with a lost draft). The
  // production fix makes the drop PURE STATE at the seam, but the CONTRACT
  // this pins is the runtime's: even if the drop seam THROWS (any future
  // implementation), the transaction is a PRE-publication failure —
  // OLD stays current, the NEW owner is released exactly once, the queued
  // recalls settle ABORTED (restorable) — and the TSP-side pure-state clear
  // means the real renderer never throws here (the tern-tsp-submission
  // suite pins the pure-state primitive itself).
  const h = harness()
  h.publishRetained('session-a')
  const probe = h.failNextDropWithSideEffect()
  const outcome = await h.runtime.switchSession('session-b')
  // The switch FAILED (a pre-publication seam throw propagates as the
  // switch's error string).
  assert.ok(typeof outcome === 'string' && outcome.includes('switch failed'),
    `the throwing drop surfaced as a failed switch: ${outcome}`)
  assert.ok(probe.droppedBeforeThrow(), 'the probe really injected the throw at the drop seam')
  // OLD stands current; NEW is fully released.
  assert.equal(h.core.currentSessionId(), 'session-a', 'the OLD session stayed current')
  assert.equal(h.countRefs('session-b'), 0, 'the NEW reference is released exactly once')
  // The queued recalls settled ABORTED (a pre-publication failure keeps
  // them restorable).
  assert.ok(h.events.includes('recalls:false'),
    'the pre-publication failure settled the queued recalls as aborted')
  // A RETRY after the failure succeeds and drops exactly once (the seam
  // self-restored on first call).
  const retry = await h.runtime.switchSession('session-c')
  assert.equal(retry, undefined, 'the retry switch succeeded')
  assert.equal(h.core.currentSessionId(), 'session-c')
  assert.equal(h.events.filter(event => event === 'dropDraft').length, 1,
    'the successful retry dropped exactly once')
})

test('the active-draft drop fires ONLY at the committed cross-owner switch', async () => {
  // The production call positions: a successful ordinary switch drops the
  // outgoing draft exactly once (AFTER the publication, with the new owner
  // current); a superseded/pre-publication failed switch NEVER drops; and
  // the first-session creation (commit shape C) NEVER drops — there is no
  // outgoing session. The drop is NOT at the generation reset (every shape
  // bumps it).
  const h = harness()
  h.publishRetained('session-a')
  assert.equal(h.events.includes('dropDraft'), false, 'no drop before any switch')
  // A superseded open (pre-publication failure): OLD stays current.
  h.arms.set('session-b', { supersede: true })
  await h.runtime.switchSession('session-b')
  assert.equal(h.events.includes('dropDraft'), false,
    'a pre-publication failed switch never drops the draft (the old owner stands)')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the OLD session stayed current')
  // The committed switch: exactly one drop.
  await h.runtime.switchSession('session-c')
  assert.equal(h.events.filter(event => event === 'dropDraft').length, 1,
    'the committed cross-owner switch dropped the outgoing draft exactly once')
  assert.equal(h.core.currentSessionId(), 'session-c')
  // A same-id open is a no-op switch: no further drop.
  await h.runtime.switchSession('session-c')
  assert.equal(h.events.filter(event => event === 'dropDraft').length, 1,
    'a same-id no-op switch never drops again')
})

test('a NEW superseded before commit is released; OLD stays current; no init', async () => {
  const h = harness()
  h.publishRetained('session-a')
  // The adapter-level supersession contract: the connection generation moved
  // while the retain was in flight, so the adapter releases the NEW reference
  // and reports a superseded open.
  h.arms.set('session-b', { supersede: true })
  assert.equal(await h.runtime.switchSession('session-b'), undefined)
  assert.equal(h.countRefs('session-b'), 0, 'the superseded NEW reference is released exactly once')
  assert.equal(h.core.currentSessionId(), 'session-a', 'OLD remains current')
  assert.ok(!h.events.some(entry => entry.startsWith('init:')), 'no surface init may run for a superseded NEW')
  assert.ok(!h.events.some(entry => entry.startsWith('switch:')), 'no switch may be reported')
})

test('a guarded switch rechecks scope inside the gate before navigation side effects', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const expectedScope = { sessionId: 'session-a' } as SessionScope
  let releaseOpen!: () => void
  const heldOpen = new Promise<void>((resolve) => { releaseOpen = resolve })
  h.arms.set('session-c', { duringOpen: () => heldOpen })
  let switchC: Promise<string | undefined> | undefined
  let switchB: Promise<string | undefined> | undefined
  try {
    switchC = h.runtime.switchSession('session-c')
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(h.calls.opens, ['session-c'], 'C holds the transition gate during open')

    const epochBeforeB = h.core.navigationEpoch()
    switchB = h.runtime.switchSession('session-b', expectedScope)
    assert.equal(h.core.navigationEpoch(), epochBeforeB, 'the captured UI intent does not bump navigation before gate admission')
    assert.deepEqual(h.calls.opens, ['session-c'], 'B remains queued behind C')

    h.setScopeCurrent(false)
    releaseOpen()
    assert.equal(await switchC, undefined)
    const epochAfterC = h.core.navigationEpoch()
    assert.equal(await switchB, undefined, 'the stale queued intent is silently refused')
    assert.equal(h.core.currentSessionId(), 'session-c')
    assert.deepEqual(h.calls.opens, ['session-c'], 'stale B never reaches SessionLifecycle.open')
    assert.equal(h.core.navigationEpoch(), epochAfterC, 'stale B has no post-gate navigation side effect')
  } finally {
    releaseOpen()
    if (switchC !== undefined) await switchC
    if (switchB !== undefined) await switchB
  }
})

test('a queued captured scope stays stale through A→C→A even when the Session ID returns', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const scopeAuthority = createSessionScopeAuthority({
    current: (): SessionScopeLive => {
      const sessionId = h.core.currentSessionId()
      const subject = h.core.captureSubject()
      if (sessionId === undefined || subject === undefined) {
        assert.equal(sessionId, undefined)
        assert.equal(subject, undefined)
        return { subject: undefined, sessionId: undefined, generation: h.core.generation() }
      }
      return { subject, sessionId, generation: h.core.generation() }
    },
    isSubjectCurrent: (subject) => h.core.isSubjectCurrent(subject),
  })
  h.setScopeAuthority(scopeAuthority)
  const capturedA = scopeAuthority.captureLive()
  assert.ok(capturedA)

  let releaseC!: () => void
  const heldC = new Promise<void>((resolve) => { releaseC = resolve })
  h.arms.set('session-c', { duringOpen: () => heldC })
  let switchC: Promise<string | undefined> | undefined
  let reopenA: Promise<string | undefined> | undefined
  let staleB: Promise<string | undefined> | undefined
  try {
    switchC = h.runtime.switchSession('session-c')
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(h.calls.opens, ['session-c'], 'C holds the transition gate during open')

    reopenA = h.runtime.switchSession('session-a')
    const epochBeforeStaleB = h.core.navigationEpoch()
    staleB = h.runtime.switchSession('session-b', capturedA)
    assert.equal(h.core.navigationEpoch(), epochBeforeStaleB,
      'the captured UI intent does not bump navigation while queued')
    assert.deepEqual(h.calls.opens, ['session-c'], 'A and B remain queued behind C')

    releaseC()
    assert.equal(await switchC, undefined)
    assert.equal(await reopenA, undefined)
    assert.equal(h.core.currentSessionId(), 'session-a', 'the same Session ID has returned under a new generation')
    assert.equal(scopeAuthority.isCurrent(capturedA), false, 'the original captured owner remains stale')
    const epochAfterReopen = h.core.navigationEpoch()

    assert.equal(await staleB, undefined, 'the old UI intent is silently refused inside the gate')
    assert.equal(h.core.currentSessionId(), 'session-a')
    assert.deepEqual(h.calls.opens, ['session-c', 'session-a'], 'stale B never reaches SessionLifecycle.open')
    assert.equal(h.core.navigationEpoch(), epochAfterReopen, 'stale B has no post-gate navigation side effect')
  } finally {
    releaseC()
    if (switchC !== undefined) await switchC
    if (reopenA !== undefined) await reopenA
    if (staleB !== undefined) await staleB
  }
})

test('a same-id reopen is a NEW owner generation; the stale owner never becomes current', async () => {
  const h = harness()
  const ownerA = h.publishRetained('session-x').owner
  // Capture the stale owner's completion subject BEFORE the rollover: a late
  // completion keyed on owner A's generation must never read as current.
  const staleSubject = h.core.captureSubject()
  assert.ok(staleSubject !== undefined)
  assert.equal(await h.runtime.switchSession('session-y'), undefined)
  assert.equal(await h.runtime.switchSession('session-x'), undefined)
  const ownerB = h.core.owner()
  assert.ok(ownerB !== undefined)
  assert.notEqual(ownerB, ownerA, 'the same id with a new binding is a DIFFERENT owner')
  assert.equal(h.services.owners.sessionId(ownerB), 'session-x')
  assert.equal(h.core.currentSessionId(), 'session-x')
  // The stale owner's captured subject is not current under ANY later
  // generation: the completion fence follows the exact owner object.
  assert.ok(!h.core.isSubjectCurrent(staleSubject),
    'a subject captured on the stale owner generation must never be current')
  // The stale generation's reference is fully released by its retirement.
  assert.equal(h.countRefs('session-x'), 1, 'exactly the new generation\'s reference remains')
})

test('rapid A → B(superseded) → C commits only C and releases each reference once', async () => {
  const h = harness()
  h.publishRetained('session-a')
  let supersedeB!: () => void
  const gate = new Promise<void>(resolve => { supersedeB = resolve })
  h.arms.set('session-b', { duringOpen: () => gate, supersede: true })
  const switchB = h.runtime.switchSession('session-b')
  await new Promise(resolve => setImmediate(resolve))
  // C is admitted while B's acquire is still in flight (queued behind the gate).
  const switchC = h.runtime.switchSession('session-c')
  await new Promise(resolve => setImmediate(resolve))
  supersedeB()
  assert.equal(await switchB, undefined, 'the superseded switch is silent')
  assert.equal(await switchC, undefined)
  assert.equal(h.core.currentSessionId(), 'session-c', 'C is current')
  assert.equal(h.countRefs('session-b'), 0, 'B\'s retained reference was released exactly once')
  assert.ok(!h.events.some(entry => entry === 'init:session-b'), 'B never committed any surface work')
  assert.ok(h.events.includes('init:session-c'))
  // A is retired by the transition that actually committed (C's).
  assert.equal(h.countRefs('session-a'), 0, 'A is released once, by C\'s commit')
})

test('a Remote fork adopts the published child through exactly one open and releases the source once', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const outcome = await h.runtime.forkSession('session-a')
  assert.equal(outcome.kind, 'success')
  assert.equal(h.calls.forks, 1, 'exactly one Host fork dispatch')
  assert.equal(h.calls.opens.length, 1, 'exactly one adoption open')
  assert.equal(h.calls.opens[0], h.core.currentSessionId(), 'the opened child is the committed session')
  assert.ok(h.core.currentSessionId() !== 'session-a', 'the child is current')
  assert.ok(h.core.currentSessionId()!.startsWith('child-'))
  assert.equal(h.countRefs('session-a'), 0, 'the source owner is released exactly once')
  assert.ok(h.events.includes(`release:session-a@current=${h.core.currentSessionId()!}`),
    'the source owner is released only after the child was committed')
  assert.equal(h.countRefs(h.core.currentSessionId()!), 1, 'the child holds exactly its retained reference')
  assert.ok(h.events.includes(`init:${h.core.currentSessionId()!}`), 'the child surface init ran')
})

test('an archived/unknown fork source is refused BEFORE the epoch claim, source pin and Host fork', async () => {
  let archive: 'current' | 'archived' | 'unknown' = 'archived'
  const h = harness({ archive: () => archive })
  h.publishRetained('session-a')
  const epochBefore = h.core.navigationEpoch()
  const originalPin = h.core.beginForkSourcePin
  let pins = 0
  // The REAL ownership core is observed (not replaced): a fork-source pin is
  // the retirement-visible commitment this admission must not acquire.
  h.core.beginForkSourcePin = (sessionId) => {
    pins += 1
    return originalPin.call(h.core, sessionId)
  }
  const archived = await h.runtime.forkSession('session-a')
  assert.equal(archived.kind, 'error')
  if (archived.kind === 'error') {
    assert.equal(archived.reason, 'archive-refused')
    assert.match(archived.text, /Session archived — resolve or unarchive/u)
  }
  assert.equal(h.calls.forks, 0, 'an archived source admits zero Host fork dispatch')
  assert.equal(h.core.navigationEpoch(), epochBefore, 'no operation epoch was consumed')
  assert.equal(pins, 0, 'no fork-source pin was acquired')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the source stays current')
  archive = 'unknown'
  const unknown = await h.runtime.forkSession('session-a')
  assert.equal(unknown.kind, 'error')
  if (unknown.kind === 'error') {
    assert.equal(unknown.reason, 'archive-refused')
    assert.match(unknown.text, /archive state is unknown/u)
  }
  assert.equal(h.calls.forks, 0, 'an unprovable source admits zero Host fork dispatch')
  assert.equal(h.core.navigationEpoch(), epochBefore, 'an unprovable source consumes no epoch')
  assert.equal(pins, 0, 'an unprovable source acquires no pin')
  archive = 'current'
  const accepted = await h.runtime.forkSession('session-a')
  assert.equal(accepted.kind, 'success', 'unarchive restores the ordinary fork path')
  assert.equal(h.calls.forks, 1, 'the unarchived source forks exactly once')
  assert.ok(h.core.navigationEpoch() > epochBefore, 'the admitted fork claims its epoch')
  assert.equal(pins, 1, 'the admitted fork pins the source exactly once')
})

test('a THROWING drop seam fails the adoption pre-publication — source/draft stand', async () => {
  // The fork-adoption sibling of the ordinary-switch atomicity probe: the
  // drop rides the adoption's publication seam too, so a synchronous throw
  // there must classify as a PRE-publication failure — the source owner
  // stays current, the acquired child owner is released exactly once, and
  // the recalls settle aborted — never a half-committed child with the
  // source draft already cleared.
  const h = harness()
  h.publishRetained('session-a')
  const probe = h.failNextDropWithSideEffect()
  const outcome = await h.runtime.forkSession('session-a')
  assert.ok(outcome.kind === 'error', `the throwing drop failed the adoption: ${JSON.stringify(outcome)}`)
  assert.ok(probe.droppedBeforeThrow(), 'the probe injected the throw at the drop seam')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the SOURCE session stayed current')
  assert.ok(h.events.includes('recalls:false'),
    'the pre-publication failure settled the queued recalls as aborted')
  // The child owner the Host published was released by the adoption cleanup
  // (never parked, never current).
  assert.equal(h.core.currentSessionId(), 'session-a', 'no child became current')
})

test('a fork stale before adoption never opens the child', async () => {
  const h = harness()
  h.publishRetained('session-a')
  // Bump the navigation epoch while the Host fork dispatch is in flight: the
  // fake fork is async, so this bump lands after admission and before adoption.
  const pending = h.runtime.forkSession('session-a')
  h.core.bumpNavigationEpoch()
  const outcome = await pending
  assert.equal(outcome.kind, 'success')
  assert.equal(h.calls.forks, 1, 'the Host fork still dispatched exactly once')
  assert.equal(h.calls.opens.length, 0, 'a stale navigation must not adopt or open the child')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the source remains current')
  assert.equal(h.countRefs('session-a'), 1, 'the source reference stays held')
  assert.equal(h.events.filter(entry => entry.startsWith('recalls:')).length, 0,
    'this stale path never entered the transition gate, so no recall was deferred and none may settle')
})

test('a fork stale AFTER the adoption open releases the NEW owner exactly once', async () => {
  const h = harness()
  h.publishRetained('session-a')
  // The epoch moves during the adoption open (after the retain): the child id
  // is deterministic (child-1 for the first fork).
  h.arms.set('child-1', { duringOpen: () => { h.core.bumpNavigationEpoch() } })
  const outcome = await h.runtime.forkSession('session-a')
  assert.equal(outcome.kind, 'success')
  assert.equal(h.calls.opens.length, 1, 'the adoption open ran exactly once')
  assert.equal(h.countRefs('child-1'), 0, 'the retained NEW owner was released exactly once')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the source remains current')
  assert.ok(!h.events.some(entry => entry.startsWith('init:child')), 'no child surface init ran')
  assert.equal(h.events.filter(entry => entry === 'recalls:true').length, 0, 'nothing may commit the recalls')
  assert.equal(h.events.filter(entry => entry === 'recalls:false').length, 1,
    'the unified fork transaction-finally restores the deferred recall exactly once')
})

test('a failed adoption open never redispatches the fork and keeps the current owner', async () => {  const h = harness()
  h.publishRetained('session-a')
  h.arms.set('child-1', { fail: true })
  const outcome = await h.runtime.forkSession('session-a')
  assert.equal(h.calls.forks, 1, 'the Host fork dispatched exactly once (no retry)')
  assert.equal(h.calls.opens.length, 1, 'exactly one adoption open attempt')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the current owner is unchanged')
  assert.equal(h.countRefs('child-1'), 0, 'no Client reference leaked')
  assert.equal(h.countRefs('session-a'), 1, 'the source reference stays held')
  assert.equal(h.events.filter(entry => entry === 'recalls:true').length, 0, 'nothing may commit the recalls')
  assert.equal(h.events.filter(entry => entry === 'recalls:false').length, 1,
    'the unified fork transaction-finally restores the deferred recall exactly once')
  // The child is real: the outcome is truthful about the publication, never
  // "the fork did not happen".
  if (outcome.kind === 'error') {
    assert.match(outcome.text, /child-1/)
  } else {
    assert.fail(`a failed adoption must not be reported as a bare success: ${JSON.stringify(outcome)}`)
  }
})

test('a reconnect that preserves the exact binding preserves the owner identity', async () => {
  const h = harness()
  const { owner, wrapper } = h.publishRetained('session-a')
  // Model a normal reconnect: the connection generation changes but the exact
  // binding object AND the TUI's own reference survive. Re-mapping the SAME
  // real wrapper must neither mint a new owner nor release/replace anything.
  const refsBefore = h.countRefs('session-a')
  const remapped = h.services.owners.fromHandle({ session: { id: 'session-a' }, client: wrapper })
  assert.equal(remapped, owner, 'the same exact binding keeps the SAME SessionOwnerRef')
  assert.equal(h.countRefs('session-a'), refsBefore, 're-mapping the live wrapper releases nothing')
  assert.equal(h.core.owner(), owner)
})

test('a full scope retire and re-materialize changes the owner identity', async () => {
  const h = harness()
  const ownerA = h.publishRetained('session-x').owner
  await h.runtime.retireOwnedSession()
  assert.equal(h.countRefs('session-x'), 0, 'the scope is fully retired')
  const ownerB = h.publishRetained('session-x').owner
  assert.notEqual(ownerB, ownerA, 'a re-materialized scope is a NEW owner generation')
})

test('an exit after the fork retain but before commit releases NEW once; OLD retirement is preserved', async () => {
  const h = harness()
  h.publishRetained('session-a')
  // The surface is disposed while the adoption open runs: the NEW owner was
  // retained but must never commit.
  h.arms.set('child-1', { duringOpen: () => { h.disposeSurface() } })
  const outcome = await h.runtime.forkSession('session-a')
  assert.equal(outcome.kind, 'success')
  assert.equal(h.countRefs('child-1'), 0, 'the un-committed NEW owner is released exactly once')
  assert.equal(h.core.currentSessionId(), 'session-a', 'no commit happened')
  assert.ok(!h.events.some(entry => entry.startsWith('init:child')), 'no child surface init ran')
  // The exit retirement then releases the CURRENT (old) owner exactly once.
  await h.runtime.retireOwnedSession()
  assert.equal(h.countRefs('session-a'), 0, 'the old owner is retired exactly once')
})

test('a fatal after commit never rolls back to OLD; the retirement releases NEW once', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const outcome = await h.runtime.forkSession('session-a')
  assert.equal(outcome.kind, 'success')
  const childId = h.core.currentSessionId()!
  assert.notEqual(childId, 'session-a')
  assert.equal(h.countRefs('session-a'), 0, 'OLD was retired by the committed transition')
  // Fatal teardown after the commit: NEW belongs to the core and is released
  // exactly once by the retirement — never handed back to OLD.
  h.disposeSurface()
  await h.runtime.retireOwnedSession()
  assert.equal(h.countRefs(childId), 0, 'NEW is released exactly once')
  assert.equal(h.core.currentSessionId(), childId, 'no rollback to OLD')
})

test('a Direct-shaped owned fork handle adopts directly without any lifecycle open', async () => {
  const h = harness()
  // A Direct provider recognizes `direct` handles; the fake lifecycle records
  // every open. The fork handle below already owns its agent.
  const directOwner = {} as SessionOwnerRef
  const owners = {
    fromHandle: (handle: SessionHandle): SessionOwnerRef | undefined =>
      handle.direct === undefined ? undefined : directOwner,
    sessionId: (): string => 'session-direct-child',
    completionIdentity: (): string | undefined => 'direct-child',
  }
  const core = createSessionOwnershipCore({ isSurfaceDisposed: () => false, resetForGeneration: () => {} })
  const sourceOwner = {} as SessionOwnerRef
  core.setCurrentOwner(sourceOwner, 'session-direct-source')
  const runtime = bindSessionRuntime(core, {
    owners,
    retirement: {
      // Direct shape: this adapter owns the Host Agent lifecycle.
      navigationKind: 'stop-and-quiesce',
      whenIdleOrAbort: async () => false,
      cancel: async () => ({ kind: 'committed', value: undefined }),
      cancelForNavigation: async () => ({ kind: 'committed' as const }),
      flush: async () => {},
      preCancel: () => {},
      retire: async () => ({ failures: [], durabilityFailure: undefined }),
      park: () => {},
      retireParked: async () => ({ failures: [], durabilityFailure: undefined }),
    },
    lifecycle: {
      resolveWorkspace: async () => ({ workspaceId: 'ws-a', path: '/workspace' }),
      create: async () => { throw new Error('unexpected create') },
      open: async (request) => {
        h.calls.opens.push(request.sessionId)
        return { ownership: 'current', outcome: { kind: 'unavailable', message: 'unexpected open' } }
      },
      fork: async () => ({
        ownership: 'current',
        outcome: {
          kind: 'forked',
          handle: {
            session: { id: 'session-direct-child' },
            direct: { agent: {}, ownerHandle: {} },
          },
        },
      }),
    },
    lifecycleSignal: new AbortController().signal,
    surface: {
      warnRetirement: () => {},
      warnRetirementSkipped: () => {},
      isSurfaceDisposed: () => false,
      beginOpening: (sessionId) => ({ sessionId }),
      clearOpening: () => {},
      settlePendingQueueRecalls: () => {},
      settleLocalSubmitAck: () => {},
      resetSubmitLatency: () => {},
      setCompletionOwner: () => {},
      initLiveSession: async () => {},
      refreshLiveCatalog: async () => {},
      reportSwitch: () => {},
      clearUnpinnedDrafts: () => {},
    dropOutgoingActiveDraft: () => {},
    beginInputHistoryScope: () => {},
    bindInputRecallScope: () => {},
    retireStaleModelPicker: () => {},
    retireStaleHistorySeat: () => {},
    withdrawReplacedPresentation: () => {},
        reportSwitchFailure: () => {},
      warnCommittedDurability: () => {},
      launchComposition: async () => ({ composition: {} }),
      setResumeFailure: () => {},
    clearResumeFailure: () => {},
      reportFirstSessionCreateFailure: () => {},
      notifyResumeFailure: () => {},
      awaitPendingDefaultWrite: async () => {},
      newSessionId: () => 'session-first',
      initialWorkspaceIntent: () => ({ kind: 'host-path', path: '/workspace' }),
      currentOpening: () => undefined,
      resetOpening: () => {},
    } satisfies SessionRuntimeSurface,
    isScopeCurrent: () => true,
    archiveEligibility: () => 'current',
    captureScope: () => ({ sessionId: core.currentSessionId() } as SessionScope),
    diag: fakeDiag,
  })
  const outcome = await runtime.forkSession('session-direct-source')
  assert.equal(outcome.kind, 'success')
  assert.deepEqual(h.calls.opens, [], 'a Direct fork must NEVER trigger the extra adoption open')
  assert.equal(core.currentSessionId(), 'session-direct-child')
})

test('a pre-publication commit throw releases the acquired NEW owner; OLD stays current (ordinary switch)', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.failNextCommitBeforePublication()
  const result = await h.runtime.switchSession('session-b')
  assert.match(String(result), /commit seam exploded before publication/,
    'the original failure surfaces to the caller')
  assert.equal(h.core.currentSessionId(), 'session-a', 'OLD remains current')
  assert.ok(!h.events.some(entry => entry.startsWith('init:session-b')), 'no NEW surface init ran')
  assert.ok(!h.events.some(entry => entry.startsWith('switch:')), 'no switch was reported')
  assert.ok(!h.events.includes('recalls:true'),
    'a pre-publication failure must NOT commit the queued recalls')
  assert.ok(h.events.includes('recalls:false'),
    'a pre-publication failure restores the queued recalls')
  // The transition awaits the exactly-once release of the acquired NEW owner
  // before it settles, so the reference count is already zero here.
  assert.equal(h.countRefs('session-b'), 0, 'the pre-commit NEW owner is released exactly once')
  assert.ok(!h.isLive('session-b'))
  // Direct-transitionTo probe (no switchSession wrapper): the recall restore
  // must come from the transition's OWN finally — `transitionCommitted` flips
  // only at the publication, so a pre-publication failure restores the
  // recalls even for callers without an outer settle(false) backstop.
  h.failNextCommitBeforePublication()
  let directError: unknown
  await h.runtime.transitionTo<SessionHandle>({
    target: { id: 'session-c' },
    create: async () => ({ session: { id: 'session-c' }, client: h.retain('session-c') }),
  }).catch(error => { directError = error })
  assert.match(String(directError), /commit seam exploded before publication/,
    'a direct transitionTo caller sees the original failure as a rejection')
  assert.equal(h.core.currentSessionId(), 'session-a', 'OLD remains current after the direct transition failure')
  assert.equal(h.countRefs('session-c'), 0, 'the direct transition released its acquired owner too')
  const falseCount = h.events.filter(entry => entry === 'recalls:false').length
  assert.equal(h.events.filter(entry => entry === 'recalls:true').length, 0,
    'neither failed transition committed the recalls')
  assert.equal(falseCount, 4,
    'each failure restored the recalls (transitionTo finally + the switch body finally + the navigation gate close + the DIRECT transitionTo finally)')
})

test('a pre-publication commit throw after the adoption open releases the retained child exactly once', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.failNextCommitBeforePublication()
  const outcome = await h.runtime.forkSession('session-a')
  // The Host fork DID publish the child; only the commit seam failed, so the
  // outcome must not disguise the publication.
  if (outcome.kind === 'success') {
    assert.match(outcome.text ?? '', /child-1/)
  } else {
    assert.match(outcome.text, /child-1/, 'the truthful outcome names the published child')
  }
  assert.equal(h.calls.forks, 1, 'no fork redispatch')
  assert.equal(h.calls.opens.length, 1, 'exactly one adoption open ran')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the source remains current')
  assert.equal(h.countRefs('child-1'), 0, 'the retained child owner is released exactly once')
  assert.ok(!h.events.some(entry => entry.startsWith('init:child')), 'no child surface init ran')
  assert.ok(!h.events.includes('recalls:true'), 'a pre-publication fork failure must NOT commit the queued recalls')
  assert.ok(h.events.includes('recalls:false'), 'a pre-publication fork failure restores the queued recalls')
})

test('a Direct pre-publication commit throw releases the child once and never re-parks the released handle', async () => {
  // Direct shape: the fork handle already owns its agent, so the pre-commit
  // cleanup retires (disposes) it. The fork error path must NOT park that
  // released handle back into the Direct owner pool (a later claim would hand
  // out a disposed handle, and the exit drain would double-retire).
  const directChildOwner = {} as SessionOwnerRef
  const sourceOwner = {} as SessionOwnerRef
  const retirementCalls: string[] = []
  let explodeCommit = false
  const core = createSessionOwnershipCore({ isSurfaceDisposed: () => false, resetForGeneration: () => {} })
  core.setCurrentOwner(sourceOwner, 'session-direct-source')
  const runtime = bindSessionRuntime(core, {
    owners: {
      fromHandle: (handle: SessionHandle): SessionOwnerRef | undefined =>
        handle.direct === undefined ? undefined : directChildOwner,
      sessionId: (owner: SessionOwnerRef): string =>
        owner === directChildOwner ? 'session-direct-child' : 'session-direct-source',
      completionIdentity: (): string | undefined => 'direct-child',
    },
    retirement: {
      // Direct shape: this adapter owns the Host Agent lifecycle.
      navigationKind: 'stop-and-quiesce',
      whenIdleOrAbort: async () => false,
      cancel: async () => ({ kind: 'committed', value: undefined }),
      cancelForNavigation: async () => ({ kind: 'committed' as const }),
      flush: async () => {},
      preCancel: () => {},
      retire: async (owner, mode) => {
        retirementCalls.push(`retire:${owner === directChildOwner ? 'child' : 'source'}:${mode}`)
        return { failures: [], durabilityFailure: undefined }
      },
      park: (owner) => { retirementCalls.push(`park:${owner === directChildOwner ? 'child' : 'source'}`) },
      retireParked: async () => ({ failures: [], durabilityFailure: undefined }),
    },
    lifecycle: {
      resolveWorkspace: async () => ({ workspaceId: 'ws-a', path: '/workspace' }),
      create: async () => { throw new Error('unexpected create') },
      open: async () => ({ ownership: 'current' as const, outcome: { kind: 'unavailable' as const, message: 'unexpected open' } }),
      fork: async () => ({
        ownership: 'current' as const,
        outcome: {
          kind: 'forked' as const,
          handle: {
            session: { id: 'session-direct-child' },
            direct: { agent: {}, ownerHandle: {} },
          },
        },
      }),
    },
    lifecycleSignal: new AbortController().signal,
    surface: {
      warnRetirement: () => {},
      warnRetirementSkipped: () => {},
      isSurfaceDisposed: () => false,
      beginOpening: (sessionId) => ({ sessionId }),
      clearOpening: () => {},
      settlePendingQueueRecalls: (committed) => { retirementCalls.push(`recalls:` + String(committed)) },
      settleLocalSubmitAck: () => {},
      resetSubmitLatency: (): void => {
        if (explodeCommit) {
          explodeCommit = false
          throw new Error('commit seam exploded before publication')
        }
      },
      setCompletionOwner: () => {},
      initLiveSession: async () => {},
      refreshLiveCatalog: async () => {},
      reportSwitch: () => {},
      clearUnpinnedDrafts: () => {},
    dropOutgoingActiveDraft: () => {},
    beginInputHistoryScope: () => {},
    bindInputRecallScope: () => {},
    retireStaleModelPicker: () => {},
    retireStaleHistorySeat: () => {},
    withdrawReplacedPresentation: () => {},
        reportSwitchFailure: () => {},
      warnCommittedDurability: () => {},
      launchComposition: async () => ({ composition: {} }),
      setResumeFailure: () => {},
    clearResumeFailure: () => {},
      reportFirstSessionCreateFailure: () => {},
      notifyResumeFailure: () => {},
      awaitPendingDefaultWrite: async () => {},
      newSessionId: () => 'session-first',
      initialWorkspaceIntent: () => ({ kind: 'host-path', path: '/workspace' }),
      currentOpening: () => undefined,
      resetOpening: () => {},
    } satisfies SessionRuntimeSurface,
    isScopeCurrent: () => true,
    archiveEligibility: () => 'current',
    captureScope: () => ({ sessionId: core.currentSessionId() } as SessionScope),
    diag: fakeDiag,
  })
  explodeCommit = true
  const outcome = await runtime.forkSession('session-direct-source')
  assert.equal(outcome.kind, 'error')
  if (outcome.kind === 'error') {
    assert.match(outcome.text, /session-direct-child/, 'the truthful outcome names the published child')
    assert.match(outcome.text, /commit seam exploded/, 'the seam failure is preserved')
  }
  assert.deepEqual(retirementCalls, ['retire:child:transition', 'recalls:false'],
    'the child owner is released exactly once and the recalls are restored by the unified transaction-finally; the child is NEVER re-parked')
  assert.equal(core.currentSessionId(), 'session-direct-source', 'the source remains current')
})

test('a post-publication completion-seam throw is contained: the transition completes and OLD is still retired', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.failNextCompletionOwnerAfterPublication()
  // The seam explodes AFTER core.setCurrentOwner(NEW): the child IS
  // committed, so the failure must be contained as a failed post-commit step —
  // the transition proceeds to the OLD retirement instead of aborting with a
  // half-committed state (NEW current + OLD retained).
  assert.equal(await h.runtime.switchSession('session-b'), undefined,
    'the committed switch stands (the contained seam failure is not a switch failure)')
  assert.equal(h.core.currentSessionId(), 'session-b', 'NEW is current')
  assert.equal(h.countRefs('session-a'), 0, 'OLD is still released by the post-commit retirement')
  assert.ok(h.events.includes('release:session-a@current=session-b'),
    'the OLD release happens with the core already committed to NEW')
  assert.ok(h.events.includes('init:session-b'), 'the post-handoff surface init still runs')
  assert.ok(h.events.includes('switch:session-a->session-b'), 'the switch is still reported')
  assert.equal(h.events.filter(entry => entry === 'recalls:true').length, 1,
    'the queued recalls are committed exactly once (the publication is the commit point)')
  assert.ok(h.events.indexOf('recalls:true') < h.events.indexOf('recalls:false'),
    'no recall restore may precede the commit (the trailing empty-list settle(false) from the switch wrapper is a harmless no-op)')
})

test('a post-publication completion-seam throw degrades an actual-id transition', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.failNextCompletionOwnerAfterPublication()
  const next = h.retain('session-b')
  const result = await h.runtime.transitionTo({
    target: { header: { cwd: '/workspace' } },
    create: async () => ({ session: { id: 'session-b' }, client: next }),
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.ok && result.degraded, true, 'the contained commit-seam failure must not report healthy readiness')
  assert.equal(h.core.currentSessionId(), 'session-b', 'the published actual owner stands')
  assert.equal(h.countRefs('session-b'), 1)
  assert.equal(h.countRefs('session-a'), 0, 'OLD is still released by the post-commit retirement')
  assert.ok(h.events.includes('release:session-a@current=session-b'))
})

test('a Direct fork post-publication completion-seam throw never rolls back or re-parks the committed child', async () => {
  // Direct shape with a recording retirement: setCompletionOwner explodes
  // AFTER the child was published. The adoption must CONTINUE (source
  // retirement, adopted=true, no park of the now-current child).
  const directChildOwner = {} as SessionOwnerRef
  const sourceOwner = {} as SessionOwnerRef
  const retirementCalls: string[] = []
  let explodeCompletion = false
  const core = createSessionOwnershipCore({ isSurfaceDisposed: () => false, resetForGeneration: () => {} })
  core.setCurrentOwner(sourceOwner, 'session-direct-source')
  const runtime = bindSessionRuntime(core, {
    owners: {
      fromHandle: (handle: SessionHandle): SessionOwnerRef | undefined =>
        handle.direct === undefined ? undefined : directChildOwner,
      sessionId: (owner: SessionOwnerRef): string =>
        owner === directChildOwner ? 'session-direct-child' : 'session-direct-source',
      completionIdentity: (): string | undefined => 'direct-child',
    },
    retirement: {
      // Direct shape: this adapter owns the Host Agent lifecycle.
      navigationKind: 'stop-and-quiesce',
      whenIdleOrAbort: async () => false,
      cancel: async () => ({ kind: 'committed', value: undefined }),
      cancelForNavigation: async () => ({ kind: 'committed' as const }),
      flush: async () => {},
      preCancel: () => {},
      retire: async (owner, mode) => {
        retirementCalls.push(`retire:${owner === directChildOwner ? 'child' : 'source'}:${mode}`)
        return { failures: [], durabilityFailure: undefined }
      },
      park: (owner) => { retirementCalls.push(`park:${owner === directChildOwner ? 'child' : 'source'}`) },
      retireParked: async () => ({ failures: [], durabilityFailure: undefined }),
    },
    lifecycle: {
      resolveWorkspace: async () => ({ workspaceId: 'ws-a', path: '/workspace' }),
      create: async () => { throw new Error('unexpected create') },
      open: async () => ({ ownership: 'current' as const, outcome: { kind: 'unavailable' as const, message: 'unexpected open' } }),
      fork: async () => ({
        ownership: 'current' as const,
        outcome: {
          kind: 'forked' as const,
          handle: {
            session: { id: 'session-direct-child' },
            direct: { agent: {}, ownerHandle: {} },
          },
        },
      }),
    },
    lifecycleSignal: new AbortController().signal,
    surface: {
      warnRetirement: () => {},
      warnRetirementSkipped: () => {},
      isSurfaceDisposed: () => false,
      beginOpening: (sessionId) => ({ sessionId }),
      clearOpening: () => {},
      settlePendingQueueRecalls: (committed) => { retirementCalls.push(`recalls:` + String(committed)) },
      settleLocalSubmitAck: () => {},
      resetSubmitLatency: () => {},
      setCompletionOwner: (): void => {
        if (explodeCompletion) {
          explodeCompletion = false
          throw new Error('completion seam exploded after publication')
        }
      },
      initLiveSession: async () => {},
      refreshLiveCatalog: async () => {},
      reportSwitch: () => {},
      clearUnpinnedDrafts: () => {},
    dropOutgoingActiveDraft: () => {},
    beginInputHistoryScope: () => {},
    bindInputRecallScope: () => {},
    retireStaleModelPicker: () => {},
    retireStaleHistorySeat: () => {},
    withdrawReplacedPresentation: () => {},
        reportSwitchFailure: () => {},
      warnCommittedDurability: () => {},
      launchComposition: async () => ({ composition: {} }),
      setResumeFailure: () => {},
    clearResumeFailure: () => {},
      reportFirstSessionCreateFailure: () => {},
      notifyResumeFailure: () => {},
      awaitPendingDefaultWrite: async () => {},
      newSessionId: () => 'session-first',
      initialWorkspaceIntent: () => ({ kind: 'host-path', path: '/workspace' }),
      currentOpening: () => undefined,
      resetOpening: () => {},
    } satisfies SessionRuntimeSurface,
    isScopeCurrent: () => true,
    archiveEligibility: () => 'current',
    captureScope: () => ({ sessionId: core.currentSessionId() } as SessionScope),
    diag: fakeDiag,
  })
  explodeCompletion = true
  const outcome = await runtime.forkSession('session-direct-source')
  assert.equal(outcome.kind, 'success', 'the committed fork stands')
  assert.deepEqual(retirementCalls, ['recalls:true', 'retire:source:transition'],
    "the recalls stay committed exactly once and the SOURCE is retired post-commit; the committed child is neither retired nor parked")
  assert.equal(core.currentSessionId(), 'session-direct-child', 'the child stays current — no rollback')
})

test('the ordinary pre-publication release is AWAITED: a slow Direct retire keeps the transition open', async () => {
  // Direct shape with a gated retire: the NEW owner's cleanup release blocks
  // on an external gate. The failed transition must NOT settle (and the
  // transition gate must not reopen) until that release actually completes —
  // an exit retirement or a same-session reopen can never race past it.
  const newOwner = {} as SessionOwnerRef
  const oldOwner = {} as SessionOwnerRef
  const retirementCalls: string[] = []
  let releaseRetire!: () => void
  const retireGate = new Promise<void>(resolve => { releaseRetire = resolve })
  let explodeCommit = false
  const core = createSessionOwnershipCore({ isSurfaceDisposed: () => false, resetForGeneration: () => {} })
  core.setCurrentOwner(oldOwner, 'session-old')
  const runtime = bindSessionRuntime(core, {
    owners: {
      fromHandle: (): SessionOwnerRef | undefined => newOwner,
      sessionId: (owner: SessionOwnerRef): string => owner === newOwner ? 'session-new' : 'session-old',
      completionIdentity: (): string | undefined => undefined,
    },
    retirement: {
      // Direct shape: this adapter owns the Host Agent lifecycle.
      navigationKind: 'stop-and-quiesce',
      whenIdleOrAbort: async () => false,
      cancel: async () => ({ kind: 'committed', value: undefined }),
      cancelForNavigation: async () => ({ kind: 'committed' as const }),
      flush: async () => {},
      preCancel: () => {},
      retire: async (owner, mode) => {
        retirementCalls.push(`retire:${owner === newOwner ? 'new' : 'old'}:${mode}`)
        if (owner === newOwner) await retireGate
        return { failures: [], durabilityFailure: undefined }
      },
      park: () => {},
      retireParked: async () => ({ failures: [], durabilityFailure: undefined }),
    },
    lifecycle: {
      resolveWorkspace: async () => ({ workspaceId: 'ws-a', path: '/workspace' }),
      create: async () => { throw new Error('unexpected create') },
      open: async () => ({
        ownership: 'current' as const,
        outcome: { kind: 'opened' as const, handle: { session: { id: 'session-new' } } },
      }),
      fork: async () => { throw new Error('unexpected fork') },
    },
    lifecycleSignal: new AbortController().signal,
    surface: {
      warnRetirement: () => {},
      warnRetirementSkipped: () => {},
      isSurfaceDisposed: () => false,
      beginOpening: (sessionId) => ({ sessionId }),
      clearOpening: () => {},
      settlePendingQueueRecalls: (committed) => { retirementCalls.push(`recalls:` + String(committed)) },
      settleLocalSubmitAck: () => {},
      resetSubmitLatency: (): void => {
        if (explodeCommit) {
          explodeCommit = false
          throw new Error('commit seam exploded before publication')
        }
      },
      setCompletionOwner: () => {},
      initLiveSession: async () => {},
      refreshLiveCatalog: async () => {},
      reportSwitch: () => {},
      clearUnpinnedDrafts: () => {},
    dropOutgoingActiveDraft: () => {},
    beginInputHistoryScope: () => {},
    bindInputRecallScope: () => {},
    retireStaleModelPicker: () => {},
    retireStaleHistorySeat: () => {},
    withdrawReplacedPresentation: () => {},
        reportSwitchFailure: () => {},
      warnCommittedDurability: () => {},
      launchComposition: async () => ({ composition: {} }),
      setResumeFailure: () => {},
    clearResumeFailure: () => {},
      reportFirstSessionCreateFailure: () => {},
      notifyResumeFailure: () => {},
      awaitPendingDefaultWrite: async () => {},
      newSessionId: () => 'session-first',
      initialWorkspaceIntent: () => ({ kind: 'host-path', path: '/workspace' }),
      currentOpening: () => undefined,
      resetOpening: () => {},
    } satisfies SessionRuntimeSurface,
    isScopeCurrent: () => true,
    archiveEligibility: () => 'current',
    captureScope: () => ({ sessionId: core.currentSessionId() } as SessionScope),
    diag: fakeDiag,
  })
  explodeCommit = true
  let settled = false
  const pending = runtime.switchSession('session-new').then(result => { settled = true; return result })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false, 'the transition must stay open while the NEW owner release is in flight')
  assert.deepEqual(retirementCalls, ['retire:new:transition'], 'the exactly-once release started (recall restore follows in the transition finally)')
  releaseRetire()
  const result = await pending
  assert.match(String(result), /commit seam exploded before publication/, 'the original failure still surfaces')
  assert.equal(core.currentSessionId(), 'session-old', 'OLD stays current')
  assert.deepEqual(retirementCalls.filter(entry => entry.startsWith('retire:')), ['retire:new:transition'],
    'no second release of the NEW owner')
  assert.ok(retirementCalls.indexOf('recalls:false') > retirementCalls.indexOf('retire:new:transition'),
    'the recalls are restored only AFTER the awaited release (the second empty-list settle(false) is the pre-existing switch-wrapper no-op)')
  assert.ok(!retirementCalls.includes('recalls:true'), 'a pre-publication failure never commits the recalls')
})

test('a completionIdentity throw is PRE-publication: nothing commits and the recalls restore (ordinary)', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.failNextCompletionIdentity()
  // The owner-metadata lookup runs BEFORE core.setCurrentOwner (the seamless
  // commit point), so its throw is a pre-publication failure: the transition
  // aborts, the acquired NEW owner is released, and the recalls restore.
  const result = await h.runtime.switchSession('session-b')
  assert.match(String(result), /completionIdentity exploded/,
    'the original failure surfaces to the caller')
  assert.equal(h.core.currentSessionId(), 'session-a', 'OLD stays current')
  assert.equal(h.countRefs('session-b'), 0, 'the acquired NEW owner is released exactly once')
  assert.equal(h.events.filter(entry => entry === 'recalls:true').length, 0,
    'nothing may commit the recalls')
  assert.ok(h.events.includes('recalls:false'), 'the recalls are restored')
})

test('a completionIdentity throw is PRE-publication: nothing commits and the recalls restore (fork)', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.failNextCompletionIdentity()
  // The owner-metadata lookup runs BEFORE core.setCurrentOwner, and the
  // navigation identity no longer contains the surface generation, so this
  // post-bump pre-publication throw is NOT misclassified as supersession:
  // the caller gets the truthful adoption failure naming the published child.
  const outcome = await h.runtime.forkSession('session-a')
  if (outcome.kind === 'error') {
    assert.match(outcome.text, /child-1/, 'the truthful outcome names the published child')
    assert.match(outcome.text, /completionIdentity exploded/, 'the seam failure is preserved')
  } else {
    assert.fail('a pre-publication fork failure must not report adoption success')
  }
  assert.equal(h.core.currentSessionId(), 'session-a', 'the source stays current')
  assert.equal(h.countRefs('child-1'), 0, 'the retained child owner is released exactly once')
  assert.equal(h.events.filter(entry => entry === 'recalls:true').length, 0, 'nothing may commit the recalls')
  assert.equal(h.events.filter(entry => entry === 'recalls:false').length, 1,
    'the unified fork transaction-finally restores the recalls exactly once')
})

test('a fork refused inside adoptFork (surface disposed during dispatch) restores the deferred recall', async () => {
  const h = harness()
  h.publishRetained('session-a')
  // The surface dies while the Host fork dispatch is in flight: forkSession's
  // own fence does not check disposal, so adoptFork ENTERS the gate (a
  // finishing writer may defer a recall against it) and refuses at its
  // internal fence. The unified transaction-finally must restore the recall.
  h.setForkHook(() => { h.disposeSurface() })
  const outcome = await h.runtime.forkSession('session-a')
  assert.equal(outcome.kind, 'success')
  assert.equal(h.calls.opens.length, 0, 'a disposed surface must not adopt or open the child')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the source remains current')
  assert.equal(h.countRefs('session-a'), 1, 'the source reference stays held')
  assert.equal(h.events.filter(entry => entry === 'recalls:true').length, 0, 'nothing may commit the recalls')
  assert.equal(h.events.filter(entry => entry === 'recalls:false').length, 1,
    'the gate-held refusal restores the deferred recall exactly once through the unified finally')
})

test('a post-bump generation-reset throw is a truthful failure, never supersession silence', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.failNextGenerationReset()
  // runForkCommit bumps the generation and THEN resets the presentation; the
  // reset throws BEFORE the owner publication. The navigation identity
  // (session id + navigation epoch) is untouched by the bump, so this local
  // commit-seam failure must NOT be misclassified as user supersession: the
  // caller gets the truthful adoption failure, the source stays current, the
  // acquired child owner is released exactly once, and the recalls restore.
  const outcome = await h.runtime.forkSession('session-a')
  if (outcome.kind === 'error') {
    assert.match(outcome.text, /child-1/, 'the truthful outcome names the published child')
    assert.match(outcome.text, /generation reset exploded/, 'the seam failure is preserved')
  } else {
    assert.fail('a post-bump pre-publication commit failure must surface, not go silent')
  }
  assert.equal(h.core.currentSessionId(), 'session-a', 'the source stays current')
  assert.equal(h.countRefs('child-1'), 0, 'the retained child owner is released exactly once')
  assert.equal(h.events.filter(entry => entry === 'recalls:true').length, 0, 'nothing may commit the recalls')
  assert.equal(h.events.filter(entry => entry === 'recalls:false').length, 1,
    'the unified fork transaction-finally restores the deferred recall exactly once')
  // The generation stays bumped (no rollback): a same-owner surface with a
  // new presentation generation is a valid state.
  assert.ok(h.core.generation() >= 1, 'the generation bump is not rolled back')
})

test('a sessionId throw inside the fork commit region releases the open-retained child exactly once', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.failNextSessionId()
  // The lookup throws INSIDE the protected pre-publication region (after the
  // adoption open retained the child, before any publication): the child
  // owner must be released exactly once, the recalls restored exactly once by
  // the unified finally, and the caller gets the truthful failure.
  const outcome = await h.runtime.forkSession('session-a')
  if (outcome.kind === 'error') {
    assert.match(outcome.text, /child-1/, 'the truthful outcome names the published child')
    assert.match(outcome.text, /sessionId exploded/, 'the seam failure is preserved')
  } else {
    assert.fail('a pre-publication fork failure must not report adoption success')
  }
  assert.equal(h.core.currentSessionId(), 'session-a', 'the source stays current')
  assert.equal(h.countRefs('child-1'), 0, 'the open-retained child owner is released exactly once — no leak')
  assert.equal(h.events.filter(entry => entry === 'recalls:true').length, 0, 'nothing may commit the recalls')
  assert.equal(h.events.filter(entry => entry === 'recalls:false').length, 1,
    'the unified fork transaction-finally restores the deferred recall exactly once')
})

test('no owner metadata re-read after the publication: a contained ordinary failure still retires OLD', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const baseline = h.sessionIdCallCount()
  // Call 1 after arming = the pre-publication snapshot (must succeed); any
  // LATER sessionId call (a post-publication re-read) throws. The completion
  // seam then throws post-publication: the containment must consume the
  // snapshot only — OLD still retires, NEW stays current.
  h.throwOnSessionIdCall(baseline + 1 + 1)
  h.failNextCompletionOwnerAfterPublication()
  assert.equal(await h.runtime.switchSession('session-b'), undefined,
    'the contained failure must not turn into a half-commit through a metadata re-read')
  assert.equal(h.core.currentSessionId(), 'session-b', 'NEW is current')
  assert.equal(h.countRefs('session-a'), 0, 'OLD is still retired by the post-commit retirement')
  assert.equal(h.events.filter(entry => entry === 'recalls:true').length, 1, 'the recalls stay committed exactly once')
})

test('no owner metadata re-read after the publication: the fork still retires the source exactly once', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const baseline = h.sessionIdCallCount()
  // Calls 1-2 after arming = the pre-publication snapshot (child + source,
  // both must succeed); any LATER call (a post-publication OLD re-read)
  // throws. The fork must still retire the source exactly once and succeed.
  h.throwOnSessionIdCall(baseline + 2 + 1)
  const outcome = await h.runtime.forkSession('session-a')
  assert.equal(outcome.kind === 'success' && outcome.text !== undefined, true,
    'the fork succeeds — the source retirement consumed the snapshot')
  assert.ok(h.core.currentSessionId()!.startsWith('child-'), 'the child is current')
  assert.equal(h.countRefs('session-a'), 0, 'the source owner is retired exactly once')
  assert.equal(h.events.filter(entry => entry === 'recalls:true').length, 1, 'the recalls stay committed exactly once')
})

// ── the control admission: Stop during a frozen navigation transition ─────

/** Install the production scope authority over this harness's ownership core. */
function installScope(h: ReturnType<typeof harness>): SessionScopeAuthority {
  const authority = createSessionScopeAuthority({
    current: (): SessionScopeLive => {
      const sessionId = h.core.currentSessionId()
      const subject = h.core.captureSubject()
      if (sessionId === undefined || subject === undefined) {
        assert.equal(sessionId, undefined)
        assert.equal(subject, undefined)
        return { subject: undefined, sessionId: undefined, generation: h.core.generation() }
      }
      return { subject, sessionId, generation: h.core.generation() }
    },
    isSubjectCurrent: (subject) => h.core.isSubjectCurrent(subject),
  })
  h.setScopeAuthority(authority)
  return authority
}

test('the control interrupt reaches the EXACT old binding while a navigation transition is frozen, before its writer drains', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const oldScope = scopeAuthority.captureLive()
  assert.ok(oldScope !== undefined)

  // An ordinary writer admitted BEFORE the navigation: it holds the barrier
  // drain open while the transition is already frozen.
  let releaseWriter!: () => void
  const writerGate = new Promise<void>(resolve => { releaseWriter = resolve })
  const writer = h.runtime.withWriter(oldScope, async () => {
    h.events.push('writer-start')
    await writerGate
    h.events.push(`writer-end@${h.core.currentSessionId() ?? '(none)'}`)
  })
  const transition = h.runtime.switchSession('session-b')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.core.barrier.inTransition, true, 'the navigation transition froze the writer barrier')
  assert.equal(h.core.barrier.activeWriters, 1, 'the admitted writer is still outstanding')
  assert.equal(h.events.includes('open:session-b'), false, 'the transition body has not run yet')
  // A detach-client navigation never addresses the Host Turn: the old binding
  // received no navigation cancel while the writer still drains.
  assert.equal(h.bindingOf('session-a')!.cancelCalls(), 0,
    'a Remote navigation must not cancel the Host Turn it is leaving')

  // The Busy Esc / Stop control entry: it is admitted while frozen, captures
  // the SAME exact OLD owner and cancels only that generation's binding.
  assert.deepEqual(await h.runtime.interrupt(oldScope), { kind: 'committed', value: undefined })
  assert.equal(h.bindingOf('session-a')!.cancelCalls(), 1, 'the OLD exact binding received the control cancel')
  assert.equal(h.bindingOf('session-b'), undefined, 'the NEW binding was not even materialized by the control')
  assert.equal(h.events.includes('open:session-b'), false, 'the control did not shortcut the writer drain')

  releaseWriter()
  await writer
  assert.ok(h.events.includes('writer-end@session-a'),
    'the admitted writer resumed while OLD was still the current owner: it could never address the NEW owner')
  assert.equal(await transition, undefined)
  assert.equal(h.core.currentSessionId(), 'session-b', 'the transition still committed the NEW owner')
  assert.equal(h.bindingOf('session-b')!.cancelCalls(), 0, 'the control cancel never touched the NEW owner')
  assert.equal(h.countRefs('session-a'), 0, 'the transition retirement released OLD exactly once')
})

test('the control interrupt refuses a stale captured scope before any backend cancel', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const oldScope = scopeAuthority.captureLive()
  assert.ok(oldScope !== undefined)

  assert.equal(await h.runtime.switchSession('session-b'), undefined)
  assert.equal(h.core.currentSessionId(), 'session-b')

  assert.deepEqual(await h.runtime.interrupt(oldScope), { kind: 'cancelled' },
    'a superseded capture is a confirmed pre-dispatch cancellation, never a generic failure')
  assert.equal(h.bindingOf('session-b')!.cancelCalls(), 0, 'the stale capture never cancels the current generation')
  await assert.rejects(
    h.runtime.withControl(oldScope, () => { throw new Error('the control task must never run') }),
    (error: unknown) => error instanceof SessionScopeSupersededError,
    'the control admission keeps the same exact-scope refusal as a writer',
  )
})

test('the control interrupt with an aborted runner is cancelled and never reaches the backend', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const scope = scopeAuthority.captureLive()
  assert.ok(scope !== undefined)
  h.controller.abort()
  assert.deepEqual(await h.runtime.interrupt(scope), { kind: 'cancelled' })
  assert.equal(h.bindingOf('session-a')!.cancelCalls(), 0)
})

// ── the navigation admission: apply the backend's navigation ownership ─────
//
// A selected-session switch and `/new` are USER NAVIGATIONS: after the barrier
// freeze and BEFORE the admitted-writer drain, the runtime applies the owning
// backend's `navigationKind`. A `stop-and-quiesce` backend (Direct) stops the
// captured OLD generation EXACTLY once and a refused/unproven stop aborts
// BEFORE any target open/create. A `detach-client` backend (Remote) dispatches
// NO Host cancel: the old Host Turn keeps running, and the replaced Client
// reference is released only after the synchronous commit.

test('a Remote switch detaches the Client view: the busy Host owner is neither cancelled nor waited for', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const oldScope = scopeAuthority.captureLive()
  assert.ok(oldScope !== undefined)
  // The Host owner is BUSY for the whole navigation: a stop-and-quiesce
  // backend would have to stop and idle it before creating the target.
  const oldBinding = h.bindingOf('session-a')!
  oldBinding.setRunning(true)

  // An ordinary writer admitted BEFORE the navigation holds the drain open.
  let releaseWriter!: () => void
  const writerGate = new Promise<void>(resolve => { releaseWriter = resolve })
  const writer = h.runtime.withWriter(oldScope, async () => {
    h.events.push('writer-start')
    await writerGate
    h.events.push('writer-end')
  })
  const transition = h.runtime.switchSession('session-b', oldScope)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.core.barrier.inTransition, true, 'the switch froze the barrier')
  assert.equal(h.core.barrier.activeWriters, 1, 'the admitted writer is still outstanding')
  assert.equal(h.bindingOf('session-a')!.cancelCalls(), 0,
    'a Remote navigation must not send a Host cancel for the owner it leaves')
  assert.deepEqual(h.calls.opens, [], 'the target open has not run before the drain')

  releaseWriter()
  await writer
  assert.equal(await transition, undefined)
  assert.equal(h.core.currentSessionId(), 'session-b', 'the switch committed after the drain')
  assert.equal(h.bindingOf('session-b')!.cancelCalls(), 0, 'the target generation never receives a cancel')
  assert.deepEqual(h.calls.opens, ['session-b'], 'the target is opened exactly once, after the drain')
  assert.equal(h.countRefs('session-a'), 0, 'the replaced owner is released exactly once')
  assert.equal(h.isLive('session-a'), false, 'the replaced Client reference was fully released')
  // The Host-side turn was never stopped by the Client: the fake binding is
  // still running (a Client reference release is not a Host stop contract).
  assert.equal(oldBinding.session.getSnapshot().running, true,
    'the navigation must leave the Host Turn running')
})

test('a stop-and-quiesce backend (Direct shape) still stops the exact captured owner BEFORE its writer drain', async () => {
  const h = harness({ retirement: { navigationKind: 'stop-and-quiesce' } })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const oldScope = scopeAuthority.captureLive()
  assert.ok(oldScope !== undefined)

  // An ordinary writer admitted BEFORE the navigation holds the drain open.
  let releaseWriter!: () => void
  const writerGate = new Promise<void>(resolve => { releaseWriter = resolve })
  const writer = h.runtime.withWriter(oldScope, async () => {
    h.events.push('writer-start')
    await writerGate
    h.events.push('writer-end')
  })
  const transition = h.runtime.switchSession('session-b', oldScope)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.core.barrier.inTransition, true, 'the switch froze the barrier')
  assert.equal(h.core.barrier.activeWriters, 1, 'the admitted writer is still outstanding')
  assert.equal(h.bindingOf('session-a')!.cancelCalls(), 1,
    'the navigation stop reached the exact captured binding while the writer still drains')
  assert.deepEqual(h.calls.opens, [], 'the target open has not run before the drain')

  releaseWriter()
  await writer
  assert.equal(await transition, undefined)
  assert.equal(h.core.currentSessionId(), 'session-b', 'the switch committed after the drain')
  assert.equal(h.bindingOf('session-b')!.cancelCalls(), 0, 'the target generation never receives the old stop')
  assert.deepEqual(h.calls.opens, ['session-b'], 'the target is opened exactly once, after the drain')
  assert.equal(h.countRefs('session-a'), 0, 'the replaced owner is released exactly once')
})

test('a Remote switch into a RUNNING target commits without waiting for either owner to go idle', async () => {
  const h = harness({
    retirement: {
      // Any Host idle wait here is a failure of the detached-navigation
      // contract: neither the owner being left nor the committed child may be
      // awaited (the target is legitimately busy, the old Turn keeps running).
      whenIdleOrAbort: async () => {
        throw new Error('a detach-client navigation must not wait for Host idle')
      },
    },
  })
  h.publishRetained('session-a')
  const oldBinding = h.bindingOf('session-a')!
  oldBinding.setRunning(true)
  // The TARGET is running too: `/resume` must project it immediately. The arm
  // runs after the official open retained B and before the commit.
  h.arms.set('session-b', {
    duringOpen: () => { h.bindingOf('session-b')!.setRunning(true) },
  })
  const outcome = await h.runtime.switchSessionOutcome('session-b')
  assert.equal(outcome.kind, 'committed', 'a running target still commits the Client view')
  assert.equal(h.core.currentSessionId(), 'session-b')
  assert.deepEqual(h.calls.opens, ['session-b'], 'the running target is opened exactly once')
  assert.equal(oldBinding.cancelCalls(), 0, 'the old Host owner was never cancelled')
  assert.equal(h.bindingOf('session-b')!.cancelCalls(), 0, 'the running target was never cancelled')
  assert.ok(h.events.includes('init:session-b'), 'the committed target surface was initialized')
  assert.ok(h.events.includes('catalog:session-b'), 'the committed target catalog was refreshed')
  assert.equal(oldBinding.session.getSnapshot().running, true,
    'the old Host Turn is still running after the Client detached')
  assert.equal(h.bindingOf('session-b')!.session.getSnapshot().running, true,
    'the committed target is still running: the switch never waited for its idle')
})

test('a REFUSED stop on a stop-and-quiesce backend keeps the old session current and never opens the target', async () => {
  const h = harness({ retirement: { navigationKind: 'stop-and-quiesce' } })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const oldScope = scopeAuthority.captureLive()
  assert.ok(oldScope !== undefined)
  // A pinned domain refusal (a proven pre-dispatch rejection): the stop did NOT
  // happen, so navigation must not create/switch behind a possibly running Turn.
  h.bindingOf('session-a')!.setCancelResult({
    ok: false,
    error: { code: 'session/not-found', message: 'no live Agent for the addressed session' },
  })
  const message = await h.runtime.switchSession('session-b', oldScope)
  assert.equal(h.core.currentSessionId(), 'session-a', 'the old session stays current')
  assert.deepEqual(h.calls.opens, [], 'the target is never opened')
  assert.equal(h.countRefs('session-b'), 0, 'no target generation is retained')
  assert.equal(h.bindingOf('session-a')!.cancelCalls(), 1, 'the refused stop was dispatched exactly once')
  assert.match(String(message), /the current turn could not be stopped/)
  assert.doesNotMatch(String(message), /may already have stopped/,
    'a proven refusal must not claim the old Turn may have stopped')
  assert.match(String(message), /the session was not switched/)
})

test('an INDETERMINATE stop on a stop-and-quiesce backend aborts with the may-have-stopped statement', async () => {
  const h = harness({ retirement: { navigationKind: 'stop-and-quiesce' } })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const oldScope = scopeAuthority.captureLive()
  assert.ok(oldScope !== undefined)
  // An unproven carrier failure after dispatch: the cancel may have taken
  // effect, so the navigation aborts (no child) and never retries.
  h.bindingOf('session-a')!.setCancelResult({
    ok: false,
    error: { code: 'gateway/internal', message: 'carrier internal' },
  })
  const message = await h.runtime.switchSession('session-b', oldScope)
  assert.equal(h.core.currentSessionId(), 'session-a', 'the old session stays current')
  assert.deepEqual(h.calls.opens, [], 'the target is never opened')
  assert.equal(h.bindingOf('session-a')!.cancelCalls(), 1, 'an indeterminate stop is never replayed')
  assert.match(String(message), /unconfirmed result/)
  assert.match(String(message), /the current turn may already have stopped/,
    'the failure must state that the old Turn may already be stopped')
  assert.match(String(message), /the session was not switched/)
})

test('a stale captured scope never stops the replacement session', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const oldScope = scopeAuthority.captureLive()
  assert.ok(oldScope !== undefined)
  // Another navigation commits first: the captured A scope is now stale.
  assert.equal(await h.runtime.switchSession('session-b'), undefined)
  assert.equal(h.core.currentSessionId(), 'session-b')
  const cancelCallsBefore = h.bindingOf('session-b')!.cancelCalls()
  const opensBefore = [...h.calls.opens]
  const superseded = await h.runtime.switchSession('session-c', oldScope)
  assert.equal(superseded, undefined, 'a superseded queued switch settles silently')
  assert.equal(h.bindingOf('session-b')!.cancelCalls(), cancelCallsBefore,
    'the stale intent never stops the replacement generation')
  assert.deepEqual(h.calls.opens, opensBefore, 'the stale intent never opens its target')
  assert.equal(h.core.currentSessionId(), 'session-b')
})

test('withNavigation on a detach-client backend records "no stop" and never addresses the busy Host owner', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.bindingOf('session-a')!.setRunning(true)
  const scopeAuthority = installScope(h)
  const intent = {
    scope: scopeAuthority.capture(),
    admission: { oldStopAccepted: false },
  }
  // A held writer keeps the drain open: the body must not run until it settles,
  // and no Host cancel may be dispatched while it waits.
  let releaseWriter!: () => void
  const writerGate = new Promise<void>(resolve => { releaseWriter = resolve })
  const oldScope = scopeAuthority.captureLive()
  assert.ok(oldScope !== undefined)
  const writer = h.runtime.withWriter(oldScope, async () => { await writerGate })
  const task = h.runtime.withNavigation(intent, async () => {
    assert.equal(intent.admission.oldStopAccepted, false,
      'a detach-client navigation dispatches no stop, so it may report none')
    h.events.push('navigation-body')
    return 'created'
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.bindingOf('session-a')!.cancelCalls(), 0, 'a detach-client navigation never cancels the Host owner')
  assert.equal(h.events.includes('navigation-body'), false, 'the body still waits for the writer drain')
  releaseWriter()
  await writer
  assert.equal(await task, 'created')
  assert.ok(h.events.includes('navigation-body'))
})

test('withNavigation on a stop-and-quiesce backend records the accepted stop BEFORE the body', async () => {
  const h = harness({ retirement: { navigationKind: 'stop-and-quiesce' } })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const intent = {
    scope: scopeAuthority.capture(),
    admission: { oldStopAccepted: false },
  }
  // A held writer keeps the drain open: the body must not run until it settles,
  // while the stop has already been dispatched.
  let releaseWriter!: () => void
  const writerGate = new Promise<void>(resolve => { releaseWriter = resolve })
  const oldScope = scopeAuthority.captureLive()
  assert.ok(oldScope !== undefined)
  const writer = h.runtime.withWriter(oldScope, async () => { await writerGate })
  const task = h.runtime.withNavigation(intent, async () => {
    assert.equal(intent.admission.oldStopAccepted, true,
      'the body must observe the accepted stop fact')
    h.events.push('navigation-body')
    return 'created'
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.bindingOf('session-a')!.cancelCalls(), 1, 'the admission stopped the captured owner')
  assert.equal(h.events.includes('navigation-body'), false, 'the body still waits for the writer drain')
  releaseWriter()
  await writer
  assert.equal(await task, 'created')
  assert.ok(h.events.includes('navigation-body'))
})

test('a refused stop on a stop-and-quiesce backend aborts withNavigation BEFORE its body', async () => {
  const h = harness({ retirement: { navigationKind: 'stop-and-quiesce' } })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const intent = {
    scope: scopeAuthority.capture(),
    admission: { oldStopAccepted: false },
  }
  h.bindingOf('session-a')!.setCancelResult({
    ok: false,
    error: { code: 'session/not-found', message: 'no live Agent for the addressed session' },
  })
  let bodyRan = false
  await assert.rejects(
    h.runtime.withNavigation(intent, () => { bodyRan = true; return 'created' }),
    (error: unknown) => error instanceof Error
      && error.name === 'SessionNavigationStopError'
      && /could not be stopped/.test(error.message),
    'the refused stop aborts the navigation with the typed failure',
  )
  assert.equal(bodyRan, false, 'the transition body never runs')
  assert.equal(intent.admission.oldStopAccepted, false, 'no stop may be reported')
  assert.equal(h.core.currentSessionId(), 'session-a')
  assert.equal(h.core.barrier.inTransition, false, 'the aborted admission unfreezes the barrier')
  assert.equal(h.core.barrier.activeWriters, 0)
})

test('a caller-cancelled cancel still aborts a stop-and-quiesce navigation: only a COMMITTED stop may proceed', async () => {
  const h = harness({ retirement: { navigationKind: 'stop-and-quiesce' } })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const scope = scopeAuthority.captureLive()
  assert.ok(scope !== undefined)
  // The official call was dispatched, then its reply was a caller/carrier
  // cancellation (PR-A's `cancelled`). The navigation must NOT read that as
  // permission to switch: only a committed stop may enter quiesce/create.
  h.bindingOf('session-a')!.setCancelResult({
    ok: false,
    error: { code: 'gateway/cancelled', message: 'carrier cancelled the reply' },
  })
  const message = await h.runtime.switchSession('session-b', scope)
  assert.equal(h.core.currentSessionId(), 'session-a', 'the old session stays current')
  assert.deepEqual(h.calls.opens, [], 'the target is never opened')
  assert.equal(h.bindingOf('session-a')!.cancelCalls(), 1, 'the dispatched cancel is never replayed')
  assert.match(String(message), /unconfirmed result/)
  assert.match(String(message), /the current turn may already have stopped/,
    'a DISPATCHED caller cancellation is the dispatched-unproven settlement for navigation')
})

test('an UNADDRESSABLE exact generation still aborts a stop-and-quiesce navigation', async () => {
  const h = harness({ retirement: { navigationKind: 'stop-and-quiesce' } })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const scope = scopeAuthority.captureLive()
  assert.ok(scope !== undefined)
  // A disconnected Connection generation: the official cancel can never be
  // dispatched (PR-A's `cancelled`), but that does NOT prove the Host has no
  // running work for the exact generation. Navigation keeps the PR-A
  // classification (no fake `indeterminate`) and aborts before any open.
  const oldBinding = h.bindingOf('session-a')!
  h.setGeneration(undefined)
  const message = await h.runtime.switchSession('session-b', scope)
  assert.match(String(message), /the current turn could not be stopped/)
  assert.match(String(message), /not been proven stopped/)
  assert.doesNotMatch(String(message), /may already have stopped/)
  assert.equal(h.core.currentSessionId(), 'session-a', 'the old session stays current')
  assert.deepEqual(h.calls.opens, [], 'the target is never opened')
  assert.equal(oldBinding.cancelCalls(), 0, 'no cancel was dispatched on the disconnected generation')
})

test('a RELEASED exact owner reference still aborts a stop-and-quiesce navigation', async () => {
  const h = harness({ retirement: { navigationKind: 'stop-and-quiesce' } })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const scope = scopeAuthority.captureLive()
  assert.ok(scope !== undefined)
  const owner = h.core.owner()
  assert.ok(owner !== undefined)
  const oldBinding = h.bindingOf('session-a')!
  // The exact owner reference was released while the app-level subject still
  // reports it as current (the adapter's pre-dispatch `cancelled` family), and
  // the same Session id is re-materialized as a NEW binding generation.
  await h.services.retirement.retire(owner, 'transition')
  const replacement = h.retain('session-a')
  const replacementBinding = h.bindingOf('session-a')!
  const message = await h.runtime.switchSession('session-b', scope)
  assert.match(String(message), /the current turn could not be stopped/)
  assert.match(String(message), /not been proven stopped/)
  assert.equal(h.core.currentSessionId(), 'session-a', 'the old session stays current')
  assert.deepEqual(h.calls.opens, [], 'the target is never opened')
  assert.equal(oldBinding.cancelCalls(), 0, 'no official cancel was dispatched')
  assert.equal(replacementBinding.cancelCalls(), 0,
    'the replaced same-id generation never receives the old owner cancel')
  replacement.release()
})

test('a failed stop-and-quiesce admission restores the deferred queue recall AFTER the gate clears', async () => {
  const h = harness({ retirement: { navigationKind: 'stop-and-quiesce' } })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const scope = scopeAuthority.captureLive()
  assert.ok(scope !== undefined)
  // Hold the official stop call: this is the window in which an already
  // admitted Alt+Up pull-back can finish, remove its occurrences and DEFER its
  // local restore to the pending transition. The stop then fails, so the
  // transition body and its own settlement never run.
  const binding = h.bindingOf('session-a')!
  let releaseDispatch!: () => void
  const dispatchGate = new Promise<void>(resolve => { releaseDispatch = resolve })
  let entered!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve })
  const originalCancel = binding.session.cancel
  binding.session.cancel = async () => {
    entered()
    await dispatchGate
    return { ok: false, error: { code: 'gateway/internal', message: 'carrier internal' } }
  }
  const transition = h.runtime.switchSession('session-b', scope)
  await enteredPromise
  assert.equal(h.core.barrier.inTransition, true, 'the stop runs inside the frozen transition')
  assert.deepEqual(h.calls.opens, [], 'the body has not run')
  assert.equal(h.recallSettlements.length, 0, 'nothing has been settled while the stop is in flight')
  releaseDispatch()
  const message = await transition
  assert.match(String(message), /unconfirmed result/)
  assert.deepEqual(h.calls.opens, [], 'the aborted navigation never opens its target')
  assert.equal(h.core.currentSessionId(), 'session-a')
  assert.equal(h.recallSettlements.length, 1,
    'the aborted admission settles the one deferred recall exactly once')
  assert.deepEqual(h.recallSettlements[0], { committed: false, inTransition: false, gateBusy: false },
    'the recall is restored only AFTER the barrier unfroze AND the gate cleared')
  // The barrier/gate are reusable, and a later navigation settles its own
  // (empty) recall ledger without replaying the old one.
  binding.session.cancel = originalCancel
  assert.equal(await h.runtime.switchSession('session-b', scope), undefined)
  assert.equal(h.core.currentSessionId(), 'session-b')
  // The successful navigation's own ledger is empty: its commit settles `true`
  // and its body/gate settles are no-ops. The failed admission's restore stays
  // the FIRST and only aborted settlement.
  assert.deepEqual(h.recallSettlements.map(entry => entry.committed), [false, true, false, false])
  assert.deepEqual(h.recallSettlements[0], { committed: false, inTransition: false, gateBusy: false })
})

test('a scoped switch to the CURRENT session is a no-op: no stop, no open (seam contract)', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const scope = scopeAuthority.captureLive()
  assert.ok(scope !== undefined)
  const binding = h.bindingOf('session-a')!
  // No current production scoped caller (the TSP browser filters the same id
  // before it reaches the runtime), but the seam contract must not cancel the
  // current turn if a future caller passes it.
  assert.equal(await h.runtime.switchSession('session-a', scope), 'already on this session')
  assert.equal(h.core.currentSessionId(), 'session-a')
  assert.equal(binding.cancelCalls(), 0, 'a no-op switch must not stop the current owner turn')
  assert.deepEqual(h.calls.opens, [], 'a no-op switch must not reopen the current Session')
  assert.equal(h.recallSettlements.length, 2, 'the no-op gesture still settles its recall fence (in-task and at gate close)')
  assert.deepEqual(h.recallSettlements[0], { committed: false, inTransition: false, gateBusy: true },
    'the no-op settles INSIDE its gate task (no freeze, no body)')
  assert.deepEqual(h.recallSettlements[1], { committed: false, inTransition: false, gateBusy: false },
    'the navigation gate close runs after the task cleared and before any next task')
})

test('a failed stop-and-quiesce admission aborts its deferred recall BEFORE the queued next navigation starts', async () => {
  const h = harness({ retirement: { navigationKind: 'stop-and-quiesce' } })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const scope = scopeAuthority.captureLive()
  assert.ok(scope !== undefined)
  const binding = h.bindingOf('session-a')!
  // The first navigation's official stop is HELD; the second navigation queues
  // behind it in the same FIFO. The first stop then fails.
  let releaseStop!: () => void
  const stopGate = new Promise<void>(resolve => { releaseStop = resolve })
  let stopEntered!: () => void
  const stopEnteredPromise = new Promise<void>(resolve => { stopEntered = resolve })
  let cancelCalls = 0
  const originalCancel = binding.session.cancel
  binding.session.cancel = async () => {
    cancelCalls += 1
    if (cancelCalls === 1) {
      stopEntered()
      await stopGate
      return { ok: false, error: { code: 'gateway/internal', message: 'carrier internal' } }
    }
    return { ok: true, value: { accepted: true } }
  }
  const recallLog: string[] = []
  // The exact deferred ledger an admitted Alt+Up pull-back would park while the
  // transition is pending (`deferQueueRecall` is its production entry).
  h.queueRecalls.deferQueueRecall({
    commit: () => recallLog.push('commit'),
    abort: () => recallLog.push('abort'),
  })
  const first = h.runtime.switchSession('session-b', scope)
  await stopEnteredPromise
  assert.equal(h.core.barrier.inTransition, true, 'the first navigation holds the frozen barrier')
  const second = h.runtime.switchSession('session-c')
  assert.equal(h.core.gate.pending, true, 'the second navigation is QUEUED behind the first')
  releaseStop()
  assert.match(String(await first), /unconfirmed result/)
  assert.equal(await second, undefined)
  assert.deepEqual(recallLog, ['abort'],
    'the deferred recall is aborted once, before the next transition can commit it')
  assert.equal(h.core.currentSessionId(), 'session-c', 'the queued navigation still commits normally')
  assert.equal(h.recallSettlements[0]!.gateBusy, false,
    'the restore ran after the gate cleared and BEFORE the queued next task started')
  assert.equal(h.recallSettlements[0]!.inTransition, false)
  assert.equal(h.recallSettlements.filter(entry => entry.committed).length, 1,
    'the second navigation commits only its own (already empty) ledger')
})

test('a recall deferred at a boundary is settled by the QUEUED stale navigation, never leaked', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const scopeA = scopeAuthority.captureLive()
  assert.ok(scopeA !== undefined)
  const binding = h.bindingOf('session-a')!
  // The first navigation commits B (with one keepInbox stop); the second scoped
  // intent was captured while A was current and is STALE by the time its gate
  // turn comes, so it returns silently without a body.
  const first = h.runtime.switchSession('session-b', scopeA)
  const second = h.runtime.switchSession('session-c', scopeA)
  assert.equal(h.core.gate.pending, true, 'the second intent is queued behind the first')
  const recallLog: string[] = []
  let injected = false
  // Model the production late writer: `isTransitionPending` is
  // `gate.pending || barrier.inTransition`, so a pull-back finishing exactly
  // after the FIRST navigation's gate close (and while the stale second is
  // queued) still defers. The observer fires on that first close.
  h.setRecallSettleObserver(entry => {
    if (injected || entry.committed || entry.inTransition || entry.gateBusy) return
    injected = true
    h.queueRecalls.deferQueueRecall({
      commit: () => recallLog.push('commit'),
      abort: () => recallLog.push('abort'),
    })
  })
  assert.equal(await first, undefined)
  assert.equal(await second, undefined, 'the stale scoped intent is refused silently')
  assert.equal(h.core.currentSessionId(), 'session-b')
  assert.deepEqual(h.calls.opens, ['session-b'], 'the stale intent never opens its target')
  assert.equal(injected, true, 'the boundary deferral was actually injected')
  assert.deepEqual(recallLog, ['abort'],
    'the queued stale navigation still closed the deferred-recall window instead of leaking it')
  assert.equal(binding.cancelCalls(), 0, 'a Remote navigation never stops the Host owner it leaves')
})

test('a binding rollover after an accepted cancel reports "requested, not confirmed", never a stopped Turn', async () => {
  // The Host ACCEPTED the cancel (committed), then the exact Remote binding
  // became unobservable before the quiesce: `whenIdleOrAbort` reports
  // 'unobservable' (NOT idle). A subsequent open failure must use the weak
  // claim.
  const h = harness({
    retirement: {
      navigationKind: 'stop-and-quiesce',
      cancelForNavigation: async () => ({ kind: 'committed' }),
      whenIdleOrAbort: async () => 'unobservable',
      flush: async () => {},
    },
  })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const scope = scopeAuthority.captureLive()
  assert.ok(scope !== undefined)
  const message = await h.runtime.switchSession('session-b', scope)
  assert.match(String(message), /no longer observable/)
  assert.match(String(message), /turn stop requested \(not yet confirmed\)/)
  assert.doesNotMatch(String(message), /old turn stopped \(cannot resume\)/,
    'an unobservable binding is not proof that the old Turn stopped')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the old session stays current')
  assert.deepEqual(h.calls.opens, [], 'the target open is NEVER attempted without a confirmed old quiesce')
})

test('an accepted stop cannot be quiesced against a generation captured after a mid-drain reconnect', async () => {
  const h = harness({ retirement: { navigationKind: 'stop-and-quiesce' } })
  h.publishRetained('session-a')
  const scopeAuthority = installScope(h)
  const scope = scopeAuthority.captureLive()
  assert.ok(scope !== undefined)
  const binding = h.bindingOf('session-a')!
  binding.setRunning(true)
  // A writer admitted before the navigation keeps the drain open while the
  // accepted cancel (G1 receipt) is followed by a reconnect.
  let releaseWriter!: () => void
  const writerGate = new Promise<void>(resolve => { releaseWriter = resolve })
  const writer = h.runtime.withWriter(scope, async () => { await writerGate })
  const transition = h.runtime.switchSession('session-b', scope)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.core.barrier.inTransition, true)
  assert.equal(h.core.barrier.activeWriters, 1)
  assert.equal(binding.cancelCalls(), 1, 'the stop was accepted on G1 before the drain')
  // Reconnect during the drain: G2 is current, the exact binding object still
  // exists, and the old face even reports running=false.
  h.setGeneration({ id: 2 })
  binding.setRunning(false)
  releaseWriter()
  await writer
  const message = await transition
  assert.match(String(message), /no longer observable/)
  assert.match(String(message), /turn stop requested \(not yet confirmed\)/)
  assert.doesNotMatch(String(message), /old turn stopped \(cannot resume\)/)
  assert.equal(h.core.currentSessionId(), 'session-a')
  assert.deepEqual(h.calls.opens, [],
    'the target is never opened against a generation captured after the accepted stop')
})

test('a stale captured switch scope never opens the target or stops the new owner', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const authority = installScope(h)
  const staleScope = authority.captureLive()
  assert.ok(staleScope !== undefined)
  assert.equal(await h.runtime.switchSession('session-c'), undefined, 'the intervening navigation commits C')
  const opensBefore = h.calls.opens.length
  const outcome = await h.runtime.switchSessionOutcome('session-b', staleScope)
  assert.deepEqual(outcome, {
    kind: 'superseded', message: 'the session changed before this switch could start',
  }, 'the old scope is a proven superseded intent')
  assert.equal(h.calls.opens.length, opensBefore,
    'the stale intent must not open the target against the new owner')
  assert.equal(h.core.currentSessionId(), 'session-c', 'the new owner stays current')
})

test('a switch to an archived target is refused before the navigation stops the old owner', async () => {
  const h = harness({ archive: id => (id === 'session-b' ? 'archived' : 'current') })
  h.publishRetained('session-a')
  const opensBefore = h.calls.opens.length
  const outcome = await h.runtime.switchSessionOutcome('session-b')
  assert.equal(outcome.kind, 'failed')
  assert.match(outcome.kind === 'failed' ? outcome.message : '', /archived/u)
  assert.equal(h.calls.opens.length, opensBefore, 'the archived target is never opened')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the current Session stays untouched')
})

test('a stop-and-quiesce switch refuses an unprovable archive state before any open', async () => {
  // Direct owns the old owner's Host lifecycle, so it cannot dispatch an async
  // archive proof before the stop: unknown fails closed here. A detach-client
  // backend instead lets its ONE lifecycle open wait on the SAME root
  // readmission and refuse an unknown view; it opens no second follow.
  const h = harness({
    archive: id => (id === 'session-b' ? 'unknown' : 'current'),
    retirement: { navigationKind: 'stop-and-quiesce' },
  })
  h.publishRetained('session-a')
  const opensBefore = h.calls.opens.length
  const outcome = await h.runtime.switchSessionOutcome('session-b')
  assert.equal(outcome.kind, 'failed')
  assert.match(outcome.kind === 'failed' ? outcome.message : '', /archive state is unknown/u)
  assert.equal(h.calls.opens.length, opensBefore, 'the unprovable target is never opened')
  assert.equal(h.core.currentSessionId(), 'session-a')
})

test('an archived current owner publishes live→none and releases one exact reference', async () => {
  let gateBusyAtRelease: boolean | undefined
  const h = harness({
    archive: () => 'archived',
    onRetire: (busy) => { gateBusyAtRelease = busy },
  })
  h.publishRetained('session-a')
  const binding = h.bindingOf('session-a')!
  const cancelBefore = binding.cancelCalls()
  h.events.length = 0
  const generation = h.core.generation()
  const outcome = await h.runtime.detachArchivedCurrent('session-a')
  assert.deepEqual(outcome, { kind: 'detached', sessionId: 'session-a' })
  assert.equal(h.core.currentSessionId(), undefined, 'the owner publication is sessionless')
  assert.ok(h.core.generation() > generation, 'the generation reset ran in the same commit')
  assert.equal(h.countRefs('session-a'), 0, 'the exact Client reference is released once')
  assert.ok(h.events.includes('release:session-a@current=(none)'),
    'the reference release happens AFTER live→none is published')
  assert.equal(gateBusyAtRelease, true,
    'the exact reference release is joined inside the SAME gate workflow')
  assert.ok(h.events.includes('inputHistoryScope:undefined'), 'the editor recall scope is unbound')
  assert.ok(h.events.includes('completion:undefined'), 'the completion owner is cleared')
  assert.ok(h.events.includes('withdrawReplacedPresentation'), 'the actionable presentation is withdrawn')
  assert.equal(binding.cancelCalls(), cancelBefore, 'a Client detach dispatches no Host stop')
  assert.equal(h.isLive('session-a'), false)
})

test('a post-publication renderer seam never strands the archived reference or the committed recall', async () => {
  let gateBusyAtRelease: boolean | undefined
  const h = harness({
    archive: () => 'archived',
    onRetire: (busy) => { gateBusyAtRelease = busy },
  })
  h.publishRetained('session-a')
  const recallLog: string[] = []
  h.queueRecalls.deferQueueRecall({
    commit: () => recallLog.push('commit'),
    abort: () => recallLog.push('abort'),
  })
  const drop = h.failNextDropWithSideEffect()
  await assert.rejects(h.runtime.detachArchivedCurrent('session-a'), /drop seam exploded/u)
  assert.equal(drop.droppedBeforeThrow(), true, 'the renderer seam really threw after the publication')
  assert.equal(h.core.currentSessionId(), undefined, 'the committed none publication is not rolled back')
  assert.equal(h.countRefs('session-a'), 0, 'the exact reference is released once despite the seam failure')
  assert.ok(h.events.includes('release:session-a@current=(none)'))
  assert.deepEqual(recallLog, ['commit'], 'the publication commits the deferred recall even when the seam throws')
  assert.equal(gateBusyAtRelease, true, 'the release still joins inside the SAME gate workflow')
  assert.ok(h.diagnostics.some(entry => entry.message === 'archive detach commit seam failed after publication'),
    'the contained post-publication failure is reported without rolling none back')
})

test('the archived-current clear drains an admitted writer before publishing none', async () => {
  let archived = false
  const h = harness({ archive: () => (archived ? 'archived' : 'current') })
  h.publishRetained('session-a')
  const authority = installScope(h)
  const scope = authority.captureLive()
  assert.ok(scope !== undefined, 'the fixture publishes a live scope')
  let releaseWriter!: () => void
  const writer = h.runtime.withWriter(scope, () => new Promise<void>((resolve) => { releaseWriter = resolve }))
  assert.equal(h.core.barrier.activeWriters, 1, 'the admitted writer owns the barrier')
  archived = true
  const detaching = h.runtime.detachArchivedCurrent('session-a')
  for (let step = 0; step < 50 && !h.core.barrier.inTransition; step += 1) await Promise.resolve()
  assert.equal(h.core.barrier.inTransition, true, 'the clear reached the barrier and is draining the writer')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the writer keeps the none publication blocked')
  assert.equal(h.countRefs('session-a'), 1, 'no reference is released before the admitted writer settles')
  releaseWriter()
  await writer
  assert.deepEqual(await detaching, { kind: 'detached', sessionId: 'session-a' })
  assert.equal(h.countRefs('session-a'), 0, 'the exact reference is released once after the writer settles')
})

test('archive detach is skipped when the exact current archive fact is not archived', async () => {
  const current = harness({ archive: () => 'current' })
  current.publishRetained('session-a')
  assert.deepEqual(await current.runtime.detachArchivedCurrent('session-a'), {
    kind: 'skipped', reason: 'not-archived',
  })
  assert.equal(current.core.currentSessionId(), 'session-a', 'a non-archived owner is never detached')
  assert.equal(current.countRefs('session-a'), 1)
})

test('only a detach-client backend may publish archive live→none', async () => {
  const h = harness({
    archive: () => 'archived',
    retirement: { navigationKind: 'stop-and-quiesce' },
  })
  h.publishRetained('session-a')
  assert.deepEqual(await h.runtime.detachArchivedCurrent('session-a'), {
    kind: 'skipped', reason: 'unsupported',
  })
  assert.equal(h.core.currentSessionId(), 'session-a', 'a Direct-shaped owner is never auto-detached')
  assert.equal(h.countRefs('session-a'), 1)
})

test('the tracked switch outcome distinguishes committed, already-current, failed, and superseded', async () => {
  const h = harness()
  h.publishRetained('session-a')
  assert.deepEqual(await h.runtime.switchSessionOutcome('session-a'), {
    kind: 'already-current', message: 'already on this session',
  }, 'a same-id switch is an explicit no-op, not success')
  h.arms.set('session-b', { fail: true })
  const failed = await h.runtime.switchSessionOutcome('session-b')
  assert.equal(failed.kind, 'failed', 'an unavailable target is a real failure')
  h.arms.set('session-c', { supersede: true })
  const superseded = await h.runtime.switchSessionOutcome('session-c')
  assert.equal(superseded.kind, 'superseded', 'a proven local supersession is not reported as success')
  const committed = await h.runtime.switchSessionOutcome('session-d')
  assert.deepEqual(committed, { kind: 'committed', sessionId: 'session-d' })
  assert.equal(h.core.currentSessionId(), 'session-d')
})

test('a same-id new generation leaves the old captured switch scope superseded', async () => {
  const h = harness()
  const first = h.publishRetained('session-a')
  const authority = installScope(h)
  const staleScope = authority.captureLive()
  assert.ok(staleScope !== undefined)
  await h.services.retirement.retire(first.owner, 'transition')
  h.publishRetained('session-a')
  const opensBefore = h.calls.opens.length
  const outcome = await h.runtime.switchSessionOutcome('session-b', staleScope)
  assert.equal(outcome.kind, 'superseded',
    'the old generation must not be treated as the new same-id owner')
  assert.equal(h.calls.opens.length, opensBefore, 'no target may open against the replacement generation')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the same-id replacement stays current')
})

test('a Host-opened target whose local surface was superseded is INDETERMINATE, never a silent failure', async () => {
  const h = harness()
  h.publishRetained('session-a')
  h.arms.set('session-b', { openedSupersede: true })
  const outcome = await h.runtime.switchSessionOutcome('session-b')
  assert.equal(outcome.kind, 'indeterminate',
    'the target was opened but the local surface was superseded — the operation may have happened')
  assert.match(outcome.message, /opened but the local surface was superseded/)
  assert.equal(h.core.currentSessionId(), 'session-a', 'the old owner remains current locally')
})

// ── the N2 sibling paths: fork/rewind adoption and the Client exit ─────────
//
// The detached-navigation contract ("leaving a Session never stops, and never
// waits for, the Host Turn") applies to EVERY path that replaces the Client's
// exact owner reference, not only to `/new` and a selected-session switch.
// `/fork` and `/rewind` adopt a published child, and the exit family releases
// the current owner under the official shutdown shape. Both must stay free of
// an implicit Host cancel, and the forked child's live surface must not be
// gated on the child Host Agent's idle — the Host business interface owns the
// fork cut and the child's activity.

test('a Remote fork of a RUNNING source never cancels the Host Turn it leaves', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const source = h.bindingOf('session-a')!
  source.setRunning(true)

  const outcome = await h.runtime.forkSession('session-a')
  assert.equal(outcome.kind, 'success')
  assert.equal(h.calls.forks, 1, 'exactly one Host fork dispatch')
  assert.equal(h.calls.opens.length, 1, 'exactly one adoption open')
  assert.equal(h.calls.opens[0], 'child-1', 'the opened child is the committed session')
  assert.equal(h.core.currentSessionId(), 'child-1', 'the adopted child is current')
  assert.equal(source.cancelCalls(), 0, 'the fork source is never cancelled by the Client')
  assert.equal(source.session.getSnapshot().running, true,
    'the Host Turn of the source keeps running after this Client forked')
  assert.equal(h.countRefs('session-a'), 0, 'the source owner is released exactly once after the commit')
  assert.ok(h.events.includes('release:session-a@current=child-1'),
    'the source reference is released only after the child was committed')
  assert.ok(h.events.includes('init:child-1'), 'the adopted child surface init ran')
})

test('a Remote fork adopts a RUNNING child without waiting for its Host idle', async () => {
  const h = harness()
  h.publishRetained('session-a')
  // The child the Host published is already RUNNING when this Client adopts it
  // (the Host business interface decides the child's activity). A detached
  // adoption must initialize the live surface immediately instead of blocking
  // on `SessionSnapshot.running === false`, which nothing guarantees.
  h.arms.set('child-1', {
    duringOpen: () => { h.bindingOf('child-1')!.setRunning(true) },
  })
  const outcome = await Promise.race([
    h.runtime.forkSession('session-a'),
    // Bounded observation window: the adoption settles without any Host-idle
    // dependency, so this deadline can only expire if that dependency is back.
    new Promise<'timeout'>(resolve => { setTimeout(() => resolve('timeout'), 5_000) }),
  ])
  assert.notEqual(outcome, 'timeout',
    'the adoption blocked on the running child\'s Host idle')
  assert.ok(outcome !== 'timeout' && outcome.kind === 'success', `the fork must settle: ${JSON.stringify(outcome)}`)
  assert.equal(h.core.currentSessionId(), 'child-1', 'the running child is current')
  assert.ok(h.events.includes('init:child-1'),
    'the running child\'s live surface still initialized')
  assert.equal(h.bindingOf('child-1')!.cancelCalls(), 0,
    'adopting a running child never cancels its Host Turn')
  assert.equal(h.bindingOf('child-1')!.session.getSnapshot().running, true,
    'the child keeps running after the adoption')
  assert.ok(h.events.indexOf('catalog:child-1') > h.events.indexOf('init:child-1'),
    'the catalog refresh still follows the child surface init')
})

test('a detached fork keeps the child surface off the Host idle but still skips it on a lifecycle abort', async () => {
  // The lifecycle abort can land during the adoption's OWN post-commit awaits
  // (the source release). The surface is disposed then, so the committed child
  // must not be repainted: the abort skip is the SAME behavior the ordinary
  // transition's committed-child phase has, on BOTH backends.
  let abortOnRetire: (() => void) | undefined
  let servicesRef: ReturnType<typeof createRemoteSessionOwnerServices> | undefined
  const h = harness({
    retirement: {
      retire: async (owner, mode) => {
        abortOnRetire?.()
        return servicesRef!.retirement.retire(owner, mode)
      },
    },
  })
  servicesRef = h.services
  h.publishRetained('session-a')
  abortOnRetire = () => { h.controller.abort() }

  const outcome = await h.runtime.forkSession('session-a')
  assert.equal(outcome.kind, 'success')
  assert.equal(h.core.currentSessionId(), 'child-1', 'the abort does not roll back the committed child')
  assert.equal(h.events.includes('init:child-1'), false,
    'the committed child surface must not be initialized after the lifecycle aborted')
  assert.ok(h.events.includes('release:session-a@current=child-1'),
    'the source release still ran exactly once')
})

test('a rewind adoption takes the explicit cut and never waits for the running child\'s Host idle', async () => {
  // `/rewind` is the SAME adoption transaction with an explicit completed-turn
  // cut, the picker's captured identity and a draft-restore callback. The
  // changed child phase must behave identically for that entry, and the
  // rewind's AWAITED source retirement must still complete before the fork
  // settles.
  const h = harness()
  h.publishRetained('session-a')
  const pickerIdentity = h.core.captureNavigationIdentity()
  // Captured BEFORE the fork: the committed adoption RELEASES the source's
  // Client reference, after which the live binding map no longer holds it.
  const sourceBinding = h.bindingOf('session-a')!
  h.arms.set('child-1', {
    duringOpen: () => { h.bindingOf('child-1')!.setRunning(true) },
  })
  const restored: string[] = []
  const outcome = await Promise.race([
    h.runtime.forkSession('session-a', 7, () => { restored.push('adopted') }, pickerIdentity),
    // Bounded observation window: the adoption settles without any Host-idle
    // dependency, so this deadline can only expire if that dependency is back.
    new Promise<'timeout'>(resolve => { setTimeout(() => resolve('timeout'), 5_000) }),
  ])
  assert.notEqual(outcome, 'timeout', 'the rewind adoption blocked on the running child\'s Host idle')
  assert.ok(outcome !== 'timeout' && outcome.kind === 'success', `the rewind must settle: ${JSON.stringify(outcome)}`)
  assert.equal(h.calls.forks, 1, 'exactly one Host fork dispatch')
  assert.deepEqual(h.calls.opens, ['child-1'], 'the adoption open ran exactly once for the rewound child')
  assert.deepEqual(restored, ['adopted'], 'the rewind draft restore ran exactly once')
  assert.ok(h.events.indexOf('init:child-1') > h.events.indexOf('release:session-a@current=child-1'),
    'the rewound child surface initialized after the awaited source release')
  assert.equal(sourceBinding.cancelCalls(), 0, 'the rewind never cancels the source Host Turn')
  assert.equal(h.core.currentSessionId(), 'child-1', 'the rewound child is current')
  assert.equal(h.bindingOf('child-1')!.session.getSnapshot().running, true,
    'the running child keeps running after the adoption')
})

test('a Host-refused fork is reported truthfully and never adopts, parks or retries', async () => {
  const h = harness()
  h.publishRetained('session-a')
  // The official business refusal shape: no legal fork boundary (no completed
  // prefix). The Client must report it as the Host's own refusal — never as an
  // adopted child and never by parking a handle that does not exist.
  h.setForkOutcome({
    kind: 'rejected',
    error: { code: 'session/fork-unavailable', message: 'session "session-a" has no completed turn to fork from' },
  })
  const outcome = await h.runtime.forkSession('session-a')
  assert.ok(outcome.kind === 'error', `the refusal must be a failure: ${JSON.stringify(outcome)}`)
  assert.equal(outcome.reason, 'host-refused')
  assert.match(outcome.text, /no completed turn to fork from/)
  assert.match(outcome.text, /session\/fork-unavailable/)
  assert.deepEqual(h.calls.opens, [], 'a refused fork dispatches no adoption open')
  assert.equal(h.calls.forks, 1, 'the refusal is never retried')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the source Session stays current')
  assert.equal(h.countRefs('session-a'), 1, 'the source reference stays held')
  assert.equal(h.events.filter(entry => entry.startsWith('init:')).length, 0, 'no child surface work ran')
})

test('a Remote client exit releases its reference without cancelling the Host Turn', async () => {
  const h = harness()
  h.publishRetained('session-a')
  const owner = h.bindingOf('session-a')!
  owner.setRunning(true)
  // The synchronous shutdown preparation is a Client no-op on Remote: the
  // official shutdown pre-cancel exists for the backend that OWNS the Agent.
  h.runtime.preCancelOwnedSession()
  assert.equal(owner.cancelCalls(), 0, 'the exit preparation never cancels the Host owner')
  const report = await h.runtime.retireOwnedSession()
  assert.deepEqual(report.failures, [], 'the Client reference release reported no failure')
  assert.equal(h.countRefs('session-a'), 0, 'the Client reference was released exactly once')
  assert.equal(owner.cancelCalls(), 0, 'the exit never cancels the Host Turn')
  assert.equal(owner.session.getSnapshot().running, true,
    'the Host Turn keeps running after this Client exited')
})

function firstActivationHarness(options: {
  readonly onCreate?: (request: Parameters<SessionLifecycle['create']>[0]) => Promise<CreateResult>
  readonly onInit?: (owner: SessionOwnerRef, readiness?: { notReady(reason: string): void }) => Promise<void>
  readonly onCatalog?: (owner: SessionOwnerRef, readiness?: { notReady(reason: string): void }) => Promise<void>
} = {}) {
  let creates = 0
  const live = new Map<string, { binding: FakeBinding; refs: number }>()
  const retain = (sessionId: string): ClientSessionOwner => {
    const existing = live.get(sessionId)
    const entry = existing ?? (() => {
      const created = { binding: makeBinding(sessionId), refs: 0 }
      live.set(sessionId, created)
      return created
    })()
    entry.refs += 1
    let released = false
    return {
      bindingIdentity: entry.binding,
      release: () => {
        if (released) return
        released = true
        entry.refs -= 1
      },
    }
  }
  const generation: RemoteConnectionGenerationSource = {
    getSnapshot: () => ({ id: 1 }),
    subscribe: () => () => {},
  }
  const services = createRemoteSessionOwnerServices({
    binding: (sessionId: string) => live.get(sessionId)?.binding,
  }, generation)
  const core = createSessionOwnershipCore({
    isSurfaceDisposed: () => false,
    resetForGeneration: () => {},
  })
  const scopes = createSessionScopeAuthority({
    current: () => {
      const subject = core.captureSubject()
      const sessionId = core.currentSessionId()
      const generation = core.generation()
      return subject === undefined || sessionId === undefined
        ? { subject: undefined, sessionId: undefined, generation }
        : { subject, sessionId, generation }
    },
    isSubjectCurrent: (subject) => core.isSubjectCurrent(subject),
  })
  const workspaceNextIntent = createWorkspaceNextIntentOwner('/workspace-a', 'manual')
  workspaceNextIntent.setResolvedWorkspace('ws-a', '/workspace-a')
  let connectionGen: number | undefined = 1
  const lifecycle: SessionLifecycle = {
    captureWorkspaceNewConversation: () => {
      if (connectionGen === undefined) return undefined
      const captured = connectionGen
      return { generation: captured, isCurrent: () => connectionGen === captured }
    },
    resolveWorkspace: async (intent) => {
      const id = intent.kind === 'workspace-id' ? intent.workspaceId : 'ws-a'
      return { workspaceId: id, path: id === 'ws-b' ? '/workspace-b' : '/workspace-a' }
    },
    create: async (request) => {
      creates += 1
      if (options.onCreate !== undefined) return options.onCreate(request)
      const sessionId = `actual-${request.workspaceId}-${creates}`
      return {
        ownership: 'current',
        outcome: { kind: 'created', handle: { session: { id: sessionId }, client: retain(sessionId) } },
      }
    },
    open: async () => ({ ownership: 'current', outcome: { kind: 'unavailable', message: 'unused' } }),
    fork: async () => ({ ownership: 'current', outcome: { kind: 'rejected', error: { code: 'unused', message: 'unused' } } }),
  }
  const lifecycleController = new AbortController()
  let runtime!: ReturnType<typeof bindSessionRuntime>
  const surface: SessionRuntimeSurface = {
    warnRetirement: () => {},
    warnRetirementSkipped: () => {},
    isSurfaceDisposed: () => false,
    beginOpening: (sessionId) => ({ sessionId }),
    clearOpening: () => {},
    settlePendingQueueRecalls: () => {},
    settleLocalSubmitAck: () => {},
    resetSubmitLatency: () => {},
    setCompletionOwner: () => {},
    initLiveSession: async (owner, readiness) => {
      if (options.onInit !== undefined) return options.onInit(owner, readiness)
      runtime.markLiveHydrateReady(owner, core.generation(), connectionGen)
    },
    refreshLiveCatalog: async (owner, readiness) => {
      if (options.onCatalog !== undefined) return options.onCatalog(owner, readiness)
      runtime.markLiveCatalogReady(owner, core.generation(), connectionGen)
    },
    reportSwitch: () => {},
    clearUnpinnedDrafts: () => {},
    dropOutgoingActiveDraft: () => {},
    withdrawReplacedPresentation: () => {},
    bindInputRecallScope: () => {},
    beginInputHistoryScope: () => {},
    retireStaleModelPicker: () => {},
    retireStaleHistorySeat: () => {},
    reportSwitchFailure: () => {},
    warnCommittedDurability: () => {},
    launchComposition: async () => ({ composition: {} }),
    setResumeFailure: () => {},
    clearResumeFailure: () => {},
    reportFirstSessionCreateFailure: () => {},
    notifyResumeFailure: () => {},
    awaitPendingDefaultWrite: async () => {},
    newSessionId: () => 'unused-fresh-id',
    currentOpening: () => undefined,
    resetOpening: () => {},
  }
  runtime = bindSessionRuntime(core, {
    owners: services.owners,
    retirement: services.retirement,
    lifecycle,
    workspaceNextIntent,
    autoWorkspaceRevalidate: async () => true,
    lifecycleSignal: lifecycleController.signal,
    surface,
    isScopeCurrent: (scope) => scopes.isCurrent(scope),
    archiveEligibility: () => 'current',
    captureScope: () => scopes.capture(),
    captureLiveScope: () => scopes.captureLive(),
    isConnectionGenerationCurrent: (gen) => gen !== undefined && Object.is(connectionGen, gen),
    diag: fakeDiag,
  })
  return {
    core,
    scopes,
    runtime,
    workspaceNextIntent,
    retain,
    creates: () => creates,
    countRefs: (id: string) => live.get(id)?.refs ?? 0,
    connectionGen: () => connectionGen,
    setConnectionGen: (next: number | undefined) => { connectionGen = next },
    bumpConnection: () => { connectionGen = (connectionGen ?? 0) + 1 },
  }
}

test('Remote first-owner activation shares one flight across launch and joined input and returns the commit-time scope', async () => {
  let releaseCreate!: () => void
  const createHeld = new Promise<void>(resolve => { releaseCreate = resolve })
  const h = firstActivationHarness({
    onCreate: async (request) => {
      await createHeld
      const sessionId = `host-${request.workspaceId}`
      return {
        ownership: 'current',
        outcome: { kind: 'created', handle: { session: { id: sessionId }, client: h.retain(sessionId) } },
      }
    },
  })
  const launchAttempt = h.runtime.activateFirstSession('launch')
  assert.equal(h.runtime.isFirstActivationPending(), true)
  const joinedAttempt = h.runtime.capturePendingFirstActivation({ joinedByInput: true })
  assert.ok(joinedAttempt !== undefined)
  assert.strictEqual(joinedAttempt.promise, launchAttempt.promise, 'input joins the exact same in-flight activation')

  releaseCreate()
  const [launchSettled, joinedSettled] = await Promise.all([launchAttempt.promise, joinedAttempt.promise])
  assert.equal(launchSettled.kind, 'ready')
  assert.equal(joinedSettled.kind, 'ready')
  assert.equal(h.creates(), 1, 'launch and joined input dispatch exactly one create')
  assert.equal(joinedSettled.scope.sessionId, 'host-ws-a')
  assert.equal(h.scopes.isCurrent(joinedSettled.scope), true)
  assert.equal(h.countRefs('host-ws-a'), 1)
  assert.equal(h.runtime.isFirstActivationPending(), false)
})

test('Remote first-owner activation with degraded readiness retains the owner and refuses subsequent input until hydrate and catalog recover', async () => {
  const h = firstActivationHarness({
    onCatalog: async (_owner, readiness) => {
      readiness?.notReady('catalog refresh unavailable')
    },
  })
  const first = await h.runtime.activateFirstSession('launch').promise
  assert.equal(first.kind, 'committed-not-ready')
  assert.equal(first.scope.sessionId, 'actual-ws-a-1')
  assert.equal(h.core.currentSessionId(), 'actual-ws-a-1', 'the committed actual owner stays live')
  assert.equal(h.creates(), 1)

  const blocked = await h.runtime.activateFirstSession('input').promise
  assert.equal(blocked.kind, 'committed-not-ready', 'subsequent input is refused while readiness is degraded')
  assert.equal(h.creates(), 1, 'no second create is dispatched while degraded')

  const owner = h.core.owner()!
  h.runtime.markLiveCatalogReady(owner, h.core.generation(), h.connectionGen())
  const recovered = await h.runtime.activateFirstSession('input').promise
  assert.equal(recovered.kind, 'ready', 'once live catalog applies for this exact owner/generation, input is admitted')
  assert.equal(recovered.scope.sessionId, 'actual-ws-a-1')
  assert.equal(h.creates(), 1)
})

test('Remote first-owner activation superseded by explicit Use revision A->B->A rejects stale A and commits only latest revision', async () => {
  let firstEntered!: () => void
  const createEntered = new Promise<void>(resolve => { firstEntered = resolve })
  let releaseFirst!: () => void
  const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve })
  let calls = 0
  const h = firstActivationHarness({
    onCreate: async (request) => {
      calls += 1
      if (calls === 1) {
        firstEntered()
        await firstHeld
      }
      const sessionId = `host-${request.workspaceId}-${calls}`
      return {
        ownership: 'current',
        outcome: { kind: 'created', handle: { session: { id: sessionId }, client: h.retain(sessionId) } },
      }
    },
  })
  const attemptA = h.runtime.activateFirstSession('launch')
  await createEntered
  h.workspaceNextIntent.setResolvedWorkspace('ws-b', '/workspace-b')
  const attemptB = h.runtime.activateFirstSession('use')
  h.workspaceNextIntent.setResolvedWorkspace('ws-a', '/workspace-a')
  const attemptA2 = h.runtime.activateFirstSession('use')

  releaseFirst()
  const [resA, resB, resA2] = await Promise.all([attemptA.promise, attemptB.promise, attemptA2.promise])
  assert.equal(resA.kind, 'superseded')
  assert.equal(resB.kind, 'superseded')
  assert.equal(resA2.kind, 'ready')
  assert.equal(resA2.scope.sessionId, 'host-ws-a-2')
  assert.equal(h.core.currentSessionId(), 'host-ws-a-2')
  assert.equal(h.countRefs('host-ws-a-2'), 1)
  assert.equal(h.countRefs('host-ws-a-1'), 0, 'the superseded unpublished acquisition is released')
})

test('Remote first-owner activation with indeterminate create locks automatic retries until explicit Use clears it', async () => {
  let failIndeterminate = true
  const h = firstActivationHarness({
    onCreate: async (request) => {
      if (failIndeterminate) {
        return {
          ownership: 'current',
          outcome: { kind: 'indeterminate', error: { code: 'transport/lost', message: 'reply lost after dispatch' } },
        }
      }
      const sessionId = `confirmed-${request.workspaceId}`
      return {
        ownership: 'current',
        outcome: { kind: 'created', handle: { session: { id: sessionId }, client: h.retain(sessionId) } },
      }
    },
  })
  const unknown = await h.runtime.activateFirstSession('launch').promise
  assert.equal(unknown.kind, 'unknown')
  assert.equal(h.creates(), 1)

  const blockedInput = await h.runtime.activateFirstSession('input').promise
  assert.equal(blockedInput.kind, 'unknown', 'ordinary input must not auto-retry an indeterminate create')
  assert.equal(h.creates(), 1)

  failIndeterminate = false
  const explicitUse = await h.runtime.activateFirstSession('use').promise
  assert.equal(explicitUse.kind, 'ready', 'explicit Use clears the unknown lock and re-confirms through Host')
  assert.equal(explicitUse.scope.sessionId, 'confirmed-ws-a')
  assert.equal(h.creates(), 2)
})

test('RBS-2 F1: known publication (published-with-error or created-then-superseded) preserves actual id across failed Use and cancelled navigation', async () => {
  let mode: 'superseded-created' | 'refused-use' | 'succeed' = 'superseded-created'
  const h = firstActivationHarness({
    onCreate: async (request) => {
      if (mode === 'superseded-created') {
        const sessionId = 'published-superseded-id-1'
        const client = h.retain(sessionId)
        client.release()
        return {
          ownership: 'superseded',
          outcome: { kind: 'created', handle: { session: { id: sessionId }, client } },
        }
      }
      if (mode === 'refused-use') {
        return {
          ownership: 'current',
          outcome: { kind: 'rejected', error: { code: 'workspace/refused', message: 'explicit use refused pre-dispatch' } },
        }
      }
      const sessionId = `explicit-${request.workspaceId}`
      return {
        ownership: 'current',
        outcome: { kind: 'created', handle: { session: { id: sessionId }, client: h.retain(sessionId) } },
      }
    },
  })
  const first = await h.runtime.activateFirstSession('launch').promise
  assert.equal(first.kind, 'superseded', 'local authority is revoked when superseded')
  assert.equal(h.creates(), 1)
  assert.equal(h.countRefs('published-superseded-id-1'), 0, 'unpublished superseded ref is released')

  // Cancelled navigation must NOT unlock implicit retries, and known id is preserved (not unknown).
  h.runtime.supersedeFirstActivation('navigation')
  const blocked = await h.runtime.activateFirstSession('input').promise
  assert.equal(blocked.kind, 'published-error', 'known published id is preserved instead of degrading to unknown')
  assert.equal(blocked.sessionId, 'published-superseded-id-1')
  assert.equal(h.creates(), 1)

  // A failed explicit Use must NOT clear the unresolved prior Host settlement lock.
  mode = 'refused-use'
  const failedUse = await h.runtime.activateFirstSession('use').promise
  assert.equal(failedUse.kind, 'refused')
  assert.equal(h.creates(), 2)
  const stillBlocked = await h.runtime.activateFirstSession('input').promise
  assert.equal(stillBlocked.kind, 'published-error', 'failed explicit Use does not unlock implicit retry')
  assert.equal(stillBlocked.sessionId, 'published-superseded-id-1')
  assert.equal(h.creates(), 2)

  mode = 'succeed'
  const explicitUse = await h.runtime.activateFirstSession('use').promise
  assert.equal(explicitUse.kind, 'ready')
  assert.equal(h.creates(), 3)
})

test('RBS-2 F2: terminal settlement refuses cross-transport-generation hydrate and catalog proofs even when transition is not degraded', async () => {
  const h = firstActivationHarness({
    onInit: async (owner) => {
      // Hydrate succeeds on connectionGen 1, then transport rolls over to 2 before catalog applies.
      h.runtime.markLiveHydrateReady(owner, h.core.generation(), h.connectionGen())
      h.bumpConnection()
    },
    onCatalog: async (owner) => {
      // Catalog succeeds on connectionGen 2 (resetting hydrateReady from gen 1).
      // Neither hook reports readiness.notReady, so transition outcome is !degraded.
      h.runtime.markLiveCatalogReady(owner, h.core.generation(), h.connectionGen())
    },
  })
  const first = await h.runtime.activateFirstSession('launch').promise
  assert.equal(first.kind, 'committed-not-ready',
    'terminal settlement never ORs stale transition readiness with mismatched-generation proofs')
  assert.equal(h.runtime.isFirstOwnerDegraded(), true)
  assert.equal(h.creates(), 1)

  const blocked = await h.runtime.activateFirstSession('input').promise
  assert.equal(blocked.kind, 'committed-not-ready')
  assert.equal(h.creates(), 1)

  // Re-hydrating on the SAME current connectionGen (2) recovers without a second create.
  const owner = h.core.owner()!
  h.runtime.markLiveHydrateReady(owner, h.core.generation(), h.connectionGen())
  assert.equal(h.runtime.isFirstOwnerDegraded(), false)
  const recovered = await h.runtime.activateFirstSession('input').promise
  assert.equal(recovered.kind, 'ready')
  assert.equal(h.creates(), 1)
})

test('RBS-2 F3: post-commit navigation supersession revokes joined input and preserves degraded readiness if competing nav fails', async () => {
  let releaseCatalog!: () => void
  const catalogHeld = new Promise<void>(resolve => { releaseCatalog = resolve })
  let catalogEntered!: () => void
  const entered = new Promise<void>(resolve => { catalogEntered = resolve })
  const h = firstActivationHarness({
    onCatalog: async (_owner, readiness) => {
      catalogEntered()
      await catalogHeld
      readiness?.notReady('catalog failed while superseded')
    },
  })
  const attempt = h.runtime.activateFirstSession('launch')
  await entered
  assert.equal(h.core.currentSessionId(), 'actual-ws-a-1', 'owner is already published in commit C')
  h.runtime.supersedeFirstActivation('navigation')
  releaseCatalog()

  const settled = await attempt.promise
  assert.equal(settled.kind, 'superseded', 'post-C navigation revokes old joined input authority')
  assert.equal(h.core.currentSessionId(), 'actual-ws-a-1', 'published owner is never rolled back')
  assert.equal(h.runtime.isFirstOwnerDegraded(), true,
    'failed readiness is still recorded for the retained owner so a failed competing nav cannot leave it falsely ready')
  const nextInput = await h.runtime.activateFirstSession('input').promise
  assert.equal(nextInput.kind, 'committed-not-ready')
})

test('RBS-2 F3/F4: disconnected admission never late-captures a reconnect, and resolved host-path survives create refusal for standing recovery', async () => {
  let failCreate = true
  const h = firstActivationHarness({
    onCreate: async (request) => {
      if (failCreate) {
        return {
          ownership: 'current',
          outcome: { kind: 'rejected', error: { code: 'session/refused', message: 'create refused after resolve' } },
        }
      }
      const sessionId = `host-${request.workspaceId}`
      return {
        ownership: 'current',
        outcome: { kind: 'created', handle: { session: { id: sessionId }, client: h.retain(sessionId) } },
      }
    },
  })
  // R2-F3: disconnected at admission -> reconnect before execution -> still refuses with zero create.
  h.setConnectionGen(undefined)
  const disconnectedAttempt = h.runtime.activateFirstSession('input')
  h.setConnectionGen(2)
  const disconnectedSettled = await disconnectedAttempt.promise
  assert.equal(disconnectedSettled.kind, 'refused')
  assert.equal(h.creates(), 0, 'disconnected admission must not late-capture a later reconnect')

  // R2-F4: normal host-path launch resolves workspace then create fails -> workspaceNextIntent commits workspace-id.
  h.workspaceNextIntent.proposeHostPath('/workspace-a', 'auto')
  assert.equal(h.workspaceNextIntent.snapshot().intent?.kind, 'host-path')
  const refusedLaunch = await h.runtime.activateFirstSession('launch').promise
  assert.equal(refusedLaunch.kind, 'refused')
  assert.equal(h.creates(), 1)
  assert.equal(h.core.owner(), undefined)
  assert.equal(h.workspaceNextIntent.snapshot().intent?.kind, 'workspace-id',
    'verified Host workspace is committed for standing catalog recovery without a second resolve')

  failCreate = false
  const recovered = await h.runtime.activateFirstSession('input').promise
  assert.equal(recovered.kind, 'ready')
  assert.equal(h.creates(), 2)
})

test('an archive detach for A never re-targets a later current B', async () => {
  const h = harness({ archive: () => 'archived' })
  h.publishRetained('session-a')
  const outcome = await h.runtime.detachArchivedCurrent('session-b')
  assert.deepEqual(outcome, { kind: 'skipped', reason: 'not-current' })
  assert.equal(h.core.currentSessionId(), 'session-a', 'the mismatched task touches no owner')
  assert.equal(h.countRefs('session-a'), 1)
})

test('a post-publication cleanup throw still releases the exact retired reference once', async () => {
  const h = harness({ archive: () => 'archived' })
  h.publishRetained('session-a')
  h.failNextCompletionOwnerAfterPublication()
  await assert.rejects(
    h.runtime.detachArchivedCurrent('session-a'),
    /completion seam exploded after publication/u,
  )
  assert.equal(h.core.currentSessionId(), undefined, 'the publication happened and is never rolled back')
  assert.equal(h.countRefs('session-a'), 0, 'the old exact reference is still released exactly once')
  assert.ok(h.events.includes('release:session-a@current=(none)'))
})

test('a target archived while its open was in flight releases ONLY the acquired reference', async () => {
  let archive: 'current' | 'archived' = 'current'
  const h = harness({ archive: () => archive })
  h.publishRetained('session-a')
  const before = h.core.generation()
  // An independent live reference on the SAME binding: the refusal must release
  // only the wrapper this open acquired, never the peer's reference.
  const peer = h.retain('session-b')
  assert.equal(h.countRefs('session-b'), 1)
  h.arms.set('session-b', { duringOpen: async () => { archive = 'archived' } })
  const outcome = await h.runtime.switchSessionOutcome('session-b')
  assert.equal(outcome.kind, 'failed')
  assert.match(outcome.kind === 'failed' ? outcome.message : '', /archived/u)
  assert.equal(h.core.currentSessionId(), 'session-a', 'the old owner stays current after the pre-commit refusal')
  assert.equal(h.core.generation(), before, 'a never-published target does not bump the surface generation')
  assert.equal(h.countRefs('session-b'), 1,
    'only the reference acquired by this open is released; the independent peer survives')
  assert.ok(h.bindingOf('session-b') !== undefined, 'the B binding is still live through its peer')
  const acquired = h.lastWrapper('session-b')!
  assert.notEqual(acquired, peer, 'the refusal released the acquired wrapper, not the peer')
  assert.equal(h.services.owners.fromHandle({ session: { id: 'session-b' }, client: acquired }),
    undefined, 'the registry refuses the already-released wrapper as a dead ownership claim')
  // A later NEW retain mints a fresh wrapper for the same live binding and is
  // accepted normally.
  const fresh = h.retain('session-b')
  assert.ok(h.services.owners.fromHandle({ session: { id: 'session-b' }, client: fresh }) !== undefined,
    'a fresh retain still maps to a live owner')
  assert.equal(h.countRefs('session-b'), 2)
})

test('a Direct stop-and-quiesce final cut parks the EXACT acquired owner without stopping it', async () => {
  let archive: 'current' | 'archived' = 'current'
  const parks: SessionOwnerRef[] = []
  const cancelled: string[] = []
  const h = harness({
    archive: () => archive,
    retirement: {
      navigationKind: 'stop-and-quiesce',
      park: (owner) => { parks.push(owner) },
      cancelForNavigation: async (owner) => {
        cancelled.push(h.services.owners.sessionId(owner))
        return { kind: 'committed' as const }
      },
    },
  })
  h.publishRetained('session-a')
  h.arms.set('session-b', { duringOpen: async () => { archive = 'archived' } })
  const outcome = await h.runtime.switchSessionOutcome('session-b')
  assert.equal(outcome.kind, 'failed')
  assert.match(outcome.kind === 'failed' ? outcome.message : '', /archived/u)
  assert.equal(h.core.currentSessionId(), 'session-a')
  assert.equal(parks.length, 1, 'the backend policy parks exactly the acquired owner')
  assert.equal(h.services.owners.sessionId(parks[0]!), 'session-b', 'the parked owner is the exact target')
  assert.ok(!cancelled.includes('session-b'), 'the never-published target is never stopped')
})

test('an archived Direct target is refused BEFORE the navigation stop', async () => {
  let stops = 0
  const h = harness({
    archive: () => 'archived',
    retirement: {
      navigationKind: 'stop-and-quiesce',
      cancelForNavigation: async () => { stops += 1; return { kind: 'committed' as const } },
    },
  })
  h.publishRetained('session-a')
  const outcome = await h.runtime.switchSessionOutcome('session-b')
  assert.equal(outcome.kind, 'failed')
  assert.match(outcome.kind === 'failed' ? outcome.message : '', /archived/u)
  assert.equal(stops, 0, 'the already-proven archived target never stops the current owner')
  assert.equal(h.core.currentSessionId(), 'session-a', 'the current owner and its draft stay live')
  assert.deepEqual(h.calls.opens, [], 'no open was attempted')
  assert.equal(h.countRefs('session-a'), 1)
})

test('a held navigation gate never lets a stale archive detach re-target the new owner', async () => {
  // A is the archived current owner; the switch target B is admissible, so the
  // switch really enters the gate/barrier and waits inside its open.
  const h = harness({ archive: id => (id === 'session-a' ? 'archived' : 'current') })
  h.publishRetained('session-a')
  let beginOpen: () => void = () => {}
  const opening = new Promise<void>(resolve => { beginOpen = resolve })
  let releaseOpen: () => void = () => {}
  const release = new Promise<void>(resolve => { releaseOpen = resolve })
  h.arms.set('session-b', {
    duringOpen: async () => { beginOpen(); await release },
  })
  const switching = h.runtime.switchSessionOutcome('session-b')
  await opening
  // The switch owns the gate/barrier and is waiting inside its open. The
  // archive task for A is queued behind it.
  const detaching = h.runtime.detachArchivedCurrent('session-a')
  releaseOpen()
  assert.equal((await switching).kind, 'committed')
  assert.deepEqual(await detaching, { kind: 'skipped', reason: 'superseded' },
    'the queued A task observes the replaced owner before entering the barrier')
  assert.equal(h.core.currentSessionId(), 'session-b')
  assert.equal(h.countRefs('session-b'), 1, 'the new owner reference is untouched')
})

test('a selected fork parks a Direct published child once without navigation, adoption or draft mutation', async () => {
  const parked: SessionOwnerRef[] = []
  const directOwner = {} as SessionOwnerRef
  const h = harness({
    directOwner,
    retirement: { park: (owner) => { parked.push(owner) } },
  })
  h.publishRetained('session-a')
  const fromHandleBefore = h.calls.fromHandle
  const generation = h.core.generation()
  const navigation = h.core.captureNavigationIdentity()
  h.events.length = 0
  h.setForkOutcome({
    kind: 'forked',
    handle: { session: { id: 'session-direct-child' }, direct: { agent: {}, ownerHandle: {} } },
  })

  const result = await h.runtime.forkSelectedSession('session-a', () => true)

  assert.deepEqual(result, {
    ownership: 'current',
    outcome: { kind: 'forked', sessionId: 'session-direct-child' },
  })
  assert.deepEqual(parked, [directOwner], 'the real published Direct owner is parked exactly once')
  assert.equal(h.calls.fromHandle - fromHandleBefore, 1)
  assert.equal(h.core.currentSessionId(), 'session-a', 'the main view never switches')
  assert.deepEqual(h.core.captureNavigationIdentity(), navigation, 'the navigation epoch is never bumped')
  assert.equal(h.core.generation(), generation, 'the visible generation is untouched')
  assert.equal(h.calls.opens.length, 0, 'the child is never adopted or opened')
  assert.equal(h.calls.creates, 0)
  assert.deepEqual(h.events, [], 'no draft clear, queue recall, switch, catalog or surface init runs')
})

test('a selected fork partial outcome parks the same Direct owner once and keeps the child identity', async () => {
  const parked: SessionOwnerRef[] = []
  const directOwner = {} as SessionOwnerRef
  const h = harness({
    directOwner,
    retirement: { park: (owner) => { parked.push(owner) } },
  })
  h.publishRetained('session-a')
  const fromHandleBefore = h.calls.fromHandle
  const error = { code: 'session/fork-child-title-failed', message: 'title adjustment failed' }
  h.setForkOutcome({
    kind: 'published-with-error',
    sessionId: 'session-direct-partial',
    error,
    handle: { session: { id: 'session-direct-partial' }, direct: { agent: {}, ownerHandle: {} } },
  })

  const result = await h.runtime.forkSelectedSession('session-a', () => true)

  assert.deepEqual(result.outcome, {
    kind: 'published-with-error',
    sessionId: 'session-direct-partial',
    error,
  })
  assert.deepEqual(parked, [directOwner])
  assert.equal(h.calls.fromHandle - fromHandleBefore, 1)
  assert.equal(h.core.currentSessionId(), 'session-a')
})

test('a selected Remote fork publication parks nothing and opens no main view', async () => {
  const parked: SessionOwnerRef[] = []
  const h = harness({ retirement: { park: (owner) => { parked.push(owner) } } })
  h.setForkOutcome({ kind: 'forked', handle: { session: { id: 'session-remote-child' } } })

  const result = await h.runtime.forkSelectedSession('session-remote', () => true)

  assert.deepEqual(result, {
    ownership: 'current',
    outcome: { kind: 'forked', sessionId: 'session-remote-child' },
  })
  assert.deepEqual(parked, [], 'a Remote publication-only handle has no Direct owner to park')
  assert.equal(h.isLive('session-remote-child'), false, 'the child is not retained')
  assert.equal(h.calls.opens.length, 0)
})

test('a child published after a newer navigation stays real and is parked, never adopted', async () => {
  const parked: SessionOwnerRef[] = []
  const directOwner = {} as SessionOwnerRef
  const h = harness({
    directOwner,
    retirement: { park: (owner) => { parked.push(owner) } },
  })
  h.publishRetained('session-a')
  let releaseFork!: () => void
  h.setForkGate(new Promise<void>(resolve => { releaseFork = resolve }))
  h.setForkOutcome({
    kind: 'forked',
    handle: { session: { id: 'session-direct-child' }, direct: { agent: {}, ownerHandle: {} } },
  })
  const fork = h.runtime.forkSelectedSession('session-a', () => true)
  assert.equal(h.calls.forks, 1)
  h.publishRetained('session-b')
  releaseFork()

  const result = await fork
  assert.equal(result.outcome.kind, 'forked')
  assert.deepEqual(parked, [directOwner], 'the known child is parked even after supersession')
  assert.equal(h.core.currentSessionId(), 'session-b', 'the newer navigation is never overwritten')
  assert.equal(h.calls.opens.length, 0)
})

test('exit waits for a pending selected fork before it retires the current and parked owners', async () => {
  const parked: SessionOwnerRef[] = []
  const directOwner = {} as SessionOwnerRef
  const h = harness({
    directOwner,
    retirement: { park: (owner) => { parked.push(owner) } },
  })
  h.publishRetained('session-a')
  let releaseFork!: () => void
  h.setForkGate(new Promise<void>(resolve => { releaseFork = resolve }))
  h.setForkOutcome({
    kind: 'forked',
    handle: { session: { id: 'session-direct-child' }, direct: { agent: {}, ownerHandle: {} } },
  })
  const fork = h.runtime.forkSelectedSession('session-a', () => true)
  assert.equal(h.calls.forks, 1)

  const retiring = h.runtime.retireOwnedSession()
  let retired = false
  void retiring.then(() => { retired = true })
  await Promise.resolve()
  assert.equal(retired, false, 'the exit retirement waits for the pending fork settlement')
  assert.deepEqual(parked, [], 'the child is not torn down before its fork settles')

  releaseFork()
  const result = await fork
  assert.equal(result.outcome.kind, 'forked')
  await retiring
  assert.deepEqual(parked, [directOwner], 'the settled child is still parked exactly once')
})

test('a selected fork pre-dispatch throw is not reclassified as an indeterminate Host outcome', async () => {
  const h = harness()
  const failure = new Error('persistence stat failed')
  h.setForkHook(() => { throw failure })
  await assert.rejects(
    h.runtime.forkSelectedSession('session-source', () => true),
    error => error === failure,
    'the real pre-dispatch failure reaches the caller unchanged',
  )
  assert.equal(h.calls.fromHandle, 0, 'a failed pre-dispatch park path has no owner to map')
})
