/**
 * ModelSelectionOwner (A5b-3, plan §A5b-3): the ONE owner of the live-Session
 * model-selection presentation state — the in-flight "selecting" marker and
 * the TUI-only selection facade.
 *
 * The module is deliberately neutral: it imports no Host agent/session package
 * and performs no Host lookup. The selection type is a generic parameter
 * bounded by the repository's structural `ModelSelectionValue`, and the exact
 * reads/writes arrive as narrow injected capabilities, so the composition root
 * instantiates this owner with the Host `ModelSelection` type.
 * @module @xmoon76/dsh-pi-tui/app/command/model-selection
 */

import type { ModelSelectionValue } from '../../domain/session/model-selection.ts'

/** The TUI-only selection facade the footer and `/model` read. DSH 0.2.2 owns
 *  the Agent's durable selection (`AgentModel` + the `modelSelection`
 *  projection), so this shape is a presentation facade, NOT an installable
 *  Host ref: nothing hands it to an Agent context. */
export interface SelectionRef<Selection> {
  current: Selection | undefined
  assembled: undefined
}

/** The narrow capabilities the model-selection owner consumes. */
export interface ModelSelectionDeps<Selection extends ModelSelectionValue> {
  /** The live agent of the current owner, or undefined (Remote Client). */
  readonly liveAgent: () => unknown
  /** The current ownership generation (the marker fence). */
  readonly generation: () => number
  /** The persisted Host default selection (read-only display fallback). */
  readonly currentDefault: () => Selection | undefined
  /** The exact live Agent's selection (the live base read). */
  readonly currentOf: (agent: unknown) => Selection | undefined
  /** Write one live Agent's selection (the facade write path). */
  readonly setCurrentOf: (agent: unknown, next: Selection | undefined) => void
}

/** The model-selection owner as the rest of the application consumes it. */
export interface ModelSelectionOwner<Selection extends ModelSelectionValue> {
  /** The TUI-only selection facade (never installed into an Agent context). */
  readonly selected: SelectionRef<Selection>
  /** The in-flight Session selection marker (live sessions). */
  setPending(selection: Selection | undefined, token?: number, status?: 'pending' | 'unresolved'): void
  /** The owned in-flight marker for the CURRENT generation. */
  currentMarker(): { readonly selection: Selection; readonly status: 'pending' | 'unresolved' } | undefined
  /** The persisted default selection (read-only display fallback). */
  currentDefault(): Selection | undefined
  /** The exact live Agent's selection. */
  currentOf(agent: unknown): Selection | undefined
}

/** Create the model-selection owner (plan §A5b-3). */
export function createModelSelectionOwner<Selection extends ModelSelectionValue>(
  deps: ModelSelectionDeps<Selection>,
): ModelSelectionOwner<Selection> {
  /** TUI-only facade; it is NEVER installed into an Agent context. */
  const selected: SelectionRef<Selection> = {
    get current(): Selection | undefined {
      const agent = deps.liveAgent()
      return agent === undefined
        ? deps.currentDefault()
        : deps.currentOf(agent)
    },
    set current(next: Selection | undefined) {
      deps.setCurrentOf(deps.liveAgent(), next)
    },
    assembled: undefined,
  }

  /** The in-flight Session model selection the footer reports as
   *  `selecting`; the display itself always follows the authoritative
   *  Session selection, never this request. */
  let pendingModelSelection: {
    readonly generation: number
    readonly selection: Selection
    readonly token: number
    readonly status: 'pending' | 'unresolved'
  } | undefined

  const setModelSelectionPending = (
    selection: Selection | undefined,
    token?: number,
    status: 'pending' | 'unresolved' = 'pending',
  ): void => {
    if (selection === undefined) {
      // Only the operation that OWNS the marker may clear it: an older
      // completion must never wipe a newer operation's `(selecting…)`.
      if (token !== undefined && pendingModelSelection !== undefined && pendingModelSelection.token !== token) return
      pendingModelSelection = undefined
      return
    }
    pendingModelSelection = { generation: deps.generation(), selection, token: token ?? 0, status }
  }

  /** The owned in-flight marker for the CURRENT generation (status included),
   *  so the footer can distinguish `selecting…` from an explicit `unconfirmed`
   *  unresolved state (v2 §0.3.2). */
  const currentModelSelectionMarker = ():
    { readonly selection: Selection; readonly status: 'pending' | 'unresolved' } | undefined => {
    return pendingModelSelection !== undefined && pendingModelSelection.generation === deps.generation()
      ? { selection: pendingModelSelection.selection, status: pendingModelSelection.status }
      : undefined
  }

  return {
    selected,
    setPending: setModelSelectionPending,
    currentMarker: currentModelSelectionMarker,
    currentDefault: () => deps.currentDefault(),
    currentOf: (agent) => deps.currentOf(agent),
  }
}
