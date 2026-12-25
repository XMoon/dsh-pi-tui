/**
 * The private `piTuiSessionAllocation` Host service (RBS daemon blank
 * allocation): the ONE atomic allocation/reservation authority for Daemon TUI
 * main-surface Session occupancy.
 *
 * ```text
 * allocate(cut & workspace-new|fresh) -> actual id + claim token
 * reserve(cut & sessionId | handoff) -> claim token (explicit share allowed)
 * sync(cut)                          -> revoke this process's unkept claims
 * ```
 *
 * Authority discipline:
 *
 * - The service keys every record by the EXACT kernel process identity (pid +
 *   immutable birth facts), never by a Client-supplied owner id or a Session id.
 *   The Owner principal is the authenticated trust boundary; the kernel identity
 *   is the lifecycle judgment (a same-account process is not sandboxed).
 * - A record holds only `{identity, highWaterRevision, claims, handedOff}` —
 *   never a Session/Agent object, a draft, a preset roster or a catalogue.
 * - The ONE Host FIFO serializes the private admission/reconciliation and the
 *   official `SessionController.create` settlement. It never serializes Host
 *   Turns, other clients' creates or reads.
 * - The official `SessionController.create` is delegated unchanged: this
 *   layer never reads/rewrites Session files, re-implements blank/attach/preset
 *   semantics or retries a create. Its errors keep their code/details.
 * - A caller that dies during an official create still gets the real business
 *   result settled; the next admission lazily reaps its record by kernel
 *   observation. `unknown` is never death.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/features/session-allocation
 */

import type { Context } from '@deepseek-ai/cordis'
import { RemoteError, TypertRemoteService, type RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import {
  PI_TUI_SESSION_ALLOCATION_NAMESPACE,
  type SessionAllocationAllocate,
  type SessionAllocationAllocated,
  type SessionAllocationClaimCut,
  type SessionAllocationRemoteAllocate,
  type SessionAllocationRemoteAllocated,
  type SessionAllocationRemoteClaimCut,
  type SessionAllocationRemoteReserve,
  type SessionAllocationReserve,
  type SessionAllocationReserved,
} from '../../../runtime/remote/pi-tui-session-allocation-contract.ts'
import type { PiTuiRemoteLeaseAuthority } from './remote-client.ts'
import {
  readKernelProcess,
  sameKernelProcess,
  type KernelObservation,
  type KernelProcessIdentity,
} from '../../../runtime/native-process/identity.ts'

/** The official Host Session create face this service delegates unchanged. */
export interface SessionAllocationControllerLike {
  create(request: {
    readonly workspaceId: string
    readonly sessionId?: string
    readonly agentPreset?: string
  }): Promise<{ readonly sessionId: string }>
}

/** Host dependencies. The production owner passes the real kernel reader; a
 *  narrow unit test may pass a scripted one (the kernel observation is the
 *  only external fact this service reads). */
export interface PiTuiSessionAllocationHostDeps {
  /** The official controller, resolved per call (never captured). */
  readonly sessionController: () => SessionAllocationControllerLike | undefined
  /** One fresh kernel read; defaults to the real platform reader. */
  readonly readProcess?: (pid: number) => KernelObservation
  /** The Host-internal remote lease currentness authority. */
  readonly leases: PiTuiRemoteLeaseAuthority
}

/** One process's committed allocation state. */
export interface SessionAllocationRecord {
  readonly pid: number
  /** The exact kernel birth identity accepted at admission. */
  readonly identity: KernelProcessIdentity
  /** Highest accepted Client revision (stale messages are refused). */
  highWaterRevision: number
  /** Exact claim token -> Session identity. */
  readonly claims: Map<number, string>
  /** A completed reexec transfer; no later acquire may use this record. */
  handedOff: boolean
}

/** One remote Lease's committed allocation state. The lease id IS the
 *  lifecycle authority: the caller's exact Peer object is re-verified against
 *  the lease authority on every request and after every await. */
export interface SessionAllocationLeaseRecord {
  readonly leaseId: string
  highWaterRevision: number
  readonly claims: Map<number, string>
}

type AllocationOwnerRef =
  | { readonly kind: 'pid'; readonly pid: number }
  | { readonly kind: 'lease'; readonly leaseId: string }

interface AllocationClaimState {
  highWaterRevision: number
  readonly claims: Map<number, string>
}

/** Whether one fresh observation proves the process is in a terminal state at
 *  the SAME birth (Linux zombie/X/x). Darwin zombies read as `gone`; Windows
 *  exit reads as `gone`/`different`. */
export function isTerminalKernelObservation(observation: KernelObservation): boolean {
  if (observation.kind !== 'alive') return false
  const identity = observation.identity
  return identity.platform === 'linux' && (identity.state === 'Z' || identity.state === 'X' || identity.state === 'x')
}

/** Classify one recorded process against a fresh kernel observation: only
 *  `gone`, a different birth, or a proven same-birth terminal state reclaim it;
 *  `unknown` keeps it (`cannot prove dead` is not death). */
export function classifyAllocationRecord(
  record: SessionAllocationRecord,
  readProcess: (pid: number) => KernelObservation,
): 'alive' | 'dead' | 'unknown' {
  const observation = readProcess(record.pid)
  const classification = sameKernelProcess(record.identity, observation)
  if (classification === 'gone' || classification === 'different') return 'dead'
  if (classification === 'unknown') return 'unknown'
  return isTerminalKernelObservation(observation) ? 'dead' : 'alive'
}

function ownerInvalid(reason: string): RemoteError<'session/allocation-owner-invalid'> {
  return new RemoteError('session/allocation-owner-invalid', `Session allocation refused: ${reason}`, { reason })
}

function handoffInvalid(reason: string): RemoteError<'session/allocation-handoff-invalid'> {
  return new RemoteError('session/allocation-handoff-invalid', `Session handoff refused: ${reason}`, { reason })
}

function cancelled(): RemoteError<'gateway/cancelled'> {
  return new RemoteError('gateway/cancelled', 'the Session allocation request was cancelled before dispatch', {})
}

/**
 * The Host endpoint. One instance per built-in Host Runtime; its records, its
 * FIFO and its lifetime leave with the owning fiber.
 */
export class PiTuiSessionAllocationHostService extends TypertRemoteService {
  /** The Typert registry owns the explicit invocation definitions. */
  static readonly inject = ['typert']

  private readonly deps: PiTuiSessionAllocationHostDeps
  private readonly readProcess: (pid: number) => KernelObservation
  /** The committed per-process records. */
  private readonly records = new Map<number, SessionAllocationRecord>()
  /** The committed per-lease remote records. */
  private readonly leaseRecords = new Map<string, SessionAllocationLeaseRecord>()
  private readonly leases: PiTuiRemoteLeaseAuthority
  /** The row lifetime: a stopping scope refuses instead of committing. */
  private readonly lifecycle = new AbortController()
  /** The ONE Host FIFO for admission/reconciliation/create settlement. */
  private queue: Promise<void> = Promise.resolve()
  private stopping = false

  constructor(ctx: Context, deps: PiTuiSessionAllocationHostDeps) {
    super(ctx, PI_TUI_SESSION_ALLOCATION_NAMESPACE)
    this.deps = deps
    this.readProcess = deps.readProcess ?? readKernelProcess
    this.leases = deps.leases
    ctx.effect(() => () => this.stop(), 'pi-tui-session-allocation')
  }

  /** The live record of one pid (qualification/tests; never a policy input). */
  recordOf(pid: number): SessionAllocationRecord | undefined {
    return this.records.get(pid)
  }

  /** The live record count (qualification/tests). */
  recordCount(): number {
    return this.records.size
  }

  /** The live remote lease record (qualification/tests; never a policy input). */
  leaseRecordOf(leaseId: string): SessionAllocationLeaseRecord | undefined {
    return this.leaseRecords.get(leaseId)
  }

  /** Stop new admissions, await every already-dispatched create settlement,
   *  then release every record with the Host root. */
  private async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    this.lifecycle.abort()
    // `this.queue` is the current tail; every already-dispatched task settles
    // before the records are dropped. Tasks enqueued after this snapshot see
    // `stopping` and refuse without touching the records.
    await this.queue
    this.records.clear()
    this.leaseRecords.clear()
  }

  /**
   * ONE `allocate`: choose the first candidate not claimed by another live
   * process, delegate ONE official create (with the candidate when chosen),
   * and commit the actual identity as this process's claim before returning.
   */
  async allocate(
    request: SessionAllocationAllocate,
    signal: AbortSignal,
  ): Promise<SessionAllocationAllocated> {
    signal.throwIfAborted()
    this.requireOwner(signal)
    return await this.enqueue(async () => {
      this.requireLiveScope(signal)
      // Validate every necessary condition BEFORE the high-water/keep commit:
      // a refused request must not revoke the caller's still-held tokens.
      const caller = this.validateCut(request, true)
      if (caller === undefined) throw ownerInvalid('the calling process record could not be created')
      if (request.kind === 'fresh' && this.isClaimedByAnother(request.sessionId, { kind: 'pid', pid: caller.pid })) {
        throw new RemoteError(
          'session/allocation-occupied',
          `Session allocation refused: "${request.sessionId}" is already claimed by another Daemon TUI`,
          { sessionId: request.sessionId },
        )
      }
      this.commitCut(caller, request)
      const chosen = request.kind === 'workspace-new'
        ? this.firstFreeCandidate(request.candidateIds, { kind: 'pid', pid: caller.pid })
        : request.sessionId
      const controller = this.deps.sessionController()
      if (controller === undefined) {
        throw new Error('pi-tui-session-allocation: the official Host SessionController is not available')
      }
      // ONE official create. The candidate and preset are the official
      // controller's own inputs; this layer adds no second business admission.
      const value = await controller.create({
        workspaceId: request.workspaceId,
        ...(chosen === undefined ? {} : { sessionId: chosen }),
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
      })
      const actualId = typeof value?.sessionId === 'string' ? value.sessionId : ''
      if (actualId === '') {
        throw new Error('pi-tui-session-allocation: the official Session create returned no identity')
      }
      caller.claims.set(request.revision, actualId)
      return {
        sessionId: actualId,
        claimId: request.revision,
        ...(chosen === undefined ? {} : { requestedSessionId: chosen }),
      }
    })
  }

  /**
   * ONE `reserve`: register the exact Session claim before returning. Explicit
   * sharing is allowed (another window may already claim it); a `handoff`
   * reservation is the only transfer path and is proven from the real kernel
   * parent/child relationship.
   */
  async reserve(
    request: SessionAllocationReserve,
    signal: AbortSignal,
  ): Promise<SessionAllocationReserved> {
    signal.throwIfAborted()
    this.requireOwner(signal)
    return await this.enqueue(async () => {
      this.requireLiveScope(signal)
      // The handoff parent relationship is validated BEFORE any admission
      // mutation: a refused transfer leaves the child's existing claims intact.
      const parentPid = request.handoff === true ? this.validateHandoffParent(request) : undefined
      const caller = this.validateCut(request, true)
      if (caller === undefined) throw ownerInvalid('the calling process record could not be created')
      this.commitCut(caller, request)
      if (request.handoff === true) this.commitHandoff(request, caller, parentPid!)
      caller.claims.set(request.revision, request.sessionId)
      return { sessionId: request.sessionId, claimId: request.revision }
    })
  }

  /**
   * ONE `sync`: revoke this process's unkept claims. It never creates a record,
   * never adds/transfers/revives a claim, and is a no-op for a handed-off
   * parent (a late parent sync must never delete the child's token).
   */
  async sync(request: SessionAllocationClaimCut, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    this.requireOwner(signal)
    return await this.enqueue(async () => {
      this.requireLiveScope(signal)
      const existing = this.records.get(request.identity.pid)
      if (existing === undefined || existing.handedOff) return
      const record = this.validateCut(request, false)
      if (record === undefined) return
      this.commitCut(record, request)
    })
  }

  /**
   * ONE lease-aware remote `allocateRemote`: the SAME Host FIFO, occupancy and
   * official create path as local allocation, but the caller's authority is
   * the exact active Lease (no remote kernel PID is ever read).
   *
   * The remote success receipt leaves `claimId` OPTIONAL: if the captured
   * lease stopped being current while the official create was awaited, the
   * real Session receipt is still returned (the Session exists) but no
   * occupancy is recorded and no claim token is fabricated.
   */
  async allocateRemote(
    request: SessionAllocationRemoteAllocate,
    signal: AbortSignal,
  ): Promise<SessionAllocationRemoteAllocated> {
    signal.throwIfAborted()
    const invocation = this.requireOwner(signal)
    this.requireLeaseCurrent(invocation, request.leaseId)
    return await this.enqueue(async () => {
      this.requireLiveScope(signal)
      this.requireLeaseCurrent(invocation, request.leaseId)
      const record = this.validateRemoteCut(request, true)
      if (request.kind === 'fresh'
        && this.isClaimedByAnother(request.sessionId, { kind: 'lease', leaseId: request.leaseId })) {
        throw new RemoteError(
          'session/allocation-occupied',
          `Session allocation refused: "${request.sessionId}" is already claimed by another Daemon TUI`,
          { sessionId: request.sessionId },
        )
      }
      this.commitClaimState(record, request)
      this.publishLeaseRecord(record)
      const chosen = request.kind === 'workspace-new'
        ? this.firstFreeCandidate(request.candidateIds, { kind: 'lease', leaseId: request.leaseId })
        : request.sessionId
      const controller = this.deps.sessionController()
      if (controller === undefined) {
        throw new Error('pi-tui-session-allocation: the official Host SessionController is not available')
      }
      const value = await controller.create({
        workspaceId: request.workspaceId,
        ...(chosen === undefined ? {} : { sessionId: chosen }),
        ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }),
      })
      const actualId = typeof value?.sessionId === 'string' ? value.sessionId : ''
      if (actualId === '') {
        throw new Error('pi-tui-session-allocation: the official Session create returned no identity')
      }
      const requested = chosen === undefined ? {} : { requestedSessionId: chosen }
      // Re-prove the EXACT captured lease after the official await: a lease
      // that was invalidated or replaced during the create records no
      // occupancy and returns only the real Session receipt.
      if (this.leases.isCurrent(invocation.peer, request.leaseId)
        && this.leaseRecords.get(request.leaseId) === record) {
        record.claims.set(request.revision, actualId)
        return { sessionId: actualId, claimId: request.revision, ...requested }
      }
      return { sessionId: actualId, ...requested }
    })
  }

  /**
   * ONE lease-aware remote `reserveRemote`: explicit sharing is allowed and
   * handoff is not a remote path (the strict codec rejects a handoff field).
   */
  async reserveRemote(
    request: SessionAllocationRemoteReserve,
    signal: AbortSignal,
  ): Promise<SessionAllocationReserved> {
    signal.throwIfAborted()
    const invocation = this.requireOwner(signal)
    this.requireLeaseCurrent(invocation, request.leaseId)
    return await this.enqueue(async () => {
      this.requireLiveScope(signal)
      this.requireLeaseCurrent(invocation, request.leaseId)
      const record = this.validateRemoteCut(request, true)
      this.commitClaimState(record, request)
      this.publishLeaseRecord(record)
      record.claims.set(request.revision, request.sessionId)
      return { sessionId: request.sessionId, claimId: request.revision }
    })
  }

  /** ONE lease-aware remote `syncRemote`: revoke this Lease's unkept claims. */
  async syncRemote(request: SessionAllocationRemoteClaimCut, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const invocation = this.requireOwner(signal)
    this.requireLeaseCurrent(invocation, request.leaseId)
    return await this.enqueue(async () => {
      this.requireLiveScope(signal)
      this.requireLeaseCurrent(invocation, request.leaseId)
      const existing = this.leaseRecords.get(request.leaseId)
      if (existing === undefined) return
      this.validateClaimState(existing, request)
      this.commitClaimState(existing, request)
    })
  }

  /** The exact Peer object + currently active Lease gate for a remote call. */
  private requireLeaseCurrent(invocation: RemoteInvocation, leaseId: string): void {
    if (!this.leases.isCurrent(invocation.peer, leaseId)) {
      throw ownerInvalid('the remote lease is not current for this peer')
    }
  }

  /** Validate one remote lease cut WITHOUT mutating the committed records. */
  private validateRemoteCut(
    cut: SessionAllocationRemoteClaimCut,
    createRecord: boolean,
  ): SessionAllocationLeaseRecord {
    const existing = this.leaseRecords.get(cut.leaseId)
    if (existing === undefined) {
      if (!createRecord) throw ownerInvalid('the remote lease has no allocation record')
      const draft: SessionAllocationLeaseRecord = {
        leaseId: cut.leaseId,
        highWaterRevision: 0,
        claims: new Map(),
      }
      this.validateClaimState(draft, cut)
      return draft
    }
    this.validateClaimState(existing, cut)
    return existing
  }

  /** Publish one remote lease record and subscribe its exact invalidation. */
  private publishLeaseRecord(record: SessionAllocationLeaseRecord): void {
    if (this.leaseRecords.get(record.leaseId) === record) return
    this.leaseRecords.set(record.leaseId, record)
    this.leases.onInvalidated(record.leaseId, () => {
      if (this.leaseRecords.get(record.leaseId) === record) this.leaseRecords.delete(record.leaseId)
    })
  }

  /** Queue ONE task behind the current FIFO tail; a failed prior task never
   *  blocks later ones. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** The authenticated Owner gate, captured synchronously before the queue. */
  private requireOwner(signal: AbortSignal): RemoteInvocation {
    if (this.stopping || this.lifecycle.signal.aborted) {
      throw ownerInvalid('the Host allocation scope is stopping')
    }
    const invocation = this.ctx.invocation
    if (invocation === undefined) throw ownerInvalid('the call has no authenticated invocation')
    if (invocation.peer.principal.kind !== 'owner') throw ownerInvalid('the caller is not the authenticated Owner peer')
    if (signal.aborted || invocation.signal.aborted || invocation.peer.signal.aborted) {
      throw ownerInvalid('the caller lifetime ended')
    }
    return invocation
  }

  private requireLiveScope(signal: AbortSignal): void {
    if (this.stopping || this.lifecycle.signal.aborted) throw ownerInvalid('the Host allocation scope is stopping')
    if (signal.aborted) throw cancelled()
  }

  /**
   * Validate one claim cut at the FIFO head WITHOUT mutating any committed
   * record. Allocation/reservation may return a new (unpublished) record draft;
   * `sync` never creates one. Only {@link commitCut} advances the high-water
   * mark and revokes unkept claims.
   */
  private validateCut(
    cut: SessionAllocationClaimCut,
    createRecord: boolean,
  ): SessionAllocationRecord | undefined {
    this.reapOtherProcesses(cut.identity.pid)
    const pid = cut.identity.pid
    const observed = this.readProcess(pid)
    if (observed.kind !== 'alive') {
      throw ownerInvalid('the calling kernel process identity could not be proven')
    }
    if (sameKernelProcess(cut.identity, observed) !== 'same') {
      throw ownerInvalid('the calling kernel process identity does not match a live birth')
    }
    if (isTerminalKernelObservation(observed)) {
      throw ownerInvalid('the calling process is already terminal')
    }
    let record = this.records.get(pid)
    if (record !== undefined && sameKernelProcess(record.identity, observed) !== 'same') {
      // PID reuse: the recorded process is gone; the fresh birth is a new one.
      this.records.delete(pid)
      record = undefined
    }
    if (record === undefined) {
      if (!createRecord) return undefined
      record = {
        pid,
        identity: observed.identity,
        // Zero until this request's validation commits its revision below.
        highWaterRevision: 0,
        claims: new Map(),
        handedOff: false,
      }
    }
    if (record.handedOff) {
      throw handoffInvalid('this process completed a reexec handoff and may not acquire again')
    }
    this.validateClaimState(record, cut)
    return record
  }

  /** The shared revision/keep validation applied to local process records and
   *  remote lease records alike. */
  private validateClaimState(record: AllocationClaimState, cut: { readonly revision: number; readonly keep: readonly number[] }): void {
    if (cut.revision <= record.highWaterRevision) {
      throw new RemoteError(
        'session/allocation-stale',
        `Session allocation refused: revision ${cut.revision} is not newer than ${record.highWaterRevision}`,
        { revision: cut.revision },
      )
    }
    const keep = new Set(cut.keep)
    for (const token of keep) {
      if (!record.claims.has(token)) {
        throw new RemoteError(
          'session/allocation-claim-invalid',
          `Session allocation refused: claim ${token} was never acquired by this process`,
          { revision: token },
        )
      }
    }
  }

  /** Commit one validated cut's shared claim state. */
  private commitClaimState(record: AllocationClaimState, cut: { readonly revision: number; readonly keep: readonly number[] }): void {
    const keep = new Set(cut.keep)
    record.highWaterRevision = cut.revision
    for (const token of [...record.claims.keys()]) {
      if (!keep.has(token)) record.claims.delete(token)
    }
  }

  /** Commit one validated local cut: publish the record, advance the
   *  high-water mark, and revoke every own claim not named in `keep`. */
  private commitCut(record: SessionAllocationRecord, cut: SessionAllocationClaimCut): void {
    if (record.handedOff) throw handoffInvalid('this process completed a reexec handoff and may not acquire again')
    this.commitClaimState(record, cut)
    this.records.set(record.pid, record)
  }

  /** Lazily reclaim recorded processes that are proven gone. Never scans the
   *  whole process table; reads only already-registered pids and keeps
   *  `unknown`. */
  private reapOtherProcesses(callerPid: number): void {
    for (const [pid, record] of [...this.records]) {
      if (pid === callerPid) continue
      if (classifyAllocationRecord(record, this.readProcess) === 'dead') this.records.delete(pid)
    }
  }

  /** Whether another live owner (local process or remote lease) currently
   *  claims this exact Session. */
  private isClaimedByAnother(sessionId: string, caller: AllocationOwnerRef): boolean {
    for (const [pid, record] of this.records) {
      if (caller.kind === 'pid' && pid === caller.pid) continue
      for (const claimed of record.claims.values()) {
        if (claimed === sessionId) return true
      }
    }
    for (const [leaseId, record] of this.leaseRecords) {
      if (caller.kind === 'lease' && leaseId === caller.leaseId) continue
      for (const claimed of record.claims.values()) {
        if (claimed === sessionId) return true
      }
    }
    return false
  }

  /** The first candidate not claimed by another owner (own claims do not
   *  exclude). An all-claimed list is legal and means "create a new one". */
  private firstFreeCandidate(candidateIds: readonly string[], caller: AllocationOwnerRef): string | undefined {
    for (const candidate of candidateIds) {
      if (!this.isClaimedByAnother(candidate, caller)) return candidate
    }
    return undefined
  }

  /** Validate that the REAL kernel parent is alive, matches its recorded birth,
   *  is not handed off, and still claims this exact Session. No mutation. */
  private validateHandoffParent(request: SessionAllocationReserve): number {
    const child = request.identity
    // The parent relationship is read from the FRESH kernel observation, never
    // from the claimed wire fields: `sameKernelProcess` proves the birth but
    // deliberately does not compare ppid/parentUniqueId, so a spoofed claimed
    // parent must never name another window's record.
    const childObservation = this.readProcess(child.pid)
    if (childObservation.kind !== 'alive'
      || sameKernelProcess(child, childObservation) !== 'same'
      || isTerminalKernelObservation(childObservation)) {
      throw handoffInvalid('the calling process is not its live claimed kernel birth')
    }
    const observedChild = childObservation.identity
    if (observedChild.platform === 'win32') {
      throw handoffInvalid('Client reload handoff is not available on Windows')
    }
    const parentPid = observedChild.ppid
    if (!Number.isSafeInteger(parentPid) || parentPid <= 0 || parentPid === observedChild.pid) {
      throw handoffInvalid('the calling process has no provable parent process')
    }
    const parentRecord = this.records.get(parentPid)
    if (parentRecord === undefined) throw handoffInvalid('the parent process holds no allocation record')
    if (parentRecord.handedOff) throw handoffInvalid('the parent process already completed a handoff')
    const observation = this.readProcess(parentPid)
    if (sameKernelProcess(parentRecord.identity, observation) !== 'same' || isTerminalKernelObservation(observation)) {
      throw handoffInvalid('the parent process is not the live recorded instance')
    }
    if (observedChild.platform === 'darwin') {
      const parentIdentity = parentRecord.identity
      if (parentIdentity.platform !== 'darwin' || parentIdentity.uniqueId !== observedChild.parentUniqueId) {
        throw handoffInvalid('the recorded parent is not the caller\'s kernel parent')
      }
    }
    const holdsSession = [...parentRecord.claims.values()].includes(request.sessionId)
    if (!holdsSession) throw handoffInvalid('the parent process holds no claim on this Session')
    return parentPid
  }

  /** The ONE synchronous handoff commit: register the child token, remove the
   *  parent's tokens for this Session, mark the parent handed off. */
  private commitHandoff(request: SessionAllocationReserve, caller: SessionAllocationRecord, parentPid: number): void {
    const parentRecord = this.records.get(parentPid)
    if (parentRecord === undefined) throw handoffInvalid('the parent process holds no allocation record')
    caller.claims.set(request.revision, request.sessionId)
    for (const [token, sessionId] of [...parentRecord.claims]) {
      if (sessionId === request.sessionId) parentRecord.claims.delete(token)
    }
    parentRecord.handedOff = true
  }
}
