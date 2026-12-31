/**
 * The AppActionDispatcher (plan §9): the semantic routing layer between a
 * resolved action and the Host's business methods.
 *
 * ```text
 * the resolver decides what the input MEANS
 * the dispatcher decides how it EXECUTES
 * ```
 *
 * The dispatcher NEVER re-implements business state — it calls the Host
 * methods (submitDraft, steerDraft, …) which already own the guards. A
 * host method returns `true` when it consumed the key, `false` when the
 * key must fall through (e.g. pasteMedia without a clipboard handler).
 * @module @xmoon76/dsh-pi-tui/tui/keybindings/action-dispatcher
 */

import type { KeyId } from '@xmoon76/pi-tui'
import type { ComposerSubmitRequest } from '../../tui-app.ts'
import type { AppKeybindingId } from './types.ts'

/** The Host business surface the dispatcher routes to. Every method
 * returns whether the key was consumed (false lets the input fall through
 * to the editor/plugin stages). */
export interface AppActionHost {
  /** Submit the draft with the request the action carries: the two composer
   * gestures resolve through the busy-Enter policy, `explicit-queue` is the
   * public queue action. */
  submitDraft(request?: ComposerSubmitRequest): boolean
  /** Steer the running agent with the draft. */
  steerDraft(): boolean
  /** Pull queued input back into the editor. */
  dequeueDraft(): boolean
  /** Interrupt the current activity (the Esc path). */
  interruptActivity(): boolean
  /** Request TUI exit for the resolved effective key. */
  requestExit(key: KeyId): boolean
  /** Open the transcript search overlay. */
  openTranscriptSearch(): boolean
  /** Open the rendered-view transcript search overlay. */
  openTranscriptViewSearch(): boolean
  /** Return the transcript presentation to the live tail. */
  jumpLatest(): boolean
  /** Close the transcript search overlay. */
  closeTranscriptSearch(): boolean
  /** Jump to the next search match. */
  searchNext(): boolean
  /** Jump to the previous search match. */
  searchPrevious(): boolean
  /** Toggle the transcript/tool expansion master switch. */
  toggleTranscriptExpand(): boolean
  /** Toggle thinking visibility. */
  toggleThinking(): boolean
  /** Toggle fullscreen mode. */
  toggleFullscreen(): boolean
  /** Toggle the todo panel. */
  toggleTodo(): boolean
  /** Cycle the permission preset. */
  cyclePermission(): boolean
  /** Toggle between the main conversation and the latest side conversation. */
  sideToggle(): boolean
  /** Toggle inherited history folding in the active side conversation. */
  sideToggleInheritedHistory(): boolean
  /** Open the external editor with the current draft. */
  openExternalEditor(): boolean
  /** Paste media from the clipboard (false = no handler, fall through). */
  pasteMedia(): boolean
  /** Open the task browser. */
  openTasks(): boolean
  /** Open the per-occurrence queued-message manager. */
  openQueueManager(): boolean
  /** Open the Main Session Worktree controls. */
  openWorktree(): boolean
  /** Open the input-history search panel. */
  openHistorySearch(): boolean
  /** Dismiss settled user-shell cards. */
  dismissSettledShell(): boolean
  /** Select the next published visual of the current transcript window. */
  selectNextVisual(): boolean
  /** Copy the selected published visual's exact payload. */
  copySelectedVisual(): boolean
  /** Open the selected published SVG in the leased viewer. */
  openSelectedVisual(): boolean
}

/** The semantic action → Host method router. */
export class AppActionDispatcher {
  private readonly host: AppActionHost

  constructor(host: AppActionHost) {
    this.host = host
  }

  /** Dispatch one resolved action. Returns whether the key was consumed.
   * @param action - the resolved semantic action.
   * @param key - the effective key that resolved. Exit confirmation owns
   *   same-key semantics at the TuiApp ingress; an absent key is invalid. */
  dispatch(action: AppKeybindingId, key?: KeyId): boolean {
    switch (action) {
      case 'app.input.submit':
        return this.host.submitDraft('enter')
      case 'app.input.submitAccelerated':
        return this.host.submitDraft('accelerated')
      case 'app.input.queue':
        // The DEPRECATED fixed-queue action (no default key): a stored remap
        // keeps queueing — never the accelerated opposite.
        return this.host.submitDraft('explicit-queue')
      case 'app.input.steer':
        return this.host.steerDraft()
      case 'app.input.dequeue':
        return this.host.dequeueDraft()
      case 'app.agent.interrupt':
        return this.host.interruptActivity()
      case 'app.exit.request':
        // Never fabricate a key for a key-sensitive exit request. The host
        // ingress treats an absent identity as consumed but non-exiting.
        if (key === undefined) return true
        return this.host.requestExit(key)
      case 'app.transcript.search':
        return this.host.openTranscriptSearch()
      case 'app.transcript.search.view':
        return this.host.openTranscriptViewSearch()
      case 'app.transcript.search.scope':
        return true
      case 'app.transcript.jumpLatest':
        return this.host.jumpLatest()
      case 'app.transcript.search.next':
        return this.host.searchNext()
      case 'app.transcript.search.previous':
        return this.host.searchPrevious()
      case 'app.transcript.search.close':
        return this.host.closeTranscriptSearch()
      case 'app.transcript.toggleExpand':
        return this.host.toggleTranscriptExpand()
      case 'app.transcript.toggleThinking':
        return this.host.toggleThinking()
      case 'app.transcript.toggleFullscreen':
        return this.host.toggleFullscreen()
      case 'app.todo.toggle':
        return this.host.toggleTodo()
      case 'app.permission.cycle':
        return this.host.cyclePermission()
      case 'app.side.toggle':
        return this.host.sideToggle()
      case 'app.side.toggleInheritedHistory':
        return this.host.sideToggleInheritedHistory()
      case 'app.editor.external':
        return this.host.openExternalEditor()
      case 'app.clipboard.pasteMedia':
        return this.host.pasteMedia()
      case 'app.tasks.open':
        return this.host.openTasks()
      case 'app.queue.open':
        return this.host.openQueueManager()
      case 'app.worktree.open':
        return this.host.openWorktree()
      case 'app.history.search':
        return this.host.openHistorySearch()
      case 'app.shell.dismissSettled':
        return this.host.dismissSettledShell()
      case 'app.visual.selectNext':
        return this.host.selectNextVisual()
      case 'app.visual.copySelected':
        return this.host.copySelectedVisual()
      case 'app.visual.openSelected':
        return this.host.openSelectedVisual()
      // Reserved session/model actions have no host wiring yet (plan §3.2):
      // resolving one is a no-op (the key is consumed — the user bound it
      // deliberately, and a silent fall-through would be surprising).
      case 'app.session.open':
      case 'app.session.new':
      case 'app.session.resume':
      case 'app.model.open':
        return true
      // Focused-component actions never reach the HOST dispatcher (their
      // components own them); a stray resolution is a no-op.
      case 'question.confirm':
      case 'question.cancel':
      case 'question.previous':
      case 'question.next':
      case 'question.cursorUp':
      case 'question.cursorDown':
      case 'question.pageUp':
      case 'question.pageDown':
      case 'question.toggleExpand':
      case 'question.toggleSelection':
      case 'interaction.navigateWorkspace':
      case 'interaction.togglePeek':
      case 'interaction.copyMarkdown':
      case 'tasks.open':
      case 'tasks.open.fullscreen':
      case 'tasks.search.enter':
      case 'tasks.search.exit':
      case 'tasks.scope.toggle':
      case 'tasks.tab.next':
      case 'tasks.tab.previous':
      case 'tasks.type.filter':
      case 'tasks.jobs.toggleHistory':
      case 'tasks.tree.expand':
      case 'tasks.tree.collapse':
      case 'tasks.stop':
      case 'tasks.refresh':
      case 'tasks.confirm':
      case 'tasks.cancel':
      case 'tasks.cursorUp':
      case 'tasks.cursorDown':
      case 'tasks.pageUp':
      case 'tasks.pageDown':
      case 'tasks.cycleType':
      case 'tasks.interrupt':
        return true
    }
  }
}
