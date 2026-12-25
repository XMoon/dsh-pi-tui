/**
 * The Remote remote-access adapter: the semantic {@link RemoteAccessPort} over
 * the package's ONE private `piTuiRemoteAccess` Client namespace.
 *
 * It owns no network truth or cache. Its only policy is CURRENTNESS at the
 * Connection-generation boundary, aligned with `RemoteWebAccessPort`: a
 * caller-supplied `expectedGeneration` is checked before dispatch and the
 * single call is fenced against the generation it was dispatched on.
 *
 * @module @xmoon76/dsh-pi-tui/runtime/remote/remote-access-remote
 */

import { SupersededReadError } from '../read-error.ts'
import type {
  RemoteAccessLoginUrl,
  RemoteAccessLoginUrlRequest,
  RemoteAccessPort,
  RemoteAccessStatus,
} from '../remote-access-port.ts'
import type { RemoteConnectionGenerationSource } from './session-reader-remote.ts'
import type { RemoteResultLike } from './session-writer-remote.ts'

/** The private `piTuiRemoteAccess` namespace slice this adapter calls. */
export interface RemoteRemoteAccessNamespace {
  getStatus(): Promise<RemoteResultLike<RemoteAccessStatus>>
  getLoginUrl(request?: RemoteAccessLoginUrlRequest): Promise<RemoteResultLike<RemoteAccessLoginUrl>>
}

/** One official result's business value, or its refusal thrown. */
function unwrap<T>(result: RemoteResultLike<T>): T {
  if (!result.ok) throw result.error
  return result.value
}

/** The semantic remote-access port over the private Client namespace. */
export class RemoteRemoteAccessPort implements RemoteAccessPort {
  private readonly namespace: RemoteRemoteAccessNamespace | undefined
  private readonly generation: RemoteConnectionGenerationSource

  constructor(
    namespace: RemoteRemoteAccessNamespace | undefined,
    generation: RemoteConnectionGenerationSource,
  ) {
    this.namespace = namespace
    this.generation = generation
  }

  async getStatus(): Promise<RemoteAccessStatus> {
    return this.fenced('status', namespace => namespace.getStatus())
  }

  async getLoginUrl(
    request?: RemoteAccessLoginUrlRequest,
    expectedGeneration?: unknown,
  ): Promise<RemoteAccessLoginUrl> {
    if (expectedGeneration !== undefined && !Object.is(this.generation.getSnapshot(), expectedGeneration)) {
      throw new SupersededReadError('remote access link superseded: the Host generation changed before dispatch')
    }
    return this.fenced('link', namespace => namespace.getLoginUrl(request))
  }

  currentGeneration(): unknown {
    return this.generation.getSnapshot()
  }

  subscribeGeneration(listener: () => void): () => void {
    return this.generation.subscribe(listener)
  }

  private async fenced<T>(
    operation: string,
    call: (namespace: RemoteRemoteAccessNamespace) => Promise<RemoteResultLike<T>>,
  ): Promise<T> {
    const namespace = this.namespace
    if (namespace === undefined) {
      throw new Error('remote access: the piTuiRemoteAccess Remote namespace is not mounted')
    }
    const captured = this.generation.getSnapshot()
    if (captured === undefined) {
      throw new Error('remote access: the Client is not connected to a Host')
    }
    const stillCurrent = (): boolean => Object.is(captured, this.generation.getSnapshot())
    let value: T
    try {
      value = unwrap(await call(namespace))
    } catch (error) {
      if (!stillCurrent()) throw new SupersededReadError(`remote access ${operation} superseded`)
      throw error
    }
    if (!stillCurrent()) throw new SupersededReadError(`remote access ${operation} superseded`)
    return value
  }
}
