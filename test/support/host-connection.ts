/**
 * The Host Context's Connection handle. The installed Client package augments
 * the same `Context.connection` property with its own client handle, so Host-
 * side tests read the Host handle through reflect with the Host type.
 */
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'

export function hostConnection(context: { readonly reflect: { get(name: string): unknown } }): HostConnectionHandle {
  return context.reflect.get('connection') as HostConnectionHandle
}
