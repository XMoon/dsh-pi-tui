/**
 * The application Task-source bridge: composes the Remote Task Center
 * semantic read sources from the Remote application graph.
 *
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/task-source
 */

import type { TaskSurfaceRead } from '../surface/runtime.ts'
import type { RemoteApplicationSources } from '../application-runtime.ts'

/** The narrow values the Task-source bridge composes; one cohesive lifetime. */
export interface TaskSourceDeps {
  /** The Remote Task sources. */
  readonly remoteSources: RemoteApplicationSources
  /** The current owner's session id (the ownership core's authority). */
  readonly currentSessionId: () => string | undefined
  /** The ownership generation (the Task read key's currentness half). */
  readonly generation: () => number
  /** The cleaned-up latch read (a retired runner owns no Task read key). */
  readonly isCleanedUp: () => boolean
}

/** The composition-facing Task read the root hands to the surface owner. */
export interface TaskSource {
  readonly taskRead: TaskSurfaceRead
}

/**
 * Compose the Remote Task read source.
 */
export function createTaskSource(deps: TaskSourceDeps): TaskSource {
  const { remoteSources, currentSessionId, generation, isCleanedUp } = deps

  const taskReadKey = (): string | undefined => {
    const sessionId = currentSessionId()
    return isCleanedUp() || sessionId === undefined ? undefined : `${generation()}:${sessionId}`
  }
  const taskRead: TaskSurfaceRead = {
    currentKey: taskReadKey,
    currentSessionId,
    readTask: () => {
      const sessionId = currentSessionId()
      return sessionId === undefined
        ? Promise.resolve(undefined)
        : remoteSources.task.readDescendants(sessionId)
    },
    // The official Client current-activity fact, read at COMMIT time from
    // the Session LIST (no descendant binding is borrowed or retained) —
    // never the durable catalog presence.
    activityOf: (childId) => remoteSources.task.activityOf(childId),
  }

  return { taskRead }
}
