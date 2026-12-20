/**
 * ONE active-surface scope/writer authority shared by composition-root
 * owners (`permissionCycle`, the local shell, and the queue manager).
 *
 * The mounted Side surface owns the display while active: its scope is the
 * only current scope, main scopes and old Side scopes are stale, and every
 * writer/interrupt admission must resolve through the active surface's own
 * fence. Without a Side the main Session authority is unchanged.
 *
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/active-surface-scope
 */

import {
  SessionScopeSupersededError,
  type LiveSessionScope,
  type SessionScopeAuthority,
} from '../session/scope.ts'
import type { WriteOutcome } from '../../runtime/session-writer-port.ts'

/** The mounted Side surface's scope/currentness/writer surface. */
export interface ActiveSideScopeSource {
  isActive(): boolean
  ownsScope(scope: LiveSessionScope): boolean
  isScopeCurrent(scope: LiveSessionScope): boolean
  captureLiveScope(): LiveSessionScope | undefined
  withScopeWriter<T>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T>
  interrupt(): Promise<WriteOutcome<undefined>>
}

export interface ActiveSurfaceScopeDeps {
  readonly side: () => ActiveSideScopeSource | undefined
  readonly mainScope: SessionScopeAuthority
  readonly requireMainLiveScope: () => LiveSessionScope
  readonly main: {
    withWriter<T>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T>
    interrupt(scope: LiveSessionScope): Promise<WriteOutcome<undefined>>
  }
}

export interface ActiveSurfaceScope {
  capture(): LiveSessionScope | undefined
  require(): LiveSessionScope
  isCurrent(scope: LiveSessionScope): boolean
  /** Run a write on the active surface; `main` overrides the main writer
   *  section (the shell submit uses its own shell-writer section). */
  withWriter<T>(
    scope: LiveSessionScope,
    task: () => Promise<T> | T,
    main?: () => Promise<T>,
  ): Promise<T>
  interrupt(scope: LiveSessionScope): Promise<WriteOutcome<undefined>>
}

/** Resolve an already-dispatched sessionId against the active surface. The
 *  Side owns writes while displayed; a main-scoped target is valid only when
 *  no Side is active and it still equals the live main Session id. */
export function resolveActiveSurfaceWriterTarget<T extends { readonly sideSessionId: string }>(
  side: T | undefined,
  sessionId: string,
  mainSessionId: string | undefined,
): T | undefined {
  if (side !== undefined) {
    if (side.sideSessionId !== sessionId) throw new SessionScopeSupersededError()
    return side
  }
  if (sessionId !== mainSessionId) throw new SessionScopeSupersededError()
  return undefined
}

export function createActiveSurfaceScope(deps: ActiveSurfaceScopeDeps): ActiveSurfaceScope {
  const activeSide = (): ActiveSideScopeSource | undefined => deps.side()

  return {
    capture: () => {
      const side = activeSide()
      if (side?.isActive() === true) return side.captureLiveScope()
      return deps.mainScope.captureLive()
    },
    require: () => {
      const side = activeSide()
      if (side?.isActive() === true) {
        const scope = side.captureLiveScope()
        if (scope === undefined) throw new SessionScopeSupersededError()
        return scope
      }
      return deps.requireMainLiveScope()
    },
    isCurrent: (scope) => {
      const side = activeSide()
      if (side?.ownsScope(scope) === true) return side.isScopeCurrent(scope)
      if (side?.isActive() === true) return false
      return deps.mainScope.isCurrent(scope)
    },
    withWriter: (scope, task, main) => {
      const side = activeSide()
      if (side?.ownsScope(scope) === true) return side.withScopeWriter(scope, task)
      if (side?.isActive() === true || !deps.mainScope.isCurrent(scope)) {
        return Promise.reject(new SessionScopeSupersededError())
      }
      return main !== undefined ? main() : deps.main.withWriter(scope, task)
    },
    interrupt: (scope) => {
      const side = activeSide()
      if (side?.ownsScope(scope) === true) return side.interrupt()
      if (side?.isActive() === true || !deps.mainScope.isCurrent(scope)) {
        return Promise.reject(new SessionScopeSupersededError())
      }
      return deps.main.interrupt(scope)
    },
  }
}
