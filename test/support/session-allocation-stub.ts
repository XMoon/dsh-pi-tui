/**
 * Test-only Session-allocation ports for suites that construct the Remote
 * lifecycle directly and do not exercise the occupancy algorithm.
 *
 * `passthroughSessionAllocation` grants the requested identity without any
 * Host occupancy state (the production Host FIFO/kernel lifecycle is covered by
 * its own wire/unit tests). It is NEVER imported by `src/**` or by a test that
 * claims the real occupancy boundary.
 *
 * @module test/support/session-allocation-stub
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  readKernelProcess,
  type KernelObservation,
  type KernelProcessIdentity,
} from '../../src/runtime/native-process/identity.ts'
import type { MainSurfaceReference } from '../../src/runtime/remote/session-reference.ts'
import type {
  SessionAllocationAcquisition,
  SessionAllocationClientPort,
  SessionAllocationGrant,
} from '../../src/runtime/remote/session-allocation-port.ts'

/** Build one passthrough Client allocation port with an optional grant hook. */
export function createPassthroughSessionAllocation(options: {
  /** Inspect or override the grant one acquisition returns. */
  readonly onAcquire?: (kind: 'allocate' | 'reserve', sessionId: string) => SessionAllocationGrant | undefined
} = {}): SessionAllocationClientPort {
  let sequence = 0
  const nextClaim = (): number => {
    sequence += 1
    return sequence
  }
  return {
    beginAcquisition(signal?: AbortSignal): SessionAllocationAcquisition {
      const grant = (kind: 'allocate' | 'reserve', sessionId: string): SessionAllocationGrant => {
        signal?.throwIfAborted()
        const override = options.onAcquire?.(kind, sessionId)
        return override ?? { sessionId, claimId: nextClaim() }
      }
      return {
        async allocate(intent): Promise<SessionAllocationGrant> {
          return grant('allocate', intent.kind === 'fresh' ? intent.sessionId : String(intent.candidateIds[0] ?? 'session-passthrough'))
        },
        async reserve(sessionId: string): Promise<SessionAllocationGrant> {
          return grant('reserve', sessionId)
        },
        bind(_grant: SessionAllocationGrant, reference: MainSurfaceReference): MainSurfaceReference {
          return reference
        },
        abort(): void {},
        end(): void {},
      }
    },
    hasBoundClaim: () => true,
    holdForHandoff: () => true,
    beginRevisionGap: () => {},
    endRevisionGap: () => {},
    dispose: async () => {},
  }
}

/** The default passthrough port. */
export const passthroughSessionAllocation: SessionAllocationClientPort =
  createPassthroughSessionAllocation()

/**
 * The test process's REAL kernel identity, captured when this support module
 * loads (before any suite stubs `process.platform` for a platform-specific UI
 * path). The production Client root reads its identity itself; the in-process
 * test aggregate only needs the same real self identity.
 */
export function testSelfKernelIdentity(): KernelProcessIdentity {
  const observation = readKernelProcess(process.pid)
  if (observation.kind !== 'alive') {
    throw new Error(`test session allocation: the test process identity is unavailable (${observation.kind === 'unknown' ? observation.code : observation.kind})`)
  }
  return observation.identity
}

const capturedSelfIdentity: KernelProcessIdentity = testSelfKernelIdentity()

/** The pre-captured real self identity. */
export function capturedTestSelfIdentity(): KernelProcessIdentity {
  return capturedSelfIdentity
}


/**
 * Test-support kernel reader for the in-process Host allocation service.
 *
 * Some UI suites deliberately stub `process.platform` (for example the OSC 52
 * clipboard lane). The production Host is a separate OS process whose platform
 * never changes; this fixture Host shares the test process. This reader restores
 * the REAL platform for the duration of one kernel read only, so the allocation
 * service still validates real kernel births instead of inheriting a test stub.
 * It is a test-support dependency replacement, never production code.
 */
const realPlatform = process.platform

export function installRealKernelReader(ctx: Context): void {
  const service = ctx.get('piTuiSessionAllocation') as unknown as
    { readProcess?: (pid: number) => KernelObservation } | undefined
  if (service === undefined) return
  service.readProcess = (pid: number): KernelObservation => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
    if (descriptor?.value === realPlatform) return readKernelProcess(pid)
    Object.defineProperty(process, 'platform', { configurable: true, value: realPlatform })
    try {
      return readKernelProcess(pid)
    } finally {
      if (descriptor === undefined) delete (process as { platform?: unknown }).platform
      else Object.defineProperty(process, 'platform', descriptor)
    }
  }
}
