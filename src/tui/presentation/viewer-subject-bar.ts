/**
 * The child-viewer SUBJECT BAR (viewer UX plan §4.1): the ONE built-in
 * display of the viewed child's identity — navigation affordance, child
 * label, live run activity, its real provider/model identity and (when the
 * child exposes one) its own session title.
 *
 * It is a PURE projection of the committed StatusSnapshot: the subject
 * identity/activity read `snapshot.view.subject`, the model identity reads
 * `snapshot.composition.model`. It never reads the parent session, the
 * global model picker or the viewer access classification — an absent child
 * fact renders as unknown (`model ?`), never as the parent's value.
 *
 * The bar is deliberately NOT a footer item and NOT a transcript item: it
 * is a fixed header-adjacent chrome row owned by TuiApp (see
 * `renderViewerSubjectBar` method on TuiApp, the pinned layout entry and the
 * fullscreen paint snapshot).
 * @module @xmoon76/dsh-pi-tui/tui/presentation/viewer-subject-bar
 */

import { truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import type { StatusSnapshot } from '../../domain/status/types.ts'
import { sanitizedPhysicalLine } from './lines.ts'
import { color } from '../theme/runtime.ts'

/** The navigation affordance: Esc returns to the main session (even when the
 *  displayed child is nested — the viewer never navigates to the direct
 *  parent), so the label is `back`, not `parent`. */
const NAVIGATION_FULL = '‹ back'
/** The narrow fallback of the navigation affordance. */
const NAVIGATION_SHORT = '‹'
/** The minimum cells a trimmed child label keeps (when the width allows). */
const LABEL_MIN_CELLS = 6
/** The separator between the navigation affordance and the child identity. */
const LEFT_SEPARATOR = '  '
/** The separator between the activity marker and the model identity. */
const RIGHT_SEPARATOR = '   '
/** The minimum gap between the left (identity) and right (status) groups. */
const GROUP_GAP_MIN_CELLS = 2
/** The explicit unknown-model stand-in — never the parent's model. */
const UNKNOWN_MODEL = 'model ?'
/** The side-conversation identity label (bold textStrong). */
const SIDE_LABEL = 'Side'
/** The shared inline separator (design-language D4). */
const DOT_SEPARATOR = ' · '
/** The narrowest supported Side bar width (design-language floor). */
const SIDE_BAR_NARROW_FLOOR = 44

/** One rendered bar line plus the hit metadata of the SAME formatting pass. */
export interface ViewerSubjectBarLine {
  /** The single-line bar, or `''` on the main subject (zero rows). */
  readonly text: string
  /** The leading cells `[0, navigationCells)` that ARE the `‹ back` (or the
   *  narrow `‹`) affordance actually painted on THIS line. `0` when no
   *  navigation glyph survived (the main subject, or an extreme width whose
   *  final truncation replaced the glyph) — a hit set that could never be
   *  resolved to the painted affordance. */
  readonly navigationCells: number
}

/**
 * Render the viewer subject bar AND report its navigation hit cells from the
 * SAME formatting result (viewer UX plan §6.1): the caller must never re-guess
 * the width ladder at click time, and the hit set is exactly the painted
 * glyph cells — every other cell of the row stays inert.
 *
 * @param input.snapshot - the committed status snapshot (the ONLY state read).
 * @param input.childTitle - the committed child display-projection title; the
 *   CALLER must only pass it when it belongs to the same child subject
 *   (`displaySubjectPresentation.sessionId === view.subject.id`). A title
 *   equal to the label is not repeated.
 * @param input.width - the terminal width in cells.
 */
export function renderViewerSubjectBarLine(input: {
  snapshot: StatusSnapshot
  childTitle?: string
  /** Dynamic key hint for `app.side.toggle` (defaults to the snapshot value). */
  toggleKeyHint?: string
  width: number
}): ViewerSubjectBarLine {
  const subject = input.snapshot.view.subject
  if (subject.kind === 'side') {
    return renderSideSubjectBarLine(
      subject,
      input.width,
      input.toggleKeyHint ?? subject.toggleKeyHint ?? '',
    )
  }
  if (subject.kind !== 'subagent') return { text: '', navigationCells: 0 }
  const width = Number.isFinite(input.width) ? Math.max(1, Math.floor(input.width)) : 1
  // Every rendered text field is a Host projection string (external data):
  // normalize each to ONE display line before measuring. The single-physical-
  // line contract must hold for any label/title/model a projection carries.
  const labelText = subject.label === undefined ? '' : sanitizedPhysicalLine(subject.label)
  const label = labelText === '' ? undefined : labelText
  const titleText = input.childTitle === undefined ? '' : sanitizedPhysicalLine(input.childTitle)
  const title = titleText === '' || titleText === label ? undefined : titleText

  const navigation = {
    full: color.textMuted(NAVIGATION_FULL),
    short: color.textMuted(NAVIGATION_SHORT),
  }
  const activity = subject.activity === 'running'
    ? { full: color.primary('● running'), short: color.primary('●') }
    : subject.activity === 'inactive'
      ? { full: color.textMuted('○ inactive'), short: color.textMuted('○') }
      : undefined
  const model = input.snapshot.composition.model
  const modelVariants = modelVariantsOf(model)
  const paintModel = (text: string): string => model === undefined ? color.textMuted(text) : color.accent(text)

  // The fixed degradation ladder (viewer UX plan §2.3): hide the optional
  // title first, then trim the label, then collapse the activity words, then
  // the `back` word, then drop `@effort`, then fall back from
  // `provider/model` to the model id and finally ellipsize the id. The LAST
  // ladder entry truncates the model id so it can still fit an extreme width.
  const ladder: ReadonlyArray<{
    title: boolean
    activityFull: boolean
    navigationFull: boolean
    modelStage: number
    trimLabel: boolean
    trimModel: boolean
  }> = [
    { title: true, activityFull: true, navigationFull: true, modelStage: 0, trimLabel: false, trimModel: false },
    { title: false, activityFull: true, navigationFull: true, modelStage: 0, trimLabel: false, trimModel: false },
    { title: false, activityFull: true, navigationFull: true, modelStage: 0, trimLabel: true, trimModel: false },
    { title: false, activityFull: false, navigationFull: true, modelStage: 0, trimLabel: true, trimModel: false },
    { title: false, activityFull: false, navigationFull: false, modelStage: 0, trimLabel: true, trimModel: false },
    { title: false, activityFull: false, navigationFull: false, modelStage: 1, trimLabel: true, trimModel: false },
    { title: false, activityFull: false, navigationFull: false, modelStage: 2, trimLabel: true, trimModel: false },
    { title: false, activityFull: false, navigationFull: false, modelStage: 2, trimLabel: true, trimModel: true },
  ]

  for (const step of ladder) {
    const identity = identityOf(label, step.title ? title : undefined)
    const statusText = activity === undefined ? '' : (step.activityFull ? activity.full : activity.short)
    const modelText = paintModel(modelVariants[Math.min(step.modelStage, modelVariants.length - 1)]!)
    const navigationText = step.navigationFull ? navigation.full : navigation.short
    const line = composeCandidate({
      navigationText,
      identity,
      statusText,
      modelText,
      width,
      trimLabel: step.trimLabel,
      trimModel: step.trimModel,
    })
    if (line !== undefined) return { text: line, navigationCells: visibleWidth(navigationText) }
  }
  // Ultimate safety for a width that cannot hold the terse ladder entry at
  // all: cell-safe truncation of the plain terse composition (never a wrap).
  const terse = [
    navigation.short,
    ...label === undefined ? [] : [label],
    ...activity === undefined ? [] : [activity.short],
    paintModel(modelVariants[modelVariants.length - 1]!),
  ].join(' ')
  const text = truncateToWidth(terse, width, '…')
  // Truncation only ever removes the TAIL, so the glyph (the FIRST cell of
  // `terse`) survives exactly while at least one content cell fits beside the
  // ellipsis; when the ellipsis itself eats the whole budget the line IS the
  // replacement and the navigation cells must be EMPTY (clicking the
  // replacement would exit from a cell the user never saw as `back`).
  const navigationWidth = visibleWidth(NAVIGATION_SHORT)
  const ellipsisWidth = visibleWidth('…')
  return {
    text,
    navigationCells: ellipsisWidth < width ? Math.min(navigationWidth, visibleWidth(text)) : 0,
  }
}

/**
 * Render the viewer subject bar.
 *
 * @returns the single-line bar, or `''` on the main subject (zero rows).
 */
export function renderViewerSubjectBar(input: {
  snapshot: StatusSnapshot
  childTitle?: string
  toggleKeyHint?: string
  width: number
}): string {
  return renderViewerSubjectBarLine(input).text
}

/** Paint the side-conversation subject bar with the same source-of-truth
 *  width ladder as its painted text. `Main: ‣ Waiting` outranks the side title;
 *  the navigation cells are always the exact painted `‹ back` glyph width. */
function renderSideSubjectBarLine(
  subject: Extract<StatusSnapshot['view']['subject'], { readonly kind: 'side' }>,
  rawWidth: number,
  rawToggleKeyHint: string,
): ViewerSubjectBarLine {
  const width = Number.isFinite(rawWidth) ? Math.max(1, Math.floor(rawWidth)) : 1
  const nav = color.textMuted(NAVIGATION_FULL)
  const navWidth = visibleWidth(NAVIGATION_FULL)
  const side = color.textStrong(SIDE_LABEL)
  const sep = color.textDim(DOT_SEPARATOR)
  const basePlain = `${NAVIGATION_FULL}${DOT_SEPARATOR}${SIDE_LABEL}`
  const basePainted = `${nav}${sep}${side}`
  const titleText = subject.title === undefined ? '' : sanitizedPhysicalLine(subject.title).trim()
  const title = titleText === '' ? undefined : titleText
  const hintText = sanitizedPhysicalLine(rawToggleKeyHint).trim()
  const hint = hintText === '' ? undefined : hintText
  const waiting = subject.mainActivity === 'waiting'
  const running = subject.mainActivity === 'running'
  const elapsed = running && subject.mainRunningElapsedMs !== undefined
    && Number.isFinite(subject.mainRunningElapsedMs)
    ? ` (${Math.max(0, Math.floor(subject.mainRunningElapsedMs / 1000))}s)`
    : ''
  const mainPlain = waiting
    ? 'Main: ‣ Waiting'
    : running
      ? `Main: ‣ Running${elapsed}`
      : 'Main: idle'
  const mainPainted = waiting
    ? color.warning(mainPlain)
    : running
      ? color.primary(mainPlain)
      : color.textMuted(mainPlain)
  const mainPlainCompact = waiting
    ? 'Main: ‣ Waiting'
    : running
      ? 'Main: ‣ Running'
      : 'Main: idle'
  const mainPaintedCompact = waiting
    ? color.warning(mainPlainCompact)
    : running
      ? color.primary(mainPlainCompact)
      : color.textMuted(mainPlainCompact)
  const hintPainted = hint === undefined ? '' : color.textDim(hint)
  const titlePainted = (value: string): string => color.text(value)

  const line = (plain: string, painted: string): ViewerSubjectBarLine => {
    if (visibleWidth(plain) > width) return fallbackSideBar(basePlain, basePainted, width)
    return { text: painted, navigationCells: navWidth }
  }

  // 1. Full width: title + elapsed main status + toggle key hint.
  {
    const parts = [basePlain]
    const painted = [basePainted]
    if (title !== undefined) {
      parts.push(title)
      painted.push(titlePainted(title))
    }
    parts.push(mainPlain)
    painted.push(mainPainted)
    if (hint !== undefined) {
      parts.push(hint)
      painted.push(hintPainted)
    }
    const plain = parts.join(DOT_SEPARATOR)
    if (visibleWidth(plain) <= width) return { text: painted.join(sep), navigationCells: navWidth }
  }

  // 2. Drop the toggle hint and the running elapsed.
  {
    const parts = [basePlain]
    const painted = [basePainted]
    if (title !== undefined) {
      parts.push(title)
      painted.push(titlePainted(title))
    }
    parts.push(mainPlainCompact)
    painted.push(mainPaintedCompact)
    const plain = parts.join(DOT_SEPARATOR)
    if (visibleWidth(plain) <= width) return { text: painted.join(sep), navigationCells: navWidth }
  }

  // At the narrow floor a long title is dropped before a short main status:
  // the waiting/running line survives verbatim and an idle bar collapses to
  // `‹ back · Side` without wrapping or truncating the navigation glyph.
  if (width <= SIDE_BAR_NARROW_FLOOR) {
    if (waiting || running) {
      return line(
        `${basePlain}${DOT_SEPARATOR}${mainPlainCompact}`,
        `${basePainted}${sep}${mainPaintedCompact}`,
      )
    }
    return line(basePlain, basePainted)
  }

  // 3. Shorten the title (middle ellipsis), keeping the main status intact.
  if (title !== undefined) {
    const fixed = visibleWidth(basePlain) + visibleWidth(DOT_SEPARATOR) * 2 + visibleWidth(mainPlainCompact)
    const room = width - fixed
    if (room >= 1) {
      const shortened = elideMiddle(title, room)
      if (shortened !== '') {
        const plain = `${basePlain}${DOT_SEPARATOR}${shortened}${DOT_SEPARATOR}${mainPlainCompact}`
        if (visibleWidth(plain) <= width) {
          return {
            text: `${basePainted}${sep}${titlePainted(shortened)}${sep}${mainPaintedCompact}`,
            navigationCells: navWidth,
          }
        }
      }
    }
  }

  // 4. When main is idle, drop `Main: idle` before hiding the title.
  if (!waiting && !running) {
    if (title !== undefined) {
      const full = `${basePlain}${DOT_SEPARATOR}${title}`
      if (visibleWidth(full) <= width) {
        return { text: `${basePainted}${sep}${titlePainted(title)}`, navigationCells: navWidth }
      }
      const room = width - visibleWidth(basePlain) - visibleWidth(DOT_SEPARATOR)
      if (room >= 1) {
        const shortened = elideMiddle(title, room)
        if (shortened !== '') {
          return { text: `${basePainted}${sep}${titlePainted(shortened)}`, navigationCells: navWidth }
        }
      }
    }
    return line(basePlain, basePainted)
  }

  // 5. Waiting/running stays visible: hide the title rather than the status.
  return line(`${basePlain}${DOT_SEPARATOR}${mainPlainCompact}`, `${basePainted}${sep}${mainPaintedCompact}`)
}

/** Width-bounded fallback for an extreme terminal narrower than `‹ back · Side`. */
function fallbackSideBar(basePlain: string, basePainted: string, width: number): ViewerSubjectBarLine {
  if (width >= visibleWidth(basePlain)) return { text: basePainted, navigationCells: visibleWidth(NAVIGATION_FULL) }
  const text = truncateToWidth(basePlain, width, '…')
  const navWidth = visibleWidth(NAVIGATION_FULL)
  const ellipsisWidth = visibleWidth('…')
  return {
    text,
    navigationCells: ellipsisWidth < width ? Math.min(navWidth, visibleWidth(text)) : 0,
  }
}

/** Middle-elide one sanitized single-line title to at most `width` cells. */
function elideMiddle(text: string, width: number): string {
  if (width <= 0) return ''
  if (visibleWidth(text) <= width) return text
  if (width === 1) return '…'
  const chars = Array.from(text)
  let left = 0
  let right = chars.length
  let prefix = ''
  let suffix = ''
  while (left < right) {
    const takeLeft = visibleWidth(prefix + chars[left]!) + visibleWidth('…') + visibleWidth(suffix) <= width
    if (takeLeft) {
      prefix += chars[left]!
      left += 1
    }
    if (left >= right) break
    const takeRight = visibleWidth(prefix) + visibleWidth('…') + visibleWidth(chars[right - 1]! + suffix) <= width
    if (takeRight) {
      right -= 1
      suffix = chars[right]! + suffix
    }
    if (!takeLeft && !takeRight) break
  }
  return `${prefix}…${suffix}`
}

/** The child identity text: label plus the optional title description. */
function identityOf(label: string | undefined, title: string | undefined): string | undefined {
  if (label !== undefined && title !== undefined) return `${label} · ${title}`
  if (label !== undefined) return label
  return title
}

/** The model identity variants from most to least verbose (dedup-preserving):
 * `provider/model @effort` → `provider/model` → `model`. A missing provider
 * never fabricates one; a missing model yields the explicit unknown token. */
function modelVariantsOf(model: StatusSnapshot['composition']['model']): string[] {
  if (model === undefined) return [UNKNOWN_MODEL]
  const provider = model.provider === undefined ? undefined : sanitizedPhysicalLine(model.provider)
  const effort = model.reasoningEffort === undefined ? undefined : sanitizedPhysicalLine(model.reasoningEffort)
  const id = sanitizedPhysicalLine(model.id)
  const variants: string[] = []
  if (provider !== undefined && provider !== '') {
    variants.push(`${provider}/${id}${effort === undefined ? '' : ` @${effort}`}`)
    variants.push(`${provider}/${id}`)
  } else if (effort !== undefined) {
    variants.push(`${id} @${effort}`)
  }
  variants.push(id)
  return [...new Set(variants)]
}

/** Compose one candidate line and return it only when it fits `width`
 *  (right-aligned); the flexible label/model may be trimmed per the ladder
 *  step. Returns `undefined` when the step cannot fit. */
function composeCandidate(input: {
  navigationText: string
  identity: string | undefined
  statusText: string
  modelText: string
  width: number
  trimLabel: boolean
  trimModel: boolean
}): string | undefined {
  const { navigationText, statusText, width } = input
  let identity = input.identity
  let modelText = input.modelText
  const leftSeparatorWidth = identity === undefined ? 0 : visibleWidth(LEFT_SEPARATOR)
  const rightSeparatorWidth = statusText === '' ? 0 : visibleWidth(RIGHT_SEPARATOR)
  // The fixed cells: the navigation entry, the identity separator, the status
  // group and the minimum inter-group gap. The identity + model share the rest.
  const fixedWidth = visibleWidth(navigationText)
    + leftSeparatorWidth
    + visibleWidth(statusText)
    + rightSeparatorWidth
    + GROUP_GAP_MIN_CELLS
  const flexWidth = width - fixedWidth
  if (flexWidth < 1) return undefined
  let identityWidth = identity === undefined ? 0 : visibleWidth(identity)
  let modelWidth = visibleWidth(modelText)
  if (identityWidth + modelWidth > flexWidth) {
    if (input.trimModel) {
      // The LAST ladder step: the label has already been reduced as far as the
      // earlier steps allowed, so it drops to its identifiability floor FIRST
      // and the model then lives on the remaining budget. Trimming the model
      // against the un-trimmed label would ellipsize the model to nothing while
      // a needlessly long label survived (the model is the last thing to lose
      // its identity, plan §2.3).
      if (identity !== undefined) {
        const floor = Math.min(LABEL_MIN_CELLS, identityWidth)
        if (identityWidth > floor) {
          identity = truncateToWidth(identity, floor, '…')
          identityWidth = visibleWidth(identity)
        }
      }
      const modelRoom = flexWidth - identityWidth
      if (modelRoom < 1) return undefined
      if (modelWidth > modelRoom) {
        modelText = truncateToWidth(modelText, modelRoom, '…')
        modelWidth = visibleWidth(modelText)
      }
    } else {
      let overflow = identityWidth + modelWidth - flexWidth
      // The label is trimmed only after the title was already dropped, and
      // never below the minimum identifiability floor (the step then fails
      // instead, so the NEXT step can spend the budget differently).
      if (overflow > 0 && input.trimLabel && identity !== undefined) {
        const floor = Math.min(LABEL_MIN_CELLS, identityWidth)
        const target = Math.max(1, identityWidth - overflow)
        if (target < floor) return undefined
        identity = truncateToWidth(identity, target, '…')
        overflow -= identityWidth - visibleWidth(identity)
        identityWidth = visibleWidth(identity)
      }
    }
    if (identityWidth + modelWidth > flexWidth) return undefined
  }
  const leftText = identity === undefined
    ? navigationText
    : `${navigationText}${LEFT_SEPARATOR}${identity}`
  const leftWidth = visibleWidth(leftText)
  const rightText = statusText === '' ? modelText : `${statusText}${RIGHT_SEPARATOR}${modelText}`
  const rightWidth = visibleWidth(rightText)
  if (leftWidth + rightWidth + GROUP_GAP_MIN_CELLS > width) return undefined
  return `${leftText}${' '.repeat(width - leftWidth - rightWidth)}${rightText}`
}
