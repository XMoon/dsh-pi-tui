/**
 * Host editor subclass: kimi CustomEditor parity for `@dir/`/`@dir\\`
 * mention completion (AGENTS.md decision 8 — consumer-side, the vendored fork
 * stays pristine). After every handled key, if the cursor sits on an
 * `@dir/` mention with the autocomplete closed, re-trigger completion so
 * Tab-accepting a directory immediately shows its children (kimi's
 * reopenAutocompleteAfterInput). The same path-argument behavior covers
 * `/attach` and `/image`. Esc while autocomplete is active closes it WITHOUT
 * re-triggering (kimi parity).
 *
 * The editor also carries the terminal-prompt prefix: the fork's Editor is
 * constructed with `paddingX: 2` (kimi's CustomEditor reserves padding for
 * its `>` prompt the same way), and render() paints the prompt over the
 * first content row's leading padding — kimi's injectPromptSymbol
 * pattern, consumer-side only. The prompt is MODE-DRIVEN (the
 * shell-editor-mode plan): `❯ ` in prompt mode, `! ` in shell-context
 * mode and `!!` in shell-local mode — all exactly two cells wide, so the
 * editable body and cursor never jump when the mode changes. The `!` /
 * `!!` prefixes are editor STATE, never document text: the buffer holds
 * the bare command body, and the mode is serialized back into the
 * existing textual `!` / `!!` protocol only at host boundaries.
 * @module @xmoon76/dsh-pi-tui/tui/interaction/tui-editor
 */

import { decodePrintableKey, Editor, matchesKey, truncateToWidth, visibleWidth, type AutocompleteProvider, type EditorTheme, type SelectListLayoutOptions, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from '@xmoon76/pi-tui'
import { SelectedMarquee } from '../components/marquee.ts'
import { color } from '../theme/runtime.ts'
import { classifyFileCompletionContext } from '../file-completion/context.ts'
import { FILE_ARGUMENT_COMMANDS } from '../../domain/file-completion/path-argument-commands.ts'
import { editorModeFromHistoryEntry, type EditorInputMode } from './editor-input-mode.ts'
import { pastedBodySpan, type PasteRangeSpan } from './pasted-path-range.ts'
import { extractInlineSkillPrefix } from './autocomplete/skill-reference.ts'

/** Host render-routing options for the host editor. */
export interface TuiEditorRenderLayout {
  readonly physicalWidth: number
  readonly layoutWidth: number
  readonly onLastVisualLine: boolean
  readonly editorRows: number
  /**
   * The Editor's OWN Down admission for this frame: the exact
   * `canEnterTaskQuickFromDown` answer (prompt mode plus the editor-internal
   * history-browse / autocomplete / jump / paste gates beyond the raw visual
   * line). The host's painted `↓` hint must follow the ROUTE, and the raw
   * boundary alone cannot express every route flip — returning from history
   * browse to the draft keeps the boundary true while Down is refused.
   * Computed from the boundary THIS render already produced, so publishing it
   * never builds a second visual wrap map.
   */
  readonly downEligible: boolean
}

/** ONE completed bracketed paste the host editor accepted as ordinary text.
 *  The body is the complete paste content (mode prefix already stripped); the
 *  span is the provable raw-text interval of the pasted file path — `undefined`
 *  when the editor did not insert the body verbatim (a large-paste marker,
 *  control-character filtering, shell-mode normalization), so a host can never
 *  guess offsets. */
export interface TuiEditorPasteCommit {
  readonly text: string
  readonly span: PasteRangeSpan
}

/** The inline working status the host paints inside the editor's top border
 *  when the host editor owns the seat. Structural so the editor never depends
 *  on the concrete WorkingIndicator class. */
export interface BorderWorkingStatus {
  isActive(): boolean
  renderInBorder(maxWidth: number): string
  renderSpinnerInBorder(maxWidth: number): string
}

/** The flat UTF-16 caret offset of one editor position. */
function flatCursorOffset(lines: readonly string[], cursor: { line: number; col: number }): number {
  let offset = 0
  for (let line = 0; line < cursor.line; line += 1) offset += (lines[line] ?? '').length + 1
  return offset + cursor.col
}

export interface TuiEditorOptions {
  /**
   * Routes every render request the editor makes for its OWN visible state —
   * text/cursor staging, mode repaints and the AUTOCOMPLETE lifecycle
   * (commit, cancel, single-result apply) — to the host's CURRENTLY ACTIVE
   * screen. The vendored editor holds ONE captured TUI for life; in
   * fullscreen that captured main screen is STOPPED, so an async completion
   * commit routed there leaves a hidden-but-active dropdown (state open,
   * surface stale). Active-screen identity stays host-owned: the editor
   * only emits render intent, at the exact moment its state changes — any
   * future commit, whatever its timing (debounce, fd, fallback scan), lands
   * on the visible screen. No microtask/timeout guessing anywhere.
   */
  requestRender?: (force?: boolean) => void
}

/**
 * A TUI view whose `requestRender` is re-pointed at the host router; every
 * other member falls through to the captured screen along the prototype
 * chain (the fork's Editor only ever calls `requestRender` and reads
 * `terminal`, and both screens share one terminal). The interception is
 * SYNCHRONOUS with the editor's own state change — not a deferred check —
 * so the routing cannot miss a commit. `instanceof` and identity-sensitive
 * consumers keep working (the view's prototype chain includes the real
 * screen). Without a route the captured screen is returned unchanged, so
 * every other Editor consumer behaves exactly as before (fork stays
 * pristine — AGENTS.md decision 8).
 */
function routeEditorRenders(tui: TUI, route: ((force?: boolean) => void) | undefined): TUI {
  if (route === undefined) return tui
  const routed = Object.create(tui) as TUI
  routed.requestRender = (force?: boolean): void => route(force)
  return routed
}

/** Visible width of the mode prompt — must equal the editor's paddingX,
 * so content and wrapped continuations start right after the prompt. All
 * three prompts (`❯ `, `! `, `!!`) are exactly this wide. */
const PROMPT_WIDTH = 2

/** Whether the cursor sits in a FILE completion position (`@mention` or a
 * declared path argument `/attach`/`/image <arg>`): the classifier's answer,
 * which the directory reopen gate consumes (plan §11 — ONE classifier, never a
 * per-command hardcode). A `none` position keeps the dropdown closed. */
function isFileCompletionContext(textBeforeCursor: string, line: number, shell: boolean): boolean {
  return classifyFileCompletionContext(textBeforeCursor, FILE_ARGUMENT_COMMANDS, { line, shell }).kind !== 'none'
}

/**
 * Paint the mode prompt over the first content row of the fork's editor
 * render. The fork renders every content row with `paddingX` spaces on
 * each side; the first visible content row's leading padding is replaced
 * by the prompt (kimi's injectPromptSymbol, which requires the same
 * leading padding). Wrapped continuation rows keep their padding, so they
 * indent under the prompt exactly like the transcript's user-message
 * bullet (BulletedComponent). No SGR is emitted for the trailing space, so
 * the text after the prompt keeps its own colouring.
 *
 * When the draft is scrolled (the fork paints `↑ N more` as the top row),
 * the first visible row is NOT the first line of the draft, so no prompt
 * is painted — a floating prompt on a continuation line would lie about
 * where the input starts (kimi paints unconditionally; the scroll
 * indicator makes the skip unambiguous here).
 */
function injectEditorPrompt(lines: string[], mode: EditorInputMode, scrolled: boolean): string[] {
  if (lines.length < 3) return lines
  // The base Editor's scrollOffset is recorded by renderTopBorder for this
  // frame. Never sniff the border text: the embedded working label may
  // contain `↑` and a narrow border may drop the overflow label entirely.
  if (scrolled) return lines
  const first = lines[1]!
  if (first.length < PROMPT_WIDTH) return lines
  for (let i = 0; i < PROMPT_WIDTH; i++) {
    if (first[i] !== ' ') return lines
  }
  // All three prompts are exactly PROMPT_WIDTH cells: `❯ ` (roleUser),
  // `! ` and `!!` (both shellMode). The trailing space of `❯ `/`! ` is
  // unpainted so the body keeps its own colouring.
  const prompt = mode === 'prompt'
    ? `${color.roleUser('❯')} `
    : mode === 'shell-context'
      ? `${color.shellMode('!')} `
      : color.shellMode('!!')
  lines[1] = `${prompt}${first.slice(PROMPT_WIDTH)}`
  return lines
}

/**
 * Paint a render-time PLACEHOLDER hint over an EMPTY prompt-mode draft
 * (the subagent viewer's `Message <label>…` affordance): `❯ <dim hint>`
 * with the cursor block staying at its own position after the text. The
 * placeholder is a presentation-only overlay — it never becomes part of
 * the draft (`getText()` stays empty), so typing over it edits a clean
 * buffer. Same structure as {@link injectEditorPrompt}: the first content
 * row's leading padding is replaced by the prompt, the hint is inserted
 * between the prompt and the (still positioned) cursor. Shell modes never
 * show a placeholder — the shell prompt itself is the affordance.
 */
function injectEditorPlaceholder(lines: string[], placeholder: string, width: number, scrolled: boolean): string[] {
  if (lines.length < 3) return lines
  // Same scroll truth as injectEditorPrompt: the frame's hidden-line count,
  // never the border text (an empty draft is never scrolled).
  if (scrolled) return lines
  const first = lines[1]!
  if (first.length < PROMPT_WIDTH) return lines
  for (let i = 0; i < PROMPT_WIDTH; i++) {
    if (first[i] !== ' ') return lines
  }
  // The hint shares the row with the prompt + the cursor block: reserve
  // the prompt and one trailing cell so the row never overflows.
  const hint = truncateToWidth(placeholder, Math.max(1, width - PROMPT_WIDTH - 2), '…')
  lines[1] = `${color.roleUser('❯')} ${color.textDim(hint)}${first.slice(PROMPT_WIDTH)}`
  return lines
}

export class TuiEditor extends Editor {
  /** Optional host working indicator rendered inside the top border. */
  private workingStatusIndicator: BorderWorkingStatus | undefined
  /** The hidden-line count recorded by the top-border render of the current
   * frame; the prompt/placeholder injection reads this instead of sniffing
   * the border glyphs. */
  private topHiddenLines = 0
  /** The render-time placeholder hint (empty prompt-mode draft only). */
  private placeholderText = ''
  /** The current input mode: `!` / `!!` are state, never document text. */
  private inputMode: EditorInputMode = 'prompt'
  /** The selected file-completion row's horizontal marquee. */
  private readonly fileCompletionMarquee: SelectedMarquee
  /** An in-flight bracketed paste captured at the RAW layer: whether it
   * began in an EMPTY PROMPT (the normalization gate) and the content
   * accumulated so far. While set, every input chunk belongs to the
   * paste and is buffered here — never passed to the base editor. */
  private pasteCapture: { promptEmpty: boolean; buffer: string } | null = null
  /** A trailing `\x1b[20` / `\x1b[200` / `\x1b[201` chunk tail that may
   * be a paste marker split across chunks; stitched onto the next chunk
   * at the top of handleInput. */
  private pendingPasteMarker: string | null = null
  /** The host observes the layout facts computed by the actual Editor render;
   *  this is not a paint-completion hook (render may also be measured). */
  onVisualLayoutRendered?: (layout: TuiEditorRenderLayout) => void
  /** ONE real bracketed paste finished inserting ordinary prompt-mode text.
   *  Fired synchronously after the fork's atomic paste insertion, so the host
   *  can register the paste's exact span against the CURRENT raw text. Shell
   *  modes and shell-mode normalization never fire it. */
  onBracketedPasteCommitted?: (commit: TuiEditorPasteCommit) => void
  /** The REAL editor state immediately before one input event mutates it.
   *  The host proves the input's exact splice from this anchor (never from a
   *  text-diff guess). Fired only for the OUTERMOST input event, so a residual
   *  chunk processed inside it never re-anchors. */
  onInputStart?: (state: { readonly text: string; readonly cursor: number }) => void
  /** The outermost input event finished: the anchor it announced must not be
   *  reused by a later ASYNC editor change. */
  onInputEnd?: () => void
  /** Re-entrancy depth of handleInput (the residual paste chunks re-enter). */
  private inputDepth = 0
  /** Whether a completion provider has been installed through this host
   *  override (the base field is private; the host only needs the fact). */
  private autocompleteProviderInstalled = false
  /** The draft captured when the user entered ↑/↓ history browse. The base
   *  editor owns the browse bookmark privately; this host copy survives a
   *  history-list replacement (an async recall reseed) so the user's own
   *  draft and caret are never lost. */
  private historyBrowseDraft: {
    readonly text: string
    readonly cursor: { readonly line: number; readonly col: number }
    readonly mode: EditorInputMode
  } | undefined
  /** Number of synchronously scheduled onChange calls that belong to the
   *  CURRENT recall application (a mode change + the row setText). It is not a
   *  time window: the next real edit in the same stdin chunk/JS turn must see
   *  zero and invalidate the host bookmark. */
  private historyRecallChangesRemaining = 0
  /** A candidate captured by the vendored save hook. The fork calls the hook
   *  even when `historyNext` has no next row (newIndex -2) and never enters
   *  browse; only a successful `onRecall` below promotes this to the active
   *  bookmark. A no-op leaves it pending and a reseed must ignore it. */
  private pendingHistoryBrowseDraft: {
    readonly text: string
    readonly cursor: { readonly line: number; readonly col: number }
    readonly mode: EditorInputMode
  } | undefined
  /** True only inside the fork's synchronous left-click handler. The fork
   *  exits history browsing on a click without firing onChange; its own
   *  "navigation" boundary notification is the post-exit proof we consume. */
  private pointerClickInFlight = false

  constructor(tui: TUI, theme: EditorTheme, options: TuiEditorOptions = {}) {
    // paddingX: 2 reserves the left two cells for the mode prompt painted
    // by render(). Content and wrapped continuations start at column 2,
    // matching the transcript's user-message bullet indent, and the layout
    // width the fork uses for cursor navigation/wrapping stays in sync.
    // The routed TUI view re-points the editor's render requests (its OWN
    // state repaints, incl. async autocomplete commits) at the host's
    // active screen — see TuiEditorOptions.requestRender.
    super(routeEditorRenders(tui, options.requestRender), theme, { paddingX: PROMPT_WIDTH })
    this.fileCompletionMarquee = new SelectedMarquee({
      requestRender: () => this.tui.requestRender(),
    })
    // Dynamic border: shell modes use the shellMode token, the prompt the
    // normal border. The function reads the LIVE color helpers on every
    // call, so a theme switch repaints correctly (never a cached Chalk
    // function tied to a stale palette). The host's focus/plan/approval
    // overrides keep their precedence — they replace this function while
    // active and restore it (via the captured editorBorder) afterwards.
    this.borderColor = (text) => this.inputMode === 'prompt' ? color.border(text) : color.shellMode(text)
    // History recall decodes the serialized entry into mode + body; the
    // draft save/restore pair keeps the mode across ↑/↓ browsing (a draft
    // recalled as `!!pwd` must never come back as `❯ pwd`).
    this.onRecall = (entry) => {
      // A real recall callback is the only proof that a save hook actually
      // entered history browsing; promote its candidate before decoding.
      if (this.pendingHistoryBrowseDraft !== undefined) {
        this.historyBrowseDraft = this.pendingHistoryBrowseDraft
        this.pendingHistoryBrowseDraft = undefined
      }
      const { mode, text } = editorModeFromHistoryEntry(entry)
      // The mode change (when it changes) and the row setText each fire ONE
      // synchronous onChange. Count exactly those, then the next change is a
      // real edit — no microtask/JS-turn window that could swallow input
      // arriving later in the same stdin chunk.
      this.historyRecallChangesRemaining = this.inputMode === mode ? 1 : 2
      this.setInputMode(mode)
      return text
    }
    this.onHistoryDraftSave = () => {
      // Pending candidate, not an active bookmark: `historyNext` at the
      // bottom of the history calls this then returns with newIndex === -2.
      this.pendingHistoryBrowseDraft = {
        text: this.getText(),
        cursor: this.getCursor(),
        mode: this.inputMode,
      }
      return this.inputMode
    }
    this.onHistoryDraftRestore = (state) => {
      this.historyBrowseDraft = undefined
      this.pendingHistoryBrowseDraft = undefined
      this.historyRecallChangesRemaining = 0
      if (state === 'prompt' || state === 'shell-context' || state === 'shell-local') {
        this.setInputMode(state)
      }
    }
  }

  /** The host boundary callback forwards "navigation" events here. A left
   *  click on an editor row is the only navigation event produced inside
   *  `handleMouse`; it exits browse without onChange, so the bookmark dies. */
  consumePointerBrowseExit(reason: string): void {
    if (reason === 'navigation' && this.pointerClickInFlight) this.clearHistoryBrowseDraft()
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === 'click' && event.button === 'left') this.pointerClickInFlight = true
    try {
      return super.handleMouse(event)
    } finally {
      this.pointerClickInFlight = false
    }
  }

  override clearDraftAfterSubmit(): void {
    super.clearDraftAfterSubmit()
    this.clearHistoryBrowseDraft()
  }

  /** Consume ONE onChange caused by the current recall application. Returns
   *  false for the first change after it (a real edit/programmatic mutation),
   *  so the host can drop the browse bookmark immediately — including a key
   *  delivered synchronously later in the SAME stdin chunk. */
  consumeHistoryRecallChange(): boolean {
    if (this.historyRecallChangesRemaining <= 0) return false
    this.historyRecallChangesRemaining -= 1
    return true
  }

  /** The current input mode (read-only for the host). */
  getInputMode(): EditorInputMode {
    return this.inputMode
  }

  /**
   * Take the draft/caret/mode captured by the ACTIVE ↑/↓ history browse and
   * clear the local copy. Returns undefined when the editor is not browsing
   * (a later edit exits the base editor's browse without firing the restore
   * callback; the stale snapshot is then rejected by the caller's entry check).
   * The caller replaces the history list and restores this snapshot itself, so
   * an asynchronous recall reseed can never lose a non-empty draft.
   */
  takeHistoryBrowseDraft(): {
    readonly text: string
    readonly cursor: { readonly line: number; readonly col: number }
    readonly mode: EditorInputMode
  } | undefined {
    const draft = this.historyBrowseDraft
    this.historyBrowseDraft = undefined
    this.pendingHistoryBrowseDraft = undefined
    this.historyRecallChangesRemaining = 0
    return draft
  }

  /** A real document mutation exits the base editor's browse; erase the host
   *  bookmark so a later cold seed can never restore a stale draft. */
  clearHistoryBrowseDraft(): void {
    this.historyBrowseDraft = undefined
    this.pendingHistoryBrowseDraft = undefined
  }

  /**
   * First-party Host probe only; does not consume/cancel the paste. True while
   * a bracketed paste is still being captured at the raw layer or a split
   * paste marker is pending — the Host Editor gesture must never arm on input
   * that belongs to an in-flight paste.
   */
  isPasteCapturePending(): boolean {
    return this.pasteCapture !== null || this.pendingPasteMarker !== null
  }

  /**
   * Whether a real Down press at the CURRENT state would leave this editor at
   * its last VISUAL line (the Task Quick on-demand entry seam, Phase 3B/B4-B).
   * The optional boundary is an X063 post-transition fact supplied by the
   * host within the same editor turn; absent it, classify the live map.
   *
   * The classification is the fork editor's own (divergence X063): soft wrap,
   * CJK width, empty lines, history browsing, autocomplete, jump mode and
   * bracketed paste are all editor-internal state the host cannot re-derive.
   * `physicalWidth` is the live terminal column count; the layout width is
   * derived here with the SAME rule `render()` uses, so a mid-resize caller
   * can never classify against the wrap map of a frame that is no longer
   * painted. Read-only: this predicate never mutates editor state and never
   * processes the key itself.
   *
   * This local bool alone never routes input — the host additionally requires
   * the real focused seat, prompt mode, a valid `app.tasks.open` resolution
   * and no higher-priority owner before Down enters Task Quick.
   */
  private layoutWidthForPhysicalWidth(physicalWidth: number): number {
    const maxPadding = Math.max(0, Math.floor((physicalWidth - 1) / 2))
    const padding = Math.min(this.getPaddingX(), maxPadding)
    const contentWidth = Math.max(1, physicalWidth - padding * 2)
    return Math.max(1, contentWidth - (padding > 0 ? 0 : 1))
  }

  canEnterTaskQuickFromDown(physicalWidth: number, knownOnLastVisualLine?: boolean): boolean {
    const layoutWidth = this.layoutWidthForPhysicalWidth(physicalWidth)
    return this.getInputMode() === 'prompt'
      && this.canYieldDownAtLastVisualLine(layoutWidth, knownOnLastVisualLine)
  }

  /** The last rendered raw visual boundary (X063, no mode gates). The Editor
   *  render already computed this exact layout fact; a width mismatch fails
   *  closed until that width is rendered. */
  isOnLastVisualLineRawForHost(physicalWidth: number): boolean {
    const layoutWidth = this.layoutWidthForPhysicalWidth(physicalWidth)
    return this.isOnLastVisualLineRaw(layoutWidth)
  }

  /** Dispose resources owned by the permanent host editor at final surface
   * teardown. EditorSeatHolder is deliberately non-owning: plugin editor
   * handoffs must never dispose this host editor. */
  disposeHostResources(): void {
    this.fileCompletionMarquee.dispose()
  }

  /** Close any open autocomplete dropdown and abort any pending completion
   * request (the host-owned stale-context guard — the declined-key
   * fallback cancels when the staged document differs from the host's
   * current autocomplete context, so a stale dropdown can never accept
   * candidates into the new document). Named distinctly from the fork's
   * `cancelAutocomplete` (X044): the fork method is PROTECTED and called
   * directly — a same-named override would shadow it and recurse. */
  cancelHostAutocomplete(): void {
    this.cancelAutocomplete()
  }

  /** Whether this LINE belongs to a SHELL document: a `!`/`!!` input mode,
   *  or a prompt-mode buffer holding the literal wire form. Shell words are
   *  the shell plane's authority — never an attachment seat. */
  private isShellDocumentLine(textBeforeCursor: string): boolean {
    return this.inputMode !== 'prompt' || textBeforeCursor.trimStart().startsWith('!')
  }

  /**
   * Open the completion dropdown for the CURRENT cursor position: an accepted
   * inline attachment ACTION lands the cursor inside the path argument
   * (`/image `), and the path candidates must appear WITHOUT a further
   * keystroke — the vendored editor's natural trigger fires on characters, not
   * on a programmatic replacement. The ONE classifier decides whether the
   * position is really a path seat, so this seam can never open the file list
   * on ordinary prose. A NATURAL request is used (never the forced-Tab route
   * above): the vendored editor applies a single-candidate forced-Tab result
   * with no confirm gesture, which would install a path instead of opening the
   * menu, and an already-open dropdown is refreshed, not duplicated.
   */
  openPathCompletion(): void {
    if (this.inputMode !== 'prompt') return
    const { line, col } = this.getCursor()
    const before = this.getLines()[line]?.slice(0, col) ?? ''
    const shell = before.trimStart().startsWith('!')
    if (classifyFileCompletionContext(before, FILE_ARGUMENT_COMMANDS, { line, shell }).kind !== 'path-argument') return
    // NEVER the forced+explicitTab route: the vendored editor APPLIES a
    // single-candidate forced Tab result without any confirm gesture, which
    // would install a path into the draft (and skip the attachment read)
    // instead of opening the menu.
    this.requestAutocomplete({ force: false, explicitTab: false })
  }

  /** Switch the input mode. A real change fires onChange (the host's
   * viewer-draft mirror and seat subscribers must observe the wire form
   * changing even when the body text did not) and CANCELS any open
   * autocomplete: a mode change swaps the completion grammar, and a
   * dropdown built for the old mode's context must not survive (a
   * prompt-mode file list would otherwise accept suggestions into a
   * shell body). */
  setInputMode(mode: EditorInputMode): void {
    if (this.inputMode === mode) return
    this.inputMode = mode
    this.cancelAutocomplete()
    this.onChange?.(this.getText())
    this.tui.requestRender()
  }

  /** Show a dim placeholder hint while the draft is EMPTY (e.g. the
   * subagent viewer's "Message <label>…"). Presentation-only: the hint is
   * never part of the draft text. Pass `''` to clear. */
  setPlaceholder(text: string): void {
    this.placeholderText = text
  }

  /** Attach the host working status painted inside the top border. */
  setWorkingStatusIndicator(indicator: BorderWorkingStatus | undefined): void {
    this.workingStatusIndicator = indicator
  }

  /**
   * Paint the embedded working status in the top border while the host editor
   * owns the seat. Degrades in four tiers like upstream pi's CustomEditor:
   * full status + centered `↑ N more`, spinner + `↑ N more`, full status
   * without overflow, then spinner-only for extreme widths.
   */
  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    this.topHiddenLines = hiddenLineCount
    const indicator = this.workingStatusIndicator
    if (indicator === undefined || !indicator.isActive() || width <= 0) {
      return super.renderTopBorder(width, hiddenLineCount)
    }
    const overflowLabel = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} more ` : undefined
    const overflowLabelWidth = overflowLabel === undefined ? 0 : visibleWidth(overflowLabel)
    const overflowStart = overflowLabel === undefined ? -1 : Math.floor((width - overflowLabelWidth) / 2)
    const statusBudget = Math.max(1, width - 5)
    const fullStatus = indicator.renderInBorder(statusBudget)
    const fullStatusWidth = visibleWidth(fullStatus)
    const canFitOverflow = (statusWidth: number): boolean =>
      overflowLabel !== undefined
      && overflowLabelWidth + 2 <= width
      && overflowStart - (3 + statusWidth + 1) >= 1
    const buildOverflowBorder = (statusText: string, statusWidth: number, label: string): string => {
      const leftBlockWidth = 3 + statusWidth + 1
      return this.borderColor('── ') + statusText + this.borderColor(
        ` ${'─'.repeat(overflowStart - leftBlockWidth)}${label}${'─'.repeat(width - overflowStart - overflowLabelWidth)}`,
      )
    }
    if (overflowLabel !== undefined && fullStatus !== '' && canFitOverflow(fullStatusWidth)) {
      return buildOverflowBorder(fullStatus, fullStatusWidth, overflowLabel)
    }
    if (overflowLabel !== undefined) {
      const spinner = indicator.renderSpinnerInBorder(statusBudget)
      if (spinner !== '') {
        const spinnerWidth = visibleWidth(spinner)
        if (canFitOverflow(spinnerWidth)) return buildOverflowBorder(spinner, spinnerWidth, overflowLabel)
      }
    }
    if (fullStatus !== '' && width >= fullStatusWidth + 5) {
      return this.borderColor('── ') + fullStatus + this.borderColor(` ${'─'.repeat(width - fullStatusWidth - 4)}`)
    }
    const narrow = indicator.renderSpinnerInBorder(width)
    if (narrow === '') return super.renderTopBorder(width, hiddenLineCount)
    const narrowWidth = visibleWidth(narrow)
    const prefixWidth = Math.min(3, Math.max(0, width - narrowWidth))
    const prefix = prefixWidth >= 3 ? '── ' : '─'.repeat(prefixWidth)
    const remaining = Math.max(0, width - prefixWidth - narrowWidth)
    return this.borderColor(prefix) + narrow + this.borderColor('─'.repeat(remaining))
  }

  /**
   * Replace the draft with a SERIALIZED user input line (`!!x` →
   * shell-local + `x`, `!x` → shell-context + `x`, anything else →
   * prompt + text). The single decode point for every host restore path
   * (blocked submissions, history accepts, recall-all actions, viewer restores) —
   * callers never re-implement prefix parsing.
   */
  setSerializedInput(text: string): void {
    const { mode, text: body } = editorModeFromHistoryEntry(text)
    this.setInputMode(mode)
    this.setText(body)
  }

  /** Test seam: the current mode (read-only). */
  inputModeForTest(): EditorInputMode {
    return this.inputMode
  }

  protected override getAutocompleteSelectListLayout(
    prefix: string,
  ): SelectListLayoutOptions | undefined {
    if (this.inputMode !== 'prompt') {
      this.fileCompletionMarquee.reset()
      return super.getAutocompleteSelectListLayout(prefix)
    }

    const lines = this.getLines()
    const cursor = this.getCursor()
    const currentLine = lines[cursor.line] ?? ''
    const textBeforeCursor = currentLine.slice(0, cursor.col)
    const context = classifyFileCompletionContext(
      textBeforeCursor,
      FILE_ARGUMENT_COMMANDS,
      { line: cursor.line, shell: this.inputMode !== 'prompt' || textBeforeCursor.trimStart().startsWith('!') },
    )

    if (context.kind === 'none') {
      this.fileCompletionMarquee.reset()
      return super.getAutocompleteSelectListLayout(prefix)
    }

    return {
      truncatePrimary: ({ text, maxWidth, item, isSelected }) =>
        this.fileCompletionMarquee.render({
          key: item.value,
          text,
          maxWidth,
          selected: isSelected,
        }),
    }
  }

  override render(width: number): string[] {
    const lines = super.render(width)
    const scrolled = this.topHiddenLines > 0
    if (!this.isShowingAutocomplete()) {
      this.fileCompletionMarquee.reset()
    }
    const rendered = this.inputMode === 'prompt' && this.placeholderText !== '' && this.getText().trim() === ''
      ? injectEditorPlaceholder(lines, this.placeholderText, width, scrolled)
      : injectEditorPrompt(lines, this.inputMode, scrolled)
    const onLastVisualLine = this.isOnLastVisualLineRawForHost(width)
    this.onVisualLayoutRendered?.({
      physicalWidth: width,
      layoutWidth: this.layoutWidthForPhysicalWidth(width),
      onLastVisualLine,
      editorRows: rendered.length,
      // Reuses the ONE classifier (with this frame's boundary as the known
      // fact) instead of restating its editor-internal gates here.
      downEligible: this.canEnterTaskQuickFromDown(width, onLastVisualLine),
    })
    return rendered
  }

  override handleInput(data: string): void {
    const outermost = this.inputDepth === 0
    if (outermost) {
      this.onInputStart?.({ text: this.getText(), cursor: flatCursorOffset(this.getLines(), this.getCursor()) })
    }
    this.inputDepth += 1
    try {
      this.handleInputCore(data)
    } finally {
      this.inputDepth -= 1
      if (outermost) this.onInputEnd?.()
    }
  }

  /** The input event body; {@link handleInput} owns the host mutation anchor. */
  private handleInputCore(data: string): void {
    // A bracketed-paste marker split across input chunks (real terminals
    // keep markers whole, but a chunk boundary must not lose them):
    // stitch a buffered marker prefix onto this chunk, and buffer a
    // trailing prefix for the next one.
    data = this.stitchPendingPasteMarker(data)
    data = this.bufferTrailingPasteMarker(data)
    // Esc + autocomplete activity: close WITHOUT re-triggering (kimi
    // parity — otherwise Esc would immediately reopen the list). This
    // keeps its priority over the shell-mode Esc exit below.
    if (matchesKey(data, 'escape') && this.isShowingAutocomplete()) {
      this.cancelAutocomplete()
      return
    }
    // Esc on an EMPTY shell body cancels the whole shell mode (the app
    // passes Esc through only in this state — see the app's escape
    // branch). The autocomplete branch above already won when the
    // dropdown is open.
    if (matchesKey(data, 'escape') && this.inputMode !== 'prompt' && this.getText() === '') {
      this.setInputMode('prompt')
      return
    }
    // Backspace on an EMPTY shell body steps the mode back:
    // shell-local -> shell-context -> prompt. A non-empty body keeps the
    // normal editor Backspace behavior.
    if (matchesKey(data, 'backspace') && this.inputMode !== 'prompt' && this.getText() === '') {
      this.setInputMode(this.inputMode === 'shell-local' ? 'shell-context' : 'prompt')
      return
    }
    // A typed `!` on an EMPTY body enters the shell modes — no debounce,
    // no ambiguous waiting state, each key produces a complete state. The
    // consumed prefix keystrokes never reach the base editor.
    const printable = decodePrintableKey(data) ?? (data.length === 1 && data.charCodeAt(0) >= 32 ? data : undefined)
    if (printable === '!') {
      if (this.inputMode === 'prompt' && this.getText() === '') {
        this.setInputMode('shell-context')
        return
      }
      if (this.inputMode === 'shell-context' && this.getText() === '') {
        this.setInputMode('shell-local')
        return
      }
      // shell-local + empty: `!` is an ordinary body character (no fourth
      // mode — intentional, guarded by a test).
    }
    // Closed-dropdown Tab is explicit and context-gated. In prompt mode the
    // host provider owns only `@` and declared path arguments; ordinary prose
    // and ordinary paths must not fall through to the fork's broad file
    // completion. A slash command name is the one non-file case delegated to
    // the fork so command-name completion remains intact.
    if (matchesKey(data, 'tab') && !this.isShowingAutocomplete() && this.inputMode === 'prompt') {
      const { line, col } = this.getCursor()
      const beforeCursor = this.getLines()[line]?.slice(0, col) ?? ''
      const context = classifyFileCompletionContext(beforeCursor, FILE_ARGUMENT_COMMANDS, {
        line,
        shell: beforeCursor.trimStart().startsWith('!'),
      })
      if (context.kind === 'mention' || context.kind === 'path-argument') {
        this.requestAutocomplete({ force: true, explicitTab: true })
        return
      }
      const trimmed = beforeCursor.trimStart()
      if (/^\/[^\s/]*$/.test(trimmed)) {
        // Let the fork resolve slash-command names (`/he`, including an
        // indented form after its provider-side normalization).
      } else {
        // Still run the provider request so the separate extension
        // autocomplete chain can answer ordinary positions. MentionProvider's
        // host file branch remains closed for this `none` context.
        this.requestAutocomplete({ force: true, explicitTab: true })
        return
      }
    }
    // A closed-dropdown Tab in shell mode is always a shell-completion
    // request: command names, variables, Git subcommands and path arguments
    // share the selected Host/Direct port. Letting other shell words fall
    // through to Bash's intrinsic editor completion would bypass Host locality
    // and make results depend on the Client's interactive shell state.
    if (matchesKey(data, 'tab') && !this.isShowingAutocomplete() && this.inputMode !== 'prompt') {
      this.requestAutocomplete({ force: true, explicitTab: true })
      return
    }
    // Bracketed paste: captured at the RAW layer BEFORE the base editor
    // sees it. The prefix normalization therefore happens PRE-INSERT —
    // the base editor's undo snapshots contain the NORMALIZED body, so
    // undoing a normalized paste can never resurrect a raw `!!` in the
    // document (the shell-editor-mode invariant: prefixes are state,
    // never document text). Large pastes (>10 lines / >1000 chars) keep
    // the fork's paste-registry path because the stripped content is
    // re-wrapped as a bracketed paste below.
    if (this.pasteCapture !== null || data.includes('\x1b[200~')) {
      // Drain paste chunks ITERATIVELY: one input chunk may carry many
      // complete paste segments — recursion per segment would overflow
      // the stack. The autocomplete reopen runs AFTER the normalized
      // pastes and the residual input landed, so a pasted `@dir/` reopens
      // like ordinary input. The inline skill check runs on the POST-PASTE
      // document state (never the raw paste event, which carries ESC and
      // would trip the per-keystroke gate below).
      this.processPasteChunks(data)
      this.requestInlineSkillCompletionIfSeated()
      this.reopenAutocompleteAfterInput()
      return
    }
    if (data !== '') super.handleInput(data)
    this.triggerNonstandardMentionCompletion(data)
    this.triggerInlineSkillCompletion(data)
    this.triggerInlinePathArgumentCompletion(data)
    this.reopenAutocompleteAfterInput()
  }

  /** Trigger the provider for mention boundaries that the vendored editor's
   * generic symbol gate does not know about (CJK glue and `=`/quote
   * delimiters). Ordinary prose and path positions remain untouched; the
   * shared classifier is the only file-context decision point. */
  private triggerNonstandardMentionCompletion(data: string): void {
    if (this.isShowingAutocomplete()) return
    const printable = decodePrintableKey(data) ?? (data.length === 1 && data.charCodeAt(0) >= 32 ? data : undefined)
    // Virtual terminals and paste-like test seams may deliver several plain
    // characters in one input event. Escape sequences are navigation/control
    // keys, not text, even though their bytes include printable characters.
    if (printable === undefined && data.includes('\x1b')) return
    if (printable === undefined && ![...data].some(character => character.charCodeAt(0) >= 32)) return
    const { line, col } = this.getCursor()
    const before = this.getLines()[line]?.slice(0, col) ?? ''
    const context = classifyFileCompletionContext(before, FILE_ARGUMENT_COMMANDS, { line, shell: this.isShellDocumentLine(before) })
    if (context.kind !== 'mention') return
    const beforeAt = before[context.range.start - 1]
    // Start/space/tab are already handled by the fork for bare mentions. Its
    // generic gate does not reliably recognize quoted forms (`@"...`),
    // including when they begin after whitespace, so the classified quoted
    // context is an explicit exception. Nonstandard boundaries (`=`, CJK,
    // quote delimiters) are also owned by this consumer-side trigger and must
    // work when a real terminal delivers one key per input event.
    const quotedMention = context.query.startsWith('@"')
    const nonstandardBoundary = beforeAt !== undefined && beforeAt !== ' ' && beforeAt !== '\t'
    if (!quotedMention && !nonstandardBoundary) return
    this.requestAutocomplete({ force: false, explicitTab: false })
  }

  /**
   * Trigger the provider while the cursor sits inside a declared path
   * ARGUMENT that is not the first line's leading command
   * (`hi /image sh`, a later line's `/attach no`). The vendored editor's
   * per-letter trigger only recognizes its own line-start slash-command
   * context, so an INLINE argument position would otherwise stay silent until
   * an explicit Tab — the same consumer-side gap the `@`/skill triggers close.
   * The ONE classifier decides; ordinary prose and paths never reach here.
   */
  private triggerInlinePathArgumentCompletion(data: string): void {
    if (this.isShowingAutocomplete()) return
    if (this.inputMode !== 'prompt') return
    const printable = decodePrintableKey(data) ?? (data.length === 1 && data.charCodeAt(0) >= 32 ? data : undefined)
    // Navigation/control keys and paste markers are not typing.
    if (printable === undefined && data.includes('\x1b')) return
    if (printable === undefined && ![...data].some(character => character.charCodeAt(0) >= 32)) return
    const { line, col } = this.getCursor()
    const before = this.getLines()[line]?.slice(0, col) ?? ''
    const context = classifyFileCompletionContext(before, FILE_ARGUMENT_COMMANDS, { line, shell: this.isShellDocumentLine(before) })
    if (context.kind !== 'path-argument' || context.leading) return
    // One request per TYPED character, exactly like the fork's own per-letter
    // trigger in its line-start command context (an open dropdown refreshes
    // through the fork's update path; a closed one must be opened here).
    // Escape sequences and paste markers were already rejected above, so Esc
    // never re-triggers (kimi parity).
    this.requestAutocomplete({ force: false, explicitTab: false })
  }

  /** Trigger the provider for an INLINE SKILL REFERENCE position (a
   * `/name` token at a whitespace boundary in prompt mode). The vendored
   * editor's generic symbol gate REJECTS `/` as a trigger character
   * (slash commands own the line-start seat —
   * `setAutocompleteTriggerCharacters` filters it), so the host editor
   * re-triggers on the pure classifier — the same consumer-side pattern
   * as {@link triggerNonstandardMentionCompletion}. The provider itself
   * decides the candidates; this seam only opens the dropdown. */
  private triggerInlineSkillCompletion(data: string): void {
    const printable = decodePrintableKey(data) ?? (data.length === 1 && data.charCodeAt(0) >= 32 ? data : undefined)
    // Escape sequences are navigation/control keys, not text, even though
    // their bytes include printable characters (same rule as the mention
    // trigger).
    if (printable === undefined && data.includes('\x1b')) return
    if (printable === undefined && ![...data].some(character => character.charCodeAt(0) >= 32)) return
    this.requestInlineSkillCompletionIfSeated()
  }

  /** The shared post-input check: when the cursor now sits in an inline
   * skill seat (and the dropdown is closed), open the provider. Used by
   * the per-keystroke trigger AND the bracketed-paste path — the paste
   * path must judge the POST-PASTE document state, never the raw paste
   * event (which carries ESC and would trip the per-keystroke gate). */
  private requestInlineSkillCompletionIfSeated(): void {
    if (this.isShowingAutocomplete()) return
    if (this.inputMode !== 'prompt') return
    const { line, col } = this.getCursor()
    if (extractInlineSkillPrefix(this.getLines(), line, col) === undefined) return
    this.requestAutocomplete({ force: false, explicitTab: false })
  }

  /** Stitch a buffered paste-marker prefix onto this chunk. */
  private stitchPendingPasteMarker(data: string): string {
    if (this.pendingPasteMarker !== null) {
      data = this.pendingPasteMarker + data
      this.pendingPasteMarker = null
    }
    return data
  }

  /** Buffer a trailing paste-marker prefix for the next chunk: any
   * suffix that is a proper prefix of `\x1b[200~` / `\x1b[201~` — except
   * a LONE `\x1b`, which IS the complete Esc key (buffering it would
   * delay every Esc press; real terminals write a paste marker
   * atomically, so a split after the first byte is not observable in
   * practice). A complete `~`-terminated marker is never a split prefix.
   * The tail lengths are FULL byte counts (`\x1b` is one char).
   *
   * TRADEOFF (documented): a stitched sequence that never forms a real
   * marker flows through the normal chain — this also REPAIRS split CSI
   * sequences (`\x1b[A` arriving as `\x1b[` + `A`), which the fork
   * otherwise drops. The only loss is an input stream that ENDS with an
   * incomplete CSI tail and never delivers the continuation — real
   * terminals send each key's sequence atomically, so this does not
   * occur in practice, and the upstream editor is strictly worse (it
   * loses the tail immediately). */
  private bufferTrailingPasteMarker(data: string): string {
    if (data.endsWith('~')) return data
    let markerTail = 0
    if (data.endsWith('\x1b[201') || data.endsWith('\x1b[200')) markerTail = 5
    else if (data.endsWith('\x1b[20')) markerTail = 4
    else if (data.endsWith('\x1b[2')) markerTail = 3
    else if (data.endsWith('\x1b[')) markerTail = 2
    if (markerTail === 0) return data
    this.pendingPasteMarker = data.slice(-markerTail)
    return data.slice(0, -markerTail)
  }

  /** Drain one input chunk that contains paste markers ITERATIVELY. Each
   * iteration re-runs the marker stitch/tail buffering, then feeds the
   * chunk to {@link capturePaste}; the residual (trailing keys or the
   * next paste segment) becomes the next iteration. An ordinary residual
   * (no marker) goes through the full interception chain — exactly one
   * level, since it cannot re-enter the paste branch without a marker. */
  private processPasteChunks(initial: string): void {
    let chunk = initial
    for (;;) {
      chunk = this.stitchPendingPasteMarker(chunk)
      chunk = this.bufferTrailingPasteMarker(chunk)
      if (this.pasteCapture === null && !chunk.includes('\x1b[200~')) {
        if (chunk !== '') this.handleInput(chunk)
        return
      }
      const residuals = this.capturePaste(chunk)
      const residual = residuals.length > 0 ? residuals[0]! : ''
      if (residual === '') return
      chunk = residual
    }
  }

  /** Accumulate one raw bracketed-paste chunk; on the closing marker,
   * normalize (empty-prompt `!` / `!!` prefix → shell mode, prefix
   * stripped) and hand the stripped content to the base editor as a
   * re-wrapped bracketed paste, so the fork's full handlePaste path
   * (text normalization, large-paste registry, atomic undo) applies. A
   * paste into a non-empty editor, or into an already-shell-mode editor,
   * is never reinterpreted — its `!` is ordinary body text. Returns the
   * residual input (trailing keys after the closing marker) for the
   * caller to route through the full interception chain. */
  private capturePaste(data: string): string[] {
    const residuals: string[] = []
    if (this.pasteCapture === null) {
      const start = data.indexOf('\x1b[200~')
      const before = data.slice(0, start)
      if (before !== '') {
        // Residual input BEFORE the opening marker goes through the FULL
        // interception chain FIRST — a `!` in the same chunk enters the
        // shell mode and the paste then lands in that state (`!\x1b[200~cmd…`
        // is a shell command, never a prompt with a literal `!`).
        this.handleInput(before)
      }
      this.pasteCapture = { promptEmpty: this.inputMode === 'prompt' && this.getText() === '', buffer: '' }
      data = data.slice(start + '\x1b[200~'.length)
    }
    const end = data.indexOf('\x1b[201~')
    if (end === -1) {
      this.pasteCapture.buffer += data
      return residuals
    }
    this.pasteCapture.buffer += data.slice(0, end)
    const capture = this.pasteCapture
    this.pasteCapture = null
    let content = capture.buffer
    let mode: EditorInputMode = 'prompt'
    if (capture.promptEmpty && content.startsWith('!!')) {
      mode = 'shell-local'
      content = content.slice(2)
    } else if (capture.promptEmpty && content.startsWith('!')) {
      mode = 'shell-context'
      content = content.slice(1)
    }
    if (mode !== 'prompt') this.setInputMode(mode)
    const beforeText = this.getText()
    const beforeCursor = flatCursorOffset(this.getLines(), this.getCursor())
    if (content !== '') super.handleInput(`\x1b[200~${content}\x1b[201~`)
    if (mode === 'prompt' && this.inputMode === 'prompt' && content !== '' && this.onBracketedPasteCommitted !== undefined) {
      // The fork's own insertion is the ONLY evidence this span may rest on:
      // the before/after document + caret prove exactly which bytes THIS paste
      // inserted (the fork may prepend one readability space; a large paste
      // becomes a marker and fails the proof). A body that is not a candidate
      // (or not provable) never reaches the host at all, so plain text creates
      // no lease.
      const span = pastedBodySpan(
        beforeText,
        beforeCursor,
        this.getText(),
        flatCursorOffset(this.getLines(), this.getCursor()),
        content,
      )
      if (span !== undefined) this.onBracketedPasteCommitted({ text: content, span })
    }
    const remaining = data.slice(end + '\x1b[201~'.length)
    if (remaining !== '') residuals.push(remaining)
    return residuals
  }

  /**
   * Re-evaluate the CURRENT draft after a provider replacement.
   *
   * The command catalog commits asynchronously: a sessionless surface can be
   * mounted and accept a user's `@`/slash input while a later catalog snapshot
   * installs a NEW provider. The fork's `setAutocompleteProvider` cancels the
   * active request and clears the dropdown but does NOT ask the new provider
   * about the draft that is still in the editor — so an in-flight `@file`
   * query would be dropped and never re-issued (the user would have to type
   * again). Re-issue it through the SAME context gate the real triggers use:
   * only a live file-completion position (`@` mention or a declared path
   * argument) or a slash-command name/argument position may reopen, so plain
   * prose never pops a dropdown just because the catalog refreshed.
   */
  override setAutocompleteProvider(provider: AutocompleteProvider): void {
    super.setAutocompleteProvider(provider)
    this.autocompleteProviderInstalled = true
    this.reopenAutocompleteAfterProviderReplacement()
  }

  private reopenAutocompleteAfterProviderReplacement(): void {
    if (!this.autocompleteProviderInstalled || this.isShowingAutocomplete()) return
    const { line, col } = this.getCursor()
    const textBeforeCursor = this.getLines()[line]?.slice(0, col) ?? ''
    if (textBeforeCursor === '') return
    const shellDocument = this.isShellDocumentLine(textBeforeCursor)
    const fileContext = classifyFileCompletionContext(textBeforeCursor, FILE_ARGUMENT_COMMANDS, {
      line,
      shell: shellDocument,
    })
    const slashContext = !shellDocument && /^\/[^\s/]*(\s|$)/u.test(textBeforeCursor.trimStart())
    if (fileContext.kind === 'none' && !slashContext) return
    this.requestAutocomplete({ force: false, explicitTab: false })
  }

  /** Reopen `@dir/` mention completion right after a key closed it (e.g.
   * Tab accepted a directory), and the same for a slash-command path
   * argument (`/image subdir/`): the editor's natural trigger only fires on
   * letters, so a freshly accepted trailing `/` would otherwise leave the
   * children hidden until the next keystroke. Mirrors kimi's
   * reopenAutocompleteAfterInput for the @-mention case, extended to
   * path-argument commands. */
  private reopenAutocompleteAfterInput(): void {
    if (this.isShowingAutocomplete()) return
    const { line, col } = this.getCursor()
    const textBeforeCursor = this.getLines()[line]?.slice(0, col) ?? ''
    // ONE classifier (plan §11): `@dir/` mentions AND `/image dir/` arguments
    // reopen through the same directory-shaped context gate — never a
    // per-command hardcode, and never a plain trailing `/` (a `see /tmp/`
    // position stays closed).
    if ((textBeforeCursor.endsWith('/') || textBeforeCursor.endsWith('\\')) && isFileCompletionContext(textBeforeCursor, line, this.isShellDocumentLine(textBeforeCursor))) {
      this.requestAutocomplete({ force: false, explicitTab: false })
    }
  }
}
