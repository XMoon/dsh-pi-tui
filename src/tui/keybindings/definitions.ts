/**
 * The single source of truth for the HOST action definitions (plan §5).
 * Every default key here MUST match current product behavior; adding a host
 * action or changing a default updates this table in the same commit. Extend
 * `RESERVED_HOST_KEYS` in `extension/internal/keybinding-registry.ts` when a
 * plugin must not claim a host default. That list is only a registration
 * guard; runtime reservation follows the effective keymap and `hostResolves`.
 *
 * Scope semantics (plan §4): the static context contract used for conflict
 * detection and diagnostics. The resolver additionally honors per-rule
 * predicates (e.g. the Task Quick last-visual-line ↓ affordance).
 * @module @xmoon76/dsh-pi-tui/tui/keybindings/definitions
 */

import type { AppKeybindingDefinition, AppKeybindingId } from './types.ts'

/**
 * The full action table. `configurable: false` marks actions whose keys
 * are Host-owned overlay/component contracts for the first version (the
 * plan's phased opening: M3 opens Host global actions, focused component
 * actions open later — plan §3.3). They are still routed through the
 * keymap so the UI never hard-codes their keys.
 */
export const APP_KEYBINDINGS: Record<AppKeybindingId, AppKeybindingDefinition> = {
  // ── Input / Agent ──────────────────────────────────────────────────────
  'app.input.submit': {
    id: 'app.input.submit',
    defaultKeys: ['enter'],
    description: 'Submit input',
    category: 'Input',
    scope: 'editor',
    configurable: true,
    // The submit key stays with the FORK editor's submit path
    // (backslash-newline semantics live there — plan §8 resolver
    // priority 5); the host ladder NEVER consumes it. A user remap /
    // `false` is synced into the fork editor's `tui.editor.submit` binding (X037)
    // by the runner (onEditorSubmitSync), so Enter REALLY moves / gets
    // disabled — not just the hints (PR review finding).
    hostResolved: false,
  },
  'app.input.submitAccelerated': {
    id: 'app.input.submitAccelerated',
    defaultKeys: ['ctrl+enter'],
    // The web composer's accelerated submit gesture: it resolves to the
    // OPPOSITE of the busy-Enter preference (never a fixed queue mode).
    description: 'Submit with the opposite busy-Enter behavior',
    category: 'Input',
    scope: 'editor',
    configurable: true,
  },
  'app.input.queue': {
    id: 'app.input.queue',
    // NO default key: Ctrl+Enter belongs to the accelerated gesture. The
    // action itself is DEPRECATED but keeps its ORIGINAL fixed-queue
    // semantic for stored remaps (`app.input.queue: alt+q` still queues) —
    // re-interpreting an old action id as the new gesture would silently
    // migrate a user's explicit choice. `/keybindings` lists it (and can
    // reset/disable it) like any other action.
    defaultKeys: [],
    description: 'Queue the draft (deprecated: use the accelerated submit action)',
    category: 'Input',
    scope: 'editor',
    configurable: true,
  },
  'app.input.steer': {
    id: 'app.input.steer',
    defaultKeys: ['ctrl+s'],
    description: 'Steer the running agent with the draft',
    category: 'Input',
    scope: 'agent-running',
    configurable: true,
  },
  'app.input.dequeue': {
    id: 'app.input.dequeue',
    defaultKeys: ['alt+up'],
    description: 'Recall queued input into the editor',
    category: 'Input',
    scope: 'editor',
    configurable: true,
  },
  'app.agent.interrupt': {
    id: 'app.agent.interrupt',
    defaultKeys: ['escape'],
    // Action-neutral on purpose: the description shows in /keybindings
    // and must not hard-code the physical Escape chord — the action is
    // user-configurable, so a remap must not make the copy a lie
    // (convergence §14 copy convention).
    description: 'Interrupt the current activity (once while busy; twice while idle)',
    category: 'Agent',
    scope: 'agent-running',
    configurable: true,
  },
  'app.exit.request': {
    id: 'app.exit.request',
    defaultKeys: ['ctrl+c', 'ctrl+d'],
    // Key-neutral on purpose: the description shows in /keybindings and
    // must not hard-code a physical chord (a remap must not make it a
    // lie — see the copy-convention in docs/architecture/input-and-keys.md).
    description: 'Exit this TUI (a same-key second press confirms; a daemon Host keeps running; the editor keeps its default clear-draft and forward-delete behavior)',
    category: 'Agent',
    scope: 'global',
    configurable: true,
  },

  // ── Transcript ─────────────────────────────────────────────────────────
  'app.transcript.search.view': {
    id: 'app.transcript.search.view',
    defaultKeys: ['ctrl+f'],
    description: 'Search the rendered transcript view',
    category: 'Transcript',
    scope: 'global',
    configurable: true,
  },
  'app.transcript.search': {
    id: 'app.transcript.search',
    defaultKeys: ['ctrl+shift+f'],
    description: 'Search the full transcript history',
    category: 'Transcript',
    scope: 'global',
    configurable: true,
  },
  'app.transcript.search.scope': {
    id: 'app.transcript.search.scope',
    defaultKeys: ['tab'],
    description: 'Switch transcript search scope',
    category: 'Transcript',
    scope: 'search',
    configurable: false,
  },
  'app.transcript.jumpLatest': {
    id: 'app.transcript.jumpLatest',
    defaultKeys: ['ctrl+end'],
    description: 'Jump to the latest transcript output',
    category: 'Transcript',
    scope: 'global',
    configurable: true,
  },
  'app.transcript.search.next': {
    id: 'app.transcript.search.next',
    defaultKeys: ['enter'],
    description: 'Jump to the next search match',
    category: 'Transcript',
    scope: 'search',
    configurable: false,
  },
  'app.transcript.search.previous': {
    id: 'app.transcript.search.previous',
    defaultKeys: ['shift+enter'],
    description: 'Jump to the previous search match',
    category: 'Transcript',
    scope: 'search',
    configurable: false,
  },
  'app.transcript.search.close': {
    id: 'app.transcript.search.close',
    // Ctrl+C is the Input's generic cancel (tui.select.cancel) — without
    // this key the overlay's own shared Input swallows it and search stays
    // open. The semantic close keeps ownership: Esc AND Ctrl+C both close.
    defaultKeys: ['escape', 'ctrl+c'],
    description: 'Close transcript search',
    category: 'Transcript',
    scope: 'search',
    configurable: false,
  },
  'app.transcript.toggleExpand': {
    id: 'app.transcript.toggleExpand',
    defaultKeys: ['ctrl+o'],
    description: 'Expand/collapse recent transcript detail',
    category: 'Transcript',
    scope: 'global',
    configurable: true,
  },
  'app.transcript.toggleThinking': {
    id: 'app.transcript.toggleThinking',
    defaultKeys: ['alt+t'],
    // Disclosure, not visibility (post-F6 plan §5.3): Thinking blocks stay
    // visible; Alt+T owns their bulk detail level.
    description: 'Expand/collapse thinking detail',
    category: 'Transcript',
    scope: 'global',
    configurable: true,
  },
  'app.transcript.toggleFullscreen': {
    id: 'app.transcript.toggleFullscreen',
    // No default key in the current TUI (fullscreen is a settings/plugin
    // surface); registered so the user may bind it (plan §3.2).
    defaultKeys: [],
    description: 'Toggle fullscreen mode',
    category: 'Transcript',
    scope: 'global',
    configurable: true,
  },
  'app.visual.selectNext': {
    id: 'app.visual.selectNext',
    defaultKeys: ['alt+v'],
    description: 'Select the next published visual',
    category: 'Transcript',
    scope: 'global',
    configurable: true,
  },
  'app.visual.copySelected': {
    id: 'app.visual.copySelected',
    defaultKeys: ['alt+c'],
    description: 'Copy the selected published visual',
    category: 'Transcript',
    scope: 'global',
    configurable: true,
  },
  'app.visual.openSelected': {
    id: 'app.visual.openSelected',
    defaultKeys: ['alt+o'],
    description: 'Open the selected SVG visual in the viewer',
    category: 'Transcript',
    scope: 'global',
    configurable: true,
  },

  // ── Editor / Clipboard ───────────────────────────────────────────────
  'app.editor.external': {
    id: 'app.editor.external',
    defaultKeys: ['ctrl+g'],
    description: 'Edit the draft in $VISUAL/$EDITOR',
    category: 'Editor',
    scope: 'editor',
    configurable: true,
  },
  'app.clipboard.pasteMedia': {
    id: 'app.clipboard.pasteMedia',
    defaultKeys: ['ctrl+v'],
    description: 'Paste media from the clipboard',
    category: 'Editor',
    scope: 'editor',
    configurable: true,
  },

  // ── Permissions / Panels ───────────────────────────────────────────────
  'app.permission.cycle': {
    id: 'app.permission.cycle',
    defaultKeys: ['shift+tab'],
    description: 'Cycle the permission preset',
    category: 'Permission',
    scope: 'editor',
    configurable: true,
  },
  'app.todo.toggle': {
    id: 'app.todo.toggle',
    defaultKeys: ['ctrl+t'],
    description: 'Toggle the todo panel',
    category: 'Panels',
    scope: 'global',
    configurable: true,
  },
  'app.tasks.open': {
    id: 'app.tasks.open',
    // The main path is the conditional affordance: ↓ from the focused host
    // Editor's last visual line with an eligible Task Quick projection (plan §5).
    // There is no plain default key; never reintroduce Ctrl+J (legacy terminals
    // send it as LF — plan §5 note).
    defaultKeys: [],
    description: 'Open the task browser',
    category: 'Panels',
    scope: 'editor',
    configurable: true,
  },
  'app.queue.open': {
    id: 'app.queue.open',
    defaultKeys: ['alt+i'],
    // Key-neutral on purpose: /keybindings and the Dock's `Manage` affordance
    // read the EFFECTIVE key (`keyHint`). A remap or a disabled binding must
    // never leave the physical chord hard-coded in the copy.
    description: 'Manage queued messages',
    category: 'Panels',
    scope: 'global',
    configurable: true,
  },
  'app.worktree.open': {
    id: 'app.worktree.open',
    defaultKeys: ['alt+g'],
    description: 'Open Worktree controls',
    category: 'Panels',
    scope: 'global',
    configurable: true,
  },
  'app.history.search': {
    id: 'app.history.search',
    defaultKeys: ['ctrl+r'],
    description: 'Search input history',
    category: 'Editor',
    scope: 'editor',
    configurable: true,
  },
  'app.shell.dismissSettled': {
    id: 'app.shell.dismissSettled',
    defaultKeys: ['alt+k'],
    description: 'Dismiss settled user-shell cards',
    category: 'Panels',
    scope: 'global',
    configurable: true,
  },

  // ── Session / Model (RESERVED for later unification — plan §3.2) ──────
  // These are NOT implemented in this version: the dispatcher has no
  // host behavior for them. `configurable: false` + `availability:
  // 'reserved'` means the parser rejects any user binding with a
  // diagnostic — they are never bindable no-op keys (convergence §7: a
  // user-configurable action must actually DO something).
  'app.session.open': {
    id: 'app.session.open',
    defaultKeys: [],
    description: 'Open a session (reserved — not implemented in this version)',
    category: 'Session',
    scope: 'global',
    configurable: false,
    availability: 'reserved',
  },
  'app.session.new': {
    id: 'app.session.new',
    defaultKeys: [],
    description: 'Start a new session (reserved — not implemented in this version)',
    category: 'Session',
    scope: 'global',
    configurable: false,
    availability: 'reserved',
  },
  'app.session.resume': {
    id: 'app.session.resume',
    defaultKeys: [],
    description: 'Resume a session (reserved — not implemented in this version)',
    category: 'Session',
    scope: 'global',
    configurable: false,
    availability: 'reserved',
  },
  'app.model.open': {
    id: 'app.model.open',
    defaultKeys: [],
    description: 'Open the model picker (reserved — not implemented in this version)',
    category: 'Session',
    scope: 'global',
    configurable: false,
    availability: 'reserved',
  },
  'app.side.toggle': {
    id: 'app.side.toggle',
    defaultKeys: ['alt+s'],
    description: 'Toggle between the main conversation and the latest side conversation',
    category: 'Session',
    scope: 'global',
    configurable: true,
  },
  'app.side.toggleInheritedHistory': {
    id: 'app.side.toggleInheritedHistory',
    defaultKeys: ['alt+h'],
    description: 'Toggle inherited history in the side conversation',
    category: 'Session',
    scope: 'global',
    configurable: true,
  },

  // ── Focused component: user-questions flow (plan §3.3) ────────────────
  'question.confirm': {
    id: 'question.confirm',
    defaultKeys: ['enter'],
    description: 'Confirm the current question',
    category: 'Question',
    scope: 'question',
    configurable: false,
  },
  'question.cancel': {
    id: 'question.cancel',
    defaultKeys: ['escape'],
    description: 'Cancel the question flow',
    category: 'Question',
    scope: 'question',
    configurable: false,
  },
  'question.previous': {
    id: 'question.previous',
    defaultKeys: ['left'],
    description: 'Go to the previous question',
    category: 'Question',
    scope: 'question',
    configurable: false,
  },
  'question.next': {
    id: 'question.next',
    defaultKeys: ['right'],
    description: 'Go to the next question',
    category: 'Question',
    scope: 'question',
    configurable: false,
  },
  'question.cursorUp': {
    id: 'question.cursorUp',
    defaultKeys: ['up'],
    description: 'Move the selection up',
    category: 'Question',
    scope: 'question',
    configurable: false,
  },
  'question.cursorDown': {
    id: 'question.cursorDown',
    defaultKeys: ['down'],
    description: 'Move the selection down',
    category: 'Question',
    scope: 'question',
    configurable: false,
  },
  'question.pageUp': {
    id: 'question.pageUp',
    defaultKeys: ['pageUp'],
    description: 'Scroll the question body up',
    category: 'Question',
    scope: 'question',
    configurable: false,
  },
  'question.pageDown': {
    id: 'question.pageDown',
    defaultKeys: ['pageDown'],
    description: 'Scroll the question body down',
    category: 'Question',
    scope: 'question',
    configurable: false,
  },
  'question.toggleExpand': {
    id: 'question.toggleExpand',
    defaultKeys: ['e'],
    description: 'Expand/collapse the question frame',
    category: 'Question',
    scope: 'question',
    configurable: false,
  },
  'question.toggleSelection': {
    id: 'question.toggleSelection',
    // Space is the multi-select list-mode checkbox verb ONLY: the
    // QuestionFlow's ownsFixedKey gates it to list mode + multi-select,
    // so it can never steal the text editor's ordinary space (a plain
    // `data === ' '` check would have no such boundary).
    defaultKeys: ['space'],
    description: 'Toggle the highlighted multi-select option',
    category: 'Question',
    scope: 'question',
    configurable: false,
  },

  // ── Focused component: forwarded Question/Approval seat (split Client) ──
  'interaction.navigateWorkspace': {
    id: 'interaction.navigateWorkspace',
    defaultKeys: ['alt+w'],
    // Key-neutral on purpose: /keybindings lists the action and the copy must
    // not hard-code the physical chord (component actions are non-configurable
    // in this version, but the gate's copy convention still applies).
    description: 'Open the Session Workspace without answering the pending interaction',
    category: 'Question',
    // The action is dispatched from BOTH the Question and Approval seats, so it
    // declares the mutually-exclusive capturing-overlay context rather than
    // narrowing to the QuestionFlow scope.
    scope: 'overlay',
    configurable: false,
  },
  'interaction.togglePeek': {
    id: 'interaction.togglePeek',
    defaultKeys: ['alt+p'],
    description: 'Collapse or restore the active question or approval prompt to read the transcript',
    category: 'Question',
    scope: 'overlay',
    configurable: false,
  },
  'interaction.copyMarkdown': {
    id: 'interaction.copyMarkdown',
    defaultKeys: ['alt+m'],
    description: 'Copy the active question or approval prompt as Markdown',
    category: 'Question',
    scope: 'overlay',
    configurable: false,
  },

  // ── Focused component: Task Center (plan §3.3/§29) ──────────────────────
  'tasks.open': {
    id: 'tasks.open',
    defaultKeys: ['enter'],
    description: 'Open the selected Work, Side, Terminal, or Team row',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.open.fullscreen': {
    id: 'tasks.open.fullscreen',
    defaultKeys: ['shift+f'],
    description: 'Open the selected Work Job or Terminal fullscreen',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.search.enter': {
    id: 'tasks.search.enter',
    defaultKeys: ['/'],
    description: 'Enter search mode in the active Session Hub tab',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.search.exit': {
    id: 'tasks.search.exit',
    defaultKeys: ['escape'],
    description: 'Exit Session Hub search or confirmation, or close the Hub',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.scope.toggle': {
    id: 'tasks.scope.toggle',
    defaultKeys: [],
    description: 'Deprecated Work scope toggle (replaced by the Finished disclosure)',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
    availability: 'reserved',
  },
  'tasks.tab.next': {
    id: 'tasks.tab.next',
    defaultKeys: ['tab'],
    description: 'Switch to the next Session Hub tab (Work, Side, Terminals, Team)',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.tab.previous': {
    id: 'tasks.tab.previous',
    defaultKeys: ['shift+tab'],
    description: 'Switch to the previous Session Hub tab (Work, Side, Terminals, Team)',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.type.filter': {
    id: 'tasks.type.filter',
    defaultKeys: ['f'],
    description: 'Open the Work type filter list in Session Hub',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.jobs.toggleHistory': {
    id: 'tasks.jobs.toggleHistory',
    defaultKeys: ['h'],
    description: 'Show or hide finished Work items',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.tree.expand': {
    id: 'tasks.tree.expand',
    defaultKeys: ['right'],
    description: 'Expand the selected Work task branch',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.tree.collapse': {
    id: 'tasks.tree.collapse',
    defaultKeys: ['left'],
    description: 'Collapse the selected Work task branch',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.stop': {
    id: 'tasks.stop',
    defaultKeys: ['s', 'shift+s'],
    description: 'Stop the selected Work task after confirmation',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.refresh': {
    id: 'tasks.refresh',
    defaultKeys: ['r'],
    description: 'Refresh Work task rows',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.cursorUp': {
    id: 'tasks.cursorUp',
    defaultKeys: ['up'],
    description: 'Move the selection up in the active Session Hub tab',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.cursorDown': {
    id: 'tasks.cursorDown',
    defaultKeys: ['down'],
    description: 'Move the selection down in the active Session Hub tab',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.pageUp': {
    id: 'tasks.pageUp',
    defaultKeys: ['pageUp'],
    description: 'Page the active Session Hub list up',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.pageDown': {
    id: 'tasks.pageDown',
    defaultKeys: ['pageDown'],
    description: 'Page the active Session Hub list down',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  // Deprecated aliases kept so third-party focused components compiled
  // against the old browser contract remain loadable. They have no defaults,
  // preventing i from ever being a destructive Task Center key.
  'tasks.confirm': {
    id: 'tasks.confirm',
    defaultKeys: [],
    description: 'Deprecated alias for opening the selected task',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.cancel': {
    id: 'tasks.cancel',
    defaultKeys: [],
    description: 'Deprecated alias for closing the Task Center',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.cycleType': {
    id: 'tasks.cycleType',
    defaultKeys: [],
    description: 'Deprecated alias for cycling task types',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
  'tasks.interrupt': {
    id: 'tasks.interrupt',
    defaultKeys: [],
    description: 'Deprecated interrupt alias; use the confirmed stop action',
    category: 'Tasks',
    scope: 'tasks',
    configurable: false,
  },
}

/** The actions a plugin may never override or preempt (plan §10): the
 * Host safety-critical set. Users MAY rebind these (that is the point of
 * the feature); plugins may not claim their keys or handlers. */
export const PROTECTED_HOST_ACTIONS: ReadonlySet<AppKeybindingId> = new Set([
  'app.exit.request',
  'app.agent.interrupt',
  'app.input.submit',
])

/** The parent-session actions the continuable subagent viewer blocks
 * (plan §1.2 / M1): inside the viewer the CHILD is the only input target,
 * so any key that resolves to one of these actions is inert there. This is
 * the ACTION-based replacement of the old physical-key blacklist — a user
 * remap automatically stays blocked. */
export const VIEWER_BLOCKED_PARENT_ACTIONS: ReadonlySet<AppKeybindingId> = new Set([
  'app.input.steer',
  'app.input.submitAccelerated',
  'app.input.queue',
  'app.input.dequeue',
  'app.permission.cycle',
  'app.exit.request',
  'app.tasks.open',
  'app.worktree.open',
  // Interrupting the PARENT agent from inside a subagent viewer would
  // cancel the very session the child is part of — meaningless and
  // destructive. The viewer's OWN exit is the fixed Esc lifecycle key,
  // independent of the user-configurable interrupt (PR review finding).
  'app.agent.interrupt',
])

/** Read-only subagent viewers keep the viewed transcript readable: these
 * actions operate on the displayed child and its own mounted window. The
 * editor seat remains locked, so editor actions (including the external
 * editor) are deliberately absent. Resolution still goes through the
 * effective keymap, following user remaps. */
export const READONLY_VIEWER_ALLOWED_ACTIONS: ReadonlySet<AppKeybindingId> = new Set([
  'app.transcript.toggleExpand',
  'app.transcript.toggleThinking',
  'app.transcript.search',
  'app.transcript.search.view',
  'app.todo.toggle',
  'app.visual.selectNext',
  'app.visual.copySelected',
  'app.visual.openSelected',
])

/** The actions whose keys are Host-owned overlay contracts for the first
 * version (configurable: false). Kept as a set for the config validator
 * and the /keybindings diagnostics. */
export const NON_CONFIGURABLE_ACTIONS: ReadonlySet<AppKeybindingId> = new Set(
  Object.values(APP_KEYBINDINGS)
    .filter(definition => !definition.configurable)
    .map(definition => definition.id),
)
