import { SupersededReadError } from '../read-error.ts'
import type {
  HostShellCompletionOutcome,
  HostShellCompletionPort,
  HostShellCompletionRequest,
  HostShellCompletionTarget,
  HostShellPathLiteralDialect,
} from '../host-shell-completion-port.ts'
import { parseHostShellCompletionOutcome, type PiTuiHostUserShellNamespace } from './pi-tui-host-user-shell-contract.ts'
import type { RemoteConnectionGenerationSource } from './session-reader-remote.ts'

/** One read-only completion call through the same authenticated Host namespace as Shell execution. */
export class RemoteHostShellCompletionPort implements HostShellCompletionPort {
  /** The literal-path grammar of the AUTHENTICATED Host shell, projected from
   *  the Host identity by the split-Client composition. No default is derived
   *  from the Client OS; an in-process POSIX qualification caller that omits
   *  it keeps the historical Bash behavior. */
  readonly pathLiteralDialect: HostShellPathLiteralDialect
  private readonly namespace: PiTuiHostUserShellNamespace
  private readonly generation: RemoteConnectionGenerationSource

  constructor(
    namespace: PiTuiHostUserShellNamespace,
    generation: RemoteConnectionGenerationSource,
    pathLiteralDialect: HostShellPathLiteralDialect = 'bash',
  ) {
    this.namespace = namespace
    this.generation = generation
    this.pathLiteralDialect = pathLiteralDialect
  }

  async complete(input: {
    readonly target: HostShellCompletionTarget
    readonly request: HostShellCompletionRequest
    readonly signal: AbortSignal
  }): Promise<HostShellCompletionOutcome> {
    input.signal.throwIfAborted()
    // Only a live Session dispatches: the sessionless workspace/unselected
    // scopes dispatch NOTHING (no Host read, no fabricated empty answer and
    // no Client-only fallback; the legacy `local/3` endpoint stays on Host).
    if (input.target.kind !== 'session') {
      return { kind: 'unavailable', reason: 'Host shell completion requires a live Session' }
    }
    const captured = this.generation.getSnapshot()
    if (captured === undefined) return { kind: 'unavailable', reason: 'the Client is not connected to a Host' }
    const current = (): boolean => Object.is(captured, this.generation.getSnapshot())
    let result
    try {
      result = await this.namespace.complete(input.target.sessionId, input.request, input.signal)
    } catch (error) {
      if (!current()) throw new SupersededReadError('Host shell completion superseded')
      throw error
    }
    input.signal.throwIfAborted()
    if (!current()) throw new SupersededReadError('Host shell completion superseded')
    if (!result.ok) return { kind: 'unavailable', reason: result.error.message }
    return parseHostShellCompletionOutcome(result.value)
  }
}
