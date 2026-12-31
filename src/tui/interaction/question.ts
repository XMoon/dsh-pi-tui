/**
 * The user-questions dialog flow (ask_user_question v2): the component that
 * sits in the EDITOR SEAT (kimi's mountEditorReplacement pattern) while the
 * agent asks — one question at a time, drafts per question, whole batch
 * submitted at the end — the Web QuestionComposer semantics (per-question
 * paging, batch submit, skip) with pi/kimi keyboard ergonomics (↑↓
 * highlight, digits, real Input for free text, review page).
 *
 * Pure component: the app layer owns the promise/abort plumbing, the seat
 * swap, and routes input here while the flow is active.
 * @module @xmoon76/dsh-pi-tui/tui/interaction/question
 */

import { decodeKittyPrintable, getKeybindings, Input, matchesKey, type KeyId, type Keybinding } from '@xmoon76/pi-tui'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { sanitizeDisplayText } from '../presentation/terminal-text.ts'
import { renderModalPeekBar } from '../presentation/interaction-markdown.ts'
import type { Component, Focusable } from '@xmoon76/pi-tui'
import { getGraphemeSegmenter, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@xmoon76/pi-tui'
import { Frame } from '../components/frame.ts'
import { ACTION_BAR_SEPARATOR, layoutActionBarRow, type ActionBarSegment } from '../presentation/action-bar.ts'
import { componentKeymap } from '../keybindings/component-keymap.ts'
import { formatKeyId } from '../keybindings/hints.ts'
import { isFixedCuaApproval } from './question-kind.ts'

/**
 * Whether the split composition installed the modal-safe no-answer navigation
 * control on the live TuiApp. Direct/TSP never install one, so their modals
 * never paint the navigation verb. The app sets this once per surface mount.
 */
let noAnswerNavigationInstalledFlag = false
let noAnswerNavigationAvailable: () => boolean = () => false
export function setNoAnswerNavigationInstalled(installed: boolean, available?: () => boolean): void {
  noAnswerNavigationInstalledFlag = installed
  noAnswerNavigationAvailable = available ?? (() => false)
}
export function noAnswerNavigationInstalled(): boolean {
  return noAnswerNavigationInstalledFlag
}
/** Whether the modal-safe navigation may run RIGHT NOW: the hint paints only
 *  when this is true, matching what pressing the key would actually do. */
export function noAnswerNavigationUsable(): boolean {
  return noAnswerNavigationInstalledFlag && noAnswerNavigationAvailable()
}
import { color } from '../theme/runtime.ts'

const segmenter = getGraphemeSegmenter()

/** Official rc.3 `cuaPermissions` risk copy for the application-consent card. */
const CUA_APPROVAL_RISK_NOTICE = `The agent can access only apps you approve, and can read and control them in the background.

Online games, messaging apps, and other applications may restrict automated control. Violating their rules can lead to your account with that app being suspended or banned.

Proceed at your own risk. To stop automated control at any time, press Stop in DeepSeek Harness.`

/** One question in a user-questions ask (dsh shape mirrored for testability). */
export interface QuestionFlowQuestion {
  /** Stable caller-provided id, echoed in the answer. */
  id: string
  /** The question to display. */
  question: string
  /** Optional short heading/group label. */
  header?: string
  /** Optional detail block rendered dimmed above the options (Web parity). */
  detail?: string
  /** Optional choices rendered as a navigable list. */
  options?: readonly { label: string; description?: string }[]
  /** Whether more than one option may be selected. */
  multiSelect?: boolean
  /** Presentation intent: approve names the recommended option label; the
   * official plan-review intent also carries the reviewed tool call identity
   * (presentation-only — the answer encoding is identical either way). */
  intent?: { kind: string; approve?: string; callId?: string }
  /** Mask the free-text row's rendered content (an authorization secret
   *  prompt). The real value stays in the input's memory (the answer
   *  returns it); only the DISPLAY is bullets, and nothing here logs,
   *  records history, or writes the transcript. */
  masked?: boolean
}

/** One answered question, keyed by id. */
export interface QuestionFlowAnswer {
  /** The answered question id. */
  id: string
  /** Selected option labels. */
  selected: string[]
  /** Free-text answer for questions without options. */
  custom?: string
}

/** One draft per question, kept while the user pages around. */
interface Draft {
  selected: Set<string>
  custom: string
  skipped: boolean
}

/**
 * The serializable local progress of one QuestionFlow (M3-3B park/reopen,
 * addendum §6): which question the user was on and every draft they had built.
 * It is deliberately detached from the live flow — a parked continued Question
 * is destroyed with its editor seat, so the controller owns the snapshot and
 * seeds it back when the SAME `(sessionId, callId)` is reopened.
 */
export interface QuestionFlowDraft {
  /** Current question index; `questions.length` is the review page. */
  readonly tab: number
  readonly answers: readonly {
    readonly selected: readonly string[]
    readonly custom: string
    readonly skipped: boolean
  }[]
}

/** The "type your own answer" row shown below options (pi isOther parity). */
const OTHER_ROW = '\u0000other'
/** The scroll-marker row's hit identity (mouse parity): the marker is a
 * DISTINCT semantic target from inert chrome — a press on an inert row
 * that repaints into the marker row must not toggle the expanded panel
 * (and vice versa). */
const MARKER_ROW = '\u0000marker'
/** The plan-review feedback Input row's hit identity (click to place the
 * text cursor; never a row selection). */
const PLAN_FEEDBACK_ROW = '\u0000plan-feedback'

/** The semantic keybindings consumed by pi-tui Input before it inserts text.
 * Keeping this ownership predicate beside QuestionFlow prevents an app-level
 * inspection remap from stealing cursor/edit controls while a free-text answer
 * is active. */
const INPUT_OWNED_KEYBINDINGS: readonly Keybinding[] = [
  'tui.select.cancel',
  'tui.editor.undo',
  'tui.input.submit',
  'tui.editor.deleteCharBackward',
  'tui.editor.deleteCharForward',
  'tui.editor.deleteWordBackward',
  'tui.editor.deleteWordForward',
  'tui.editor.deleteToLineStart',
  'tui.editor.deleteToLineEnd',
  'tui.editor.yank',
  'tui.editor.yankPop',
  'tui.editor.cursorLeft',
  'tui.editor.cursorRight',
  'tui.editor.cursorLineStart',
  'tui.editor.cursorLineEnd',
  'tui.editor.cursorWordLeft',
  'tui.editor.cursorWordRight',
]

function inputOwnsKey(data: string): boolean {
  if (data.includes('\x1b[200~') || data.includes('\x1b[201~')) return true
  if (data === '\n' || decodeKittyPrintable(data) !== undefined) return true
  if ([...data].some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f)
  })) {
    return INPUT_OWNED_KEYBINDINGS.some(keybinding => getKeybindings().matches(data, keybinding))
  }
  return data.length > 0
}

/**
 * Default total physical-row budget of the question flow itself. The
 * QuestionFrame in tui-app.ts re-derives the budget from the terminal height
 * on every render (60% cap COLLAPSED, 8..24 content rows; up to 38 when
 * expanded) and pushes it through {@link QuestionFlow.setMaxRows}; 24 is the
 * fallback for direct renders.
 * The Frame wrapper adds its two border rows, and NOTHING clips the flow's
 * output in the editor-seat layout — so EVERYTHING (tabs, question, detail,
 * options with their descriptions, scroll marker, skipped note, hint) must
 * fit in the budget.
 */
const DEFAULT_BUDGET = 24
/**
 * Smallest supported content-row budget (a 16-row terminal caps the frame at
 * 10 rows). Below this the required rows (tabs, the question's first row,
 * the current option, the hint) cannot all coexist.
 */
const MIN_SUPPORTED_BUDGET = 8
/**
 * Largest supported content-row budget: the EXPANDED frame cap (80% of the
 * terminal, at most 40 frame rows) minus the two frame borders. An explicit
 * body expand ('e' / marker click) grows the panel beyond the default 60%
 * cap — the user asked for the room; the budget math is linear and holds
 * for every budget >= MIN_SUPPORTED_BUDGET.
 */
const MAX_BUDGET = 38
/**
 * Cap for the WRAPPED page scrollport content (question + detail + options
 * with their descriptions). Beyond it the content ends in a `... more
 * content hidden` note — wrapping an unbounded 100KB detail every frame
 * would be wasteful. 256 rows keeps realistic questions AND all their
 * answerable options reachable (7 options × ~19 wrapped description rows
 * at 50 columns fits); the cap is a hard wall, so a page whose content
 * alone exceeds 256 rows ends in the note — that page is unreachable in
 * practice, and the note makes the cut non-silent.
 */
const MAX_CONTENT_ROWS = 256

/**
 * Budgeted push of `content` to `lines`, wrapping it to `width`: pushes at
 * most `budget` PHYSICAL (wrapped) rows, appends a `... N more` marker when
 * content was cut, and returns the rows left for the next section. A 5000-char
 * single-line detail wraps to dozens of rows without this — the options and
 * hints would fall outside the dialog's maxHeight and the user would be
 * choosing blind.
 * @returns the remaining budget (≥ 0).
 */
function appendWrappedBudgeted(
  lines: string[],
  firstPrefix: string,
  continuationPrefix: string,
  content: string,
  width: number,
  budget: number,
): number {
  if (budget <= 0) return 0
  const prefixWidth = Math.max(visibleWidth(firstPrefix), visibleWidth(continuationPrefix))
  const contentWidth = Math.max(1, width - prefixWidth)
  const wrapped = wrapTextWithAnsi(content, contentWidth)
  // The `... N more` marker RIDES INSIDE the budget: when content is cut,
  // content rows cap at budget−1 so a section can never silently overflow
  // the dialog's total height.
  const hidden = wrapped.length > budget ? wrapped.length - (budget - 1) : 0
  const contentLimit = wrapped.length - hidden
  let used = 0
  for (; used < contentLimit; used += 1) {
    lines.push(`${used === 0 ? firstPrefix : continuationPrefix}${wrapped[used] ?? ''}`)
  }
  if (hidden > 0) {
    lines.push(color.textDim(`${continuationPrefix}... ${hidden} more line${hidden > 1 ? 's' : ''}`))
    used += 1
  }
  return Math.max(0, budget - used)
}

/**
 * Required-first push: the FIRST physical row always carries `content` —
 * never just a cut marker — while extra rows fill `budget` and a `... N
 * more` marker reports content that was itself cut, only when a row remains
 * after the content. Used for the question body and the highlighted option
 * label, whose first rows may never vanish (a 1-row budget shows the
 * content, not the marker).
 * @returns the remaining budget (≥ 0).
 */
function appendContentFirst(
  lines: string[],
  firstPrefix: string,
  continuationPrefix: string,
  content: string,
  width: number,
  budget: number,
): number {
  if (budget <= 0) return 0
  const prefixWidth = Math.max(visibleWidth(firstPrefix), visibleWidth(continuationPrefix))
  const contentWidth = Math.max(1, width - prefixWidth)
  const wrapped = wrapTextWithAnsi(content, contentWidth)
  if (wrapped.length === 0) {
    lines.push(firstPrefix)
    return Math.max(0, budget - 1)
  }
  // The first row always carries content — never just the cut marker.
  lines.push(`${firstPrefix}${wrapped[0] ?? ''}`)
  let used = 1
  const extra = Math.min(wrapped.length - 1, Math.max(0, budget - 1))
  for (let i = 1; i <= extra; i++) {
    lines.push(`${continuationPrefix}${wrapped[i] ?? ''}`)
    used += 1
  }
  const hidden = wrapped.length - 1 - extra
  if (hidden > 0 && used < budget) {
    lines.push(color.textDim(`${continuationPrefix}... ${hidden} more line${hidden > 1 ? 's' : ''}`))
    used += 1
  }
  return Math.max(0, budget - used)
}

/** Paint one action-bar segment: the verb carries the role ink and a trailing
 *  `[Key]` cap is muted. The visible text and its layout span are unchanged. */
function paintActionSpan(text: string, role: ActionInkRole): string {
  const ink = role === 'primary' ? color.text : color.textDim
  const match = /^(.*) \[([^\]]+)\]$/.exec(text)
  return match === null ? ink(text) : `${ink(match[1]!)}${color.textMuted(` [${match[2]}]`)}`
}

/** The current question's stage tab: `Q{n}` or `Review`. */
function tabLabel(index: number, total: number): string {
  return index === total ? 'Review' : `Q${index + 1}`
}

/** One painted top-stage tab: the plain (uncoloured) text whose cells define
 *  the hit span, the themed paint, and the stable target it navigates to
 *  (`questions.length` is the Review stage). */
interface QuestionTabSegment {
  plain: string
  painted: string
  targetTab: number
}

/** One full-tab hit span in flow-content columns. */
interface PaintedQuestionTabSpan {
  targetTab: number
  startCol: number
  endCol: number
}

/**
 * Lay out the single-painted-stage-row tab strip and derive its hit spans from
 * the SAME plain segments. All tabs keep their established order and
 * two-space separators while they fit. When they do not, a contiguous window
 * around the current page is painted, the complete Review stage is kept when
 * it fits, and every omitted side is replaced by an inert `…`. Hits exist only
 * for fully painted tabs: no half label, clipped tail or rejected overflow is
 * ever clickable.
 */
function layoutQuestionTabRow(
  segments: readonly QuestionTabSegment[],
  current: number,
  width: number,
): { text: string; spans: readonly PaintedQuestionTabSpan[] } {
  const segmentWidth = (segment: QuestionTabSegment): number => visibleWidth(segment.plain)
  const partsWidth = (parts: readonly (QuestionTabSegment | undefined)[]): number =>
    parts.reduce((sum, part) => sum + (part === undefined ? 1 : segmentWidth(part)), 0)
      + Math.max(0, parts.length - 1) * 2
  const materialize = (parts: readonly (QuestionTabSegment | undefined)[]): {
    text: string
    spans: readonly PaintedQuestionTabSpan[]
  } => {
    const spans: PaintedQuestionTabSpan[] = []
    let text = ''
    let column = 0
    parts.forEach((part, index) => {
      if (index > 0) {
        text += '  '
        column += 2
      }
      if (part === undefined) {
        text += color.textDim('…')
        column += 1
        return
      }
      text += part.painted
      spans.push({ targetTab: part.targetTab, startCol: column, endCol: column + segmentWidth(part) })
      column += segmentWidth(part)
    })
    return { text, spans }
  }
  const first = segments[0]
  if (first === undefined) return { text: '', spans: [] }
  const review = segments[segments.length - 1]!
  // A flow with no question pages paints only the Review stage.
  if (segments.length === 1) {
    if (visibleWidth(review.plain) <= width) return materialize([review])
    return { text: color.textDim(truncateToWidth(review.plain, width, '…')), spans: [] }
  }
  const lastQuestion = segments.length - 2
  // All parts fit: the untouched established layout.
  const buildParts = (lo: number, hi: number, withReview: boolean): (QuestionTabSegment | undefined)[] => {
    const parts: (QuestionTabSegment | undefined)[] = []
    if (lo > 0) parts.push(undefined)
    for (let index = lo; index <= hi; index += 1) parts.push(segments[index])
    if (withReview) {
      // A middle ellipsis marks the question pages omitted before Review.
      if (hi < lastQuestion) parts.push(undefined)
      parts.push(review)
    } else {
      // The omitted tail includes every remaining question page and Review.
      parts.push(undefined)
    }
    return parts
  }
  const full = buildParts(0, lastQuestion, true)
  if (partsWidth(full) <= width) return materialize(full)
  const isReview = current >= segments.length - 1
  let lo = isReview ? lastQuestion : current
  let hi = isReview ? lastQuestion : current
  let withReview = isReview
  if (!isReview) withReview = partsWidth(buildParts(lo, hi, true)) <= width
  const currentAloneFits = (): boolean => partsWidth([segments[current]]) <= width
  const fallbackCurrent = (): { text: string; spans: readonly PaintedQuestionTabSpan[] } => {
    if (currentAloneFits()) return materialize([segments[current]])
    return { text: color.textDim(truncateToWidth(segments[current]!.plain, width, '…')), spans: [] }
  }
  if (isReview) {
    // Review expands backwards from the last question page.
    while (lo > 0 && partsWidth(buildParts(lo - 1, hi, true)) <= width) lo -= 1
  } else {
    // Alternate one page up, then one page down, until neither side fits.
    let side: 'prev' | 'next' = 'prev'
    for (;;) {
      let added = false
      for (let attempt = 0; attempt < 2 && !added; attempt += 1) {
        const direction = side
        side = side === 'prev' ? 'next' : 'prev'
        if (direction === 'prev' && lo > 0 && partsWidth(buildParts(lo - 1, hi, withReview)) <= width) {
          lo -= 1
          added = true
        } else if (direction === 'next' && hi < lastQuestion
          && partsWidth(buildParts(lo, hi + 1, withReview)) <= width) {
          hi += 1
          added = true
        }
      }
      if (!added) break
    }
  }
  const parts = buildParts(lo, hi, withReview)
  if (partsWidth(parts) > width) return fallbackCurrent()
  return materialize(parts)
}

/** Split a conventional recommendation suffix off the DISPLAY label (the
 * answer value keeps the full label — Web parseRecommendedLabel parity).
 * English-only: the TUI never writes or matches localized labels (repo
 * hard rule — user-facing strings are English). */
function parseRecommended(label: string): { label: string; recommended: boolean } {
  const suffix = /\s*\(recommended\)\s*$/i
  return suffix.test(label)
    ? { label: label.replace(suffix, ''), recommended: true }
    : { label, recommended: false }
}

/** One rendered option row model. */
interface Row {
  /** Option index, or OTHER_ROW for the free-text row. */
  key: string
  label: string
  recommended: boolean
  description?: string
}

/**
 * The OFFICIAL plan-review question shape (presentation-only): exactly one
 * question whose `intent.kind` is `plan-review`, whose `intent.approve` names
 * one of its own options, and which offers at least one other option (the
 * keep-planning class). Anything else — multiple questions, a forged intent,
 * a missing approve option — is NOT a plan review and keeps the generic
 * QuestionFlow. Labels are read from the official request; nothing here
 * matches display text or headers.
 */
export function planReviewOf(
  questions: readonly QuestionFlowQuestion[],
): { question: QuestionFlowQuestion; approve: string } | undefined {
  if (questions.length !== 1) return undefined
  const question = questions[0]
  const intent = question?.intent
  if (intent === undefined || intent.kind !== 'plan-review') return undefined
  const approve = intent.approve
  if (approve === undefined || approve === '') return undefined
  const options = question.options ?? []
  const hasApprove = options.some(option => option.label === approve)
  const hasOther = options.some(option => option.label !== approve)
  if (!hasApprove || !hasOther) return undefined
  return { question, approve }
}

/** The host-installed plan-review capability (FR7 A4). `canInspect` is the
 * LIVE executability probe (Fullscreen can toggle while the flow stays parked
 * in the seat), `inspect` the one-shot transcript locate, and `cardPresent` a
 * local read-only probe answering whether the reviewed plan card is provably
 * READABLE in the mounted transcript — present AND effectively expanded, so a
 * present but folded card is never claimed as "the plan above in terminal
 * history". */
interface PlanInspectionSeam {
  canInspect: () => boolean
  inspect: () => boolean
  cardPresent: () => boolean
}

/** The local step of the plan-review branch (one flow, one step at a time):
 * the decision list, the reading viewport, the keep-planning feedback input,
 * or the question-detail full-text fallback. */
type PlanReviewStep = 'decision' | 'reading' | 'feedback' | 'fallback'

type QuestionPointerAction = 'back' | 'progress' | 'edit' | 'leave-edit' | 'cancel' | 'submit' | 'peek' | 'copy-md'

type QuestionMouseHitKind = 'action' | 'tab' | 'option' | 'other' | 'marker' | 'inert'

/** Owner Fullscreen dense Action Bar ink: primary verbs use `text`, secondary
 *  verbs `textDim`; keycaps are muted. No bold and no `primary` flood. */
type ActionInkRole = 'primary' | 'secondary'

interface PaintedQuestionActionHit {
  row: number
  action: QuestionPointerAction
  startCol: number
  endCol: number
  tab: number
  questionId: string | undefined
  editingOther: boolean
  width: number
}

/** One painted top-stage tab span: the same render commits the painted strip
 *  and this discardable target map. `tab` + `questionId` are the SOURCE page
 *  the strip was painted for, so a press can never complete against a newer
 *  page's identically located target. */
interface PaintedQuestionTabHit {
  row: number
  targetTab: number
  startCol: number
  endCol: number
  tab: number
  questionId: string | undefined
  editingOther: boolean
  width: number
}

/**
 * The press-time semantic identity of a QuestionFlow mouse gesture. A release
 * may only act on the same flow, page, mode and last-painted hit geometry.
 */
export interface QuestionMouseGesture {
  flow: QuestionFlow
  questionIndex: number
  questionId: string | undefined
  hitKind: QuestionMouseHitKind
  hit: string | undefined
  row: number
  editingOther: boolean
  width: number
  action?: QuestionPointerAction
  startCol?: number
  endCol?: number
  /** The stable top-stage target for a `tab` gesture (questions.length is
   *  the Review stage). */
  targetTab?: number
  /** The plan-review local step at press time (only for a plan flow): a
   * release after a step transition may never be re-interpreted against the
   * newer step's painted state. */
  planStep?: PlanReviewStep
}

/**
 * The interactive question flow. Renders one question at a time with a tab
 * strip (answered marks), a navigable option list (↑↓/digits/Enter), a real
 * Input for free text, and a final REVIEW page with a clickable action row:
 * Enter submits, Esc cancels, and ← edits the last answer. Esc inside a text
 * edit keeps its existing leave-edit behavior; the app owns batch settlement.
 */
/** Caller-owned presentation status of one live Question flow: a mutable
 * status line the flow renders above its tabs while set. M3-3B uses it for
 * the timed-claim / remaining-time / continued-late-answer guidance. */
export interface QuestionFlowStatus {
  text?: string
  /**
   * Split-Client only: the flow is a LIVE forwarded interaction the Agent is
   * blocked on. The modal-safe navigation verb paints only when this is true
   * AND the split composition installed the navigation control.
   */
  navigationEligible?: boolean
}

export class QuestionFlow implements Component, Focusable {
  private readonly questions: readonly QuestionFlowQuestion[]
  private readonly onDone: (answers: QuestionFlowAnswer[]) => void
  private readonly onCancel: () => void
  private readonly drafts: Draft[]
  /** Current question index; `questions.length` is the review page. */
  private tab = 0
  /** Highlighted option index within the current question. */
  private cursor = 0
  /** Free-text editing mode (the "Type something." row or an optionless question). */
  private editingOther = false
  /**
   * The free-text edit Input. REPLACED by a fresh instance whenever the
   * edit moves to a different question (see {@link otherInputTab}): the
   * Input's undo stack and kill ring are per-instance state, so reusing
   * one instance across questions would let the previous question's
   * editing history leak into the next row (round-3 finding — Ctrl+-
   * undo / Ctrl+Y yank resurrected the previous question's text).
   */
  private otherInput = new Input({ prompt: '' })
  /**
   * The tab whose draft/in-progress text the {@link otherInput} currently
   * holds. Entering a DIFFERENT question's edit replaces the Input and
   * re-seeds from that question's draft; an Esc → navigation → ↵ round
   * trip on the SAME question keeps the live Input and its in-progress
   * text.
   */
  private otherInputTab = -1
  /**
   * Current content-row budget (8..38). The editor-seat QuestionFrame in
   * tui-app.ts re-derives it from the terminal height on every render and
   * pushes it through {@link setMaxRows}; nothing clips the flow's output
   * in that layout, so every render must fit the budget exactly.
   */
  private budget = DEFAULT_BUDGET
  private _focused = false
  /**
   * Scroll offset (content rows) into the UNIFIED page scrollport (question,
   * detail, then every option with its description, then the free-text row).
   * PageUp/PageDown move it; ↑↓/digits/click move the cursor and the render
   * follows it into view (pendingCursorScroll).
   */
  private bodyScroll = 0
  /**
   * Expanded mode ('e' / marker click): the FRAME grows toward 80% (the
   * QuestionFrame reads isBodyExpanded each render), so the scrollport is
   * taller and more of the page — including option descriptions — is visible
   * at once. Everything stays reachable by scrolling either way.
   */
  private bodyExpanded = false
  /** Cursor moved since the last render: the next render must scroll the
   * cursor's rows into view. */
  private pendingCursorScroll = false
  /** Hit map from the last render: content row -> option row key. Built each
   * render; drives fullscreen click-to-select. */
  private readonly hitMap = new Map<number, string>()
  /** Whether this flow is currently painted inside an AltScreen pointer route. */
  private mouseActionsEnabled = false
  /** Clickable spans committed by the last render's action row. */
  private paintedActionHits: PaintedQuestionActionHit[] = []
  /** Clickable spans committed by the last render's top stage row. */
  private paintedTabHits: PaintedQuestionTabHit[] = []
  /** Visible width of the free-text row's prefix (pointer + marker +
   * space) from the last render: a click while editing must translate to
   * the Input's local column. (Mouse parity.) */
  private otherPrefixWidth = 0
  /** Content width from the last render (Input hit-testing). */
  private lastContentWidth = 0
  /** Physical row of the PINNED optionless free-text input from the last
   * render (-1 = none): the optionless input renders below the scrollport
   * and is not part of the page hit map, so a click on it must be routed
   * to the Input explicitly. (Mouse parity.) */
  private pinnedOtherRow = -1
  /** Content row of the scroll marker in the last render (-1 = none);
   * clicking it toggles the expanded panel. */
  private lastMarkerRow = -1
  /** The press-time semantic identity of a mouse gesture (mouse parity):
   * the release click may only act on the EXACT target that was pressed
   * — a question advance / repaint between press and release must not
   * transfer the click to whatever repainted onto the same cell. */
  private mousePressGesture: QuestionMouseGesture | undefined
  /** Scrollport height from the last render (scroll page math). */
  private lastRegionHeight = 0
  /** Wrapped page content length from the last render. */
  private lastContentRows = 0
  /** Content rows visible in the region from the last render (region minus
   * the marker row when overflowing). */
  private lastVisibleRows = 0
  /** The unified body scrollport's content-row range in the last render's
   * output (`[start, end)`), or -1 when this frame painted no ordinary
   * question body (Review / plan-review / header-only frames). Wheel events
   * are resolved against THIS record, never against a re-measured layout. */
  private lastScrollportStart = -1
  private lastScrollportEnd = -1
  /** Whether the page content overflows the scrollport on the last render —
   * 'e' (and the scroll verbs) are available when true. */
  private lastExpandable = false
  /**
   * Optional presentation status (claiming / remaining time /
   * continued-late-answer guidance). The CALLER owns the object and may
   * mutate `text` at any time; the flow reads it on every render, so a
   * countdown tick only needs a repaint. The flow never derives a duration.
   */
  private status: QuestionFlowStatus | undefined
  /**
   * Real-answer-mutation hook (M3-3B timed lifecycle): the caller freezes its
   * local countdown on the FIRST real answer mutation. Cursor moves, focus
   * changes and other read-only operations never fire it.
   */
  private readonly onAnswerMutation: (() => void) | undefined
  private readonly onDraftChange: ((draft: QuestionFlowDraft) => void) | undefined
  /**
   * The OFFICIAL plan-review this flow renders (exact shape only — see
   * {@link planReviewOf}). While set, the flow replaces its generic
   * Q1→Review→Submit pages with the plan decision/reading/feedback steps;
   * the ordinary question machinery above stays untouched for every other
   * shape.
   */
  private readonly planReview: { question: QuestionFlowQuestion; approve: string } | undefined
  /** The current local plan-review step (the decision list by default). */
  private planStep: PlanReviewStep = 'decision'
  /** The highlighted plan decision row as an ACTION identity (never a row
   * index): the View row can appear/disappear when the host's live inspection
   * capability changes, and a remembered index would silently reinterpret
   * Keep as Approve. */
  private planCursorAction: 'view' | 'review' | 'keep' | 'approve' = 'view'
  /** The current row list's highlighted index (derived from
   * {@link planCursorAction}; recomputed on every use). */
  private planCursor = 0
  /** The keep-planning feedback Input (Client-local ephemeral text; the draft
   * survives Esc back to the decision list). */
  private planFeedbackInput = new Input({ prompt: '' })
  /** Scroll offset of the plan FALLBACK full-text page (question.detail). */
  private planFallbackScroll = 0
  /** The visible content rows the last fallback render windowed (paging). */
  private planFallbackVisible = 1

  constructor(
    questions: readonly QuestionFlowQuestion[],
    onDone: (answers: QuestionFlowAnswer[]) => void,
    onCancel: () => void,
    onAnswerMutation?: () => void,
    onDraftChange?: (draft: QuestionFlowDraft) => void,
    /** Local progress to restore (park/reopen of the SAME call). */
    initialDraft?: QuestionFlowDraft,
  ) {
    this.questions = questions
    this.onDone = onDone
    this.onCancel = onCancel
    this.onAnswerMutation = onAnswerMutation
    this.onDraftChange = onDraftChange
    this.planReview = planReviewOf(questions)
    this.drafts = questions.map((_question, index) => {
      const seed = initialDraft?.answers[index]
      return {
        selected: new Set(seed?.selected ?? []),
        custom: seed?.custom ?? '',
        skipped: seed?.skipped ?? false,
      }
    })
    if (initialDraft !== undefined) {
      this.tab = Math.min(Math.max(0, initialDraft.tab), questions.length)
      // The plan branch re-seeds ONLY its feedback draft (its single local
      // progress fact); a parked decision cursor starts fresh at View/Keep.
      if (this.planReview !== undefined) {
        this.planFeedbackInput.setValue(initialDraft.answers[0]?.custom ?? '')
      }
    }
    // The free-text input keeps the last answer for re-entry.
    this.otherInput.onSubmit = (value) => this.commitOther(value)
    // The Input's generic cancel (Esc/Ctrl+C) ALWAYS leaves the text
    // edit back to the outer layer (option list for choices, navigation
    // state for optionless) — the flow itself cancels only from that
    // outer state (handleOtherEscape → exitOther; question.cancel /
    // navigation-state Ctrl+C → onCancel).
    this.otherInput.onEscape = () => this.handleOtherEscape()
    // The plan-review branch's feedback Input submits/leaves through the plan
    // step machine, never the generic commitOther path (which would clear the
    // selected label on custom text).
    this.planFeedbackInput.onSubmit = (value) => this.submitPlanFeedback(value)
    this.planFeedbackInput.onEscape = () => { this.planStep = 'decision' }
    // An optionless first question edits text from the start.
    this.syncEditMode()
  }

  /** The plan decision rows in FIXED order: `View plan` first (Fullscreen
   * only, offered by the host through {@link setPlanInspection}), then the
   * `View review text` exception when the transcript card is not provably
   * readable, then `Keep planning…` (feedback), then the official approve
   * label last. The approve row is never the default cursor. */
  private planDecisionRows(): { action: 'view' | 'review' | 'keep' | 'approve'; label: string }[] {
    if (this.planReview === undefined) return []
    const rows: { action: 'view' | 'review' | 'keep' | 'approve'; label: string }[] = []
    const canInspect = this.planInspection?.canInspect() === true
    if (canInspect) rows.push({ action: 'view', label: 'View plan' })
    // 3.5's EXCEPTION, not a normal row: the in-flow full text is the reading
    // entry only where the transcript cannot be read by this surface (Regular
    // has no app-owned seek) AND the official card is not provably READABLE in
    // the mounted transcript (the probe proves presence AND effective
    // expansion, not mere existence). In Fullscreen the frozen three-row
    // layout stands and a FAILED locate degrades View plan to this same page.
    const detail = this.planReview.question.detail
    const cardReadable = !canInspect && this.planInspection?.cardPresent() === true
    if (!canInspect && !cardReadable && detail !== undefined && detail.trim() !== '') {
      rows.push({ action: 'review', label: 'View review text' })
    }
    // The official request may offer several non-approve options; the frozen
    // decision UI is ONE Keep row, so the FIRST non-approve option (the
    // official option order) is the keep-planning class and the label this
    // branch answers with. It is never chosen by display text.
    const keep = (this.planReview.question.options ?? [])
      .find(option => option.label !== this.planReview!.approve)
    if (keep !== undefined) rows.push({ action: 'keep', label: `${keep.label}…` })
    rows.push({ action: 'approve', label: `${this.planReview.approve} plan` })
    return rows
  }

  /** The host-installed plan inspection capability (A4): a read-only
   * viewport request the flow triggers from the `View plan` decision row, plus
   * the LIVE executability probe (Fullscreen can toggle while this flow stays
   * parked in the seat). The flow itself owns no transcript geometry. */
  private planInspection: PlanInspectionSeam | undefined

  /** Install the host's plan inspection capability (A4). Called by the
   * mounting host after the flow exists AND on every queued handover;
   * `undefined` removes the capability (the decision list then has no View
   * row). Returns false when the flow is not a plan review. */
  setPlanInspection(seam: PlanInspectionSeam | undefined): boolean {
    if (this.planReview === undefined) return false
    this.planInspection = seam
    return true
  }

  /** Resolve the highlighted row index from the remembered ACTION: a row that
   * no longer exists (the View row lost its live capability) falls back to the
   * FIRST row (Keep) — never to Approve, and never silently. */
  private planCursorIndex(rows: readonly { action: 'view' | 'review' | 'keep' | 'approve' }[]): number {
    const index = rows.findIndex(row => row.action === this.planCursorAction)
    if (index >= 0) return index
    const fallback = rows[0]
    this.planCursorAction = fallback?.action ?? 'keep'
    return 0
  }

  /** Whether this flow renders the official plan-review branch. */
  isPlanReviewFlow(): boolean {
    return this.planReview !== undefined
  }

  /** The live question inputs for the Markdown copy projection. */
  questionsForMarkdown(): readonly QuestionFlowQuestion[] {
    return this.questions
  }

  /** A single physical-line summary for the collapsed Peek bar. */
  peekSummary(): string {
    if (this.tab >= this.questions.length) {
      return `Review (${this.questions.length}/${this.questions.length})`
    }
    const question = this.questions[this.tab]
    const label = question === undefined
      ? ''
      : sanitizedPhysicalLine(question.header ?? question.question)
    return `(${this.tab + 1}/${this.questions.length}) ${label}`
  }

  /** Drop all painted pointer geometry before painting the Peek bar. */
  clearPointerProjection(): void {
    this.hitMap.clear()
    this.paintedActionHits = []
    this.paintedTabHits = []
    this.lastMarkerRow = -1
    this.pinnedOtherRow = -1
    this.lastScrollportStart = -1
    this.lastScrollportEnd = -1
    this.mousePressGesture = undefined
  }

  /** The official plan-review question DTO, for the HOST's read-only
   * inspection (the intent's callId is the reviewed tool invocation). */
  planReviewQuestionForHost(): QuestionFlowQuestion | undefined {
    return this.planReview?.question
  }

  /** Whether the plan branch currently shows its reading step. */
  isPlanReading(): boolean {
    return this.planReview !== undefined && this.planStep === 'reading'
  }

  /** The plan branch's feedback draft (the park/reopen snapshot keeps the
   * user's in-progress revision text). */
  private planFeedbackText(): string {
    return this.planFeedbackInput.getValue()
  }

  /** Enter the reading step: the host's one-shot inspection already ran (it
   * returned true); the flow only swaps its local step. */
  enterPlanReading(): void {
    if (this.planReview === undefined) return
    this.planStep = 'reading'
  }

  /** The keep-planning feedback submit: an empty text answers the OFFICIAL
   * keep-planning label alone; non-empty text adds it as `custom`. Never
   * clears `selected` (the generic submit's custom-first behavior would). */
  private submitPlanFeedback(value: string): void {
    const plan = this.planReview
    if (plan === undefined) return
    const keep = (plan.question.options ?? []).find(option => option.label !== plan.approve)?.label
    if (keep === undefined) return
    this.notifyMutation()
    this.onDone([{
      id: plan.question.id,
      selected: [keep],
      ...value.trim() === '' ? {} : { custom: value },
    }])
  }

  /** The plan approve submit: the OFFICIAL approve label, nothing else. */
  private submitPlanApprove(): void {
    const plan = this.planReview
    if (plan === undefined) return
    this.notifyMutation()
    this.onDone([{ id: plan.question.id, selected: [plan.approve] }])
  }

  /**
   * Focus mirror for the editor-seat layout: the app focuses the wrapping
   * QuestionFrame, which forwards here. The free-text Input renders its
   * hardware cursor only while focused AND editing, so the mirror must sync
   * it — a plain field would leave the cursor permanently hidden.
   */
  get focused(): boolean {
    return this._focused
  }

  set focused(value: boolean) {
    this._focused = value
    if (this.editingOther) this.otherInput.focused = value
    if (this.planReview !== undefined && this.planStep === 'feedback') this.planFeedbackInput.focused = value
  }

  /**
   * Replace the content-row budget (the Frame wrapper adds its two border
   * rows on top). Called by QuestionFrame on every render immediately
   * before the flow renders, so no invalidation is needed; values outside
   * [MIN_SUPPORTED_BUDGET, MAX_BUDGET] are clamped.
   */
  setMaxRows(rows: number): void {
    this.budget = Math.max(MIN_SUPPORTED_BUDGET, Math.min(MAX_BUDGET, Math.floor(rows)))
  }

  /** The read-only interaction identity of the CURRENT tab: which question is
   *  shown and whether the free-text editor owns the keys. A host that keeps a
   *  pointer gesture across a keyboard interaction re-proves it before the
   *  release, so leaving EDIT can never turn the same cell into a flow cancel. */
  interactionIdentity(): string {
    if (this.planReview !== undefined) return `plan:${this.planStep}`
    return `${this.tab}:${this.editingOther ? 'edit' : 'navigate'}`
  }

  /**
   * Replace the caller-owned status line (claiming / remaining time /
   * continued guidance). `undefined` renders no status row; the flow itself
   * never fabricates a duration.
   */
  setStatus(status: QuestionFlowStatus | undefined): void {
    this.status = status
  }

  /** Fire the real-answer-mutation hooks: the timed-lifecycle countdown freeze
   *  and the controller's draft keeper (park preserves in-progress answers). */
  private notifyMutation(): void {
    this.onAnswerMutation?.()
    this.onDraftChange?.(this.draftSnapshot())
  }

  /** Snapshot the local progress for a park (addendum §6). Kept separate from
   *  the internal per-question `draft()` accessor. */
  draftSnapshot(): QuestionFlowDraft {
    if (this.planReview !== undefined) {
      // The plan branch's local progress is its feedback draft (the decision
      // itself is never a durable answer until submitted).
      return {
        tab: 0,
        answers: [{ selected: [], custom: this.planFeedbackText(), skipped: false }],
      }
    }
    return {
      tab: this.tab,
      answers: this.drafts.map(entry => ({
        selected: [...entry.selected],
        custom: entry.custom,
        skipped: entry.skipped,
      })),
    }
  }

  /** Whether the panel is expanded (the frame grows toward 80% of the
   * terminal — QuestionFrame reads this every render). */
  isBodyExpanded(): boolean {
    return this.bodyExpanded
  }

  /**
   * Whether this flow owns a fixed response key for the current mode. TuiApp
   * asks the component before routing a configurable inspection action so a
   * remap cannot steal Question verbs or any semantic key consumed by the
   * shared free-text Input. Printable input in the optionless navigation state
   * is also local: it re-enters the text editor instead of becoming a
   * transcript action.
   */
  ownsFixedKey(data: string): boolean {
    if (this.planReview !== undefined) {
      if (this.planStep === 'feedback') {
        return inputOwnsKey(data)
          || componentKeymap.matches(data, 'question.confirm')
          || componentKeymap.matches(data, 'question.cancel')
          || componentKeymap.matches(data, 'question.pageUp')
          || componentKeymap.matches(data, 'question.pageDown')
      }
      if (this.planStep === 'reading') {
        return componentKeymap.matches(data, 'question.cancel')
          || componentKeymap.matches(data, 'question.cursorUp')
          || componentKeymap.matches(data, 'question.cursorDown')
          || componentKeymap.matches(data, 'question.pageUp')
          || componentKeymap.matches(data, 'question.pageDown')
          || matchesKey(data, 'home')
          || matchesKey(data, 'end')
      }
      if (this.planStep === 'fallback') {
        return componentKeymap.matches(data, 'question.cancel')
          || componentKeymap.matches(data, 'question.pageUp')
          || componentKeymap.matches(data, 'question.pageDown')
      }
      // Decision list.
      return componentKeymap.matches(data, 'question.confirm')
        || componentKeymap.matches(data, 'question.cancel')
        || componentKeymap.matches(data, 'question.cursorUp')
        || componentKeymap.matches(data, 'question.cursorDown')
    }
    if (this.editingOther) {
      return inputOwnsKey(data)
        || componentKeymap.matches(data, 'question.confirm')
        || componentKeymap.matches(data, 'question.cancel')
        || componentKeymap.matches(data, 'question.pageUp')
        || componentKeymap.matches(data, 'question.pageDown')
    }
    if (this.tab >= this.questions.length) {
      return componentKeymap.matches(data, 'question.confirm')
        || componentKeymap.matches(data, 'question.cancel')
        || componentKeymap.matches(data, 'question.previous')
        || data === 'h'
    }
    const optionless = this.isOptionless()
    if (optionless && inputOwnsKey(data)) return true
    if (!optionless && /^[1-9]$/.test(data)) return true
    if (componentKeymap.matches(data, 'question.confirm')
      || componentKeymap.matches(data, 'question.cancel')
      || componentKeymap.matches(data, 'question.previous')
      || componentKeymap.matches(data, 'question.next')
      || componentKeymap.matches(data, 'question.cursorUp')
      || componentKeymap.matches(data, 'question.cursorDown')
      || componentKeymap.matches(data, 'question.pageUp')
      || componentKeymap.matches(data, 'question.pageDown')
      || componentKeymap.matches(data, 'question.toggleExpand')) return true
    // Space is the multi-select LIST-mode checkbox verb ONLY. In the edit
    // (handled above) space is ordinary Input text ("hello world" must
    // type), and a single-select list owns no toggle — Space falls through
    // to the app layer there.
    if (!optionless
      && this.questions[this.tab]?.multiSelect === true
      && componentKeymap.matches(data, 'question.toggleSelection')) return true
    return !optionless && (data === 'h' || data === 'j' || data === 'k' || data === 'l')
  }

  /**
   * Reset the view (scroll + expanded + pending cursor follow) — called on
   * every tab change so each question starts at its top, collapsed.
   * The last painted body/hit geometry belongs to the OLD page: the host may
   * deliver another event (wheel/click) before the deferred repaint, so the
   * old scrollport and hit maps must be revoked here as well.
   */
  private resetBodyView(): void {
    this.bodyScroll = 0
    this.bodyExpanded = false
    this.pendingCursorScroll = false
    this.lastScrollportStart = -1
    this.lastScrollportEnd = -1
    this.lastRegionHeight = 0
    this.lastContentRows = 0
    this.lastVisibleRows = 0
    this.lastExpandable = false
    this.lastMarkerRow = -1
    this.pinnedOtherRow = -1
    this.hitMap.clear()
    this.paintedActionHits = []
    this.paintedTabHits = []
    this.mousePressGesture = undefined
  }

  /**
   * Page the unified scrollport. One page = the visible content rows. No-op
   * when the content fits the region.
   */
  private scrollBody(direction: -1 | 1): void {
    const visible = this.lastVisibleRows
    if (visible <= 0 || this.lastContentRows <= visible) return
    const maxScroll = this.lastContentRows - visible
    this.bodyScroll = Math.max(0, Math.min(this.bodyScroll + direction * visible, maxScroll))
  }

  /**
   * Wheel over the question body: move the unified scrollport by a whole
   * event's line delta, resolved ONLY against the LAST painted body range.
   * Returns whether the body really scrolled; a row outside the scrollport
   * (tabs, action bar, border), a non-overflowing page, a Review page and a
   * clamped boundary stay inert. The plan-review branch has its own reading
   * path and never enters here.
   */
  wheelBy(deltaLines: number, localRow: number): boolean {
    if (this.planReview !== undefined || deltaLines === 0) return false
    if (this.lastScrollportStart < 0 || localRow < this.lastScrollportStart
      || localRow >= this.lastScrollportEnd) return false
    const visible = this.lastVisibleRows
    if (visible <= 0 || this.lastContentRows <= visible) return false
    const maxScroll = this.lastContentRows - visible
    const next = Math.max(0, Math.min(this.bodyScroll + deltaLines, maxScroll))
    if (next === this.bodyScroll) return false
    this.bodyScroll = next
    // A real scroll invalidates any in-flight click gesture: the host
    // consumes the wheel before the alt screen can retire it, so the
    // press/release identity must be dropped HERE or a release could still
    // activate a tab/action that was pressed before the viewport moved.
    this.mousePressGesture = undefined
    // A wheel move is the user's explicit viewport command: never let the
    // next render's cursor-follow snap the body back to the highlighted row.
    this.pendingCursorScroll = false
    return true
  }

  /** Toggle the expanded panel ('e' or a click on the scroll marker).
   * Expanding is only meaningful when the page content overflows the
   * scrollport (everything fits -> a taller panel shows nothing new). The
   * SCROLL POSITION is kept: the taller region reveals MORE rows where the
   * user is looking (e.g. the option descriptions they scrolled to), instead
   * of jumping back to the top — the render clamps the offset to the new
   * maxScroll. */
  private toggleExpanded(): void {
    if (!this.bodyExpanded && !this.lastExpandable) return
    this.bodyExpanded = !this.bodyExpanded
  }

  /**
   * Record the press-time semantic identity of a mouse gesture (mouse
   * parity): the release click may only act on the EXACT target that was
   * pressed. The identity is the question id + the LAST-PAINTED hit
   * (option key / OTHER_ROW / undefined chrome) — never the physical
   * row alone, so a question advance or repaint between press and
   * release can never transfer the click to a different target.
   */
  beginMousePress(row: number, x?: number): QuestionMouseGesture | undefined {
    this.mousePressGesture = undefined
    const question = this.questions[this.tab]
    const actionHit = x === undefined ? undefined : this.paintedActionHits.find(hit =>
      hit.row === row && x >= hit.startCol && x < hit.endCol,
    )
    if (actionHit !== undefined
      && actionHit.tab === this.tab
      && actionHit.questionId === question?.id
      && actionHit.editingOther === this.editingOther
      && actionHit.width === this.lastContentWidth) {
      const gesture: QuestionMouseGesture = {
        flow: this,
        questionIndex: this.tab,
        questionId: question?.id,
        hitKind: 'action',
        hit: undefined,
        row,
        editingOther: this.editingOther,
        width: this.lastContentWidth,
        action: actionHit.action,
        startCol: actionHit.startCol,
        endCol: actionHit.endCol,
        ...(this.planReview === undefined ? {} : { planStep: this.planStep }),
      }
      this.mousePressGesture = gesture
      return gesture
    }

    const tabHit = x === undefined ? undefined : this.paintedTabHits.find(hit =>
      hit.row === row && x >= hit.startCol && x < hit.endCol,
    )
    if (tabHit !== undefined
      && tabHit.tab === this.tab
      && tabHit.questionId === question?.id
      && tabHit.editingOther === this.editingOther
      && tabHit.width === this.lastContentWidth) {
      const gesture: QuestionMouseGesture = {
        flow: this,
        questionIndex: this.tab,
        questionId: question?.id,
        hitKind: 'tab',
        hit: undefined,
        row,
        editingOther: this.editingOther,
        width: this.lastContentWidth,
        targetTab: tabHit.targetTab,
        startCol: tabHit.startCol,
        endCol: tabHit.endCol,
        ...(this.planReview === undefined ? {} : { planStep: this.planStep }),
      }
      this.mousePressGesture = gesture
      return gesture
    }

    const hit = this.hitMap.get(row)
    const gesture: QuestionMouseGesture = {
      flow: this,
      questionIndex: this.tab,
      questionId: question?.id,
      hitKind: hit === undefined ? 'inert' : hit === OTHER_ROW ? 'other' : hit === MARKER_ROW ? 'marker' : hit === PLAN_FEEDBACK_ROW ? 'other' : 'option',
      hit,
      row,
      editingOther: this.editingOther,
      width: this.lastContentWidth,
      ...(this.planReview === undefined ? {} : { planStep: this.planStep }),
    }
    this.mousePressGesture = gesture
    return gesture
  }

  /**
   * Complete a mouse gesture: the release click may only run the action
   * for the EXACT press-time identity. The gesture OBJECT itself is part
   * of the identity — a queued flow that took over the seat after the
   * previous flow settled can never consume the previous flow's press
   * (its own mousePressGesture is undefined or a different object). A
   * mismatch (question advanced, the cell repainted to a different
   * target, the gesture was never started) is a no-op — the stale
   * identity is always consumed.
   */
  completeMouseClick(gesture: QuestionMouseGesture | undefined, row: number, x?: number): void {
    const pressedGesture = this.mousePressGesture
    this.mousePressGesture = undefined
    if (gesture === undefined || gesture !== pressedGesture) return
    const question = this.questions[this.tab]
    if (gesture.flow !== this
      || gesture.questionIndex !== this.tab
      || gesture.row !== row
      || gesture.editingOther !== this.editingOther
      || gesture.width !== this.lastContentWidth) return
    if (gesture.questionId !== question?.id) return
    // FR7: a plan step transition between press and release makes the old
    // gesture inert — the same painted cells in another step are another verb.
    if (gesture.planStep !== undefined && this.planReview !== undefined && gesture.planStep !== this.planStep) return

    if (gesture.hitKind === 'action') {
      if (x === undefined || gesture.action === undefined) return
      const actionHit = this.paintedActionHits.find(hit =>
        hit.row === row && x >= hit.startCol && x < hit.endCol,
      )
      if (actionHit === undefined
        || actionHit.action !== gesture.action
        || actionHit.startCol !== gesture.startCol
        || actionHit.endCol !== gesture.endCol
        || actionHit.tab !== this.tab
        || actionHit.questionId !== question?.id
        || actionHit.editingOther !== this.editingOther
        || actionHit.width !== this.lastContentWidth) return
      this.applyPointerAction(actionHit.action)
      return
    }

    if (gesture.hitKind === 'tab') {
      if (x === undefined || gesture.targetTab === undefined) return
      const tabHit = this.paintedTabHits.find(hit =>
        hit.row === row && x >= hit.startCol && x < hit.endCol,
      )
      if (tabHit === undefined
        || tabHit.targetTab !== gesture.targetTab
        || tabHit.startCol !== gesture.startCol
        || tabHit.endCol !== gesture.endCol
        || tabHit.tab !== this.tab
        || tabHit.questionId !== question?.id
        || tabHit.editingOther !== this.editingOther
        || tabHit.width !== this.lastContentWidth) return
      this.navigateToTab(tabHit.targetTab)
      return
    }

    if (gesture.hitKind === 'inert') return
    const hit = this.hitMap.get(row)
    if (hit !== gesture.hit) return
    const hitKind = hit === OTHER_ROW || hit === PLAN_FEEDBACK_ROW ? 'other' : hit === MARKER_ROW ? 'marker' : 'option'
    if (hitKind !== gesture.hitKind) return
    this.clickRow(row, x)
  }

  private applyPointerAction(action: QuestionPointerAction): void {
    if (this.planReview !== undefined) {
      this.applyPlanPointerAction(action)
      return
    }
    switch (action) {
      case 'back':
        this.backToPreviousQuestion()
        return
      case 'progress':
        if (this.editingOther) this.commitOther(this.otherInput.getValue())
        else this.continueCurrentQuestion()
        return
      case 'edit':
        this.enterOther()
        return
      case 'leave-edit':
        this.handleOtherEscape()
        return
      case 'cancel':
        this.onCancel()
        return
      case 'submit':
        this.submit()
        return
      case 'peek':
        this.onTogglePeek?.()
        return
      case 'copy-md':
        this.onCopyMarkdown?.()
        return
    }
  }

  /** The plan branch's pointer actions: each painted span names the plan step
   * verb it really performs; the generic question verbs are never reused
   * (submit never fires from a reading Back row). */
  private applyPlanPointerAction(action: QuestionPointerAction): void {
    if (action === 'copy-md') {
      this.onCopyMarkdown?.()
      return
    }
    if (this.planStep === 'decision') {
      if (action === 'edit') {
        this.executePlanRow('keep')
        return
      }
      if (action === 'progress') {
        this.executePlanRow('view')
        return
      }
      if (action === 'submit') {
        this.executePlanRow('approve')
        return
      }
      if (action === 'cancel') this.onCancel()
      return
    }
    if (this.planStep === 'feedback') {
      if (action === 'submit') {
        this.submitPlanFeedback(this.planFeedbackText())
        return
      }
      if (action === 'back') this.planStep = 'decision'
      return
    }
    // reading + fallback: Back only (never a submit).
    if (action === 'back') {
      if (this.planStep === 'reading') this.onPlanReadingEnd?.()
      this.planStep = 'decision'
      this.planFallbackScroll = 0
    }
  }

  /**
   * Primary-click routing (fullscreen): an option row selects it (single-
   * select advances, multi-select toggles, the "Type something." row enters
   * free-text), and the scroll marker toggles the expanded panel. While the
   * free-text row is already editing, `x` (the flow-local column) positions
   * the Input cursor at the clicked value column — the input is never
   * reset/reseeded. The hit map reflects the LAST rendered frame, which is
   * what the user sees.
   */
  clickRow(row: number, x?: number): void {
    if (this.planReview !== undefined) {
      // The plan decision rows are real click targets (keyboard Enter
      // parity); the feedback Input row positions its cursor; the fallback
      // scroll marker pages the plan text.
      const key = this.hitMap.get(row)
      if (key === PLAN_FEEDBACK_ROW) {
        if (this.planStep !== 'feedback' || x === undefined) return
        const localX = x - 2
        if (localX < 0) return
        this.planFeedbackInput.handleMouse?.({
          type: 'press',
          button: 'left',
          x: localX,
          y: 0,
          screenX: x,
          screenY: row,
          width: Math.max(1, this.lastContentWidth - 2),
          height: 1,
          shift: false,
          alt: false,
          ctrl: false,
        })
        return
      }
      if (key === MARKER_ROW) {
        if (this.planStep !== 'fallback') return
        this.planFallbackScroll += Math.max(1, this.planFallbackVisible)
        return
      }
      if (this.planStep === 'decision' && key !== undefined && key.startsWith('plan:')) {
        const action = key.slice('plan:'.length)
        if (action === 'view' || action === 'review' || action === 'keep' || action === 'approve') {
          this.planCursorAction = action
          this.planCursor = this.planCursorIndex(this.planDecisionRows())
          this.executePlanRow(action)
        }
      }
      return
    }
    if (row < 0 || this.tab >= this.questions.length) return
    const key = this.hitMap.get(row)
    if (key === OTHER_ROW) {
      // Already typing into it: position the Input cursor at the clicked
      // value column (the prefix is pointer + marker + space). Re-entering
      // would reset the input from the draft and discard the in-progress
      // text. (Mouse parity.)
      if (this.editingOther) {
        if (x !== undefined) {
          const question = this.questions[this.tab]
          const masked = question?.masked === true && this.otherInput.getValue() !== ''
          // The Input has an EMPTY prompt: its local column 0 IS the
          // first painted value cell. The optioned row's prefix is
          // pointer + marker + space; the pinned row's leading space is
          // the only offset — no hidden "> " prompt to compensate.
          const localX = row === this.pinnedOtherRow ? x - 1 : x - this.otherPrefixWidth
          if (localX >= 0) {
            if (masked) {
              // Masked: the painted row shows one bullet per visible
              // grapheme. Map the clicked bullet column to the grapheme
              // boundary and place the real cursor there (the mask never
              // exposes the value's real cell geometry).
              this.maskedClick(localX)
              return
            }
            this.otherInput.handleMouse?.({
              type: 'press',
              button: 'left',
              x: localX,
              y: 0,
              screenX: x,
              screenY: row,
              width: Math.max(1, this.lastContentWidth - this.otherPrefixWidth),
              height: 1,
              shift: false,
              alt: false,
              ctrl: false,
            })
          }
        }
        return
      }
      if (this.isOptionless()) {
        // Optionless: the pinned input is the ONLY row (rows() is empty),
        // so re-enter the edit directly, preserving the draft (mirror
        // Enter). (Mouse parity.)
        this.enterOther()
        return
      }
      const index = this.rows().findIndex(candidate => candidate.key === OTHER_ROW)
      if (index >= 0) {
        this.cursor = index
        this.pendingCursorScroll = true
        this.enterOther()
      }
      return
    }
    if (key === MARKER_ROW) {
      this.toggleExpanded()
      return
    }
    if (key !== undefined) {
      this.cursor = Number(key)
      this.pendingCursorScroll = true
      // Mouse parity with the KEYBOARD SELECTION action (Space/digit),
      // not with Enter's continue.
      this.activateHighlightedOption()
      return
    }
  }

  /** One bullet per GRAPHEME of the real value (the mask contract: 1
   * visible grapheme = 1 mask glyph, never UTF-16 code units). Used by
   * the review page and the multi-select custom suffix so the mask
   * semantics match the editing state. */
  private maskedValue(value: string): string {
    return '•'.repeat([...segmenter.segment(value)].length)
  }

  /** One bullet per GRAPHEME of the real value, aligned with the Input's
   * horizontal-scroll viewport: the visible mask window shows the SAME
   * logical graphemes the Input renders, so a click on a visible bullet
   * maps to the visible grapheme (never the absolute value start). */
  private maskedBullets(): string {
    const value = this.otherInput.getValue()
    const graphemes = [...segmenter.segment(value)]
    const startIndex = this.maskedStartGrapheme(graphemes)
    return '•'.repeat(graphemes.length - startIndex)
  }

  /** The first grapheme index visible in the Input's horizontal-scroll
   * viewport (the mask window and the Input render the same graphemes). */
  private maskedStartGrapheme(graphemes: Array<{ index: number; segment: string }>): number {
    const startCol = this.otherInput.getRenderedStartColumn()
    let col = 0
    for (let i = 0; i < graphemes.length; i++) {
      if (col >= startCol) return i
      col += visibleWidth(graphemes[i]!.segment)
    }
    return graphemes.length
  }

  /** Map a clicked mask column to the real cursor: one visible bullet =
   * one logical grapheme (never split by UTF-16 code units), placed at
   * the grapheme boundary's UTF-16 index. */
  private maskedClick(localX: number): void {
    const value = this.otherInput.getValue()
    const graphemes = [...segmenter.segment(value)]
    const startIndex = this.maskedStartGrapheme(graphemes)
    const targetIndex = Math.min(graphemes.length, startIndex + localX)
    const cursor = targetIndex >= graphemes.length
      ? value.length
      : graphemes[targetIndex]!.index
    this.otherInput.setCursor(cursor)
  }

  /**
   * Build the UNIFIED page scrollport content: the question + detail first
   * (required-first — row 0 is always the question's first physical row),
   * a separator, then every option row (label + description), then the
   * free-text row. Each option row maps to its key for click hit-testing.
   * Capped at MAX_CONTENT_ROWS with a trailing `... more content hidden`
   * note, so wrapping an unbounded detail/description stays cheap.
   */
  private buildPageContent(
    question: QuestionFlowQuestion,
    rows: Row[],
    draft: Draft,
    multi: boolean,
    width: number,
  ): { lines: string[]; hits: Array<string | undefined> } {
    const lines: string[] = []
    const hits: Array<string | undefined> = []
    let left = MAX_CONTENT_ROWS
    left = appendContentFirst(
      lines,
      `${color.primary('?')}  `,
      '    ',
      color.textStrong(sanitizeDisplayText(question.question)),
      width,
      left,
    )
    hits.push(...new Array(lines.length).fill(undefined))
    // The official CUA application-consent card carries a separate Risks
    // warning (rc.3 `ApplicationApproval.tsx`). The generic Question detail is
    // only "manage permissions on the plugin page"; the warning is a distinct
    // presentation-only branch on the SAME question seat/answer writer.
    if (question.id === 'cua-app-access' && question.intent?.kind === 'approval') {
      left = appendWrappedBudgeted(lines, '   ', '   ', color.warning('Risks · Computer use risks'), width, left)
      for (const paragraph of CUA_APPROVAL_RISK_NOTICE.split('\n')) {
        if (left <= 0) break
        left = appendWrappedBudgeted(lines, '   ', '   ', color.warning(sanitizeDisplayText(paragraph)), width, left)
      }
    }
    if (question.detail !== undefined && question.detail !== '') {
      for (const line of question.detail.split('\n')) {
        if (left <= 1) {
          // Keep ONE row inside the cap for the cut marker: a detail that
          // never fits must still say so, without wrapping unboundedly.
          appendWrappedBudgeted(lines, '   ', '   ', color.textDim('... more content hidden'), width, left)
          break
        }
        left = appendWrappedBudgeted(lines, '   ', '   ', color.textDim(sanitizeDisplayText(line)), width, left)
      }
    }
    hits.push(...new Array(lines.length - hits.length).fill(undefined))
    lines.push('')
    hits.push(undefined)
    const customAnswer = this.hasCustomAnswer(draft)
    for (const row of rows) {
      const isCursor = rows[this.cursor] === row
      const selected = row.key === OTHER_ROW
        ? customAnswer
        : draft.selected.has(question.options?.[Number(row.key)]?.label ?? '')
      const marker = multi || row.key === OTHER_ROW
        ? selected ? color.success('[✓]') : color.textDim('[ ]')
        : selected ? color.success(`[${Number(row.key) + 1}]`) : color.textDim(`[${Number(row.key) + 1}]`)
      const pointer = isCursor ? color.primary('→') : ' '
      const prefix = `${pointer} ${marker} `
      if (row.key === OTHER_ROW && this.editingOther) this.otherPrefixWidth = visibleWidth(prefix)
      const indent = ' '.repeat(visibleWidth(prefix))
      const badge = row.recommended ? ` ${color.primary('[recommended]')}` : ''
      // The free-text row's LIST-mode label shows the saved answer, not
      // the placeholder: a revisited draft must be readable (and stay
      // masked for secrets). Only a blank draft keeps "Type something.".
      // (The row's badge stays empty there — rows() builds the OTHER row
      // with recommended: false — so the saved answer renders bare.)
      // The option label (or a saved custom answer) is external text: project
      // it BEFORE the cursor's themed paint.
      const rowLabel = sanitizeDisplayText(row.key === OTHER_ROW && !this.editingOther && customAnswer
        ? this.presentCustom(question, draft)
        : row.label)
      const label = isCursor ? color.textStrong(rowLabel) : rowLabel
      // The free-text row swaps its label for the live Input while editing.
      // An EMPTY input renders only a subtle fake cursor — show the row's
      // own label dimmed instead (a bare cursor block reads as a blank row).
      if (row.key === OTHER_ROW && this.editingOther) {
        const inputLines = this.otherInput.render(Math.max(1, width - visibleWidth(prefix)))
        const inputLine = inputLines[0] ?? ''
        if (question.masked === true && this.otherInput.getValue() !== '') {
          // A secret prompt: replace the rendered content with one bullet
          // per GRAPHEME of the real value (the input's own render pads to
          // the full width; the mask must not). The input's real value and
          // cursor are untouched — editing keeps working — only the display
          // is masked, and the value never reaches the transcript, history,
          // or any log.
          lines.push(prefix + color.textDim(this.maskedBullets()))
          hits.push(OTHER_ROW)
          continue
        }
        lines.push(prefix + (this.otherInput.getValue() === '' ? color.textDim(sanitizedPhysicalLine(row.label)) : inputLine))
        hits.push(OTHER_ROW)
        continue
      }
      const labelWidth = Math.max(1, width - visibleWidth(prefix))
      for (const wrapped of wrapTextWithAnsi(`${label}${badge}`, labelWidth)) {
        if (!this.pushPageRow(lines, hits, prefix + wrapped, row.key)) return { lines, hits }
      }
      if (row.description !== undefined && row.description !== '' && !(row.key === OTHER_ROW && this.editingOther)) {
        const descWidth = Math.max(1, width - visibleWidth(indent))
        for (const wrapped of wrapTextWithAnsi(color.textDim(sanitizeDisplayText(row.description)), descWidth)) {
          if (!this.pushPageRow(lines, hits, indent + wrapped, row.key)) return { lines, hits }
        }
      }
    }
    return { lines, hits }
  }

  /** Push one page-content row, capping at MAX_CONTENT_ROWS with a single
   * `... more content hidden` note (never a second one after the detail's).
   * @returns false when the cap was hit (callers stop building). */
  private pushPageRow(
    lines: string[],
    hits: Array<string | undefined>,
    line: string,
    key: string,
  ): boolean {
    if (lines.length >= MAX_CONTENT_ROWS) {
      if (lines[lines.length - 1]?.includes('more content hidden') !== true) {
        lines.push(color.textDim('... more content hidden'))
        hits.push(undefined)
      }
      return false
    }
    lines.push(line)
    hits.push(key)
    return true
  }

  /** The rows of the current question (options plus the free-text row). */
  private rows(): Row[] {
    const question = this.questions[this.tab]
    if (question === undefined) return []
    const rows: Row[] = (question.options ?? []).map((option, index) => {
      const { label, recommended } = parseRecommended(option.label)
      const approve = question.intent?.approve
      return {
        key: String(index),
        label,
        recommended: recommended || (approve !== undefined && option.label === approve),
        ...option.description === undefined ? {} : { description: option.description },
      }
    })
    if ((question.options?.length ?? 0) > 0 && !isFixedCuaApproval(question)) {
      rows.push({ key: OTHER_ROW, label: 'Type something.', recommended: false })
    }
    return rows
  }

  /** Whether the current question has NO selectable choices — pure free
   * text (an optionless question or a questions page whose only row is the
   * free-text row). Such a question has no list mode to fall back to: the
   * EDIT layer's Esc leaves for its NAVIGATION state (↵ re-enters the
   * edit, ←/→ page, Esc cancels the flow) instead of an option list. The
   * REVIEW page (tab past the last question) has no rows at all and must
   * never read as an edit page — syncEditMode runs on every advance,
   * review page included. */
  private isOptionless(rows: Row[] = this.rows()): boolean {
    if (this.tab >= this.questions.length) return false
    return rows.length === 0 || (rows.length === 1 && rows[0]?.key === OTHER_ROW)
  }

  /** The current question's draft. */
  private draft(): Draft | undefined {
    return this.drafts[this.tab]
  }

  /** Whether the current question has an answer (selected, custom, or skipped).
   * A custom draft counts only when NONBLANK: the draft keeps the raw
   * editor text (spaces included), so blankness — not emptiness — is the
   * answered boundary. */
  private answered(): boolean {
    const draft = this.draft()
    if (draft === undefined) return false
    return this.draftAnswered(draft)
  }

  /** Whether a draft has an answer (selected, nonblank custom, or skipped)
   * — the ONE answered-boundary predicate shared by the continue/skip
   * decision and the tab/review answered marks. */
  private draftAnswered(draft: Draft): boolean {
    return draft.selected.size > 0 || this.hasCustomAnswer(draft) || draft.skipped
  }

  /** Whether a draft's custom text is a real (nonblank) answer. */
  private hasCustomAnswer(draft: Draft): boolean {
    return draft.custom.trim() !== ''
  }

  /** Display form of a draft's custom answer: one bullet per grapheme for
   * masked questions, the raw text otherwise (the list row and the review
   * page share this rule). */
  private presentCustom(question: QuestionFlowQuestion, draft: Draft): string {
    return question.masked === true ? this.maskedValue(draft.custom) : draft.custom
  }

  /** The free-text row of the current question (present when options exist). */
  private otherRowIndex(): number {
    const rows = this.rows()
    return rows.findIndex(row => row.key === OTHER_ROW)
  }

  /** Enter on the highlighted row: the flow's CONTINUE verb. Single-select
   * adopts the highlighted option and advances; a multi-select list page
   * continues the current question (answered → advance, unanswered →
   * skip); the free-text row enters its edit. Selection itself is NOT
   * this method's job — Space/digits/mouse toggle selections via
   * {@link toggleCurrentSelection}. */
  private confirm(): void {
    const draft = this.draft()
    if (draft === undefined) return
    // An OPTIONLESS question in the NAVIGATION state (Esc left the edit):
    // there are no rows to confirm — Enter re-enters the free-text edit
    // (this is the re-entry path that keeps pure-text questions
    // editable; without it a navigation-state optionless question would
    // be a dead end).
    if (this.isOptionless()) {
      this.enterOther()
      return
    }
    const rows = this.rows()
    const row = rows[this.cursor]
    if (row !== undefined && row.key !== OTHER_ROW) {
      const question = this.questions[this.tab]
      if (question?.multiSelect === true) {
        // multi + Enter != toggle: Enter shares →'s continue/skip
        // contract — the ONE completion authority.
        this.continueCurrentQuestion()
        return
      }
      const option = question?.options?.[Number(row.key)]
      if (option !== undefined) {
        draft.selected.clear()
        draft.selected.add(option.label)
        this.notifyMutation()
        // An ordinary single-select choice REPLACES a custom answer (Web
        // parity — submit prefers a nonblank custom for single-select, so
        // leaving it would silently submit the OLD text instead of the
        // option the user just chose).
        draft.custom = ''
        draft.skipped = false
        this.advance()
      }
      return
    }
    if (row?.key === OTHER_ROW) {
      this.enterOther()
    }
  }

  /** Toggle the highlighted multi-select option (Space / digit / mouse):
   * the SELECTION action, never progression. On the free-text row it
   * enters the edit instead (the row has no checkbox state of its own).
   * `rows` may be passed by callers that already built them (the digit
   * and Space routes); the mouse route omits it. */
  private toggleCurrentSelection(rows: Row[] = this.rows()): void {
    const draft = this.draft()
    if (draft === undefined) return
    const row = rows[this.cursor]
    if (row === undefined) return
    if (row.key === OTHER_ROW) {
      this.enterOther()
      return
    }
    const label = this.questions[this.tab]?.options?.[Number(row.key)]?.label
    if (label === undefined) return
    if (draft.selected.has(label)) draft.selected.delete(label)
    else draft.selected.add(label)
    draft.skipped = false
    this.notifyMutation()
  }

  /** Activate the highlighted option row with the SELECTION semantics the
   * digit and mouse routes share: a multi-select question toggles the
   * option, a single-select question adopts it and advances (Enter's
   * continue semantics never flow through here — this is the Space/digit/
   * click parity point). */
  private activateHighlightedOption(rows: Row[] = this.rows()): void {
    if (this.questions[this.tab]?.multiSelect === true) {
      this.toggleCurrentSelection(rows)
    } else {
      this.confirm()
    }
  }

  /** The single continue authority shared by Enter (multi-select list
   * rows), → and the `l` alias: an unanswered question is skipped (Web
   * QuestionComposer parity), an answered one keeps its draft and
   * advances. */
  private continueCurrentQuestion(): void {
    if (!this.answered()) {
      this.skip()
      return
    }
    this.advance()
  }

  /** Move to the next question (or the review page on the last one). */
  private advance(): void {
    this.tab += 1
    this.cursor = 0
    this.syncEditMode()
  }

  private backToPreviousQuestion(): void {
    if (this.tab <= 0) return
    this.tab -= 1
    this.cursor = 0
    this.syncEditMode()
  }

  /**
   * Jump directly to one top-stage target: a question page or the Review
   * stage. Pure navigation: it never skips, answers, mutates or submits a
   * draft. Switching re-runs {@link syncEditMode} so the target page starts
   * with its own cursor/focus/input owner, exactly like sequential paging.
   */
  private navigateToTab(targetIndex: number): void {
    if (targetIndex < 0 || targetIndex > this.questions.length) return
    if (targetIndex === this.tab) return
    this.tab = targetIndex
    this.cursor = 0
    this.syncEditMode()
  }

  /** Optionless questions edit text directly; options start in list mode. */
  private syncEditMode(): void {
    this.resetBodyView()
    // Tab-change contract: the ANSWER TEXT survives every tab change —
    // it was synced into Draft.custom on every mutation. What is dropped
    // is only the Input's EDITOR state (undo stack, kill ring, cursor):
    // the owner is invalidated on every tab change so a re-entry builds
    // a fresh Input seeded from the target question's draft, never
    // leaking the previous question's editing history (this must happen
    // on EVERY tab change regardless of the NEXT question's type — a
    // choices stopover used to leave the old owner alive, so whether the
    // editing history leaked depended on the intermediate question's
    // kind).
    if (this.otherInputTab !== -1 && this.otherInputTab !== this.tab) {
      this.otherInputTab = -1
    }
    const optionless = this.isOptionless()
    this.editingOther = optionless
    if (optionless) {
      // A DIFFERENT question's edit gets a FRESH Input seeded from that
      // question's live draft (the Input's undo/kill history is
      // per-instance, so reuse would leak the previous question's
      // editing state — see resetOtherInput; the TEXT itself was already
      // synced into Draft.custom on every mutation and survives).
      const draft = this.draft()
      this.resetOtherInput(draft?.custom ?? '')
    } else {
      // The recommended row (intent.approve or a label suffix) is the default
      // highlight, so Enter adopts it directly (pi/questionnaire parity).
      const recommended = this.rows().findIndex(row => row.recommended)
      this.cursor = recommended >= 0 ? recommended : 0
    }
    this.otherInput.focused = this.focused && this.editingOther
  }

  /** Esc inside the free-text edit ALWAYS leaves the text edit back to the
   * outer layer — for a choices question back to its option list, for an
   * OPTIONLESS question back to the question's navigation state (where
   * Enter re-enters the edit, ←/→ page between questions, and Esc cancels
   * the flow). The flow's cancel only ever fires from that outer state, so
   * a pure-text question can never be stranded uneditable again. Shared by
   * the flow's question.cancel match and the Input's generic cancel
   * (tui.select.cancel: Esc/Ctrl+C). */
  private handleOtherEscape(): void {
    this.exitOther()
  }

  /** Sync the live editor text into the given question's draft after
   * EVERY Input mutation (typing, paste, delete, kill/yank, undo). Only
   * a REAL value change touches the answer semantics: cursor moves and
   * other read-only Input operations leave `skipped` intact (a skipped
   * blank question must stay skipped until the user actually types).
   * The selection semantics mirror the DSH Web draft model: a nonblank
   * custom replaces a single-select choice (multi-select keeps its
   * checked labels), and clearing the text never fabricates a skip. */
  private syncCustomDraft(draft: Draft, value: string): void {
    if (value === draft.custom) return
    draft.custom = value
    draft.skipped = false
    if (this.hasCustomAnswer(draft) && this.questions[this.tab]?.multiSelect !== true) {
      draft.selected.clear()
    }
    this.notifyMutation()
  }

  /** Skip the current question (empty answer) and move on. */
  private skip(): void {
    const draft = this.draft()
    if (draft === undefined) return
    draft.selected.clear()
    draft.custom = ''
    draft.skipped = true
    this.notifyMutation()
    // The skip's advance() runs syncEditMode, which invalidates the
    // free-text Input's owner on the tab change — a later re-entry
    // reseeds from the EMPTY draft, so the (skipped) row never shows
    // stale in-progress text beside it.
    this.advance()
  }

  /** Enter the free-text editing mode for the current question. The shared
   * Input keeps in-progress text across an Esc → navigation → ↵ round
   * trip on the SAME question; entering a DIFFERENT question's edit (or a
   * fresh entry) seeds from that question's live draft — the previous
   * question's editing history must never leak into the new row. */
  private enterOther(): void {
    this.editingOther = true
    if (this.otherInputTab !== this.tab) {
      const draft = this.draft()
      this.resetOtherInput(draft?.custom ?? '')
    }
    this.otherInput.focused = this.focused
  }

  /** (Re)create the free-text Input for a NEW question owner and seed it
   * with `value`. The Input's undo stack / kill ring / paste buffer are
   * PER-INSTANCE state, so a cross-question ownership change must start
   * from a fresh instance — reusing one Input across questions let
   * Ctrl+- (undo) / Ctrl+Y (yank) resurrect the previous question's text
   * in the new row (round-3 finding). */
  private resetOtherInput(value: string): void {
    // The Input has an EMPTY prompt: QuestionFlow paints its own prefix
    // (pointer + marker + space) and the pinned row's leading space, so
    // the Input's local column 0 IS the first painted value cell — no
    // hidden "> " prompt to strip or compensate in mouse translation.
    const input = new Input({ prompt: '' })
    input.onSubmit = (next) => this.commitOther(next)
    input.onEscape = () => this.handleOtherEscape()
    input.setValue(value)
    input.focused = this.focused && this.editingOther
    this.otherInput = input
    this.otherInputTab = this.tab
  }

  /** Leave text mode back to the option list. */
  private exitOther(): void {
    this.editingOther = false
    this.otherInput.focused = false
  }

  /** Enter (or the Input's synchronous submit seam) in the edit: applies
   * the empty-answer continuation semantics, leaves the edit, and
   * advances. The value is committed to the CURRENT question's draft
   * HERE — not left to the post-delivery sync — because this can run
   * from inside Input.handleInput (onSubmit), after which the flow has
   * already advanced and the old owner is gone. */
  private commitOther(value: string): void {
    const draft = this.draft()
    if (draft === undefined) return
    const text = value.trim()
    if (text === '') {
      // An empty "type something" answer counts as skipped (Web semantics) —
      // but NEVER when an earlier selection is still on the draft: the
      // skipped mark wins at submit time (`skipped` returns `selected: []`),
      // so committing empty text over a selection would silently wipe it
      // (the arrow-key move-on must keep an answered draft, list-mode
      // parity). With a selection, empty text just keeps the selection.
      if (draft.selected.size === 0) draft.skipped = true
    } else {
      // A nonblank commit IS the answer: seed the draft from the live
      // editor value (typing already synced it, but the submit seam can
      // fire before any sync when the edit was entered with residual
      // editor state), then apply the same replacement semantics.
      this.syncCustomDraft(draft, value)
    }
    this.exitOther()
    this.advance()
  }

  /** Submit the whole batch from the review page. */
  private submit(): void {
    const answers: QuestionFlowAnswer[] = this.questions.map((question, index) => {
      const draft = this.drafts[index] as Draft
      if (draft.skipped) return { id: question.id, selected: [] }
      const custom = draft.custom.trim()
      if (custom !== '' && question.multiSelect !== true) {
        return { id: question.id, selected: [], custom }
      }
      return {
        id: question.id,
        selected: [...draft.selected],
        ...custom === '' ? {} : { custom },
      }
    })
    this.onDone(answers)
  }

  /** The plan-review branch's input routing. Esc semantics by step:
   * decision = the OFFICIAL dismiss (onCancel); reading/feedback/fallback =
   * back to the decision list, never a dismiss. Enter never submits from
   * reading or fallback. Ctrl+C is always the official cancel (the §3.6
   * table: no step may leave an orphaned reading state). */
  private handlePlanInput(data: string): void {
    const plan = this.planReview
    if (plan === undefined) return
    // Ctrl+C is the official cancel in EVERY plan step — checked before the
    // step branches so the shared Input's own cancel binding never turns it
    // into a local back.
    if (matchesKey(data, 'ctrl+c')) {
      if (this.planStep === 'reading') this.onPlanReadingEnd?.()
      this.onCancel()
      return
    }
    if (this.planStep === 'feedback') {
      if (componentKeymap.matches(data, 'question.cancel')) {
        // Esc leaves the feedback edit back to the decision list, keeping
        // the draft (the Input's own onEscape does the step move).
        this.planFeedbackInput.handleInput(data)
        return
      }
      if (componentKeymap.matches(data, 'question.confirm')) {
        // The Input's onSubmit seam drives submitPlanFeedback.
        this.planFeedbackInput.handleInput(data)
        return
      }
      // Every editing key belongs to the shared Input; a REAL value change is
      // the same answer-mutation fact the generic free-text path reports
      // (freezes a timed claim and keeps the park/reopen draft live).
      const before = this.planFeedbackInput.getValue()
      this.planFeedbackInput.handleInput(data)
      if (this.planFeedbackInput.getValue() !== before) this.notifyMutation()
      return
    }
    if (this.planStep === 'reading') {
      // Reading is a HOST-owned viewport (the transcript's own scroll);
      // the flow owns the Esc-back verb and forwards scroll keys. Every
      // other key is a no-op in the seat (never an approve).
      if (componentKeymap.matches(data, 'question.cancel')) {
        this.planStep = 'decision'
        this.onPlanReadingEnd?.()
        return
      }
      if (componentKeymap.matches(data, 'question.cursorUp')) {
        this.onPlanReadingScroll?.(-1, false)
        return
      }
      if (componentKeymap.matches(data, 'question.cursorDown')) {
        this.onPlanReadingScroll?.(1, false)
        return
      }
      if (componentKeymap.matches(data, 'question.pageUp')) {
        this.onPlanReadingScroll?.(-1, true)
        return
      }
      if (componentKeymap.matches(data, 'question.pageDown')) {
        this.onPlanReadingScroll?.(1, true)
        return
      }
      // §3.2: Home/End jump to the transcript start/end (the existing
      // ScrollView owners), through the same reading-lease seam.
      if (matchesKey(data, 'home')) {
        this.onPlanReadingEdge?.('start')
        return
      }
      if (matchesKey(data, 'end')) {
        this.onPlanReadingEdge?.('end')
        return
      }
      return
    }
    if (this.planStep === 'fallback') {
      if (componentKeymap.matches(data, 'question.cancel')) {
        this.planStep = 'decision'
        this.planFallbackScroll = 0
        return
      }
      if (componentKeymap.matches(data, 'question.pageUp')) {
        this.planFallbackScroll = Math.max(0, this.planFallbackScroll - Math.max(1, this.planFallbackVisible))
        return
      }
      if (componentKeymap.matches(data, 'question.pageDown')) {
        this.planFallbackScroll += Math.max(1, this.planFallbackVisible)
        return
      }
      return
    }
    // Decision list: ↑↓ move, Enter executes the highlighted row, Esc/Ctrl+C
    // dismiss through the official cancel.
    const rows = this.planDecisionRows()
    const cursor = this.planCursorIndex(rows)
    if (componentKeymap.matches(data, 'question.cursorUp')) {
      const next = (cursor - 1 + rows.length) % rows.length
      this.planCursorAction = rows[next]!.action
      this.planCursor = next
      return
    }
    if (componentKeymap.matches(data, 'question.cursorDown')) {
      const next = (cursor + 1) % rows.length
      this.planCursorAction = rows[next]!.action
      this.planCursor = next
      return
    }
    if (componentKeymap.matches(data, 'question.cancel')) {
      this.onCancel()
      return
    }
    if (componentKeymap.matches(data, 'question.confirm')) {
      this.executePlanRow(rows[cursor]?.action)
    }
  }

  /** Execute one plan decision row (keyboard Enter and the pointer route
   * share this ONE verb; a missing inspection capability degrades View to
   * the question-detail fallback). */
  private executePlanRow(action: 'view' | 'review' | 'keep' | 'approve' | undefined): void {
    if (action === 'view') {
      if (this.planInspection?.canInspect() !== true) return
      const inspected = this.planInspection.inspect() === true
      if (inspected) {
        this.planStep = 'reading'
      } else {
        // No provable transcript target: the official question's OWN detail
        // is the fallback full text (never a claimed-located reading state).
        this.planStep = 'fallback'
        this.planFallbackScroll = 0
      }
      return
    }
    if (action === 'review') {
      // The official question's own detail: §3.5's exception. ALWAYS the full
      // text (paged to the end), never a claimed-located transcript state.
      this.planStep = 'fallback'
      this.planFallbackScroll = 0
      return
    }
    if (action === 'keep') {
      this.planStep = 'feedback'
      this.planFeedbackInput.focused = this.focused
      return
    }
    if (action === 'approve') {
      this.submitPlanApprove()
    }
  }

  /** Host hook fired when the reading step ends (Esc back): the host's
   * transcript scroll/read lease is released here (Client-local). */
  onPlanReadingEnd: (() => void) | undefined
  /** Host hook that scrolls the TRANSCRIPT viewport while the reading step
   * is active (the flow owns no transcript geometry). `page` asks for one
   * viewport page, otherwise one line; the host clamps. */
  onPlanReadingScroll: ((direction: -1 | 1, page: boolean) => void) | undefined
  /** Host hook for the reading step's Home/End jumps: the host owns the
   * ScrollView's start/end positions (the flow owns no geometry). */
  onPlanReadingEdge: ((edge: 'start' | 'end') => void) | undefined
  /** Host hook toggling the collapsed Peek bar for this Question. */
  onTogglePeek: (() => void) | undefined
  /** Host hook copying this Question and its current drafts as Markdown. */
  onCopyMarkdown: (() => void) | undefined

  handleInput(data: string): void {
    if (data === '\u0000') return
    // Any keyboard input terminates an unfinished mouse gesture: the
    // semantic state machine (Esc exits the free-text edit, Enter
    // advances, digits/arrows move the cursor, e toggles the expanded
    // panel) can reinterpret a pressed hit as a different action on
    // release — an edit-state press on the OTHER_ROW followed by Esc
    // must never re-enter the edit when the release lands before the
    // repaint.
    this.mousePressGesture = undefined
    // The plan-review branch owns its own step machine; the generic
    // question machinery below is untouched for every other shape.
    if (this.planReview !== undefined) {
      this.handlePlanInput(data)
      return
    }
    // Text mode: printable/cursor keys go to the real Input; Enter/Esc are
    // the flow's own verbs. PageUp/PageDown scroll the body even while
    // typing ('e' stays a letter here — expand is a list-mode verb).
    // All matches go through the component keymap (M5): the semantic
    // question.* actions resolve through matchesKey, so Kitty CSI-u (and
    // modifyOtherKeys) sequences are recognized alongside legacy ones —
    // the flow previously compared raw sequences ('\x1b[A' etc.), which
    // silently dropped every key on terminals that report CSI-u (the
    // zellij + Kitty-protocol case).
    if (this.editingOther) {
      // Text mode: EVERY editing key — Left/Right cursor movement,
      // Home/End, Ctrl+A/E/B/F, Backspace/Delete, word moves, kill/undo —
      // belongs to the shared Input (the flow previously intercepted
      // question.previous/next, so → committed+advanced and ← could page
      // back, stealing the text cursor). The flow keeps only its own
      // mode verbs: Enter continues, Esc leaves the edit (back to the
      // option list for choices, to the NAVIGATION state for optionless
      // — the second Esc there cancels the flow), PageUp/PageDown scroll
      // the body ('e' stays a letter here — expand is a list-mode verb).
      if (componentKeymap.matches(data, 'question.confirm')) {
        this.commitOther(this.otherInput.getValue())
      } else if (componentKeymap.matches(data, 'question.cancel')) {
        this.handleOtherEscape()
      } else if (componentKeymap.matches(data, 'question.pageUp')) {
        this.scrollBody(-1)
      } else if (componentKeymap.matches(data, 'question.pageDown')) {
        this.scrollBody(1)
      } else {
        this.deliverOtherInput(data)
      }
      return
    }
    const rows = this.rows()
    if (this.tab >= this.questions.length) {
      // The Review page has no option cursor: Enter submits, Esc cancels,
      // and ← returns to the last question with drafts intact. The action row
      // is a pointer entry to those same methods, not a second state machine.
      if (componentKeymap.matches(data, 'question.confirm')) {
        this.submit()
      } else if (componentKeymap.matches(data, 'question.cancel')) {
        this.onCancel()
      } else if (componentKeymap.matches(data, 'question.previous') || data === 'h') {
        this.backToPreviousQuestion()
      }
      return
    }
    const digit = /^[1-9]$/.exec(data)
    if (digit !== null && !this.isOptionless(rows)) {
      // A digit in an OPTIONLESS question's navigation state is text —
      // the option-choice shortcut does not exist without options (the
      // fall-through re-enters the edit below).
      const row = rows[Number(digit[0]) - 1]
      if (row !== undefined) {
        this.cursor = rows.indexOf(row)
        this.pendingCursorScroll = true
        // The digit is the SELECTION action (multi: toggle, single:
        // choose + advance), never progression — Enter's new continue
        // semantics must not leak into the digit route.
        this.activateHighlightedOption(rows)
      }
      return
    }
    if (componentKeymap.matches(data, 'question.cursorUp') || data === 'k') {
      if (rows.length === 0) {
        // An OPTIONLESS navigation state has no list: the PHYSICAL ↑ is a
        // no-op here (no selection to move, and it must not bounce the
        // user into the edit for nothing); the vim 'k' alias is plain
        // text and falls through to the auto re-enter below.
        if (componentKeymap.matches(data, 'question.cursorUp')) return
      } else if (this.cursor === 0 && this.bodyScroll > 0) {
        // ↑ at the FIRST row with the page scrolled: scroll the body UP so
        // the question overview comes back into view (the pointer stays on
        // the first row — it is already visible, so no cursor follow).
        this.scrollBody(-1)
        return
      } else {
        this.cursor = (this.cursor - 1 + rows.length) % rows.length
        this.pendingCursorScroll = true
        return
      }
    }
    if (componentKeymap.matches(data, 'question.cursorDown') || data === 'j') {
      if (rows.length === 0) {
        // Same optionless rule: physical ↓ no-ops, 'j' is text.
        if (componentKeymap.matches(data, 'question.cursorDown')) return
      } else if (this.cursor === rows.length - 1
        && this.lastExpandable && this.lastContentRows > this.bodyScroll + this.lastVisibleRows) {
        // ↓ at the LAST row with more page content below: scroll the body
        // DOWN (the pointer stays on the last row). Only when the page
        // actually overflows — otherwise ↓ keeps the wrap-around.
        this.scrollBody(1)
        return
      } else {
        this.cursor = (this.cursor + 1) % rows.length
        this.pendingCursorScroll = true
        return
      }
    }
    if (componentKeymap.matches(data, 'question.pageUp') || componentKeymap.matches(data, 'question.pageDown')) {
      // PageUp/PageDown: scroll the body scrollport (no-op when it fits).
      this.scrollBody(componentKeymap.matches(data, 'question.pageUp') ? -1 : 1)
      return
    }
    if (componentKeymap.matches(data, 'question.toggleExpand') && !this.isOptionless()) {
      // Expand/collapse the body region (the scroll marker's keyboard twin).
      // In an OPTIONLESS navigation state 'e' is plain text (no list to
      // expand) — it falls through and re-enters the edit below.
      this.toggleExpanded()
      return
    }
    if (componentKeymap.matches(data, 'question.confirm')) {
      this.confirm()
      return
    }
    // Space in a MULTI-SELECT list page toggles the highlighted option
    // (the checkbox verb — the digit route's keyboard twin). Single-
    // select owns no toggle; optionless/edit states never reach here.
    if (componentKeymap.matches(data, 'question.toggleSelection')
      && this.questions[this.tab]?.multiSelect === true
      && !this.isOptionless(rows)) {
      this.toggleCurrentSelection(rows)
      return
    }
    // ←/→ back/next (the physical arrows own these verbs). The vim h/l
    // aliases are LIST-mode conveniences only: they must NOT eat 'h'/'l'
    // inside an OPTIONLESS question's NAVIGATION state, where every
    // printable (h/l included) is text that auto-re-enters the edit
    // below (round finding — typing 'hello'/'linux' was hijacked).
    if (componentKeymap.matches(data, 'question.previous')
      || (!this.isOptionless() && data === 'h')) {
      this.backToPreviousQuestion()
      return
    }
    if (componentKeymap.matches(data, 'question.next')
      || (!this.isOptionless() && data === 'l')) {
      // → move on (the arrows own back/skip now, replacing the old 's'
      // skip key): the SAME continue/skip contract as Enter on a
      // multi-select row — one authority (continueCurrentQuestion).
      // syncEditMode resets the body view (scroll/expand) on EVERY tab
      // change — forward included — so a scrolled/expanded question never
      // leaks its view into the next one.
      this.continueCurrentQuestion()
      return
    }
    if (componentKeymap.matches(data, 'question.cancel')) {
      this.onCancel()
      return
    }
    // An OPTIONLESS question in its NAVIGATION state (Esc left the edit):
    // every key that is not one of the flow's navigation verbs (← back,
    // → skip/next, ↵ re-edit, esc cancel, PgUp/PgDn scroll) is the user
    // typing again — re-enter the text edit and hand the key to the
    // shared Input (search-box semantics: no Enter prefix needed, and
    // digits/'e' are text here, not list-mode verbs).
    if (this.isOptionless()) {
      // Ctrl+C mirrors Esc's two-stage lifecycle: the FIRST press exits
      // the edit (the Input's tui.select.cancel → handleOtherEscape),
      // the SECOND press here cancels the flow.
      if (matchesKey(data, 'ctrl+c')) {
        this.onCancel()
        return
      }
      this.enterOther()
      this.deliverOtherInput(data)
    }
  }

  /** Hand one raw key to the shared free-text Input and sync the live
   * draft afterwards — EVERY mutation path (edit mode and the optionless
   * navigation re-entry) goes through here, so Draft.custom can never go
   * stale with visible editor text.
   *
   * REENTRANCY FENCE: Input.handleInput is NOT pure — it can fire
   * onSubmit/onEscape SYNCHRONOUSLY (e.g. the submit seam for "\\n",
   * Ghostty's Kitty-mode shift+enter text mapping), and those callbacks
   * advance the tab or rebuild the Input. The post-delivery sync
   * therefore re-checks the owner (tab AND Input instance) captured
   * BEFORE the delivery and drops the sync when the callback moved the
   * flow on — otherwise the OLD question's live text would be written
   * into the NEW question's draft (commitOther already synced the old
   * draft before advancing). */
  private deliverOtherInput(data: string): void {
    const tab = this.tab
    const input = this.otherInput
    input.handleInput(data)
    if (this.tab !== tab || this.otherInput !== input) return
    const draft = this.drafts[tab]
    if (draft === undefined) return
    this.syncCustomDraft(draft, input.getValue())
  }

  invalidate(): void {
    this.otherInput.invalidate()
    this.planFeedbackInput.invalidate()
  }

  setMouseActionsEnabled(enabled: boolean): void {
    if (this.mouseActionsEnabled === enabled) return
    this.mouseActionsEnabled = enabled
    this.paintedActionHits = []
    this.paintedTabHits = []
    this.mousePressGesture = undefined
  }

  private pointerActionSegments(width: number): {
    segments: ActionBarSegment[]
    actionByInputIndex: Map<number, { action: QuestionPointerAction; role: ActionInkRole }>
  } {
    const segments: ActionBarSegment[] = []
    const actionByInputIndex = new Map<number, { action: QuestionPointerAction; role: ActionInkRole }>()
    const add = (
      action: QuestionPointerAction,
      label: string,
      key: 'question.previous' | 'question.next' | 'question.confirm' | 'question.cancel'
        | 'interaction.togglePeek' | 'interaction.copyMarkdown' | undefined,
      priority: number,
      role: ActionInkRole,
    ): void => {
      const primaryKey = key === undefined ? undefined : componentKeymap.keysFor(key)[0]
      const keycap = primaryKey === undefined
        ? ''
        : primaryKey === 'left'
          ? '←'
          : primaryKey === 'right'
            ? '→'
            : formatKeyId(primaryKey)
      actionByInputIndex.set(segments.length, { action, role })
      segments.push({ text: keycap === '' ? label : `${label} [${keycap}]`, short: label, priority })
    }
    const addHint = (text: string, priority: number): void => {
      segments.push({ text, priority })
    }
    const addBack = (): void => {
      if (this.tab > 0) add('back', 'Back', 'question.previous', 40, 'secondary')
    }
    const isLast = this.tab === this.questions.length - 1
    const progress = this.answered() ? (isLast ? 'Review' : 'Continue') : 'Skip'
    const browse = this.status?.navigationEligible === true && noAnswerNavigationUsable()
      ? `${componentKeymap.keyHint('interaction.navigateWorkspace')} browse`
      : ''
    const finish = (): {
      segments: ActionBarSegment[]
      actionByInputIndex: Map<number, { action: QuestionPointerAction; role: ActionInkRole }>
    } => {
      const drop = (target: QuestionPointerAction): void => {
        const index = segments.findIndex((_, entryIndex) =>
          actionByInputIndex.get(entryIndex)?.action === target)
        if (index < 0) return
        segments.splice(index, 1)
        const entries = [...actionByInputIndex.entries()]
          .filter(([entryIndex]) => entryIndex !== index)
          .map(([entryIndex, value]) => [entryIndex > index ? entryIndex - 1 : entryIndex, value] as const)
        actionByInputIndex.clear()
        for (const [entryIndex, value] of entries) actionByInputIndex.set(entryIndex, value)
      }
      const totalWidth = (): number =>
        segments.reduce((sum, segment) => sum + visibleWidth(segment.text), 0)
        + Math.max(0, segments.length - 1) * visibleWidth(ACTION_BAR_SEPARATOR)
      // Keep the optional Peek/Copy MD actions from pushing the established
      // action-bar labels into premature keycap compaction. They are the first
      // segments dropped when the row is tight, matching their low priority.
      if (totalWidth() > width) drop('copy-md')
      if (totalWidth() > width) drop('peek')
      return { segments, actionByInputIndex }
    }

    if (this.editingOther) {
      add('progress', isLast ? 'Review' : 'Next', 'question.confirm', 95, 'primary')
      add('peek', 'Peek', 'interaction.togglePeek', 3, 'secondary')
      add('copy-md', 'Copy MD', 'interaction.copyMarkdown', 2, 'secondary')
      add('cancel', 'Cancel flow', undefined, 90, 'secondary')
      if (this.lastExpandable) addHint('PgUp/PgDn scroll', 10)
      if (browse !== '') addHint(browse, 1)
      add('leave-edit', 'Leave edit', 'question.cancel', 1000, 'secondary')
      return finish()
    }

    if (this.tab >= this.questions.length) {
      add('submit', 'Submit', 'question.confirm', 95, 'primary')
      addBack()
      add('peek', 'Peek', 'interaction.togglePeek', 3, 'secondary')
      add('copy-md', 'Copy MD', 'interaction.copyMarkdown', 2, 'secondary')
      add('cancel', 'Cancel', 'question.cancel', 1000, 'secondary')
      return finish()
    }

    // Skip is navigation, not the primary forward action; Continue/Review is.
    add('progress', progress, 'question.next', 95, progress === 'Skip' ? 'secondary' : 'primary')
    if (this.isOptionless()) {
      add('edit', 'Edit', 'question.confirm', 50, 'secondary')
    }
    addBack()
    if (!this.isOptionless()) {
      addHint('↑↓ select', 25)
      const count = Math.min(this.rows().length, 9)
      if (count > 0) addHint(`1-${count} choose`, 20)
      if (this.questions[this.tab]?.multiSelect === true) addHint('Space toggle', 30)
    }
    if (this.lastExpandable) addHint('PgUp/PgDn scroll', 10)
    if (!this.isOptionless() && (this.lastExpandable || this.bodyExpanded)) {
      const expandKey = componentKeymap.keysFor('question.toggleExpand')[0]
      if (expandKey !== undefined) {
        // A bare unmodified letter stays lowercase in a keyboard hint
        // (design language §4.1); named keys keep their formatted label.
        const label = expandKey.length === 1 ? expandKey : formatKeyId(expandKey)
        addHint(`${label} ${this.bodyExpanded ? 'collapse' : 'expand'}`, 5)
      }
    }
    add('peek', 'Peek', 'interaction.togglePeek', 3, 'secondary')
    add('copy-md', 'Copy MD', 'interaction.copyMarkdown', 2, 'secondary')
    if (browse !== '') addHint(browse, 1)
    add('cancel', 'Cancel', 'question.cancel', 1000, 'secondary')
    return finish()
  }

  private appendPointerActionRow(lines: string[], width: number): void {
    if (!this.mouseActionsEnabled) return
    const { segments, actionByInputIndex } = this.pointerActionSegments(width)
    const layout = layoutActionBarRow(segments, width)
    const row = lines.length
    if (layout.truncated || layout.spans.length === 0) {
      lines.push(color.textMuted(layout.text))
      return
    }

    const painted = layout.spans.map(span => {
      const entry = actionByInputIndex.get(span.inputIndex)
      if (entry === undefined) return color.textMuted(span.text)
      this.paintedActionHits.push({
        row,
        action: entry.action,
        startCol: span.startCol,
        endCol: span.endCol,
        tab: this.tab,
        questionId: this.questions[this.tab]?.id,
        editingOther: this.editingOther,
        width,
      })
      return paintActionSpan(span.text, entry.role)
    })
    const segmentWidth = layout.spans.reduce((sum, span) => sum + visibleWidth(span.text), 0)
      + Math.max(0, layout.spans.length - 1) * visibleWidth(ACTION_BAR_SEPARATOR)
    const padding = Math.max(0, visibleWidth(layout.text) - segmentWidth)
    lines.push(painted.join(color.textMuted(ACTION_BAR_SEPARATOR)) + ' '.repeat(padding))
  }

  /** The plan review's safe single-line title: the official detail's FIRST
   * markdown heading, single-lined and width-truncated. Display only — never
   * a permission, state or locator. */
  private planTitle(width: number): string {
    const detail = this.planReview?.question.detail ?? ''
    const heading = /^#{1,6}\s+(.+?)\s*$/m.exec(detail)?.[1] ?? this.planReview?.question.question ?? 'Plan'
    return truncateToWidth(sanitizedPhysicalLine(heading), Math.max(1, width - 2), '…')
  }

  /** Render the plan-review branch: a compact decision component in the
   * editor seat (title + fixed action rows), the reading hint, the feedback
   * input, or the full-text fallback page. The plan BODY never renders here
   * — it lives in the transcript Tool Card (Fullscreen) or the fallback page. */
  private renderPlanReview(width: number): string[] {
    const plan = this.planReview
    if (plan === undefined) return []
    const lines: string[] = []
    const statusText = this.status?.text
    if (statusText !== undefined && this.budget > MIN_SUPPORTED_BUDGET + 1) {
      appendWrappedBudgeted(lines, '', '', color.textDim(sanitizeDisplayText(statusText)), width, 1)
    }
    if (this.planStep === 'reading') {
      lines.push(color.textStrong('Plan review · Reading the submitted plan'))
      lines.push('')
      lines.push(color.textDim('↑↓ / PgUp/PgDn scroll the transcript · Esc back'))
      return lines
    }
    if (this.planStep === 'feedback') {
      lines.push(color.textStrong('Plan review · Request changes'))
      lines.push('')
      lines.push(color.textDim('What should be changed? (optional)'))
      const inputLine = this.planFeedbackInput.render(Math.max(1, width - 2))[0] ?? ''
      // The single-line feedback Input is a real pointer target (click to
      // place the text cursor), reached through the flow's own row hit map.
      this.pinnedOtherRow = lines.length
      this.hitMap.set(lines.length, PLAN_FEEDBACK_ROW)
      lines.push(`> ${this.planFeedbackText() === '' ? color.textDim('type feedback…') : inputLine}`)
      return lines
    }
    if (this.planStep === 'fallback') {
      lines.push(color.textStrong(`Plan review · ${this.planTitle(width)}`))
      lines.push(color.textDim('Full review text (from the question)'))
      lines.push('')
      const detail = plan.question.detail ?? ''
      const wrapped: string[] = []
      for (const raw of detail.split('\n')) {
        wrapped.push(...wrapTextWithAnsi(sanitizeDisplayText(raw), Math.max(1, width - 2)))
      }
      // The fallback never silently drops the tail: the scroll window is
      // clamped so the LAST lines stay reachable (no fixed 256-row cap here).
      // The budget reserves BOTH trailing rows this render adds: the overflow
      // marker AND the hint/action bar the caller appends below — one row for
      // the marker only used the space bar, overflowing the seat on short
      // screens (8-row budget rendered 9 rows).
      const chrome = lines.length + 2
      const visible = Math.max(1, this.budget - chrome)
      this.planFallbackVisible = visible
      const maxScroll = Math.max(0, wrapped.length - visible)
      this.planFallbackScroll = Math.min(this.planFallbackScroll, maxScroll)
      const start = this.planFallbackScroll
      for (let i = start; i < start + visible && i < wrapped.length; i += 1) {
        lines.push(wrapped[i] ?? '')
      }
      if (wrapped.length > visible) {
        const marker = start > 0 && start + visible < wrapped.length
          ? `↑ ${start} up · ↓ ${wrapped.length - (start + visible)} more lines`
          : start > 0 ? `↑ ${start} up` : `↓ ${wrapped.length - visible} more lines`
        this.lastMarkerRow = lines.length
        this.hitMap.set(lines.length, MARKER_ROW)
        lines.push(color.textDim(marker))
      }
      return lines
    }
    // Decision list (§3.1): title row (with the right-aligned status fact),
    // blank, fixed rows; the hint/action bar is painted by the caller below.
    const title = `Plan review · ${this.planTitle(width)}`
    const statusFact = 'Waiting for decision'
    const gap = 2
    const titleWidth = visibleWidth(title)
    const factWidth = visibleWidth(statusFact)
    lines.push(titleWidth + gap + factWidth <= width
      ? `${color.textStrong(title)}${' '.repeat(width - titleWidth - factWidth)}${color.textMuted(statusFact)}`
      : color.textStrong(title))
    lines.push('')
    // §3.4 ordinary UI: without the Fullscreen inspection there is no
    // app-owned seek, so the decision list names the plan revealed above in
    // the native terminal scrollback. The in-flow `View review text`
    // exception row replaces this line when the card is not provably
    // readable, so the two never claim the same reading path.
    const detailBody = (this.planReview?.question.detail ?? '').trim() !== ''
    const canInspect = this.planInspection?.canInspect() === true
    const cardReadable = !canInspect && this.planInspection?.cardPresent() === true
    if (!canInspect && (cardReadable || !detailBody)) {
      lines.push(color.textDim(truncateToWidth('Read the plan above in terminal history.', Math.max(1, width), '…')))
    }
    const rows = this.planDecisionRows()
    this.planCursor = this.planCursorIndex(rows)
    rows.forEach((row, index) => {
      const pointer = index === this.planCursor ? color.primary('>') : ' '
      const label = sanitizeDisplayText(row.label)
      const text = index === this.planCursor ? color.textStrong(label) : label
      lines.push(`${pointer} ${text}`)
      this.hitMap.set(lines.length - 1, `plan:${row.action}`)
    })
    return lines
  }

  /** The plan branch's keyboard hint row (non-mouse mode): names the REAL
   * Esc effect per step (design language D13) and composes from whole
   * segments that fit. */
  private planHintRow(width: number): string {
    if (this.planStep === 'reading') {
      return '↑↓ scroll · esc back'
    }
    if (this.planStep === 'feedback') {
      const cancel = 'esc back'
      const parts = ['enter send revision']
      let hint = ''
      for (const part of parts) {
        const next = hint === '' ? part : `${hint} · ${part}`
        if (visibleWidth(`${next} · ${cancel}`) > width) break
        hint = next
      }
      return hint === '' ? cancel : `${hint} · ${cancel}`
    }
    if (this.planStep === 'fallback') {
      return 'pgup/pgdn scroll · esc back'
    }
    const cancel = 'esc discuss'
    const parts = ['↑↓ select', 'enter choose']
    let hint = ''
    for (const part of parts) {
      const next = hint === '' ? part : `${hint} · ${part}`
      if (visibleWidth(`${next} · ${cancel}`) > width) break
      hint = next
    }
    return hint === '' ? cancel : `${hint} · ${cancel}`
  }

  /** The plan branch's Fullscreen action bar: the same verbs as the
   * keyboard, painted as clickable spans with press/release identity (the
   * shared paintedActionHits fence). */
  private appendPlanPointerActionRow(lines: string[], width: number): void {
    const segments: ActionBarSegment[] = []
    const actionByIndex = new Map<number, { action: QuestionPointerAction; role: ActionInkRole }>()
    const add = (
      action: QuestionPointerAction,
      label: string,
      key: 'question.confirm' | 'question.cancel' | 'interaction.copyMarkdown' | undefined,
      priority: number,
      role: ActionInkRole,
    ): void => {
      const primaryKey = key === undefined ? undefined : componentKeymap.keysFor(key)[0]
      const keycap = primaryKey === undefined ? '' : formatKeyId(primaryKey)
      actionByIndex.set(segments.length, { action, role })
      segments.push({ text: keycap === '' ? label : `${label} [${keycap}]`, short: label, priority })
    }
    const addHint = (text: string, priority: number): void => {
      segments.push({ text, short: text, priority })
    }
    if (this.planStep === 'decision') {
      // The THREE decision rows are the pointer targets for View/Keep/
      // Approve (a click equals selecting that row, keyboard-Enter parity).
      // The bar itself is the frozen §3.1 hint row (`↑↓ select · Enter
      // choose · Esc discuss`), with only the real `Discuss [Esc]` span
      // clickable — a painted hint never invents a second click route.
      addHint('↑↓ select', 25)
      addHint('Enter choose', 20)
      add('copy-md', 'Copy MD', 'interaction.copyMarkdown', 2, 'secondary')
      add('cancel', 'Discuss', 'question.cancel', 1000, 'primary')
    } else if (this.planStep === 'feedback') {
      add('submit', 'Send revision', 'question.confirm', 95, 'primary')
      add('copy-md', 'Copy MD', 'interaction.copyMarkdown', 2, 'secondary')
      add('back', 'Back', 'question.cancel', 90, 'primary')
    } else if (this.planStep === 'fallback') {
      // Only the fallback text page adds a Copy MD control; Back keeps its Esc
      // semantics on both reading and fallback.
      add('copy-md', 'Copy MD', 'interaction.copyMarkdown', 2, 'secondary')
      add('back', 'Back', 'question.cancel', 95, 'primary')
    } else {
      // Reading keeps only the Back verb (Esc semantics).
      add('back', 'Back', 'question.cancel', 95, 'primary')
    }
    const layout = layoutActionBarRow(segments, width)
    if (layout.truncated || layout.spans.length === 0) {
      lines.push(color.textMuted(layout.text))
      return
    }
    const painted = layout.spans.map(span => {
      const entry = actionByIndex.get(span.inputIndex)
      if (entry === undefined) return color.textMuted(span.text)
      this.paintedActionHits.push({
        row: lines.length,
        action: entry.action,
        startCol: span.startCol,
        endCol: span.endCol,
        tab: 0,
        questionId: this.planReview?.question.id,
        editingOther: false,
        width,
      })
      return paintActionSpan(span.text, entry.role)
    })
    const segmentWidth = layout.spans.reduce((sum, span) => sum + visibleWidth(span.text), 0)
      + Math.max(0, layout.spans.length - 1) * visibleWidth(ACTION_BAR_SEPARATOR)
    const padding = Math.max(0, visibleWidth(layout.text) - segmentWidth)
    lines.push(painted.join(color.textMuted(ACTION_BAR_SEPARATOR)) + ' '.repeat(padding))
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width)
    this.lastContentWidth = safeWidth
    const lines: string[] = []
    // The hit map reflects THIS frame only (the review page populates none).
    this.hitMap.clear()
    this.paintedActionHits = []
    this.paintedTabHits = []
    this.lastMarkerRow = -1
    this.pinnedOtherRow = -1
    // The wheel scrollport belongs to the frame being painted NOW: every
    // early return (plan-review, Review page, header-only) leaves it absent.
    this.lastScrollportStart = -1
    this.lastScrollportEnd = -1
    if (this.planReview !== undefined) {
      const planLines = this.renderPlanReview(safeWidth)
      lines.push(...planLines)
      if (this.mouseActionsEnabled) this.appendPlanPointerActionRow(lines, safeWidth)
      else lines.push(color.textDim(this.planHintRow(safeWidth)))
      return lines
    }
    // Tab strip: Q1(✓) Q2(○) … Review — answered marks, current highlighted.
    // Tabs carry NO leading/trailing spaces of their own (the box border
    // provides the padding), so every content row starts at the same column.
    // One pass derives BOTH the per-tab marks and the Submit mark.
    const answeredFlags = this.drafts.map(draft => this.draftAnswered(draft))
    const tabSegments: QuestionTabSegment[] = this.questions.map((_, index) => {
      const label = tabLabel(index, this.questions.length)
      const mark = answeredFlags[index] === true ? '✓' : '○'
      const plain = `${mark} ${label}`
      return {
        plain,
        painted: this.tab === index ? color.textStrong(plain) : color.textDim(plain),
        targetTab: index,
      }
    })
    const reviewPlain = `${answeredFlags.every(answered => answered) ? '✓' : '○'} Review`
    tabSegments.push({
      plain: reviewPlain,
      painted: this.tab === this.questions.length ? color.textStrong(reviewPlain) : color.textDim(reviewPlain),
      targetTab: this.questions.length,
    })
    // Caller-owned status (timed claim / remaining time / continued
    // guidance) rides ABOVE the tabs and INSIDE the budget, so the header
    // math below accounts for it. It never renders without room.
    const statusText = this.status?.text
    if (statusText !== undefined && this.budget > MIN_SUPPORTED_BUDGET + 1) {
      appendWrappedBudgeted(lines, '', '', color.textDim(sanitizeDisplayText(statusText)), safeWidth, 1)
    }
    const tabLayout = layoutQuestionTabRow(tabSegments, this.tab, safeWidth)
    const tabRow = lines.length
    lines.push(tabLayout.text)
    if (this.mouseActionsEnabled) {
      const questionId = this.questions[this.tab]?.id
      for (const span of tabLayout.spans) {
        this.paintedTabHits.push({
          row: tabRow,
          targetTab: span.targetTab,
          startCol: span.startCol,
          endCol: span.endCol,
          tab: this.tab,
          questionId,
          editingOther: this.editingOther,
          width: safeWidth,
        })
      }
    }
    lines.push('')
    if (this.tab >= this.questions.length) {
      // Review page: the top tab names the Review stage; its bottom Action Bar
      // owns the one real Submit action alongside Back and Cancel. Without the
      // AltScreen mouse route the established keyboard-only hint remains.
      let reviewBudget = this.budget - lines.length - 1
      reviewBudget = appendWrappedBudgeted(
        lines,
        '',
        '',
        color.textStrong('Review your answer before submit'),
        safeWidth,
        reviewBudget,
      )
      if (reviewBudget > 0) {
        lines.push('')
        reviewBudget -= 1
      }
      for (let qi = 0; qi < this.questions.length && reviewBudget > 0; qi++) {
        const question = this.questions[qi]
        const draft = this.drafts[qi]
        if (question === undefined || draft === undefined) continue
        const hasCustom = this.hasCustomAnswer(draft)
        const value = draft.skipped
          ? '(skipped)'
          // A masked secret stays masked on the review page too: the answer
          // is confirmed as "typed", never re-shown in plaintext — one
          // bullet per GRAPHEME, matching the editing-state mask contract.
          : hasCustom && question.multiSelect !== true
            ? this.presentCustom(question, draft)
            : [...draft.selected].join(', ')
                + (hasCustom ? ` + ${this.presentCustom(question, draft)}` : '')
        reviewBudget = appendWrappedBudgeted(
          lines,
          `${color.textDim(`Q${qi + 1}`)}  `,
          '       ',
          sanitizeDisplayText(question.question),
          safeWidth,
          reviewBudget,
        )
        if (reviewBudget > 0) {
          reviewBudget = appendWrappedBudgeted(
            lines,
            '  ',
            '    ',
            value === '' ? color.textDim('(no answer)') : sanitizeDisplayText(value),
            safeWidth,
            reviewBudget,
          )
        }
      }
      if (reviewBudget > 0) {
        lines.push('')
        reviewBudget -= 1
      }
      if (this.mouseActionsEnabled) this.appendPointerActionRow(lines, safeWidth)
      else lines.push(color.textDim('← back · ↵ submit · esc cancel'))
      return lines
    }
    const question = this.questions[this.tab]
    const draft = this.draft()
    if (question === undefined || draft === undefined) return lines
    const rows = this.rows()
    const multi = question.multiSelect === true
    const skippedRow = draft.skipped ? 1 : 0
    const optionless = this.isOptionless(rows)
    // Required tail — rows that must render below the scrollport:
    //   choice page: (skipped) note + blank + one action bar/hint
    //   optionless: input + (skipped) note + blank + one action bar/hint
    const tail = (optionless ? 3 : 2) + skippedRow
    const header = question.header
    // The header is decorative: it renders only when the scrollport still
    // gets at least one row (the required-first guarantee below).
    const headerShown = header !== undefined && header !== '' && this.budget - lines.length - tail >= 2
    if (headerShown) {
      lines.push(color.textDim(sanitizedPhysicalLine(header)))
    }
    // UNIFIED SCROLLPORT: the whole page — question, detail, then every
    // option with its description, then the free-text row — is ONE region.
    // PageUp/PageDown browse it; ↑↓/digits/click move the cursor and the
    // view follows (pendingCursorScroll), so the pointer stays in view and
    // every description is reachable by scrolling on any screen size.
    const content = this.buildPageContent(question, rows, draft, multi, safeWidth)
    const regionHeight = Math.max(1, this.budget - lines.length - tail)
    const overflow = content.lines.length > regionHeight
    // The scroll marker reserves the region's last row (only when the region
    // has at least 2 rows — a 1-row region keeps its content, required-first).
    const visible = overflow && regionHeight >= 2 ? regionHeight - 1 : regionHeight
    this.lastRegionHeight = regionHeight
    this.lastContentRows = content.lines.length
    this.lastVisibleRows = visible
    this.lastExpandable = overflow && regionHeight >= 2
    const maxScroll = Math.max(0, content.lines.length - visible)
    this.bodyScroll = Math.min(this.bodyScroll, maxScroll)
    if (this.pendingCursorScroll) {
      // Cursor follow: the cursor's first content row must be visible.
      this.pendingCursorScroll = false
      const cursorKey = rows[this.cursor]?.key
      if (cursorKey !== undefined) {
        const first = content.hits.indexOf(cursorKey)
        if (first >= 0) {
          if (first < this.bodyScroll) this.bodyScroll = first
          else if (first >= this.bodyScroll + visible) this.bodyScroll = first - visible + 1
          this.bodyScroll = Math.max(0, Math.min(this.bodyScroll, maxScroll))
        }
      }
    }
    const scrollportStart = lines.length
    for (let index = this.bodyScroll; index < this.bodyScroll + visible && index < content.lines.length; index++) {
      const hit = content.hits[index]
      if (hit !== undefined) this.hitMap.set(lines.length, hit)
      lines.push(content.lines[index]!)
    }
    this.lastScrollportStart = scrollportStart
    this.lastScrollportEnd = lines.length
    if (overflow && regionHeight >= 2) {
      const above = this.bodyScroll
      const below = content.lines.length - (this.bodyScroll + visible)
      const marker = above > 0 && below > 0
        ? `↑ ${above} up · ↓ ${below} more lines`
        : above > 0
          ? `↑ ${above} up`
          : `↓ ${below} more lines`
      this.lastMarkerRow = lines.length
      // The marker is a DISTINCT hit identity (mouse parity): a press on
      // an inert row that repaints into the marker row must not toggle
      // the expanded panel.
      this.hitMap.set(lines.length, MARKER_ROW)
      lines.push(color.textDim(marker))
    } else {
      this.lastMarkerRow = -1
    }
    if (optionless) {
      // The free-text input is pinned below the scrollport (always visible).
      // An EMPTY input renders only a subtle fake cursor — on a small screen
      // that row reads as blank, so show a dim placeholder instead (typing
      // replaces it with the live value). A MASKED question renders bullets
      // of the same display width (the value never reaches the transcript,
      // history, or any log — only the display is hidden).
      const inputLines = this.otherInput.render(Math.max(1, safeWidth - 2))
      const inputLine = inputLines[0] ?? ''
      // The pinned row is the free-text input: route clicks on it to the
      // Input (the page hit map only covers the scrollport). (Mouse
      // parity.)
      this.pinnedOtherRow = lines.length
      this.hitMap.set(lines.length, OTHER_ROW)
      if (question.masked === true && this.otherInput.getValue() !== '') {
        // A MASKED question renders one bullet per GRAPHEME of the real
        // value (the input's render pads to the full width; the mask must
        // not). The value never reaches the transcript, history, or any
        // log — only the display is hidden.
        lines.push(` ${color.textDim(this.maskedBullets())}`)
      } else {
        lines.push(this.otherInput.getValue() === '' ? color.textDim(' Type your answer…') : ` ${inputLine}`)
      }
    }
    if (draft.skipped) {
      lines.push(color.textDim('(skipped)'))
    }
    lines.push('')
    if (this.mouseActionsEnabled) {
      this.appendPointerActionRow(lines, safeWidth)
      return lines
    }
    // The hint describes the CURRENT mode, never a generic list-mode verb
    // set:
    // - text EDIT (choices or optionless): ←→ are the TEXT cursor, Enter
    //   CONTINUES (↵ review on the last question), Esc LEAVES the edit
    //   back to the navigation layer (esc back — for choices its option
    //   list, for optionless its navigation state);
    // - optionless NAVIGATION state (after Esc): ↵ re-enters the edit,
    //   ← back / → skip page between questions, esc cancels the flow;
    // - choices list mode: ↑↓/digits/Space select (Space is the
    //   multi-select checkbox verb only), Enter/→ continue the flow, e
    //   expand, esc cancel.
    // List-only verbs (↑↓ select, 1-N choose, space toggle, ↵ continue,
    // e expand) are never advertised while editing.
    // The hint composes from the parts that FIT: low-priority verbs drop
    // out instead of the whole line being ellipsized by the frame. The
    // escape verb ALWAYS survives (it is reserved first — the verbs drop
    // from the end, so e.g. '→ skip' goes before 'esc cancel').
    const scrollable = this.lastExpandable
    const isLastQuestion = this.tab === this.questions.length - 1
    const continueVerb = isLastQuestion ? '↵ review' : '↵ continue'
    // The modal-safe navigation verb is derived from the component keymap (no
    // hard-coded chord). It paints only for a LIVE forwarded interaction and
    // only when the split composition installed the navigation control; a
    // continued late-answer form (and Direct) never shows it. It is LOW
    // priority: narrow widths drop it before the fixed response verbs.
    const browseVerb = this.status?.navigationEligible === true && noAnswerNavigationUsable()
      ? `${componentKeymap.keyHint('interaction.navigateWorkspace')} browse`
      : ''
    const copyMdVerb = `${componentKeymap.keyHint('interaction.copyMarkdown')} copy md`
    if (this.editingOther) {
      const editParts = [
        '←→ edit',
        continueVerb,
        scrollable ? 'pgup/pgdn scroll' : '',
        copyMdVerb,
        browseVerb,
      ].filter(part => part !== '')
      const cancel = 'esc back'
      let hint = ''
      for (const part of editParts) {
        const next = hint === '' ? part : `${hint} · ${part}`
        if (visibleWidth(`${next} · ${cancel}`) > safeWidth) break
        hint = next
      }
      lines.push(color.textDim(hint === '' ? cancel : `${hint} · ${cancel}`))
      return lines
    }
    if (optionless) {
      // Navigation state of an OPTIONLESS question: no list, no choice
      // verbs — ↵ re-enters the text edit, arrows page, Esc cancels.
      const navParts = [
        '↵ edit',
        this.questions.length > 1 || this.tab > 0 ? '← back · → skip' : '→ skip',
        copyMdVerb,
        browseVerb,
      ].filter(part => part !== '')
      const cancel = 'esc cancel'
      let hint = ''
      for (const part of navParts) {
        const next = hint === '' ? part : `${hint} · ${part}`
        if (visibleWidth(`${next} · ${cancel}`) > safeWidth) break
        hint = next
      }
      lines.push(color.textDim(hint === '' ? cancel : `${hint} · ${cancel}`))
      return lines
    }
    const optionCount = Math.min(rows.length, 9)
    const hintParts = [
      '↑↓ select',
      optionCount > 0 ? `1-${optionCount} choose` : '',
      multi ? 'space toggle' : '',
      continueVerb,
      scrollable ? 'pgup/pgdn scroll' : '',
      this.bodyExpanded ? 'e collapse' : scrollable ? 'e expand' : '',
      this.questions.length > 1 ? '← back · → skip' : '→ skip',
      copyMdVerb,
      browseVerb,
      'esc cancel',
    ].filter(part => part !== '')
    const cancel = 'esc cancel'
    const verbs = hintParts.filter(part => part !== cancel)
    let hint = ''
    for (const part of verbs) {
      const next = hint === '' ? part : `${hint} · ${part}`
      if (visibleWidth(`${next} · ${cancel}`) > safeWidth) break
      hint = next
    }
    lines.push(color.textDim(hint === '' ? cancel : `${hint} · ${cancel}`))
    return lines
  }
}

/**
 * Frame for the question flow in the EDITOR SEAT: it re-derives the flow's
 * row budget from the terminal height on EVERY render (60% cap, 8..24
 * content rows — the flow's render output IS its height in the seat layout,
 * nothing clips it), so an active resize or a queued flow presented later
 * always budgets against the current terminal. It also forwards focus to the
 * flow so its free-text Input keeps the hardware cursor (a plain Frame would
 * swallow the focus flag).
 */
export class QuestionFrame extends Frame implements Focusable {
  private readonly flow: QuestionFlow
  private readonly heightOf: () => number
  private readonly mouseEnabled: () => boolean
  private readonly isPeekMode: () => boolean
  /** Rendered height of the last frame (fullscreen click hit-testing). */
  private lastRows = 0
  /** Terminal height the last render used (click staleness guard). */
  private lastTermRows = 0

  constructor(
    flow: QuestionFlow,
    heightOf: () => number,
    mouseEnabled: () => boolean,
    isPeekMode: () => boolean = () => false,
  ) {
    super(flow, true)
    this.flow = flow
    this.heightOf = heightOf
    this.mouseEnabled = mouseEnabled
    this.isPeekMode = isPeekMode
  }

  render(width: number): string[] {
    const rows = Math.max(1, this.heightOf())
    this.lastTermRows = rows
    this.lastTermColumns = width
    if (this.isPeekMode() && !this.flow.isPlanReviewFlow()) {
      this.flow.clearPointerProjection()
      const line = renderModalPeekBar({
        kind: 'question',
        summary: this.flow.peekSummary(),
        width: Math.max(1, Math.floor(width)),
        peekKeyLabel: componentKeymap.keyHint('interaction.togglePeek'),
      })
      this.lastRows = 1
      return [line]
    }
    this.flow.setMouseActionsEnabled(this.mouseEnabled())
    // The 60% cap is the DEFAULT (keeps the transcript visible); an explicit
    // body expand ('e' or a click on the scroll marker) grows the frame
    // toward 80% — the user asked for the room, and the flow's budget math
    // is proven for every budget up to MAX_BUDGET.
    const expanded = this.flow.isBodyExpanded()
    const frameRows = expanded
      ? Math.max(10, Math.min(40, Math.floor(rows * 0.8)))
      : Math.max(10, Math.min(26, Math.floor(rows * 0.6)))
    this.flow.setMaxRows(frameRows - 2)
    const out = super.render(width)
    this.lastRows = out.length
    return out
  }

  /** The frame's height from the last render (0 before the first one). */
  get rows(): number {
    return this.lastRows
  }

  /** The terminal height the last render used. */
  get termRows(): number {
    return this.lastTermRows
  }

  /** The terminal width the last render used (a resize changes wrapping and
   * the flow's hit map, so clicks must wait for a fresh render too). */
  get termColumns(): number {
    return this.lastTermColumns
  }

  get focused(): boolean {
    return this.flow.focused
  }

  set focused(value: boolean) {
    this.flow.focused = value
  }

  private lastTermColumns = 0
}
