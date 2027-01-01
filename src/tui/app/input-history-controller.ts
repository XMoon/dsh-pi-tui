/**
 * Input-history controller: owns the TuiApp's process recall reference
 * (`memoryRecall`) and the live Ctrl+R History optional-seat panel/lease state
 * (`historyPanel`, `historyLease`), plus the recall-mirror and History token
 * logic. Owned by the TUI surface (`src/tui-app.ts` facade).
 *
 * The host (TuiApp) keeps the History panel/optional-seat transaction, chrome
 * measurement, clipboard/owned-task settlement and recall-root wiring; this
 * controller reads those live through the narrow `InputHistoryHost` queries
 * and caches none of them. Construction stores the host reference and the
 * field values only: no host query, editor call, recall call, listener, timer
 * or callback runs here.
 * @module @xmoon76/dsh-pi-tui/tui/app/input-history-controller
 */

import type { HistoryPanel } from '../panels/history-panel.ts'
import type { TuiEditor } from '../interaction/tui-editor.ts'

/** Structural subset of the injected process recall root; declared locally so
 *  the controller imports no client/runtime/env module. */
export interface InputRecallMemory {
  snapshot(): readonly string[]
  remember(text: string, officialRequestId?: string): void
  revokeDirectory(): boolean
}

/** Immutable construction inputs. */
export interface InputHistoryConfig {
  /** The Client root's process recall memory; the editor stack mirrors it. */
  readonly memoryRecall?: InputRecallMemory
}

/** The narrow live host facts the input-history controller needs. Every query
 *  is evaluated at call time and cached nowhere; none is invoked at construction. */
export interface InputHistoryHost {
  /** Live disposal latch (`TuiApp.disposed`). Never cached. */
  isDisposed(): boolean
  /** Live host TuiEditor sink; the real object is read once per recall restore
   *  and every editor method is invoked on it (receiver identity and onChange
   *  channel preserved). Never cached across calls. */
  editor(): TuiEditor
  /** True unless events.shouldRememberInput explicitly refuses (`=== false`). */
  rememberAllowed(text: string): boolean
  /** True iff the optional-seat record for this exact panel is defined, active,
   *  not finalized and its captured subject is current. */
  optionalSeatIsLiveFor(panel: HistoryPanel): boolean
}

export class InputHistoryController {
  private readonly host: InputHistoryHost
  /** The Client root's process recall memory; the editor stack mirrors it. */
  private readonly memoryRecall: InputRecallMemory | undefined
  /** The Ctrl+R input-history panel, while one is open. Phase 3B / B3-A: it is
   * the ONE optional editor-seat tenant (no overlay, no second screen). */
  private historyPanel: HistoryPanel | undefined
  /** The ONE lease `tryOpenOptionalSeatTenant` returned for the open History
   * panel (the only close path; it owns the panel disposal). */
  private historyLease: { close(): void } | undefined

  /** Stores the host reference and initializes the owned fields only: no host
   *  query, editor call, recall call, listener, timer or callback runs here. */
  constructor(host: InputHistoryHost, config: InputHistoryConfig = {}) {
    this.host = host
    this.memoryRecall = config.memoryRecall
    this.historyPanel = undefined
    this.historyLease = undefined
  }

  /** Record a submitted line into the injected process recall and mirror it
   * into the editor stack. The host may REFUSE via `shouldRememberInput` (e.g.
   * a multimodal draft whose placeholders die with their drafts — recalling it
   * would re-send dead placeholders as plain text). */
  rememberInput(text: string): void {
    const trimmed = text.trim()
    if (trimmed === '') return
    if (!this.host.rememberAllowed(text)) return
    if (this.memoryRecall === undefined) return
    this.memoryRecall.remember(trimmed)
    // The root may evict an older candidate when its bounded window is full;
    // never unshift an independent editor row that the authoritative root no
    // longer projects.
    this.restoreEditorRecall(false)
  }

  /**
   * Re-project the injected process recall into the renderer after an
   * asynchronous same-scope seed commit. The root memory already committed the
   * new projection; this only rebuilds the disposable editor mirror and
   * restores an active browse draft.
   */
  reseedInputRecall(): void {
    if (this.memoryRecall === undefined || this.host.isDisposed()) return
    this.restoreEditorRecall(true)
  }

  /** A real recall-root scope change: replace the disposable editor mirror
   *  with the (already cleared) root projection and DROP any outgoing browse
   *  bookmark. Unlike a same-scope seed reseat this never restores the old
   *  carrier's draft. */
  resetInputRecallScope(): void {
    if (this.memoryRecall === undefined || this.host.isDisposed()) return
    this.restoreEditorRecall(false)
  }

  /** The injected process recall's newest-first projection. */
  private recallSnapshot(): readonly string[] {
    return this.memoryRecall?.snapshot() ?? []
  }

  /** Rebuild the editor's ↑/↓ stack from the injected process recall's
   *  newest-first snapshot. `addToHistory` unshifts, so the snapshot is fed
   *  oldest→newest; the authority already collapsed consecutive duplicates and
   *  applied the cap, so the editor ends up holding exactly the projection it
   *  owns. Called for a whole-context replacement (scope publish/reset) and for
   *  a live accepted rpcId merge that can remove a previously projected Host
   *  row; a non-browse settlement keeps the visible draft untouched. */
  restoreEditorRecall(restoreBrowseDraft: boolean): void {
    // A cold hydration reseed may land while the user is browsing the
    // provisional recall with their own non-empty draft. The base editor owns
    // that draft bookmark privately (and clearHistory drops it), so take the
    // host copy FIRST and restore it after the list replacement. A formal
    // owner publication must always DROP it (never restore A's draft into B).
    const editor = this.host.editor()
    const browseDraft = editor.takeHistoryBrowseDraft()
    editor.clearHistory()
    const entries = this.recallSnapshot()
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      editor.addToHistory(entries[index]!)
    }
    if (restoreBrowseDraft && browseDraft !== undefined) {
      // Lossless document restore: the raw draft may contain registry-bound
      // large-paste markers. setText() would clear the editor's paste registry
      // (turning `[paste #N …]` into literal text); setTextAndCursor() keeps
      // surviving registry entries and leaves undo/transient state alone.
      // setTextAndCursor deliberately fires no onChange, so publish the one
      // host document-change notification through the REAL onChange channel:
      // seat subscribers, widget budget, edit epoch and undo leases must see
      // the visible draft change. A mode change already fires that onChange.
      const previousMode = editor.getInputMode()
      editor.setTextAndCursor(browseDraft.text, browseDraft.cursor)
      if (browseDraft.mode === previousMode) {
        editor.onChange?.(editor.getText())
      } else {
        editor.setInputMode(browseDraft.mode)
      }
    }
  }

  /**
   * Open the EDITOR-RECALL SCOPE of the owner a commit section is publishing
   * (ordinary transition, fork adoption) or creating (the first Session). The
   * root is bound to the published carrier+Session by the application before
   * this renderer call; the renderer drops the outgoing browse bookmark and
   * rebuilds its disposable mirror from the current root projection.
   * @param _owner - the published Session's id.
   */
  beginInputHistoryScope(_owner: string | undefined): void {
    this.restoreEditorRecall(false)
  }

  /** The current recall snapshot (newest first). */
  getInputHistory(): readonly string[] {
    return this.recallSnapshot()
  }

  /** Close the history panel (Esc/Ctrl+C, accept, surface dispose). The ONE
   *  optional-seat lease owns the panel disposal. */
  closeHistorySearch(): void {
    const lease = this.historyLease
    this.historyLease = undefined
    lease?.close()
  }

  /**
   * Whether one History panel is still the LIVE, ACTIVE, VISIBLE seat tenant —
   * the token a copy settlement must re-prove before it may notify. Two facts are
   * required, and neither replaces the other: the LIFECYCLE state (unlike the
   * Job/Settings workspaces, whose lease is CLOSED when a blocking owner preempts
   * them, the Phase-3A optional tenant is deliberately PARKED, so the same panel
   * keeps existing while it is not painted — `phase` is that authority, and
   * physical focus is not consulted because a capturing overlay may hold the
   * keyboard while the tenant stays the active projected seat) AND the caller
   * SUBJECT (`record.isCurrent()`: the captured session identity is still the
   * live one — a copy started before a session switch must not report its
   * outcome over the new session).
   */
  historyTokenIsLive(panel: HistoryPanel): boolean {
    if (this.host.isDisposed() || this.historyPanel !== panel) return false
    return this.host.optionalSeatIsLiveFor(panel)
  }

  /** Live query: whether the injected recall root is present. */
  hasMemoryRecall(): boolean {
    return this.memoryRecall !== undefined
  }

  /** Record one already-admitted settlement occurrence in the root recall
   *  (optional chain when absent), without restoring the editor mirror. */
  rememberRootText(text: string, officialRequestId?: string): void {
    this.memoryRecall?.remember(text, officialRequestId)
  }

  /** Revoke temporary Directory borrowing after actual Host acceptance
   *  (optional chain when absent; the root return value is intentionally unused). */
  revokeMemoryRecallDirectory(): void {
    this.memoryRecall?.revokeDirectory()
  }

  /** The live owned History panel reference (no copy/cache). */
  currentHistoryPanel(): HistoryPanel | undefined {
    return this.historyPanel
  }

  /** Register the newly created panel at the exact open-transaction point. */
  setHistoryPanel(panel: HistoryPanel): void {
    this.historyPanel = panel
  }

  /** Store the optional-seat lease returned by the open transaction. */
  setHistoryLease(lease: { close(): void }): void {
    this.historyLease = lease
  }

  /** Clear both panel and lease only when the given panel is still current. */
  clearHistoryPanelIf(panel: HistoryPanel): void {
    if (this.historyPanel !== panel) return
    this.historyPanel = undefined
    this.historyLease = undefined
  }

  /** Clear only the optional-seat lease during final disposal pre-retirement. */
  retireHistoryLease(): void {
    this.historyLease = undefined
  }
}
