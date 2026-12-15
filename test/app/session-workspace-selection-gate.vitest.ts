import assert from 'node:assert/strict'
import { test } from 'vitest'
import { bindSessionRuntime } from '../../src/app/session/runtime.ts'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import type { SessionRuntimeDeps, SessionRuntimeSurface } from '../../src/app/session/runtime.ts'
import { createWorkspaceNextIntentOwner } from '../../src/app/session/workspace-next-intent.ts'
import type { SessionLifecycle, ResolvedWorkspaceSelection } from '../../src/runtime/session-lifecycle-port.ts'
import { LifecycleError, WorkspaceSelectionError } from '../../src/runtime/session-lifecycle-port.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'

interface SampledSurface {
  readonly surface: SessionRuntimeSurface
  readonly prompts: number
  readonly failures: string[]
  readonly resumed: number
}

function surface(options: {
  readonly awaitPendingDefaultWrite?: () => Promise<void>
} = {}): SampledSurface {
  const calls = { prompts: 0, failures: [] as string[], resumed: 0, compositions: 0 }
  const record = (..._args: unknown[]): void => {}
  const value: SessionRuntimeSurface = {
    warnRetirement: record,
    warnRetirementSkipped: record,
    isSurfaceDisposed: () => false,
    beginOpening: () => 1,
    clearOpening: record,
    settlePendingQueueRecalls: record,
    settleLocalSubmitAck: record,
    resetSubmitLatency: record,
    setCompletionOwner: record,
    initLiveSession: async () => {},
    refreshLiveCatalog: async () => {},
    reportSwitch: record,
    clearUnpinnedDrafts: () => {},
    withdrawReplacedPresentation: () => {},
    clearResumeFailure: () => {},
    retireStaleModelPicker: () => {},
    retireStaleHistorySeat: () => {},
    beginInputHistoryScope: record,
    bindInputRecallScope: () => {},
    dropOutgoingActiveDraft: record,
    reportSwitchFailure: record,
    warnCommittedDurability: record,
    launchComposition: async () => {
      calls.compositions += 1
      return { composition: { agentPreset: 'default' } }
    },
    setResumeFailure: record,
    reportFirstSessionCreateFailure: (message: string) => { calls.failures.push(message) },
    promptWorkspaceSelection: () => { calls.prompts += 1 },
    notifyResumeFailure: () => { calls.resumed += 1 },
    awaitPendingDefaultWrite: options.awaitPendingDefaultWrite ?? (async () => {}),
    newSessionId: () => 'session-new',
    currentOpening: () => 1,
    resetOpening: record,
  }
  return {
    surface: value,
    get prompts() { return calls.prompts },
    get failures() { return calls.failures },
    get resumed() { return calls.resumed },
  }
}

interface HostTape {
  readonly lifecycle: SessionLifecycle
  readonly resolves: Array<{ readonly kind: string; readonly path?: string; readonly workspaceId?: string }>
  readonly creates: unknown[]
}

function lifecycle(options: {
  readonly resolve?: (intent: { readonly kind: string; readonly path?: string; readonly workspaceId?: string }) => Promise<ResolvedWorkspaceSelection>
} = {}): HostTape {
  const resolves: Array<{ readonly kind: string; readonly path?: string; readonly workspaceId?: string }> = []
  const creates: unknown[] = []
  const value = {
    captureWorkspaceNewConversation: () => ({ isCurrent: () => true }),
    resolveWorkspace: async (intent: { readonly kind: string; readonly path?: string; readonly workspaceId?: string }) => {
      resolves.push({ ...intent })
      if (options.resolve !== undefined) return await options.resolve(intent)
      return { workspaceId: 'workspace-host', path: '/host/root' }
    },
    create: async (request: unknown) => {
      creates.push(request)
      return { ownership: 'current', outcome: { kind: 'rejected', error: { code: 'test-refusal', message: 'controlled Host refusal' } } }
    },
  } as unknown as SessionLifecycle
  return { lifecycle: value, resolves, creates }
}

function bind(input: {
  readonly launchCwd: string | undefined
  readonly provenance?: 'launch' | 'auto' | 'manual'
  readonly autoWorkspaceRevalidate?: (signal?: AbortSignal) => Promise<boolean>
  readonly host?: HostTape
  readonly sampled?: SampledSurface
  readonly resolve?: (intent: { readonly kind: string; readonly path?: string; readonly workspaceId?: string }) => Promise<ResolvedWorkspaceSelection>
  readonly awaitPendingDefaultWrite?: () => Promise<void>
  readonly lifecycleSignal?: AbortSignal
}): {
  readonly runtime: ReturnType<typeof bindSessionRuntime>
  readonly owner: ReturnType<typeof createWorkspaceNextIntentOwner>
  readonly host: HostTape
  readonly sampled: SampledSurface
} {
  const owner = createWorkspaceNextIntentOwner(input.launchCwd, input.provenance)
  const host = input.host ?? lifecycle({ ...(input.resolve === undefined ? {} : { resolve: input.resolve }) })
  const sampled = input.sampled ?? surface({
    ...(input.awaitPendingDefaultWrite === undefined ? {} : { awaitPendingDefaultWrite: input.awaitPendingDefaultWrite }),
  })
  const core = createSessionOwnershipCore({
    isSurfaceDisposed: () => false,
    resetForGeneration: () => {},
  })
  const deps = {
    owners: {} as never,
    retirement: {} as never,
    lifecycle: host.lifecycle,
    workspaceNextIntent: owner,
    ...(input.autoWorkspaceRevalidate === undefined ? {} : { autoWorkspaceRevalidate: input.autoWorkspaceRevalidate }),
    lifecycleSignal: input.lifecycleSignal ?? new AbortController().signal,
    surface: sampled.surface,
    isScopeCurrent: () => true,
    archiveEligibility: () => 'current',
    captureScope: () => ({ sessionId: undefined }),
    diag: createDiag({ stderrLevel: 'off' }),
  } as unknown as SessionRuntimeDeps
  return { runtime: bindSessionRuntime(core, deps), owner, host, sampled }
}

test('an AUTO proposal whose local evidence is revoked before the Host call resolves nothing', async () => {
  const { runtime, owner, host, sampled } = bind({ launchCwd: '/client/cwd', provenance: 'auto', autoWorkspaceRevalidate: async () => false })
  await runtime.preflightWorkspace()
  assert.deepEqual(host.resolves, [], 'the revoked auto candidate never reaches the Host')
  assert.equal(owner.snapshot().status, 'unselected')
  assert.equal(owner.capture(), undefined)
  assert.deepEqual(sampled.failures, [], 'revocation is not a user-visible first-session failure')
})

test('an AUTO proposal verified at admission but revoked before adoption leaves the surface unselected', async () => {
  let current = true
  const { runtime, owner, host } = bind({
    launchCwd: '/client/cwd',
    provenance: 'auto',
    autoWorkspaceRevalidate: async () => current,
    resolve: async () => {
      // The mount view changed while the Host was creating/validating.
      current = false
      return { workspaceId: 'workspace-host', path: '/host/root' }
    },
  })
  await runtime.preflightWorkspace()
  assert.deepEqual(host.resolves, [{ kind: 'host-path', path: '/client/cwd' }],
    'the automatic candidate is resolved through the official Host path route')
  assert.equal(owner.snapshot().status, 'unselected',
    'the Host may have registered the path, but the CLIENT proof is what authorizes adopting the id')
  assert.equal(owner.capture(), undefined)
})

test('an AUTO proposal keeps its provenance through the verified adoption', async () => {
  const { runtime, owner } = bind({ launchCwd: '/client/cwd', provenance: 'auto', autoWorkspaceRevalidate: async () => true })
  await runtime.preflightWorkspace()
  assert.equal(owner.snapshot().status, 'confirmed')
  assert.equal(owner.snapshot().provenance, 'auto')
  assert.equal(owner.snapshot().workspaceId, 'workspace-host')
  const capture = owner.capture()
  assert.ok(capture !== undefined)
  owner.consumeAfterCommittedCreate(capture)
  assert.equal(owner.snapshot().status, 'unselected', 'the one-shot auto adoption is consumed')
})

test('an UNSELECTED first-session create refuses before any Host write and opens the existing Browser once', async () => {
  const { runtime, owner, host, sampled } = bind({ launchCwd: undefined })
  await runtime.preflightWorkspace()
  assert.equal(owner.snapshot().status, 'unselected')
  assert.equal(owner.capture(), undefined)
  await assert.rejects(runtime.ensureSession(), (error: unknown) =>
    error instanceof WorkspaceSelectionError && error.code === 'workspace/not-selected')
  assert.deepEqual(host.resolves, [], 'no Host workspace resolution')
  assert.deepEqual(host.creates, [], 'no Host Session create')
  assert.match(sampled.failures[0] ?? '', /Choose a Host workspace/u)
  assert.equal(sampled.prompts, 1, 'the EXISTING Workspace Browser is opened once')
})

test('a LAUNCH proposal keeps the Direct launch provenance', async () => {
  const { runtime, owner } = bind({ launchCwd: '/launch' })
  await runtime.preflightWorkspace()
  assert.equal(owner.snapshot().status, 'confirmed')
  assert.equal(owner.snapshot().provenance, 'launch')
})

test('a refused Add leaves the confirmed target intact for the first-session boundary', async () => {
  const { runtime, owner, host } = bind({ launchCwd: undefined, autoWorkspaceRevalidate: async () => false })
  owner.setResolvedWorkspace('workspace-a', '/host/a')
  // A DIFFERENT directory verifies and is REFUSED (the real Add entry's
  // `beginPathVerification` → `rejectPathVerification` pair).
  const verification = owner.beginPathVerification('/host/b')
  owner.rejectPathVerification(verification, 'the Host refused the proposed workspace directory')
  assert.equal(owner.snapshot().status, 'rejected')
  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-a' },
    'the confirmed create target survives the refused verification')

  // The first-session boundary resolves the STILL-CONFIRMED target — never B,
  // and without re-proposing any Host path. (The create below is stopped at
  // the resolve boundary; the full commit flow is owned by the runner suites.)
  await runtime.preflightWorkspace()
  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-a' })
  assert.deepEqual(host.resolves, [], 'a confirmed target needs no preflight resolution')
  await assert.rejects(runtime.ensureSession(), (error: unknown) => error instanceof LifecycleError && error.settlement === 'rejected')
  assert.deepEqual(host.resolves, [{ kind: 'workspace-id', workspaceId: 'workspace-a' }],
    'the first create consumes the confirmed WorkspaceId; the refused B path was never proposed')
  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-a' },
    'the refused verification did not replace the target')
})

test('a preflight-confirmed AUTO candidate is re-proved at the consumption boundary', async () => {
  let current = true
  const { runtime, owner, host } = bind({
    launchCwd: '/client/cwd',
    provenance: 'auto',
    autoWorkspaceRevalidate: async () => current,
    resolve: async () => ({ workspaceId: 'workspace-auto', path: '/host/cwd' }),
  })
  // The mount preflight confirms the automatic candidate LONG before the user
  // sends the first message.
  await runtime.preflightWorkspace()
  assert.equal(owner.snapshot().status, 'confirmed')
  assert.equal(owner.snapshot().workspaceId, 'workspace-auto')
  assert.deepEqual(host.resolves, [{ kind: 'host-path', path: '/client/cwd' }])

  // The mount view changed in the preflight→first-create window.
  current = false
  await assert.rejects(runtime.ensureSession(), (error: unknown) =>
    error instanceof WorkspaceSelectionError && error.code === 'workspace/not-selected')
  assert.deepEqual(host.creates, [], 'no Session is created on a revoked auto proof')
  assert.equal(owner.snapshot().status, 'unselected', 'the revoked candidate leaves the surface unselected')
  assert.equal(owner.capture(), undefined)
  // The consumption gate never re-proposed the auto path to the Host.
  assert.deepEqual(host.resolves, [{ kind: 'host-path', path: '/client/cwd' }],
    'the revoked window adds NO second Host resolution')
})

test('a mount-view change during the LAST default-write wait cancels the create dispatch', async () => {
  let current = true
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const enteredGate = new Promise<void>(resolve => { entered = resolve })
  const { runtime, owner, host } = bind({
    launchCwd: '/client/cwd',
    provenance: 'auto',
    autoWorkspaceRevalidate: async () => current,
    resolve: async () => ({ workspaceId: 'workspace-auto', path: '/host/cwd' }),
    awaitPendingDefaultWrite: async () => {
      entered()
      await hold
    },
  })
  // The preflight and the entry boundary both pass; the create is now parked
  // in its FINAL await, immediately before the Host dispatch.
  await runtime.preflightWorkspace()
  assert.equal(owner.snapshot().status, 'confirmed')
  const pending = runtime.ensureSession()
  await enteredGate
  // The directory object behind the automatic candidate is replaced WHILE the
  // create waits — exactly the window the entry gate cannot see.
  current = false
  release()
  await assert.rejects(pending, (error: unknown) =>
    error instanceof WorkspaceSelectionError && error.code === 'workspace/not-selected')
  assert.deepEqual(host.creates, [],
    'the final gate must cancel the Host Session create when the proof expires during the last wait')
  assert.equal(owner.snapshot().status, 'unselected')
})

test('a late revoked AUTO proof never clears a manual target chosen while the admission proof awaited', async () => {
  let release!: (value: boolean) => void
  const proof = new Promise<boolean>(resolve => { release = resolve })
  const { runtime, owner, host } = bind({
    launchCwd: '/client/cwd',
    provenance: 'auto',
    autoWorkspaceRevalidate: () => proof,
  })
  const pending = runtime.preflightWorkspace()
  await Promise.resolve()
  owner.setResolvedWorkspace('workspace-manual', '/host/manual')
  release(false)
  await pending
  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-manual' },
    'the newer manual target survives the late auto revocation')
  assert.equal(owner.snapshot().provenance, 'manual', 'the manual provenance is not degraded to launch')
  assert.deepEqual(host.resolves, [], 'the revoked auto candidate never reaches the Host')
})

test('input and preflight observers join one Host path resolution before the first create', async () => {
  const proof = Promise.withResolvers<boolean>()
  const { runtime, owner, host } = bind({
    launchCwd: '/client/cwd',
    provenance: 'auto',
    autoWorkspaceRevalidate: () => proof.promise,
    resolve: async () => ({ workspaceId: 'workspace-auto', path: '/host/cwd' }),
  })
  const pending = runtime.preflightWorkspace()
  let joined = false
  const waiting = runtime.awaitWorkspacePreflight().then(() => { joined = true })
  const session = assert.rejects(runtime.ensureSession(), (error: unknown) =>
    error instanceof LifecycleError && error.settlement === 'rejected')
  try {
    await Promise.resolve()
    assert.equal(joined, false)
    assert.deepEqual(host.resolves, [])
    assert.deepEqual(host.creates, [])
  } finally {
    proof.resolve(true)
    await Promise.allSettled([pending, waiting, session])
  }
  await session
  assert.equal(joined, true)
  assert.equal(owner.snapshot().status, 'confirmed')
  assert.deepEqual(host.resolves, [
    { kind: 'host-path', path: '/client/cwd' },
    { kind: 'workspace-id', workspaceId: 'workspace-auto' },
  ])
  assert.equal(host.creates.length, 1)
  assert.equal((host.creates[0] as { workspaceId: string }).workspaceId, 'workspace-auto')
})

test('a late revoked AUTO proof during the first-create consumption gate supersedes without clearing the newer manual target', async () => {
  let release!: (value: boolean) => void
  let entered!: () => void
  const enteredProof = new Promise<void>(resolve => { entered = resolve })
  const lateProof = new Promise<boolean>(resolve => { release = resolve })
  let calls = 0
  const { runtime, owner, host } = bind({
    launchCwd: '/client/cwd',
    provenance: 'auto',
    autoWorkspaceRevalidate: () => {
      calls += 1
      // The preflight proves BEFORE the Host call and again before adoption;
      // the first-create consumption boundary is the THIRD observation.
      if (calls <= 2) return Promise.resolve(true)
      entered()
      return lateProof
    },
    resolve: async () => ({ workspaceId: 'workspace-auto', path: '/host/cwd' }),
  })
  await runtime.preflightWorkspace()
  assert.equal(owner.snapshot().status, 'confirmed')
  const pending = runtime.ensureSession()
  await enteredProof
  owner.setResolvedWorkspace('workspace-manual', '/host/manual')
  release(false)
  await assert.rejects(pending, (error: unknown) =>
    error instanceof WorkspaceSelectionError && error.kind === 'superseded')
  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-manual' },
    'the consumption gate must not reset a newer manual target')
  assert.deepEqual(host.resolves, [{ kind: 'host-path', path: '/client/cwd' }],
    'no second Host path resolution after the superseded proof')
  assert.deepEqual(host.creates, [], 'no Session create after the superseded proof')
})

test('a Workspace removed while the Remote first activation resolves its path supersedes without a create', async () => {
  let entered!: () => void
  const enteredResolve = new Promise<void>(resolve => { entered = resolve })
  let release!: (value: ResolvedWorkspaceSelection) => void
  const held = new Promise<ResolvedWorkspaceSelection>(resolve => { release = resolve })
  const host = lifecycle({
    resolve: async () => {
      entered()
      return await held
    },
  })
  ;(host.lifecycle as unknown as { captureWorkspaceNewConversation: unknown }).captureWorkspaceNewConversation =
    () => ({ isCurrent: () => true })
  const { runtime, owner } = bind({ launchCwd: '/client/cwd', provenance: 'auto', autoWorkspaceRevalidate: async () => true, host })
  // The activation path mints its verification token BEFORE the Host resolve
  // await, so a removal landing inside that window is observed by the owner.
  const attempt = runtime.activateFirstSession('use')
  await enteredResolve
  owner.revokeRemovedWorkspace('workspace-removed')
  release({ workspaceId: 'workspace-removed', path: '/host/cwd' })
  const settled = await attempt.promise
  assert.equal(settled.kind, 'superseded', 'the removed Workspace supersedes the activation')
  assert.deepEqual(host.creates, [], 'no Session is created for a removed registration')
  // The unregistered launch-path proposal is a different authority: the removal
  // of an id it never knew does not clear it, and the late verified id is
  // never adopted as the create target.
  assert.deepEqual(owner.capture()?.intent, { kind: 'host-path', path: '/client/cwd' })
  assert.equal(owner.snapshot().workspaceId, undefined)
  assert.notEqual(owner.snapshot().status, 'verifying', 'the abandoned verification does not stay live')
})

test('a superseded or aborted first-activation resolve terminates the verification it minted', async () => {
  let entered!: () => void
  const enteredResolve = new Promise<void>(resolve => { entered = resolve })
  let release!: (error: unknown) => void
  const held = new Promise<never>((_resolve, reject) => { release = reject })
  const host = lifecycle()
  ;(host.lifecycle as unknown as { captureWorkspaceNewConversation: unknown }).captureWorkspaceNewConversation =
    () => ({ isCurrent: () => true })
  const { runtime, owner } = bind({
    launchCwd: '/client/cwd',
    provenance: 'auto',
    autoWorkspaceRevalidate: async () => true,
    host: { ...host, lifecycle: { ...host.lifecycle, resolveWorkspace: async () => { entered(); return await held } } as unknown as SessionLifecycle },
  })
  // Superseded: a newer explicit selection replaces the attempt while the
  // resolve is still pending; the resolve then rejects as superseded.
  const first = runtime.activateFirstSession('use')
  await enteredResolve
  owner.setResolvedWorkspace('workspace-manual', '/host/manual')
  release(new WorkspaceSelectionError('superseded', 'replaced'))
  assert.equal((await first.promise).kind, 'superseded')
  assert.equal(owner.snapshot().status, 'confirmed', 'the newer manual selection is intact')
  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-manual' })

  // Aborted: the lifecycle signal aborts mid-resolve (a non-superseded error);
  // the abandoned attempt still leaves no live verification behind.
  const second = lifecycle()
  ;(second.lifecycle as unknown as { captureWorkspaceNewConversation: unknown }).captureWorkspaceNewConversation =
    () => ({ isCurrent: () => true })
  let enteredAgain!: () => void
  const enteredAgainResolve = new Promise<void>(resolve => { enteredAgain = resolve })
  let rejectAgain!: (error: unknown) => void
  const heldAgain = new Promise<never>((_resolve, reject) => { rejectAgain = reject })
  const abort = new AbortController()
  const aborted = bind({
    launchCwd: '/client/cwd',
    provenance: 'auto',
    autoWorkspaceRevalidate: async () => true,
    host: { ...second, lifecycle: { ...second.lifecycle, resolveWorkspace: async () => { enteredAgain(); return await heldAgain } } as unknown as SessionLifecycle },
    lifecycleSignal: abort.signal,
  })
  const attempt = aborted.runtime.activateFirstSession('use')
  await enteredAgainResolve
  abort.abort()
  rejectAgain(new Error('the lifecycle aborted during the resolve'))
  assert.equal((await attempt.promise).kind, 'superseded')
  assert.notEqual(aborted.owner.snapshot().status, 'verifying', 'an aborted attempt leaves no live verification')
  assert.deepEqual(aborted.owner.capture()?.intent, { kind: 'host-path', path: '/client/cwd' }, 'the unregistered proposal is untouched')
})
