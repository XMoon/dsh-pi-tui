/**
 * Transcript formatting constants and presentation helpers: preview line caps,
 * result/diff folding limits, workflow/todo/status formatting, title width and
 * tool-result projection. Owned by the TUI surface (`src/tui-app.ts` facade).
 * @module @xmoon76/dsh-pi-tui/tui/app/transcript-format
 */

import { getGraphemeSegmenter, truncateToWidth, visibleWidth, type KeyId } from '@xmoon76/pi-tui'
import type { TranscriptMessage, WorkflowRunStatus } from '../../transcript.ts'
import { indeterminateProgressFrames } from '../../tui/components/indeterminate-progress.ts'
import { JOB_LOCAL_KEYS } from '../../tui/keybindings/hints.ts'
import type { AppKeybindingId } from '../../tui/keybindings/types.ts'
import type { JobCopyUnavailable } from '../../tui/panels/job-inspector-panel.ts'
import { sanitizeDisplayLog, sanitizeDisplayText } from '../../tui/presentation/terminal-text.ts'
import { color } from '../../tui/theme/runtime.ts'
import { imageIdentityText, toolRowImageBlocks } from '../../tui/tsp/transcript-view.ts'

/** Settled local shell cards kept in the current TUI mount. */
export const MAX_SETTLED_LOCAL_SHELL_CARDS = 32

/** Physical Job-local keys always outrank transcript Find bindings on this screen. */
export const JOB_LOCAL_FIND_RESERVED_KEYS: ReadonlySet<KeyId> = new Set([
  'home',
  'end',
  JOB_LOCAL_KEYS.switchPage,
  JOB_LOCAL_KEYS.togglePreview,
])

/** Semantic inspection actions that may cross a response modal boundary. */
export const MODAL_INSPECTION_ACTIONS: readonly AppKeybindingId[] = [
  'app.transcript.toggleExpand',
  'app.transcript.toggleThinking',
  'app.transcript.jumpLatest',
  'app.todo.toggle',
]

/** Fullscreen Focus anchoring (plan §8.6): the collapsed Thought's header
 * lands one row below the viewport top so the previous context row stays
 * visible above it. Used on the COLLAPSE direction; the EXPAND direction
 * follows the end ONLY when the user was already following live output AND
 * the expanded Thought is running (plan 2026-08-25: never steal a
 * historical viewport). */
export const FOCUS_ANCHOR_TOP_PADDING = 1

/** The Workflow run header pill: the REAL status (plan §7.1 — the run's
 * state must be perceivable in the header). The old three-state
 * ok/error/running chrome is a generic-tool presentation; the Workflow card
 * is its own kind and never collapses cancelled/interrupted into error
 * (PR2 plan §8.2: failed → error, cancelled/interrupted → warning). */
export function workflowStatusPill(status: WorkflowRunStatus): string {
  switch (status) {
    case 'running': return color.primary('[running]')
    case 'completed': return color.success('[completed]')
    case 'failed': return color.error(`[${status}]`)
    case 'cancelled':
    case 'interrupted': return color.warning(`[${status}]`)
  }

}

/** The Workflow member row mark: completed → success, running → primary,
 * failed → error, cancelled/interrupted → warning (PR2 plan §8.3 — the
 * warning category is no longer fused into error). */
export function workflowMemberMark(status: WorkflowRunStatus): string {
  switch (status) {
    case 'completed': return color.success('•')
    case 'running': return color.primary('●')
    case 'failed': return color.error('✗')
    case 'cancelled':
    case 'interrupted': return color.warning('!')
  }
}

/** The indeterminate progress-bar frames shown while a compaction runs:
 * width 12 / block 3, the same visual weight as the footer context bar. */
export const COMPACTION_PROGRESS_FRAMES = indeterminateProgressFrames()

/** The compact todo panel cap: at most this many rows before the panel
 * gains a DISTINCT full state. With ≤ this many items the compact and
 * full lists are visually identical, so the state machine skips the
 * redundant full state entirely (summary ↔ list only). */
export const TODO_COMPACT_LIMIT = 5
/** The compact cap on a SHORT fullscreen: a 16-row terminal cannot afford
 * the five-row list plus its surroundings, so the first click opens three. */
export const TODO_SHORT_COMPACT_LIMIT = 3
/** The short-screen boundary in terminal ROWS: at or below this the compact
 * Todo panel uses {@link TODO_SHORT_COMPACT_LIMIT}. The policy is purely
 * vertical — terminal width never changes the item count. */
export const TODO_SHORT_SCREEN_MAX_ROWS = 16

/** The effective compact Todo cap for a terminal `rows` tall (the single
 * source of truth shared by the overflow check, the render slice and the
 * click state machine). */
export function todoCompactLimit(rows: number): number {
  return rows <= TODO_SHORT_SCREEN_MAX_ROWS ? TODO_SHORT_COMPACT_LIMIT : TODO_COMPACT_LIMIT
}
/** The todo click-coalescing window: rapid clicks on the todo SEMANTIC
 * target (dock summary + panel rows) within this window are treated as
 * ONE gesture. The fullscreen layout MUTATES between the clicks — the
 * first click on the dock summary opens the panel, the dock vanishes and
 * the panel takes its rows — so Pi's word-based double-click detection
 * (same row + same word range) cannot see the pair: the second click at
 * the same coordinate lands on a panel row and immediately undoes the
 * first (the todo "flashes and vanishes"). Matches Pi's
 * DOUBLE_CLICK_INTERVAL_MS. */
export const TODO_CLICK_COALESCE_MS = 500
/** Folded preview lines for tool results; mirrors pi's RESULT_PREVIEW_LINES. */
export const RESULT_PREVIEW_LINES = 3
/** Diff-body cap for default-view tool cards; mirrors kimi COMMAND_PREVIEW_LINES. */
export const DIFF_PREVIEW_LINES = 10
/** Folded bash-command preview lines (kimi parity: the command stays visible). */
export const FOLDED_COMMAND_LINES = 3
/** Folded diff preview rows (header + cap + footer; kimi COMMAND_PREVIEW_LINES scale). */
export const FOLDED_DIFF_LINES = 4
/**
 * Tools whose result is a structured XML envelope (read/write/read_image/
 * skill). Each has its own parser branch in the folded-card logic; this
 * set is the DEFENSIVE backstop: if a future envelope tool is added
 * without its parser, its raw `<…>` result never leaks into the folded
 * preview. Register new envelope tools here AND add their parser branch.
 */
export const XML_ENVELOPE_RESULT_TOOLS: ReadonlySet<string> = new Set(['read', 'write', 'read_image', 'skill'])

/**
 * Tools whose result line is a CAPTURED TERMINAL STREAM (bash/pwsh commands
 * and the local `!`/`!!` shell card): their display projection keeps only
 * whitelisted SGR so log colors survive without a raw control escape.
 * Every other external result uses the plain projection.
 */
export const TERMINAL_RESULT_TOOLS: ReadonlySet<string> = new Set(['bash', 'pwsh', 'shell'])

/**
 * The result lines ONE legacy PTC sub-call body paints, in BLOCK ORDER.
 *
 * An image-bearing row renders its structured blocks in order, so a mixed
 * text+image result keeps its readable text AND gets the TSP's frozen
 * payload-free identity row (`[IMAGE] name · W×H · bytes`) for each image
 * block. Image BYTES never render on this surface; the native image node stays
 * the TSP pane's capability. A row without an image block keeps its exact
 * previous projection (terminal stdout keeps whitelisted SGR, every other
 * result is plain text).
 */
export function subCallResultLines(child: Extract<TranscriptMessage, { kind: 'tool' }>): string[] {
  const images = new Map(toolRowImageBlocks(child).map(block => [block.index, block.attachment]))
  if (images.size === 0) {
    return TERMINAL_RESULT_TOOLS.has(child.name)
      ? sanitizeDisplayLog(child.result).split('\n')
      : sanitizeDisplayText(child.result).split('\n')
  }
  const lines: string[] = []
  ;(child.resultBlocks ?? []).forEach((block, index) => {
    const attachment = images.get(index)
    if (attachment !== undefined) {
      lines.push(imageIdentityText(attachment))
      return
    }
    if (block?.type === 'text' && typeof block.text === 'string') {
      lines.push(...sanitizeDisplayText(block.text).split('\n'))
    }
  })
  // A row whose blocks carry only images still states WHAT it holds.
  if (lines.length === 0) for (const attachment of images.values()) lines.push(imageIdentityText(attachment))
  return lines
}

/** First lines of a multi-line text, joined for folded previews. */
export function preview(text: string, lines: number): string {
  const parts = text.split('\n')
  // A final newline TERMINATES the last record; it is not a hidden record.
  if (text.endsWith('\n') && parts[parts.length - 1] === '') parts.pop()
  // A non-empty tail that the plain policy reduces to '' is only terminal
  // style/control (e.g. an `ESC[0m` after the final newline): no visible
  // record is hidden behind it. Genuinely blank records are NOT trimmed here
  // (an empty segment is left in place), and a tail with visible whitespace
  // stays a record.
  while (parts.length > 0) {
    const tail = parts[parts.length - 1]
    if (tail === undefined || tail === '' || sanitizeDisplayText(tail) !== '') break
    parts.pop()
  }
  const dropped = parts.length > lines
  const first = parts.slice(0, lines).join(' ').trim()
  // Width-based truncation, not code-unit slicing: a raw slice can split a
  // surrogate pair / ZWJ emoji in the middle. The overflow marker rides in
  // the ellipsis slot (it is the same '…' the rest-marker would add).
  const clipped = truncateToWidth(first, dropped ? 119 : 120, '…')
  // `truncateToWidth` paints the ellipsis only when the WIDTH overflows. A
  // preview that dropped whole records must say so too, or the user reads the
  // shown records as the complete output; the dropped case reserves the last
  // cell for that marker, and a width-clipped result already ends in one.
  return dropped && clipped === first ? `${clipped}…` : clipped
}

/** Long user-message disclosure constants (code constants — no setting in
 * the first version). The threshold and the kept head/tail are VISUAL ROWS
 * at the current inner width, so terminal wrapping, CJK and wide cells are
 * accounted for. */
export const USER_MESSAGE_COMPACT_THRESHOLD_ROWS = 10
export const USER_MESSAGE_HEAD_ROWS = 4
export const USER_MESSAGE_TAIL_ROWS = 3
/** Bounded renderer-reconcile attempts: a renderer may mutate the registry
 * re-entrantly inside `render()`, so a single rebuild can still leave a stale
 * renderer selection. Shared by the global renderer-revision reconcile pass
 * and the long-user ownership helper. */
export const RENDERER_RECONCILE_ATTEMPTS = 3

/** M1: parse the legacy model label (`provider/model @effort`) into the
 * structured composition model. `''` and the `no model` placeholder map
 * to undefined (no model fact). */
export function modelFromLabel(label: string): { provider?: string; id: string; displayName: string; reasoningEffort?: string } | undefined {
  if (label === '' || label === 'no model') return undefined
  const at = label.lastIndexOf(' @')
  const base = at === -1 ? label : label.slice(0, at)
  const effort = at === -1 ? undefined : label.slice(at + 2)
  const slash = base.indexOf('/')
  if (slash === -1) {
    return { id: base, displayName: base, ...effort === undefined ? {} : { reasoningEffort: effort } }
  }
  return {
    provider: base.slice(0, slash),
    id: base.slice(slash + 1),
    displayName: base.slice(slash + 1),
    ...effort === undefined ? {} : { reasoningEffort: effort },
  }
}

/** The ONE wording of each "nothing was copied" outcome (plan §3). The panel
 *  names the reason; the app owns the user-facing sentence, exactly like the
 *  Stop settlement does. */
export const JOB_COPY_UNAVAILABLE_NOTICE: Record<JobCopyUnavailable, string> = {
  'output-empty': 'Nothing to copy',
  'output-unavailable': 'Output unavailable',
  'command-unavailable': 'Command unavailable',
}

/** Up to the separator + 8 content cells is the recognizable title target;
 * the hard floor is only the first grapheme + one more cell. */
export const MIN_RECOGNIZABLE_TITLE_CONTENT_CELLS = 8

/** The minimum header width at which `titleText` stays recognizable: the
 * `' · '` separator plus the first grapheme plus the ellipsis cell, capped
 * at the whole title width. A zero-width first grapheme still needs one
 * visible content cell so truncation never renders a bare `' · …'`. */
export function minMeaningfulTitleWidth(titleText: string, titleFullWidth: number): number {
  for (const { segment } of getGraphemeSegmenter().segment(titleText)) {
    return Math.min(titleFullWidth, 3 + Math.max(1, visibleWidth(segment)) + 1)
  }
  return 0
}
