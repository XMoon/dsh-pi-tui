/**
 * Layout, navigation, and presentation helpers for the fullscreen Settings
 * workspace panel: the fixed category/row vocabulary, responsive breakpoints,
 * chrome plan, and Detail text projection.
 *
 * This module is a stateless leaf over the panel contract types; the stateful
 * `SettingsWorkspacePanel` stays in `settings-workspace-panel.ts`.
 *
 * @module @xmoon76/dsh-pi-tui/tui/panels/settings-workspace-layout
 */

import { Key, stripTerminalSequences, truncateToWidth, visibleWidth } from '@xmoon76/pi-tui'
import { formatKeyId } from '../keybindings/hints.ts'
import type { ActionBarSegment } from '../presentation/action-bar.ts'
import type {
  ContentBox,
  HitTarget,
  SettingsChromePlan,
  SettingsLayout,
  SettingsWorkspaceCategoryId,
  SettingsWorkspaceDirectCategoryId,
  SettingsWorkspacePage,
  SettingsWorkspaceRow,
  SettingsWorkspaceRowId,
  SettingsWorkspaceSnapshot,
  SettingsWorkspaceSpecialistRoute,
} from './settings-workspace-contracts.ts'

/** The prefix that separates a dynamic extension-setting row from the static
 *  workspace ids: the ONE dynamic row shape the panel activates. */
export const EXTENSION_SETTING_ROW_PREFIX = 'ext-setting:'

/** The strict row each typed deeplink page belongs to. The command layer
 *  validates the pair before it leases the screen; the panel never guesses. */
export const SETTINGS_SPECIALIST_ROUTE_ROW: Readonly<Record<SettingsWorkspaceSpecialistRoute, SettingsWorkspaceRowId>> = {
  'footer-configurator': 'footer-configurator',
  keybindings: 'keyboard-shortcuts',
  'web-ui': 'web-ui',
  'acp-access': 'acp-access',
  'remote-access': 'remote-access',
}

/** Whether two content boxes describe the SAME painted cells. */
export function sameContentBox(left: ContentBox | undefined, right: ContentBox | undefined): boolean {
  return left !== undefined && right !== undefined
    && left.x === right.x
    && left.top === right.top
    && left.width === right.width
    && left.rows === right.rows
}

/** Whether one terminal cell belongs to the painted content column. */
export function contentBoxContains(box: ContentBox, x: number, y: number): boolean {
  return x >= box.x && x < box.x + box.width && y >= box.top && y < box.top + box.rows
}

/** The id every painted Esc affordance carries: it names the ONE semantic this
 *  root accepts (replay the current Esc ladder). */
export const BAR_ESCAPE_ID = 'escape'

/** The id the painted rail OPEN hint carries: it replays the Enter ladder. */
export const BAR_OPEN_ID = 'open'

/** The id the painted `Details [?]` hint carries: it replays the scoped `?`
 *  disclosure of the selected single-value row (never a forward Enter). */
export const BAR_DETAILS_ID = 'details'

/** The ActionBar's OWN target kinds. EVERY gate that treats the physical last
 *  row as one bar gesture must use this predicate: the wheel-cancel rule and
 *  the root-owned release branch previously listed the kinds by hand, so a new
 *  bar kind could be half-wired (press armed, wheel cancel and release blind). */
export const isActionBarTargetKind = (kind: HitTarget['kind']): boolean =>
  kind === 'bar-escape' || kind === 'bar-open' || kind === 'bar-details' || kind === 'bar-span' || kind === 'bar-setup'

/** The painted forward hints that replay the Enter ladder: the category rail's
 *  open/focus entry and the Rows level's truthful row action. Only a hint that
 *  the LAST frame really painted whole becomes a pointer target; a dropped one
 *  publishes no geometry. */
export const BAR_OPEN_HINTS: readonly string[] = [
  'Right open', 'Enter open', 'Enter/Right focus',
  'Right choose', 'Enter choose', 'Right change', 'Enter change',
  'Right details', 'Enter details',
]

/** The painted scoped-disclosure hint of the selected single-value row. It is
 *  the pointer analogue of the page-local `?` key, never of Enter. */
export const BAR_DETAILS_HINTS: readonly string[] = ['Details [?]']

/** The TEN category ids that always exist, in their visible order. `extensions`
 *  is deliberately NOT a member: it is the ONE conditional category, appended
 *  by {@link SettingsWorkspacePanel.currentCategoryOrder} only while the
 *  extension settings registry has live rows. This is the ONE fixed order
 *  every projection, keyboard path and hit map reads. */
export const FIXED_CATEGORY_ORDER = [
  'about', 'general', 'models', 'account', 'agent', 'appearance',
  'conversation', 'input-terminal', 'tools', 'plugins',
] as const satisfies readonly SettingsWorkspaceCategoryId[]

export const CATEGORY_LABELS: Record<SettingsWorkspaceCategoryId, string> = {
  about: 'About',
  // PR-A: the USER-visible title is `Host`; the internal category id stays
  // `general` (serialization, ordering and every route keep speaking it).
  general: 'Host',
  models: 'Models',
  account: 'Account',
  agent: 'Agent',
  appearance: 'Appearance',
  conversation: 'Conversation',
  'input-terminal': 'Input & Terminal',
  tools: 'Tools',
  plugins: 'Plugins',
  extensions: 'Extensions',
}

/** Whether one category is a direct content page. */
export function isDirectCategory(category: SettingsWorkspaceCategoryId): category is SettingsWorkspaceDirectCategoryId {
  return category === 'about' || category === 'models' || category === 'account' || category === 'plugins'
}

/** The typed guard for a painted category id. It answers only "is this a
 *  category id at all"; whether the id is SELECTABLE right now is decided by
 *  {@link SettingsWorkspacePanel.isSelectableCategory} against the LIVE
 *  directory, because `extensions` is conditional. */
export function isCategoryId(id: string): id is SettingsWorkspaceCategoryId {
  return id === 'extensions' || (FIXED_CATEGORY_ORDER as readonly string[]).includes(id)
}

/** The typed guard for a painted legacy pane id (a hit target never casts). */
export function isWorkspacePage(id: string): id is SettingsWorkspacePage {
  return id === 'categories' || id === 'rows' || id === 'detail'
}

/** The typed guard for a painted row id (a hit target never casts). The ONE
 *  dynamic shape is the `ext-setting:` prefix; whether such a row is really
 *  ACTIVATABLE is decided separately, against the current snapshot. */
export function isWorkspaceRowId(id: string): id is SettingsWorkspaceRowId {
  return id === 'theme'
    || id === 'icon-style'
    || id === 'display-preset'
    || id === 'expand'
    || id === 'thinking'
    || id === 'progress-updates'
    || id === 'response-style'
    || id === 'busy-enter'
    || id === 'git-attribution'
    || id === 'home-end-keys'
    || id === 'fullscreen'
    || id === 'wheel-scroll-lines'
    || id === 'notification-mode'
    || id === 'notification-method'
    || id === 'terminal-progress'
    || id === 'visual-tools'
    || id === 'web-ui'
    || id === 'remote-access'
    || id === 'startup-backend'
    || id === 'web-settings'
    || id === 'approval'
    || id === 'default-permission'
    || id === 'subagent-settings'
    || id === 'auxiliary-models'
    || id === 'agent-loop'
    || id === 'shell-execution'
    || id === 'session-log-upload'
    || id === 'action-cards'
    || id === 'agent-team-default'
    || id === 'acp-access'
    || id === 'local-shell-sandbox'
    || id === 'footer-mode'
    || id === 'footer-configurator'
    || id === 'keyboard-shortcuts'
    || id === 'companion-pane'
    || id === 'mcp-servers'
    || id === 'computer-use'
    || id.startsWith(EXTENSION_SETTING_ROW_PREFIX)
}

/** The registry id behind one dynamic extension row (`ext-setting:<id>`). */
export function extensionSettingIdOf(rowId: SettingsWorkspaceRowId): string {
  return rowId.slice(EXTENSION_SETTING_ROW_PREFIX.length)
}

export const WIDE_CATEGORY_WIDTH = 22

export const WIDE_ROWS_WIDTH = 42

/** The medium projection's leading categories column (L0 only). */
export const MEDIUM_CATEGORY_WIDTH = 22

/** The medium projection's leading rows column (L1/L2). */
export const MEDIUM_ROWS_WIDTH = 40

export const COLUMN_GAP = 2

/**
 * The Settings workspace's own FIXED keys. They are surface-local, own no
 * keymap action and are therefore NOT rebindable (design language §7.1): the
 * handler and the Action Bar hint read the SAME constant, so the advertised key
 * can never drift from the accepted one. Making them rebindable would land with
 * the keybinding contract, and the hint would then switch to `componentKeymap`.
 */
export const SETTINGS_LOCAL_KEYS = { refresh: 'r', copy: 'c', setup: 's' } as const

/** The Settings workspace's fixed region-key labels: this leased screen owns
 *  them (they are not remappable Host actions), so the labels come from the
 *  key-label authority instead of a hand-written chord spelling. */
export const SETTINGS_REGION_LABELS = {
  forward: formatKeyId(Key.tab),
  backward: formatKeyId(Key.shift(Key.tab)),
} as const

export const CHOICE_CONFIRM_HINT: ActionBarSegment = { text: 'Enter confirm', priority: 7 }

export const CHOICE_BACK_HINT: ActionBarSegment = { text: 'Back [Esc]', short: 'Back', priority: 8 }

/** The minimum column count of the two-column (medium) projection. */
export const SETTINGS_WORKSPACE_MEDIUM_MIN_COLUMNS = 76

/** The minimum column count of the three-column (wide) projection. */
export const WIDE_MIN_COLUMNS = 108

/** The frozen responsive breakpoints of THIS component (not a project rule). */
export function layoutForWidth(width: number): SettingsLayout {
  if (width >= WIDE_MIN_COLUMNS) return 'wide'
  if (width >= SETTINGS_WORKSPACE_MEDIUM_MIN_COLUMNS) return 'medium'
  return 'narrow'
}

/**
 * The elastic Categories rail width of a WIDE frame: the frame's real integer
 * cell grant buys at most 8 extra cells, one per completed 10-column step past
 * the 120-column wide base. This is RAIL WIDTH ONLY — a pure projection of the
 * live width. It never classifies a frame, reads focus/Host/current content or
 * decides whether a child may split: medium/narrow/full-width layouts express
 * their own real allocation through their existing branches.
 */
export function wideCategoryWidth(width: number): number {
  return WIDE_CATEGORY_WIDTH + Math.min(8, Math.floor(Math.max(0, width - 120) / 10))
}

/**
 * The ONE per-frame row allocation, in the frozen §4.4 priority order: the
 * Action Bar and the Header are granted first, then the BODY keeps at least one
 * real row (from three terminal rows on), then the optional notice (rows>=6,
 * body>=2 after it) and freshness/scope metadata (rows>=8, body>=3 after it).
 * The decorative rule is LAST: it is granted only when the body would still
 * keep three real rows, so decoration never crowds out readable content.
 *
 * Every projection paints at most ONE rule, above its body. The pane header is
 * not an extra grant: `paneHeaderRows` is reserved INSIDE `bodyRows`, so a
 * multi-column frame spends its first body row on the header and leaves
 * `bodyRows - paneHeaderRows` real content rows.
 *
 * The inline-choice phase is NOT an input: the same width/height/notice grant
 * applies while browsing and while choosing, so entering or leaving a choice
 * never moves the root chrome. The choice body consumes the SAME real grant.
 */
export function planSettingsChrome(
  width: number,
  rows: number,
  noticeLive: boolean,
): SettingsChromePlan {
  const safeRows = Math.max(1, Math.floor(rows))
  const layout = layoutForWidth(width)
  const headerRows = safeRows >= 2 ? 1 : 0
  const actionRows = 1
  // Rows the body could use once the mandatory chrome is granted.
  const base = Math.max(0, safeRows - headerRows - actionRows)
  // §4.4: the notice keeps the body at two rows; the metadata keeps it at three.
  const noticeRows = safeRows >= 6 && noticeLive && base - 1 >= 2 ? 1 : 0
  const metaRows = safeRows >= 8 && base - noticeRows - 1 >= 3 ? 1 : 0
  const bodyWithoutRules = base - noticeRows - metaRows
  const ruleRows = bodyWithoutRules >= 5 ? 1 : 0
  const bodyRows = Math.max(0, bodyWithoutRules - ruleRows)
  const paneHeaderRows: 0 | 1 = layout !== 'narrow' && bodyRows >= 2 ? 1 : 0
  return {
    width,
    rows: safeRows,
    layout,
    headerRows,
    metaRows,
    ruleRows,
    noticeRows,
    paneHeaderRows,
    actionRows,
    bodyRows,
  }
}

/** Whether two chrome plans allocate the SAME rows. The pointer hit maps of
 *  every projection derive from this allocation alone, so a repaint that keeps
 *  it is benign for a pending press while ANY change is a gesture boundary. */
export function sameChromeRows(left: SettingsChromePlan | undefined, right: SettingsChromePlan): boolean {
  return left !== undefined
    && left.width === right.width
    && left.rows === right.rows
    && left.headerRows === right.headerRows
    && left.metaRows === right.metaRows
    && left.ruleRows === right.ruleRows
    && left.noticeRows === right.noticeRows
    && left.paneHeaderRows === right.paneHeaderRows
    && left.actionRows === right.actionRows
    && left.bodyRows === right.bodyRows
}

/** The physical projection of ONE chrome plan: `bodyTop` is the first granted
 *  body row, a granted pane header occupies it, and `contentRows` are the real
 *  content rows left below. Every root-level paint and hit decision derives
 *  from these values, so the direct and legacy projections cannot drift. */
export function chromeGeometry(plan: SettingsChromePlan): {
  readonly bodyTop: number
  readonly contentTop: number
  readonly contentRows: number
} {
  const bodyTop = plan.headerRows + plan.metaRows + plan.ruleRows + plan.noticeRows
  return {
    bodyTop,
    contentTop: bodyTop + plan.paneHeaderRows,
    contentRows: Math.max(0, plan.bodyRows - plan.paneHeaderRows),
  }
}

/** Truncate one rendered line to the pane width and pad it with plain spaces. */
export function fit(text: string, width: number): string {
  if (width <= 0) return ''
  const clamped = truncateToWidth(text, width, '…', false)
  const padding = width - visibleWidth(clamped)
  return padding > 0 ? clamped + ' '.repeat(padding) : clamped
}

/** Pad a body projection to its granted viewport so the frame never under-paints. */
export function padBody(lines: string[], viewport: number, width: number): string[] {
  while (lines.length < viewport) lines.push(fit('', width))
  return lines.slice(0, viewport)
}

/** Keep the selected index inside its viewport with the smallest rebase. */
export function rebaseOffset(offset: number, selected: number, count: number, viewport: number): number {
  if (viewport <= 0) return 0
  let next = offset
  if (selected < next) next = selected
  if (selected >= next + viewport) next = selected - viewport + 1
  const max = Math.max(0, count - viewport)
  return Math.min(Math.max(0, next), max)
}

/** Clamp a user-authored scroll offset without pulling the selection back. */
export function clampOffset(offset: number, count: number, viewport: number): number {
  if (viewport <= 0) return 0
  return Math.min(Math.max(0, offset), Math.max(0, count - viewport))
}

/**
 * The Detail display projection of arbitrary source text: complete terminal
 * sequences and unknown control bytes are stripped (the display boundary), but
 * the MEANINGFUL whitespace controls are made visible as `\n` / `\r` / `\t`,
 * other controls as `\xNN`, and a literal backslash as `\\`. The projection is
 * therefore AMBIGUITY-FREE — a raw newline and a literal `\n` can never render
 * identically — while the raw copy source stays the untouched DTO value.
 */
export function escapedPhysicalLine(text: string): string {
  const stripped = stripTerminalSequences(text)
  let out = ''
  for (const character of stripped) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') out += '\\\\'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) out += `\\x${code.toString(16).padStart(2, '0')}`
    else out += character
  }
  return out
}

export function freshnessText(
  row: SettingsWorkspaceRow,
  readiness: SettingsWorkspaceSnapshot['configReadiness'],
): string {
  switch (row.freshness) {
    case 'runtime':
      return 'Runtime now · live Client state'
    case 'ready':
      return 'Ready · on-open snapshot'
    case 'last-known':
      return readiness === 'unavailable'
        ? 'Last-known value · backend unavailable'
        : 'Last-known value · reconnecting'
    case 'unavailable':
      return 'Unavailable — no authoritative config document'
    case 'read-error':
      return 'Read error — the configuration document could not be read'
  }
}
