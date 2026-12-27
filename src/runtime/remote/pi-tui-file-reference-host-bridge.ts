/**
 * The Remote Host-side bridge for the private `piTuiFileReferences/list`
 * endpoint (TS8-HF1): a CONSTRUCTION/ADAPTATION seam ONLY.
 *
 * Session references delegate to the official live Agent provider and the
 * Host's own scoped discovery. No Session or Agent is created for workspace
 * discovery.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/pi-tui-file-reference-host-bridge
 */

import {
  HostDiscoveryDriver,
  hostPathQueryEnvironment,
} from './file-completion/host-discovery.ts'
import {
  listPiTuiHostFileReferences,
  type FileReferencesServiceLike,
  type LiveAgentLike,
  type WorkingDirectoryServiceLike,
} from './host-file-augmentation.ts'
import type { HostFileListResult } from '../host-file-port.ts'

export type { FileReferencesServiceLike, LiveAgentLike, WorkingDirectoryServiceLike } from './host-file-augmentation.ts'

/** The Host facts the bridge answers with. The composition supplies them from
 * the running Host Context; no Client fact participates. */
export interface PiTuiHostFileReferenceBridgeDeps {
  /** The exact live Host Agent for one Session identity (undefined when gone). */
  readonly agentFor: (sessionId: string) => LiveAgentLike | undefined
  /** The official Host file-reference provider (undefined while unmounted). */
  readonly official: () => FileReferencesServiceLike | undefined
  /** The Host's fd/fdfind executable for the scoped discovery: `undefined`
   *  probes the Host PATH, `null` forces the bounded fallback (deterministic
   *  tests), a string pins one finder. */
  readonly fdPath?: string | null | undefined
  /** The Host Session directory owner (`ctx.workingDirectory`): the scoped
   *  discovery resolves the Host Agent's EFFECTIVE directory through it.
   *  Absent = the immutable header cwd remains the scope read. */
  readonly workingDirectory?: () => WorkingDirectoryServiceLike | undefined
}

/** The private Remote method's Host-side implementation. */
export interface PiTuiHostFileReferenceRuntime {
  list(sessionId: string, query: string, signal: AbortSignal): Promise<HostFileListResult>
}

/**
 * Bind the private Remote method to the Host-scoped completion authority.
 * The Host finder is resolved ONCE for the runtime's lifetime (it is a pure
 * PATH pin; a later PATH change is not a Host completion fact).
 */
export function createPiTuiHostFileReferenceRuntime(
  deps: PiTuiHostFileReferenceBridgeDeps,
): PiTuiHostFileReferenceRuntime {
  const driver = new HostDiscoveryDriver(deps.fdPath)
  const environment = hostPathQueryEnvironment()
  return {
    async list(sessionId, query, signal) {
      signal.throwIfAborted()
      const agent = deps.agentFor(sessionId)
      if (agent === undefined) {
        return { kind: 'unavailable', reason: 'the requested Session has no live Host Agent' }
      }
      return await listPiTuiHostFileReferences(agent, query, signal, {
        official: deps.official(),
        driver,
        environment,
        workingDirectory: deps.workingDirectory?.(),
      })
    },
  }
}
