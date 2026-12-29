/**
 * Remote side-conversation view source: the Remote implementation of the
 * SideViewSource contract. A side conversation owns one explicit
 * `tuiCompanionView` Client Session reference — never `tuiMainView`, never a
 * subagent view — and hydrates through the SAME shared presentation reader,
 * live ingress and Connection generation fences as every other Remote surface.
 *
 * @module @xmoon76/dsh-pi-tui/app/remote/side-view
 */

import type { AssistantLiveInput } from '../../runtime/assistant-stream-port.ts'
import type { PresentationReadSnapshot } from '../../runtime/presentation-read-port.ts'
import type { RemoteSessionListRow } from '../../runtime/remote/session-reader-remote.ts'
import type { RemoteConnectionGenerationSource } from '../../runtime/remote/session-reader-remote.ts'
import {
  acquireCompanionViewReference,
  pinExistingGeneration,
  type RemoteRetainSource,
} from '../../runtime/remote/session-reference.ts'
import type { RemoteSessionOpenFacts } from '../../runtime/remote/session-reference.ts'
import type {
  SideSessionRowFacts,
  SideView,
  SideViewLiveSinks,
  SideViewSnapshot,
  SideViewSource,
} from '../surface/side-surface-runtime.ts'
import type { RemoteLiveIngress, RemoteLiveIngressHandle } from './live-ingress.ts'

interface RemoteSideBinding {
  readonly session: {
    getSnapshot(): {
      readonly running: boolean
      readonly openState?: 'cold' | 'loading' | 'open' | 'error'
      readonly openError?: unknown
    }
  }
  readonly eventSource?: {
    getSnapshot(): { readonly revision: number }
  }
}

interface RemoteSideSessionList {
  getSnapshot(): {
    readonly byId: Readonly<Record<string, RemoteSessionListRow | undefined>>
  }
  subscribe(listener: () => void): () => void
}

interface RemoteSideViewSessions extends RemoteRetainSource {
  binding(id: string): RemoteSideBinding | undefined
  readonly list?: RemoteSideSessionList
}

export interface RemoteSideViewSourceOptions<Event> {
  readonly sessions: unknown
  readonly reader: {
    read(sessionId: string, signal?: AbortSignal): Promise<PresentationReadSnapshot | undefined>
    loadOlder(sessionId: string, signal?: AbortSignal): Promise<PresentationReadSnapshot | undefined>
  }
  readonly liveIngress: RemoteLiveIngress
  readonly generation: RemoteConnectionGenerationSource
  readonly sideCwd: (sideSessionId: string) => string
  readonly asEvent: (event: unknown) => Event
}

function sideActivity(binding: RemoteSideBinding | undefined): 'running' | 'idle' {
  return binding?.session.getSnapshot().running === true ? 'running' : 'idle'
}

function isOpen(binding: RemoteSideBinding): boolean {
  const state = binding.session.getSnapshot().openState
  return state === undefined || state === 'open'
}

function sideOpenFailure(
  sideSessionId: string,
  openState: 'cold' | 'loading' | 'error',
  openError: unknown,
): Error {
  if (openState === 'error' && openError instanceof Error) return openError
  return new Error(
    openState === 'error'
      ? `the side session ${sideSessionId} failed to open${openError === undefined ? '' : `: ${String(openError)}`}`
      : `the side session ${sideSessionId} is not open yet (${openState})`,
  )
}

/** Build the Remote side-view source over the ONE Remote application graph. */
export function createRemoteSideViewSource<Event>(
  options: RemoteSideViewSourceOptions<Event>,
): SideViewSource<Event> {
  const sessions = options.sessions as unknown as RemoteSideViewSessions
  const { reader, liveIngress } = options
  return {
    async open(target): Promise<SideView<Event> | undefined> {
      const sideId = target.sideSessionId
      const reference = acquireCompanionViewReference(sessions, sideId, target.signal)
      try {
        await reference.ready
      } catch (error) {
        reference.release()
        if (target.signal.aborted) return undefined
        throw error
      }
      const ownedBinding = (): RemoteSideBinding | undefined => {
        const current = sessions.binding(sideId)
        return current !== undefined && current === reference.bindingIdentity ? current : undefined
      }
      if (target.signal.aborted || ownedBinding() === undefined) {
        reference.release()
        return undefined
      }
      let read: PresentationReadSnapshot | undefined
      const openFenceGeneration = options.generation.getSnapshot()
      try {
        read = await reader.read(sideId, target.signal)
      } catch (error) {
        reference.release()
        if (target.signal.aborted) return undefined
        throw error
      }
      if (target.signal.aborted) {
        reference.release()
        return undefined
      }
      const binding = ownedBinding()
      if (read === undefined || binding === undefined) {
        reference.release()
        if (target.signal.aborted) return undefined
        throw new Error(`the side session ${sideId} has no readable window`)
      }
      const opened = binding.session.getSnapshot()
      if (!isOpen(binding)) {
        reference.release()
        throw sideOpenFailure(sideId, opened.openState as 'cold' | 'loading' | 'error', opened.openError)
      }
      if (!Object.is(openFenceGeneration, options.generation.getSnapshot())
        || binding.eventSource?.getSnapshot().revision !== read.revision) {
        reference.release()
        return undefined
      }
      const hydrated = (
        snapshot: PresentationReadSnapshot,
        current: RemoteSideBinding | undefined,
      ): SideViewSnapshot<Event> => ({
        durableEvents: snapshot.durableEvents as unknown as readonly Event[],
        liveInputs: snapshot.liveInputs,
        activity: sideActivity(current),
        cwd: options.sideCwd(sideId),
        revision: snapshot.revision,
        hasMore: snapshot.hasMore,
      })
      const snapshot = hydrated(read, binding)
      let released = false
      let live: RemoteLiveIngressHandle | undefined
      return {
        sideSessionId: sideId,
        parentSessionId: target.parentSessionId,
        snapshot,
        async rehydrate(): Promise<SideViewSnapshot<Event> | undefined> {
          if (released) return undefined
          const before = ownedBinding()
          if (before === undefined || !isOpen(before)) return undefined
          const fenceGeneration = options.generation.getSnapshot()
          const next = await reader.read(sideId)
          const current = ownedBinding()
          if (next === undefined || current === undefined || !isOpen(current)) return undefined
          if (!Object.is(fenceGeneration, options.generation.getSnapshot())) return undefined
          if (current.eventSource?.getSnapshot().revision !== next.revision) return undefined
          const nextSnapshot = hydrated(next, current)
          return {
            ...nextSnapshot,
            commit: (write: () => void): boolean => {
              if (released) return false
              if (!Object.is(fenceGeneration, options.generation.getSnapshot())) return false
              const bindingNow = ownedBinding()
              if (bindingNow === undefined || bindingNow !== current || !isOpen(bindingNow)) return false
              if (bindingNow.eventSource?.getSnapshot().revision !== next.revision) return false
              if (live !== undefined && !live.refoldEligible(next.revision)) return false
              write()
              if (live === undefined) return true
              return live.acknowledgeWindowRefold({
                generation: fenceGeneration,
                binding: current,
                revision: next.revision,
              })
            },
          }
        },
        async loadOlder(): Promise<void> {
          if (released) return
          const before = ownedBinding()
          if (before === undefined || !isOpen(before)) return
          const fenceGeneration = options.generation.getSnapshot()
          if (fenceGeneration === undefined) return
          await reader.loadOlder(sideId)
        },
        currentActivity: (): 'running' | 'idle' => sideActivity(ownedBinding()),
        subscribe(sinks: SideViewLiveSinks<Event>): { dispose(): void } | undefined {
          if (released) return undefined
          const handle = liveIngress.subscribe(sideId, {
            onDurableEvent: (_id, event) => sinks.onDurableEvent(options.asEvent(event)),
            onLiveInput: (input: AssistantLiveInput) => sinks.onLiveInput(input),
            onWindowRefoldRequired: () => sinks.onWindowRefoldRequired(),
            onSessionSnapshotChanged: () => sinks.onSessionSnapshotChanged(),
            onProjectionsChanged: (_id, changedKeys) => sinks.onProjectionsChanged(changedKeys),
          }, {
            revision: read.revision,
            transportToken: { generation: openFenceGeneration, binding },
          })
          live = handle
          return {
            dispose: (): void => {
              handle.dispose()
              if (live === handle) live = undefined
            },
          }
        },
        release: (): void => {
          if (released) return
          released = true
          live?.dispose()
          live = undefined
          reference.release()
        },
      }
    },
    pinGeneration(sessionId) {
      const pinned = pinExistingGeneration(sessions, sessionId)
      if (pinned === undefined) return undefined
      return { release: pinned.release }
    },
    async withTransientOperationReference<T>(
      sessionId: string,
      signal: AbortSignal,
      task: () => Promise<T> | T,
    ): Promise<T> {
      const reference = acquireCompanionViewReference(sessions, sessionId, signal)
      try {
        await reference.ready
        signal.throwIfAborted()
        return await task()
      } finally {
        reference.release()
      }
    },
    sessionRow(sessionId): SideSessionRowFacts | undefined {
      const row = sessions.list?.getSnapshot().byId[sessionId]
      if (row === undefined) return undefined
      return {
        running: row.running,
        ...(row.origin === undefined ? {} : { origin: row.origin }),
        ...(row.title === undefined ? {} : { title: row.title }),
      }
    },
    subscribeSessions(listener): () => void {
      return sessions.list?.subscribe(listener) ?? (() => {})
    },
  }
}
