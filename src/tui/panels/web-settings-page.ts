/**
 * The `/settings → Tools → Web Search / Fetch` page (C2-R4, rc.2 F3).
 *
 * This is the ONE Web provider configuration surface. It is mounted as an
 * EMBEDDED SPECIALIST PAGE inside the existing Settings Workspace lease (the
 * same body/chrome/Action Bar as the subagent allowlist picker) — never a
 * second alt-screen overlay.
 *
 * Authority is deliberately NOT here:
 *  - the displayed facts come from the command owner's LATEST authoritative
 *    Host read (`readFacts`): a pending read paints `Loading…`, an unreadable
 *    authority paints `Unavailable` with its reason, and a readable one paints
 *    the raw Host identity (a custom provider id stays verbatim, a stored count
 *    outside the four presets stays readable);
 *  - every write is ONE explicit Enter confirmation handed to the command
 *    owner's single FIFO (`commit`), whose verdict is `verified` /
 *    `not-saved` / `outcome-unknown` against a fresh read-back;
 *  - the rc.2 Search/Fetch YAML-only advanced overrides (`searchBaseURL`,
 *    `searchApiKeyEnv`, `fetchBaseURL`, `fetchApiKeyEnv`) are READ-ONLY facts:
 *    no editable input exists for them, Enter only opens their Detail, and a
 *    non-empty override makes the matching Billing row non-writable (the
 *    override owns that capability's endpoint/credential configuration);
 *  - the DeepSeek API key is only displayed as the official credential
 *    REFERENCE. Configure/Clear hand a typed `ModelsInitialView` to the
 *    workspace root, which retires this page and mounts the existing Models
 *    page in the SAME lease. No secret ever reaches this component.
 *
 * The page owns ONLY transient presentation state: the list/detail cursor, the
 * highlighted candidate, the scroll offsets and the per-row write phase. All of
 * it dies with the page instance.
 *
 * @module @xmoon76/dsh-pi-tui/tui/panels/web-settings-page
 */

import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TuiMouseEvent, type TuiMouseEventResult } from '@xmoon76/pi-tui'
import { isWebApiBilling, maskWebProviderOverrideUrl, sameWebAuthority, type WebProviderSelectionFacts } from '../../domain/web-provider-settings.ts'
import type { WebProviderAuthority, WebProviderSettings } from '../../runtime/config-port.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { color } from '../theme/runtime.ts'
import { ACTION_BAR_SEPARATOR } from '../presentation/action-bar.ts'
import { paintActionSpan } from '../presentation/action-ink.ts'
import { elasticDualListWidth } from '../presentation/dual-pane-layout.ts'
import type { ModelsInitialView } from './models-workspace-page.ts'
import type { EmbeddedSpecialistPage, WebWorkbenchGrant } from './settings-workspace-panel.ts'

/** The exact credential reference the official DeepSeek Search / Fetch API
 *  providers resolve (`apiKeyEnv`'s shipped default). Its VALUE never reaches
 *  this component: only presence/source and the reference name are painted. */
export const WEB_CREDENTIAL_REF = 'DEEPSEEK_API_KEY'
/** The page's own name (also the Settings row label and the breadcrumb tail). */
export const WEB_SETTINGS_PAGE_TITLE = 'Web Search / Fetch'

/**
 * The official search-provider candidates, in their frozen order. `id` is the
 * ONLY value ever written (`label` is presentation); a configured id outside
 * this table is a CUSTOM route: it is reported verbatim and is not selectable
 * here. An absent `web.searchProvider` is the Host's AUTOMATIC routing state
 * (DSH rc.5: the usable DeepSeek provider assigned to the model request's
 * route) — the Host selection is authoritative and this page never precomputes
 * it; a stored selection keeps applying.
 */
export const WEB_SEARCH_PROVIDER_CANDIDATES = [
  { id: 'deepseek-official', label: 'DeepSeek server-side search' },
  { id: 'deepseek-search-api', label: 'DeepSeek Search API' },
] as const

/** The official fetch-provider candidates (same identity contract). */
export const WEB_FETCH_PROVIDER_CANDIDATES = [
  { id: 'http', label: 'HTTP' },
  { id: 'deepseek-fetch-api', label: 'DeepSeek Fetch API' },
] as const

/** The option identity of the Automatic row: offered only while the deployment
 *  composes NO provider for the capability. A NUL-prefixed key can never
 *  collide with a real provider id (which is painted sanitized) nor be written
 *  as one: the command maps it to the official USER-layer reset. */
export const WEB_PROVIDER_AUTOMATIC_KEY = '\u0000automatic'
/** The option identity of the `Use deployment default` row for a deployment
 *  selection outside the official candidates. Same typed reset intent; NEVER
 *  the custom id. */
export const WEB_PROVIDER_RESTORE_KEY = '\u0000restore-deployment-default'

/** One CONFIRMED Web decision. It carries the EXACT painted capture (generation,
 *  both revisions and the observed facts) plus the semantic action the frame
 *  offered. The command owner never re-derives it from a later candidate list,
 *  a live index or a fresher read. */
export type WebSettingsDecision =
  | {
      readonly rowId: 'web-search-provider'
      readonly kind: 'provider-select'
      readonly id: string
      readonly capture: WebProviderSettings
    }
  | {
      readonly rowId: 'web-search-provider'
      readonly kind: 'provider-restore'
      readonly capture: WebProviderSettings
    }
  | {
      readonly rowId: 'web-fetch-provider'
      readonly kind: 'provider-select'
      readonly id: string
      readonly capture: WebProviderSettings
    }
  | {
      readonly rowId: 'web-fetch-provider'
      readonly kind: 'provider-restore'
      readonly capture: WebProviderSettings
    }
  | {
      readonly rowId: 'web-search-count'
      readonly kind: 'set-count'
      readonly count: number
      readonly capture: WebProviderSettings
    }
  | {
      readonly rowId: 'web-send-original-question'
      readonly kind: 'set-original-question'
      readonly enabled: boolean
      readonly capture: WebProviderSettings
    }
  | {
      readonly rowId: 'web-search-billing'
      readonly kind: 'set-search-billing'
      readonly mode: 'auto' | 'account' | 'api-key'
      readonly capture: WebProviderSettings
    }
  | {
      readonly rowId: 'web-fetch-billing'
      readonly kind: 'set-fetch-billing'
      readonly mode: 'auto' | 'account' | 'api-key'
      readonly capture: WebProviderSettings
    }

/** The four recommended result-count presets. The official `count` domain is
 *  1–50; a stored integer outside this list is still reported verbatim and is
 *  never rewritten by the page. */
export const WEB_SEARCH_COUNT_CANDIDATES = ['5', '10', '20', '50'] as const

/** The `sendOriginalQuestion` candidates. */
export const WEB_QUESTION_CANDIDATES = ['on', 'off'] as const

/** The official rc.2 billing candidates (`web-deepseek-api.searchBilling` /
 *  `fetchBilling`), in their frozen order. `id` is the ONLY value ever written;
 *  `auto` is a persisted explicit choice, never a reset of the YAML-only
 *  overrides. */
export const WEB_BILLING_CANDIDATES = [
  { id: 'auto', label: 'Automatic' },
  { id: 'account', label: 'Account' },
  { id: 'api-key', label: 'API key' },
] as const

/** One billing mode's official display label (`auto` paints as `Automatic`). */
export function webBillingLabel(mode: string): string {
  return WEB_BILLING_CANDIDATES.find(candidate => candidate.id === mode)?.label ?? mode
}

/** One capability's NON-EMPTY rc.2 YAML-only override fields, with their
 *  configured values (a masked URL or an env NAME — never a secret value).
 *  Masking is applied HERE, centrally, so every paintable consumer (the
 *  override rows' facts, the Billing Detail's `Configured override:` line and
 *  the command owner's refusal reasons) is safe even if a source hands over a
 *  raw Host URL. */
export function webAdvancedOverrideFields(
  advanced: WebProviderSettings['advanced'],
  capability: 'search' | 'fetch',
): readonly { readonly field: string; readonly value: string }[] {
  const fields = capability === 'search'
    ? ['searchBaseURL', 'searchApiKeyEnv'] as const
    : ['fetchBaseURL', 'fetchApiKeyEnv'] as const
  return fields.flatMap(field => {
    const value = advanced[field]
    if (typeof value !== 'string' || value === '') return []
    return [{
      field,
      value: field === 'searchBaseURL' || field === 'fetchBaseURL' ? maskWebProviderOverrideUrl(value) : value,
    }]
  })
}

/** The read-only override facts one capability's row paints. Unset says the
 *  configuration follows the CURRENT conversation's DeepSeek route — never a
 *  fabricated fixed URL; set fields are painted as `field=value` pairs. */
export function webAdvancedFactsText(
  advanced: WebProviderSettings['advanced'],
  capability: 'search' | 'fetch',
): string {
  const overrides = webAdvancedOverrideFields(advanced, capability)
  if (overrides.length === 0) {
    return "Host YAML: not set — follows current conversation's DeepSeek route"
  }
  return `Host YAML: ${overrides.map(entry => `${entry.field}=${entry.value}`).join(' · ')}`
}

/** The eight CONFIGURED fields (the credential row is the ninth, read-only
 *  reference row; the two override rows are read-only facts). */
export type WebSettingRowId =
  | 'web-search-provider'
  | 'web-fetch-provider'
  | 'web-search-count'
  | 'web-send-original-question'
  | 'web-search-billing'
  | 'web-fetch-billing'
  | 'web-search-advanced'
  | 'web-fetch-advanced'

/** The nine row identities of this page, in the FROZEN order (§5.5A E2.3). */
export const WEB_SETTINGS_ROW_IDS = [
  'web-search-provider',
  'web-fetch-provider',
  'web-search-count',
  'web-send-original-question',
  'web-search-billing',
  'web-fetch-billing',
  'web-search-advanced',
  'web-fetch-advanced',
  'web-credential',
] as const
export type WebSettingsRowId = (typeof WEB_SETTINGS_ROW_IDS)[number]

/** The latest authority facts the page renders. `pending` is a read in flight
 *  (or about to start): the page must never present a pre-open value as the
 *  current one. `unavailable` carries the REAL reason (backend/read failure). */
export type WebSettingsFacts =
  | { readonly kind: 'pending' }
  | { readonly kind: 'unavailable'; readonly reason: string }
  | { readonly kind: 'ready'; readonly settings: WebProviderSettings }

/** The command owner's verdict for ONE confirmed decision. `verified` means a
 *  trusted post-receipt read proved the Host holds the requested value;
 *  `no-changes` means a validated request needed no write; `not-saved` is a
 *  proven pre-dispatch refusal/CAS conflict; `unverified` is an accepted write
 *  whose readback could not prove it; `outcome-unconfirmed` is a lost/unknown
 *  receipt. The last two share the same short warning but stay distinct
 *  internally. `authority` is the observation the verdict was bound to. */
export type WebCommitResult =
  | { readonly kind: 'verified'; readonly actual: string; readonly authority?: WebProviderAuthority }
  | { readonly kind: 'no-changes'; readonly actual: string; readonly authority?: WebProviderAuthority }
  | { readonly kind: 'not-saved'; readonly reason: string; readonly actual?: string; readonly authority?: WebProviderAuthority }
  | { readonly kind: 'unverified'; readonly reason: string; readonly authority?: WebProviderAuthority }
  | { readonly kind: 'outcome-unconfirmed'; readonly reason: string; readonly authority?: WebProviderAuthority }

/** One transient per-row write phase (presentation only; never a shadow value). */
export interface WebRowPhase {
  readonly kind: 'saving' | 'verified' | 'no-changes' | 'not-saved' | 'unverified' | 'outcome-unconfirmed'
  readonly reason?: string
  /** The authority observation a settled verdict was bound to; a newer
   *  observation retires it rather than repainting it as current. */
  readonly authority?: WebProviderAuthority
}

/** The client-local capabilities and command-owner seams this page consumes. */
export interface WebSettingsPageIntents {
  /** The LATEST authoritative read state, read synchronously at render time. */
  readonly readFacts: () => WebSettingsFacts
  /** Why ONE row may not commit right now (backend non-current/unavailable, or
   *  the row's own namespace observation moved). The page still paints the last
   *  read facts, but offers NO confirmable candidate and no credential action
   *  until that row is writable again — the command queue would refuse it. */
  readonly writableRefusal: (rowId?: import('./web-settings-page.ts').WebSettingRowId) => string | undefined
  /** Whether the official credential store is mounted right now. */
  readonly credentialAvailable: () => boolean
  /** Queue ONE confirmed decision on the command owner's single Web FIFO. */
  readonly commit: (request: WebSettingsDecision) => Promise<WebCommitResult>
  /** Start a fresh authoritative Host read (`r` and page entry). */
  readonly refresh: () => void
  /** The root's narrow page-switch intent: retire this page and open the
   *  EXISTING Models page in the same lease. */
  readonly navigateToModels: (initial: ModelsInitialView) => void
  readonly requestRender: () => void
  /** The caller's owned task entry (never a bare promise). */
  readonly run: (label: string, task: () => Promise<void>) => void
  /** The page's own close (Esc at the list root). Returns to the Tools row. */
  readonly done: () => void
}

type WebPageRegion = 'list' | 'detail'

/** One painted line of the Detail pane that may carry a pointer target. */
interface DetailLine {
  readonly text: string
  /** The candidate identity a Confirm would write (choice rows only). */
  readonly option?: string
  /** The credential action this line activates. */
  readonly action?: 'configure' | 'clear'
  /** A disabled action is painted but publishes NO hit target. */
  readonly enabled?: boolean
}

/** One painted pointer target, in PAGE-LOCAL cells (`y` excludes the Action
 *  Bar: the root's hit box only covers the body rows). */
interface PageTarget {
  readonly kind: 'row' | 'option' | 'action'
  readonly id: string
  readonly row: number
  readonly startCol: number
  readonly endCol: number
}

interface PagePaint {
  readonly width: number
  readonly rows: number
  readonly bodyRows: number
  readonly targetRows: readonly PageTarget[]
}

/** The comfortable reading width of a natural-prose explanation. The Detail's
 *  REAL grant is never reduced; a long sentence simply does not run to a wide
 *  column's far edge. Long identities, YAML facts and values still wrap at the
 *  full granted width. */
const PROSE_MAX_WIDTH = 72
function proseWidth(width: number): number {
  return Math.max(1, Math.min(width, PROSE_MAX_WIDTH))
}

/** Pad/truncate one painted line to exactly `width` cells. */
function fit(text: string, width: number): string {
  if (width <= 0) return ''
  const clamped = truncateToWidth(text, width, '…', false)
  const padding = width - visibleWidth(clamped)
  return padding > 0 ? clamped + ' '.repeat(padding) : clamped
}

/** Paint a left and a right run on ONE row, both kept WHOLE: the right run is
 *  dropped when the two + one gap do not fit (a half fact is never painted). */
function composeRow(left: string, right: string, width: number): string {
  if (width <= 0) return ''
  if (right === '') return fit(left, width)
  const leftWidth = visibleWidth(left)
  const rightWidth = visibleWidth(right)
  if (leftWidth + rightWidth + 1 > width) return fit(left, width)
  return fit(left + ' '.repeat(width - leftWidth - rightWidth) + right, width)
}

/** One complete Action Bar segment and the ink role it paints with: a pure
 *  browsing HINT (muted, inert), the page's REAL action/confirm verb, or the
 *  root's Esc affordance. `id` is the page-owned intent a delegated span
 *  carries; a segment without an id (a pure hint or the root's Esc) publishes
 *  no delegated target. */
interface BarSegmentWording {
  readonly text: string
  readonly ink: 'hint' | 'action' | 'confirm' | 'escape'
  readonly id?: string
}

/** One whole Action Bar wording: COMPLETE segments only (never truncated),
 *  each with the exact cells the same string paints. */
interface BarWording {
  readonly text: string
  readonly segments: readonly (BarSegmentWording & {
    readonly startCol: number
    readonly endCol: number
  })[]
}

/** Compose whole ` · `-joined segments and measure their painted cells from
 *  the very strings that are painted. */
function barWording(parts: readonly BarSegmentWording[]): BarWording {
  const segments: Array<BarSegmentWording & { readonly startCol: number; readonly endCol: number }> = []
  let text = ''
  for (const part of parts) {
    if (segments.length > 0) text += ACTION_BAR_SEPARATOR
    const startCol = visibleWidth(text)
    text += part.text
    segments.push({ ...part, startCol, endCol: visibleWidth(text) })
  }
  return { text, segments }
}

/** The empty wording: a width that cannot paint even one complete segment. */
const EMPTY_WORDING: BarWording = { text: '', segments: [] }

/** The LONGEST wording that fits `width` WHOLE, or the empty one when none
 *  does. The chosen value is the SAME value the row paints, so its spans are
 *  never re-derived from a coloured string. */
function wholeWording(preferred: BarWording, width: number, shorter: readonly BarWording[] = []): BarWording {
  return [preferred, ...shorter].find(word => visibleWidth(word.text) <= width) ?? EMPTY_WORDING
}

/** The short feedback WORD + ink of one transient phase (#893 vocabulary). */
function phaseWord(phase: WebRowPhase): string {
  switch (phase.kind) {
    case 'saving': return color.textDim('Saving…')
    case 'verified': return color.success('Saved')
    case 'no-changes': return color.textMuted('No changes')
    case 'not-saved': return color.error('Could not save')
    case 'unverified':
    case 'outcome-unconfirmed': return color.warning('Could not confirm save')
  }
}

/**
 * The `/settings → Tools → Web Search / Fetch` page. It paints a short list of
 * the nine frozen rows plus the selected row's Detail, keeps ONE active cursor,
 * and turns exactly one explicit Enter into a `commit` on the command owner's
 * FIFO.
 */
export class WebSettingsPage implements EmbeddedSpecialistPage {
  readonly title = WEB_SETTINGS_PAGE_TITLE
  focused = false

  private readonly intents: WebSettingsPageIntents
  /** The list cursor (index into {@link WEB_SETTINGS_ROW_IDS}). */
  private cursor = 0
  private region: WebPageRegion = 'list'
  /** The highlighted candidate of the selected choice row (presentation only). */
  private choiceIndex = 0
  /** Whether the first READABLE authority was already taken as the Detail's
   *  highlight anchor. The page is constructed while the read is pending, so
   *  the initial index is a placeholder: once real facts arrive the highlight
   *  must point at the value the Host holds (an unrelated later read must not
   *  yank a draft the user already moved). */
  private authorityAnchored = false
  /** The authority facts the LAST painted frame used. A confirmed gesture
   *  carries THESE facts (not a read that settled after the paint), so the
   *  command queue can detect that the Host changed under the gesture. */
  private paintedFacts: WebSettingsFacts | undefined
  /** The complete semantic decision the LAST painted frame offered: the typed
   *  request, its raw candidate key, the highlight index and the frame
   *  revision. Keyboard Enter and the delegated bar span consume THIS, never a
   *  live candidate list/index. */
  private paintedDecision:
    | {
      readonly request: WebSettingsDecision
      readonly rowId: WebSettingRowId
      readonly candidateKey: string
      readonly choiceIndex: number
      readonly revision: number
    }
    | undefined
  /** The last authority observation this page rendered. A changed generation
   *  or revision set bumps the monotonic gesture revision, so an A→B→A round
   *  trip can never revive an earlier press/confirm. */
  private lastAuthority: WebProviderAuthority | undefined
  /** The highlighted credential action. */
  private actionIndex = 0
  private listOffset = 0
  private detailOffset = 0
  /** SUX-06B: the REAL body/bar grant the Root composed for THIS frame. It is
   *  the ONE owner of the local List/Detail projection; the page never reads a
   *  terminal width or derives a breakpoint of its own. */
  private grant: WebWorkbenchGrant | undefined
  /** The grant the LAST completed render used. A changed grant has not painted
   *  yet, so its previous bar/decision geometry is not actionable. */
  private paintedGrant: WebWorkbenchGrant | undefined
  /** The generic row budget of the non-Workbench contract (`setMaxRows`). It is
   *  used only by a direct page mount; the real Web workbench always supplies
   *  {@link grant}. */
  private rowGrant = 8
  private readonly phases = new Map<WebSettingRowId, WebRowPhase>()
  private disposed = false
  private revision = 0
  private paint: PagePaint | undefined
  /** The page-owned Action-Bar intents of the LAST painted frame. They are in
   *  PHYSICAL columns (the bar starts at x=0 with the full frame width), so the
   *  Settings Root can delegate the release without translating cells. */
  private paintedBarSpansValue: readonly { readonly id: string; readonly startCol: number; readonly endCol: number }[] = []
  private paintedBarRevision = -1
  /** The complete Esc affordance of the LAST painted bar, in this page's
   *  own content columns. Cleared by a row-grant change and on dispose, so
   *  a resize never keeps the previous frame's geometry clickable. */
  private paintedEscapeSpanValue: { readonly startCol: number; readonly endCol: number } | undefined
  /** The page's ONE delegated confirm target of the LAST PAINTED frame: the
   *  exact `Confirm [Enter]` cells plus the semantic snapshot they were painted
   *  from. It is presentation-only pointer state — the command owner's Web FIFO
   *  stays the ONE write authority. */
  private paintedConfirmTarget:
    | {
      readonly revision: number
      readonly rowId: WebSettingRowId
      readonly candidate: string
      readonly startCol: number
      readonly endCol: number
    }
    | undefined
  /** The credential action the LAST COMMITTED frame painted as the ACTIVE
   *  cursor (Detail region only). Enter must target exactly this identity. It
   *  is updated ONLY while the real render runs: a non-render projection (the
   *  input-path rebase) must never advance it before the screen shows the new
   *  action. */
  private paintedCredentialAction: 'configure' | 'clear' | undefined
  private paintedCredentialRevision: number | undefined
  /** True only inside the real `render()` call (not for input-path
   *  projections). */
  private painting = false
  private pressed: {
    readonly x: number
    readonly y: number
    readonly target: PageTarget | undefined
    readonly revision: number
    readonly width: number
    readonly rows: number
  } | undefined

  constructor(intents: WebSettingsPageIntents) {
    this.intents = intents
  }

  /** The generic row-budget seam of the non-Workbench embedded-page contract.
   *  The real Web workbench always uses {@link setWebWorkbenchGrant}. */
  setMaxRows(rows: number): void {
    this.rowGrant = Math.max(1, Math.floor(rows))
  }

  /** SUX-06B: the Root's ONE explicit grant for this frame. The child paints
   *  only inside it; the bar width is independent of the body width. */
  setWebWorkbenchGrant(grant: WebWorkbenchGrant): void {
    const changed = this.grant === undefined
      || this.grant.width !== grant.width
      || this.grant.rows !== grant.rows
      || this.grant.barWidth !== grant.barWidth
      || this.grant.allowDual !== grant.allowDual
    this.grant = { ...grant }
    if (!changed) return
    // A new grant has not painted yet: the previous frame's bar/decision
    // geometry belongs to different cells.
    this.paintedBarSpansValue = []
    this.paintedBarRevision = -1
    this.paintedEscapeSpanValue = undefined
    this.paintedConfirmTarget = undefined
    this.paintedDecision = undefined
    this.paintedCredentialAction = undefined
    this.paintedCredentialRevision = undefined
  }

  private bodyRows(): number {
    return this.grant === undefined ? Math.max(0, this.rowGrant - 1) : this.grant.rows
  }

  private bodyWidth(width: number): number {
    return this.grant?.width ?? width
  }

  private barWidth(width: number): number {
    return this.grant?.barWidth ?? width
  }

  /** The last PAINTED body width, else the live grant. Keyboard and pointer
   *  decisions always use the frame the user really sees. */
  private liveWidth(): number {
    return this.paint?.width ?? this.grant?.width ?? 0
  }

  private liveBodyRows(): number {
    return this.paint?.bodyRows ?? this.bodyRows()
  }

  /** Whether the LAST painted frame's hit map and action authority are still
   *  current. Any key, wheel, semantic commit or grant change retires it until
   *  the next real render publishes a new frame. This is the SAME stamp the
   *  bar's actions already use; it is not a new revision. */
  pointerFrameCurrent(): boolean {
    return this.paint !== undefined && this.paintedBarRevision === this.revision
  }

  /** Whether the LAST painted grant is still the live one. The Root admits no
   *  body key except the real Esc until the destination frame paints. */
  grantAwaitingPaint(): boolean {
    const grant = this.grant
    if (grant === undefined) return this.paint === undefined
    const painted = this.paintedGrant
    return painted === undefined
      || painted.width !== grant.width
      || painted.rows !== grant.rows
      || painted.barWidth !== grant.barWidth
      || painted.allowDual !== grant.allowDual
  }

  /** One state change: bump the gesture revision and repaint. */
  private commitPresentation(change: () => void): void {
    change()
    this.revision += 1
    this.intents.requestRender()
  }

  handleInput(data: string): void {
    if (this.disposed) return
    // The Root forwards a body key only while this page owns the keyboard. A
    // key that arrives in the passive preview has no visible owner and is inert.
    if (!this.focused) return
    // The key is ADMITTED against the frame painted before this key: capture
    // that revision, then start the new semantic frame it invalidates.
    const admittedRevision = this.revision
    // Every real key starts a new semantic frame: a bar press that began
    // before it can never complete against the state this key changes (or
    // re-affirms). The painted target is re-published by the next render.
    this.revision += 1
    this.paintedConfirmTarget = undefined
    this.paintedBarSpansValue = []
    this.paintedBarRevision = -1
    if (matchesKey(data, 'escape') || matchesKey(data, 'left')) {
      if (this.region === 'detail') {
        // An explicit Detail Back ends the unsubmitted choice. Pure Tab may
        // preserve a same-row draft; the Back ladder returns the Detail to the
        // authoritative Host observation, so a later Tab/Enter cannot revive
        // the abandoned candidate.
        this.commitPresentation(() => {
          this.region = 'list'
          this.abandonDetailDraft()
        })
        return
      }
      this.intents.done()
      return
    }
    if (matchesKey(data, 'tab') || matchesKey(data, 'shift+tab')) {
      this.toggleRegion()
      return
    }
    if (data === 'r' || data === 'R') {
      this.intents.refresh()
      return
    }
    if (matchesKey(data, 'enter')) {
      if (this.region === 'list') this.openSelectedRow()
      else this.confirmSelected(admittedRevision)
      return
    }
    if (matchesKey(data, 'right')) {
      // The list's explicit forward route is the SAME `openSelectedRow` sink
      // as Enter; the Detail's Right is inert (it is not a commit).
      if (this.region === 'list') this.openSelectedRow()
      return
    }
    if (matchesKey(data, 'up')) return this.move(-1)
    if (matchesKey(data, 'down')) return this.move(1)
    if (matchesKey(data, 'pageUp')) return this.page(-1)
    if (matchesKey(data, 'pageDown')) return this.page(1)
    if (matchesKey(data, 'home')) return this.jump(true)
    if (matchesKey(data, 'end')) return this.jump(false)
    // Everything else is inert inside this page: no key leaks to the hidden
    // editor, transcript or a host composer action.
  }

  /** The complete visible Esc affordance span of the LAST PAINTED frame, in
   *  this page's own content-column coordinates; undefined when the frame
   *  painted no complete Esc affordance (a loading/saving wording without Esc,
   *  a wording dropped at this width). */
  paintedEscapeSpan(): { readonly startCol: number; readonly endCol: number } | undefined {
    return this.paintedEscapeSpanValue
  }

  /** The NON-Esc Action-Bar intents the LAST PAINTED frame really published
   *  (`Open`, `Refresh`, `Confirm`, the credential deep link). The Settings
   *  root owns the ONE physical last row and DELEGATES these cells through
   *  {@link activateBarSpan}; a passive (rail-focused) frame publishes none. */
  paintedBarSpans(): readonly { readonly id: string; readonly startCol: number; readonly endCol: number }[] {
    return this.focused ? this.paintedBarSpansValue : []
  }

  /** The Web page's current LOCAL region (`list`/`detail`). */
  webWorkbenchRegion(): WebPageRegion {
    return this.region
  }

  /** Whether a USER parent navigation may retire the workbench right now.
   *  Saving blocks from EVERY seat. The other local tasks block only while the
   *  Detail holds the keyboard: the list row keeps a settled warning visible,
   *  but an explicit Detail Back has already ended that local task seat, so a
   *  later parent navigation from the list is a deliberate new act. */
  webWorkbenchBlocksParentNavigation(): boolean {
    for (const phase of this.phases.values()) {
      if (phase.kind === 'saving') return true
    }
    if (this.region !== 'detail') return false
    const rowId = this.selectedRowId()
    if (rowId === undefined) return false
    // A visible unknown/unverified outcome keeps the page until the user
    // refreshes or makes a new decision; it is never silently abandoned.
    const settingId = this.selectedSettingId()
    const phase = settingId === undefined ? undefined : this.phases.get(settingId)?.kind
    if (phase === 'unverified' || phase === 'outcome-unconfirmed') return true
    if (rowId === 'web-credential') return this.selectableCredentialActions().length > 0
    if (rowId === 'web-search-advanced' || rowId === 'web-fetch-advanced') return false
    // A writable choice Detail owns the active local choice; only a truly
    // read-only Detail (no confirmable candidate) may be left from the parent.
    return this.choiceValues().length > 0
  }

  /** Whether the untouched LIST may yield the keyboard to the visible rail. */
  webWorkbenchCanYieldToRail(): boolean {
    if (this.region !== 'list') return false
    for (const phase of this.phases.values()) {
      if (phase.kind === 'saving') return false
    }
    return true
  }

  /** Revoke one in-flight body press (another owner claims the gesture). */
  cancelPointer(): void {
    this.pressed = undefined
  }

  /** The embedded-page contract the Settings Root consults before a USER
   *  category change: it is the SAME answer the workbench owns. */
  blocksParentNavigation(): boolean {
    return this.webWorkbenchBlocksParentNavigation()
  }

  /**
   * Invoke ONE delegated last-row intent. The id came from
   * {@link paintedBarSpans} of the LAST painted frame, and the page re-proves
   * that this frame is still current before running its EXISTING sink:
   *
   * - a new frame/gesture revision (any key, wheel, row/candidate/phase move,
   *   resize, dispose) makes the old press stale;
   * - the intent must still be one this page really published;
   * - the confirm path additionally re-proves the LATEST authority read, the
   *   SAME raw candidate at the SAME choice index the frame painted, and the
   *   candidate's real painted visibility.
   *
   * A refusal dispatches NOTHING (never a different candidate, never a
   * second command-layer entry).
   */
  activateBarSpan(id: string): void {
    if (this.disposed || !this.focused) return
    if (this.paintedBarRevision !== this.revision) return
    if (!this.paintedBarSpansValue.some(span => span.id === id)) return
    if (id === 'web:refresh') {
      this.intents.refresh()
      return
    }
    if (id === 'web:open') {
      if (this.region !== 'list') return
      this.openSelectedRow()
      return
    }
    if (id === 'web:credential') {
      if (this.region !== 'detail') return
      this.activateCredentialAction()
      return
    }
    if (id !== 'web:confirm') return
    const target = this.paintedConfirmTarget
    const decision = this.paintedDecision
    if (target === undefined || decision === undefined) return
    if (target.revision !== this.revision || decision.revision !== this.revision) return
    if (this.region !== 'detail') return
    if (this.selectedSettingId() !== target.rowId || decision.rowId !== target.rowId) return
    if (decision.candidateKey !== target.candidate) return
    if (decision.choiceIndex !== this.choiceIndex) return
    const facts = this.intents.readFacts()
    if (facts.kind !== 'ready') return
    if (!sameWebAuthority(facts.settings.authority, decision.request.capture.authority, this.authorityTarget(decision.request.kind))) return
    if (this.intents.writableRefusal(this.selectedSettingId()) !== undefined) return
    if (this.phases.get(target.rowId)?.kind === 'saving') return
    if (!this.paintedChoiceVisible(target.candidate)) return
    // The ONE business sink: the same typed decision the frame painted, never a
    // live index/candidate reinterpretation.
    this.confirmChoice(decision.request)
  }

  /** The page's own SEMANTIC identity for a pointer gesture: the region, the
   *  selected row and the monotonic semantic revision (plus every transient
   *  phase its Esc/Confirm really acts on). The Settings root stores it at
   *  press and re-proves it at the release, so a child repaint that keeps the
   *  same bar cells cannot hand a press to a different outcome — including a
   *  candidate A → B → A round trip. */
  gestureIdentity(): string {
    const rowId = this.selectedSettingId()
    const phase = rowId === undefined ? undefined : this.phases.get(rowId)?.kind
    return `${this.focused ? 'active' : 'passive'}:${this.region}:${rowId ?? ''}:${phase ?? ''}:${this.choiceIndex}:${this.actionIndex}:${this.revision}`
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.paintedEscapeSpanValue = undefined
    this.paintedConfirmTarget = undefined
    this.paintedDecision = undefined
    this.paintedCredentialAction = undefined
    this.paintedCredentialRevision = undefined
    this.paintedBarSpansValue = []
    this.paintedBarRevision = -1
    this.grant = undefined
    this.paintedGrant = undefined
    this.paint = undefined
    this.pressed = undefined
    this.phases.clear()
  }

  /** The page paints from the LIVE palette at render time: no cached ANSI. */
  invalidate(): void {}

  /** Whether the REAL grant paints the List and the Detail side by side. The
   *  Root decides this from the live chrome; the page never re-derives it from
   *  a terminal width. */
  private paintsBothRegions(): boolean {
    return this.grant?.allowDual === true && this.bodyRows() >= 2
  }

  /** Tab / Shift+Tab move the REAL visible local focus only: a single-region
   *  grant has no second visible region to own the keys. A focus move never
   *  writes and never re-reads the authority. */
  private toggleRegion(): void {
    if (!this.paintsBothRegions()) return
    this.commitPresentation(() => {
      this.region = this.region === 'list' ? 'detail' : 'list'
    })
  }

  /**
   * Move the LIST selection and converge the Detail state onto the NEW row in
   * the same transaction: its authoritative candidate index, its credential
   * action index and its viewport. Every row change (keyboard, wheel, click)
   * goes through here, so a stale index can never be confirmed against a row
   * the user just scrolled to (the wheel used to bypass this convergence).
   */
  private selectRowIndex(index: number): void {
    const next = Math.min(Math.max(0, index), WEB_SETTINGS_ROW_IDS.length - 1)
    if (next === this.cursor) return
    this.commitPresentation(() => {
      this.cursor = next
      this.syncDetailToRow(this.intents.readFacts())
    })
  }

  /** Point the Detail at the SELECTED row's real state: the authority's current
   *  candidate, the first selectable credential action, and a viewport that
   *  reveals them. Presentation only; no read and no write. */
  private syncDetailToRow(facts: WebSettingsFacts): void {
    this.detailOffset = 0
    this.choiceIndex = this.currentChoiceIndex(facts)
    this.actionIndex = 0
    this.reconcileCredentialCursor()
    this.rebaseDetailForChoice(this.choiceIndex)
    this.rebaseDetailForAction(this.actionIndex)
  }

  private move(delta: number): void {
    if (this.region === 'list') {
      this.selectRowIndex(this.cursor + delta)
      return
    }
    const values = this.choiceValues()
    if (values.length > 0) {
      const next = Math.min(Math.max(0, this.choiceIndex + delta), values.length - 1)
      if (next === this.choiceIndex) return
      this.commitPresentation(() => {
        this.choiceIndex = next
        // The moved highlight must be REALLY visible: the smallest rebase keeps
        // the new candidate inside the granted Detail viewport.
        this.rebaseDetailForChoice(next)
      })
      return
    }
    if (this.selectedRowId() === 'web-credential') {
      const actions = this.selectableCredentialActions()
      if (actions.length === 0) return
      const index = this.reconcileCredentialCursor()
      const next = Math.min(Math.max(0, index + delta), actions.length - 1)
      if (next === this.actionIndex) return
      this.commitPresentation(() => {
        this.actionIndex = next
        // The moved action must be REALLY visible before Enter can run it.
        this.rebaseDetailForAction(next)
      })
      return
    }
    // A read-only detail scrolls its own facts instead of moving an invisible
    // cursor.
    this.scrollDetail(delta)
  }

  private page(delta: number): void {
    if (this.region === 'list') {
      const step = Math.max(1, this.listViewport(this.liveWidth(), this.liveBodyRows()))
      this.selectRowIndex(this.cursor + delta * step)
      return
    }
    this.scrollDetail(delta * Math.max(1, this.detailViewport(this.liveWidth(), this.liveBodyRows())))
  }

  private jump(start: boolean): void {
    if (this.region === 'list') {
      this.selectRowIndex(start ? 0 : WEB_SETTINGS_ROW_IDS.length - 1)
      return
    }
    const values = this.choiceValues()
    if (values.length > 0) {
      const next = start ? 0 : values.length - 1
      if (next === this.choiceIndex) return
      this.commitPresentation(() => {
        this.choiceIndex = next
        this.rebaseDetailForChoice(next)
      })
      return
    }
    this.commitPresentation(() => { this.detailOffset = start ? 0 : Number.MAX_SAFE_INTEGER })
  }

  private scrollDetail(delta: number): void {
    const width = this.liveWidth()
    const viewport = this.detailViewport(width, this.liveBodyRows())
    const projection = this.detailProjection(this.detailWidth(width, this.liveBodyRows()), viewport)
    const next = Math.min(Math.max(0, this.detailOffset + delta), projection.maxOffset)
    if (next === this.detailOffset) return
    this.commitPresentation(() => { this.detailOffset = next })
  }

  /** Enter at the list: show the selected row's Detail (its facts/candidates
   *  stay read-only until an explicit Enter). */
  private openSelectedRow(): void {
    const rowId = this.selectedRowId()
    if (rowId === undefined) return
    const facts = this.intents.readFacts()
    this.commitPresentation(() => {
      this.region = 'detail'
      this.detailOffset = 0
      this.choiceIndex = this.currentChoiceIndex(facts)
      this.actionIndex = 0
      this.rebaseDetailForChoice(this.choiceIndex)
      this.rebaseDetailForAction(0)
    })
  }

  /** Return the Detail-local draft to the authoritative observation after an
   *  explicit Back. Tab deliberately does NOT call this: it preserves the
   *  intended same-row local selection. */
  private abandonDetailDraft(): void {
    const facts = this.intents.readFacts()
    this.choiceIndex = this.currentChoiceIndex(facts)
    this.actionIndex = 0
    this.detailOffset = 0
  }

  /** Enter in the Detail: confirm the EXACT decision the last painted frame
   *  offered (choice rows) or activate one credential deeplink. The read-only
   *  override rows offer no candidate, so their Enter only re-proves the
   *  painted frame (nothing writes). Nothing else writes. */
  private confirmSelected(admittedRevision: number): void {
    const rowId = this.selectedRowId()
    if (rowId === undefined) return
    if (rowId === 'web-credential') {
      this.activateCredentialAction(undefined, admittedRevision)
      return
    }
    const painted = this.paintedDecision
    if (painted === undefined || painted.rowId !== rowId) return
    // A region round trip, a row/candidate/viewport move or any other local
    // transition retires this decision; only a fresh paint may republish it.
    if (painted.revision !== admittedRevision) return
    if (painted.choiceIndex !== this.choiceIndex) return
    const facts = this.intents.readFacts()
    if (facts.kind !== 'ready') return
    if (!sameWebAuthority(facts.settings.authority, painted.request.capture.authority, this.authorityTarget(painted.request.kind))) return
    if (this.intents.writableRefusal(this.selectedSettingId()) !== undefined) return
    if (this.phases.get(rowId)?.kind === 'saving') return
    // The candidate must be VISIBLE in this frame: an off-screen highlight is
    // never confirmed (the same rule the workspace's choice projection keeps).
    if (!this.paintedChoiceVisible(painted.candidateKey)) return
    this.confirmChoice(painted.request)
  }

  /** The TYPED decision a candidate really means, built ONLY from the LAST
   *  painted frame's capture. A candidate equal to the deployment default is
   *  the official reset, every other candidate is an explicit set, and the
   *  restore rows are never a provider id. A read that settles afterwards can
   *  only make the queue refuse; it never re-interprets the same key. */
  private commitRequestFor(rowId: WebSettingRowId, requested: string): WebSettingsDecision | undefined {
    const facts = this.paintedFacts
    if (facts?.kind !== 'ready') return undefined
    const capture = facts.settings
    switch (rowId) {
      case 'web-search-provider':
      case 'web-fetch-provider': {
        const choice = this.providerChoices(rowId, capture).find(entry => entry.key === requested)
        if (choice === undefined) return undefined
        if (choice.action === 'restore') return { rowId, kind: 'provider-restore', capture }
        if (choice.id === undefined) return undefined
        return { rowId, kind: 'provider-select', id: choice.id, capture }
      }
      case 'web-search-count': {
        const count = Number(requested)
        return Number.isInteger(count) && count >= 1 && count <= 50
          ? { rowId, kind: 'set-count', count, capture }
          : undefined
      }
      case 'web-send-original-question':
        return requested === 'on' || requested === 'off'
          ? { rowId, kind: 'set-original-question', enabled: requested === 'on', capture }
          : undefined
      case 'web-search-billing':
        return isWebApiBilling(requested)
          ? { rowId, kind: 'set-search-billing', mode: requested, capture }
          : undefined
      case 'web-fetch-billing':
        return isWebApiBilling(requested)
          ? { rowId, kind: 'set-fetch-billing', mode: requested, capture }
          : undefined
      case 'web-search-advanced':
      case 'web-fetch-advanced':
        return undefined
    }
  }

  /** ONE explicit confirm → the command owner's FIFO → the painted verdict. The
   *  page never dispatches a second write for the same draft. */
  private confirmChoice(request: WebSettingsDecision): void {
    const rowId = request.rowId
    if (this.phases.get(rowId)?.kind === 'saving') return
    this.commitPresentation(() => {
      this.phases.set(rowId, { kind: 'saving' })
    })
    this.intents.run(`web settings ${rowId} write`, async () => {
      const result = await this.intents.commit(request)
      if (this.disposed) return
      this.commitPresentation(() => {
        switch (result.kind) {
          case 'verified':
            this.phases.set(rowId, { kind: 'verified', authority: result.authority })
            break
          case 'no-changes':
            this.phases.set(rowId, { kind: 'no-changes', authority: result.authority })
            break
          case 'not-saved':
            this.phases.set(rowId, {
              kind: 'not-saved',
              ...result.reason === '' ? {} : { reason: result.reason },
              ...result.authority === undefined ? {} : { authority: result.authority },
            })
            break
          case 'unverified':
            this.phases.set(rowId, {
              kind: 'unverified',
              reason: result.reason,
              ...result.authority === undefined ? {} : { authority: result.authority },
            })
            break
          case 'outcome-unconfirmed':
            this.phases.set(rowId, {
              kind: 'outcome-unconfirmed',
              reason: result.reason,
              ...result.authority === undefined ? {} : { authority: result.authority },
            })
            break
        }
      })
    })
  }

  // ── the nine rows and their candidates ────────────────────────────────────

  private selectedRowId(): WebSettingsRowId | undefined {
    return WEB_SETTINGS_ROW_IDS[this.cursor]
  }

  /** Which namespace revision a confirmed decision actually depends on. */
  private authorityTarget(kind: WebSettingsDecision['kind']): 'both' | 'web' | 'api' {
    if (kind === 'provider-select' || kind === 'provider-restore') return 'web'
    if (kind === 'set-search-billing' || kind === 'set-fetch-billing') return 'both'
    return 'api'
  }

  /** The CONFIGURED row behind the cursor (`undefined` for the credential row). */
  private selectedSettingId(): WebSettingRowId | undefined {
    const rowId = this.selectedRowId()
    return rowId === undefined || rowId === 'web-credential' ? undefined : rowId
  }

  /** The candidate identities the selected row may CONFIRM right now. A
   *  pending/unavailable authority, a custom provider route, a read-only
   *  override row and a Billing row whose capability carries a non-empty YAML
   *  override (the override owns that configuration) offer NONE. */
  private choiceValues(): readonly string[] {
    const rowId = this.selectedSettingId()
    if (rowId === undefined || rowId === 'web-search-advanced' || rowId === 'web-fetch-advanced') return []
    const facts = this.intents.readFacts()
    if (facts.kind !== 'ready') return []
    if (this.intents.writableRefusal(rowId) !== undefined) return []
    switch (rowId) {
      case 'web-search-provider':
        return this.providerChoices(rowId, facts.settings).map(choice => choice.key)
      case 'web-fetch-provider':
        return this.providerChoices(rowId, facts.settings).map(choice => choice.key)
      case 'web-search-count':
        return WEB_SEARCH_COUNT_CANDIDATES
      case 'web-send-original-question':
        return WEB_QUESTION_CANDIDATES
      case 'web-search-billing':
        return this.billingSelectable(facts.settings, 'search') ? WEB_BILLING_CANDIDATES.map(candidate => candidate.id) : []
      case 'web-fetch-billing':
        return this.billingSelectable(facts.settings, 'fetch') ? WEB_BILLING_CANDIDATES.map(candidate => candidate.id) : []
    }
  }

  /** Whether ONE capability's YAML-only override is non-empty: it then owns
   *  that capability's endpoint/credential configuration, so the Billing row
   *  must not write (the official Host behaviour the override implies). */
  private billingOverridden(settings: WebProviderSettings, capability: 'search' | 'fetch'): boolean {
    return webAdvancedOverrideFields(settings.advanced, capability).length > 0
  }

  /** Whether the capability's API provider is the selected route. Only the
   *  official Search/Fetch API consumes its billing mode; server-side Search
   *  and HTTP Fetch never do. An absent value is the Host's AUTOMATIC routing
   *  state, which may still execute the billed API for other models' requests,
   *  so it does NOT make the billing row editable here (the official Client's
   *  product policy). */
  private billingProviderSelected(settings: WebProviderSettings, capability: 'search' | 'fetch'): boolean {
    return capability === 'search'
      ? settings.searchProvider === 'deepseek-search-api'
      : settings.fetchProvider === 'deepseek-fetch-api'
  }

  /** A Billing row is writable only while its API provider is the current
   *  route AND no YAML-only override owns that capability. */
  private billingSelectable(settings: WebProviderSettings, capability: 'search' | 'fetch'): boolean {
    return this.billingProviderSelected(settings, capability) && !this.billingOverridden(settings, capability)
  }

  /**
   * The provider rows' real choices, derived from the SAME Host read's
   * `value`/`base`/`user` facts:
   *
   * - the deployment composes no provider -> an Automatic row (the official
   *   unset, never a provider id) plus the official candidates;
   * - a candidate whose id EQUALS the deployment `baseId` keeps its provider
   *   label but confirms the official reset ("deployment default");
   * - a custom effective route keeps the explicit-set protection (no official
   *   candidate is offered to replace it) while a USER override still gets the
   *   ONE restore row that maps to `unset` — never the custom id;
   * - an inherited custom route (no USER own-field) offers nothing to reset.
   */
  private providerChoices(
    rowId: 'web-search-provider' | 'web-fetch-provider',
    settings: WebProviderSettings,
  ): readonly { readonly key: string; readonly label: string; readonly note: string; readonly action: 'select' | 'restore'; readonly id?: string }[] {
    const capability = rowId === 'web-search-provider' ? 'search' : 'fetch'
    const candidates = capability === 'search' ? WEB_SEARCH_PROVIDER_CANDIDATES : WEB_FETCH_PROVIDER_CANDIDATES
    const selection = capability === 'search' ? settings.providerSelection.search : settings.providerSelection.fetch
    const effective = capability === 'search' ? settings.searchProvider : settings.fetchProvider
    const choices: { key: string; label: string; note: string; action: 'select' | 'restore'; id?: string }[] = []
    if (selection.baseId === undefined) {
      choices.push({
        key: WEB_PROVIDER_AUTOMATIC_KEY,
        label: 'Automatic',
        note: 'the Host selects per request',
        action: 'restore',
      })
    }
    const baseCandidate = candidates.find(candidate => candidate.id === selection.baseId)
    const explicitSetsAllowed = effective === undefined || candidates.some(candidate => candidate.id === effective)
    if (explicitSetsAllowed) {
      for (const candidate of candidates) {
        const restoresBase = candidate.id === selection.baseId
        choices.push({
          key: candidate.id,
          label: candidate.label,
          note: restoresBase ? 'deployment default' : this.providerCandidateNote(capability, candidate.id),
          action: restoresBase ? 'restore' : 'select',
          ...restoresBase ? {} : { id: candidate.id },
        })
      }
    } else if (baseCandidate !== undefined && selection.userSet) {
      // A custom effective route blocks explicit official sets, but the
      // deployment's own provider is still reachable through the official
      // reset: offer ONLY that restore row (the custom route is never written).
      choices.push({ key: baseCandidate.id, label: baseCandidate.label, note: 'deployment default', action: 'restore' })
    }
    if (baseCandidate === undefined && selection.baseId !== undefined && selection.userSet) {
      choices.push({
        key: WEB_PROVIDER_RESTORE_KEY,
        label: 'Use deployment default',
        note: `deployment default: ${sanitizedPhysicalLine(selection.baseId)}`,
        action: 'restore',
      })
    }
    return choices
  }

  /** The billing/product note one explicit official candidate paints (a
   *  deployment-default row carries its own note instead). */
  private providerCandidateNote(capability: 'search' | 'fetch', id: string): string {
    return capability === 'search'
      ? id === 'deepseek-search-api' ? 'explicit · billed per Search API call' : 'server-side · model-token billed'
      : id === 'http' ? 'anonymous · no billed API' : 'separately billed'
  }

  /** The highlighted candidate of the selected row, positioned on the value the
   *  authority already holds. */
  private currentChoiceIndex(facts: WebSettingsFacts): number {
    if (facts.kind !== 'ready') return 0
    const rowId = this.selectedSettingId()
    if (rowId === undefined) return 0
    const committed = this.currentChoiceValue(facts.settings, rowId)
    const index = this.choiceValues().findIndex(value => value === committed)
    return index < 0 ? 0 : index
  }

  /** The option whose `[current]` chip the LATEST read earns. Provider rows
   *  report the option that really owns the effective value: the Automatic row
   *  while no deployment/effective selection exists, or the official candidate
   *  whose id is the effective one. A custom effective route owns NO option chip
   *  (the restore row is an action, not the current value). */
  private currentChoiceValue(settings: WebProviderSettings, rowId: WebSettingRowId): string | undefined {
    switch (rowId) {
      case 'web-search-provider':
        return this.providerCurrentKey(settings, 'search')
      case 'web-fetch-provider':
        return this.providerCurrentKey(settings, 'fetch')
      default:
        return this.committedIdentity(settings, rowId)
    }
  }

  private providerCurrentKey(settings: WebProviderSettings, capability: 'search' | 'fetch'): string | undefined {
    const effective = capability === 'search' ? settings.searchProvider : settings.fetchProvider
    const candidates = capability === 'search' ? WEB_SEARCH_PROVIDER_CANDIDATES : WEB_FETCH_PROVIDER_CANDIDATES
    const key = effective === undefined
      ? WEB_PROVIDER_AUTOMATIC_KEY
      : candidates.some(candidate => candidate.id === effective) ? effective : undefined
    if (key === undefined) return undefined
    return this.choiceValues().includes(key) ? key : undefined
  }

  /** The authority's RAW identity of one field (never a display label). The
   *  billing rows report the raw official mode; the read-only override rows
   *  report the same facts string the row paints (they are never written, so
   *  this identity is display-only). */
  private committedIdentity(settings: WebProviderSettings, rowId: WebSettingRowId): string | undefined {
    switch (rowId) {
      case 'web-search-count': return String(settings.api.count)
      case 'web-send-original-question': return settings.api.sendOriginalQuestion ? 'on' : 'off'
      case 'web-search-billing': return settings.api.searchBilling
      case 'web-fetch-billing': return settings.api.fetchBilling
      case 'web-search-advanced': return webAdvancedFactsText(settings.advanced, 'search')
      case 'web-fetch-advanced': return webAdvancedFactsText(settings.advanced, 'fetch')
    }
  }

  private providerLabel(
    candidates: readonly { readonly id: string; readonly label: string }[],
    id: string | undefined,
  ): string | undefined {
    return id === undefined ? undefined : (candidates.find(candidate => candidate.id === id)?.label ?? id)
  }

  /** The LATEST real Host fact of one row (§1.4) — NEVER a transient verdict:
   *  the Detail's `Current:` line and the row's `[current]` decision read this. */
  private authorityValue(rowId: WebSettingsRowId, facts: WebSettingsFacts): string {
    if (facts.kind === 'pending') return 'Loading…'
    if (facts.kind === 'unavailable') return 'Unavailable'
    const settings = facts.settings
    switch (rowId) {
      case 'web-search-provider': {
        if (settings.searchProvider === undefined) return 'Automatic'
        return sanitizedPhysicalLine(this.providerLabel(WEB_SEARCH_PROVIDER_CANDIDATES, settings.searchProvider) ?? settings.searchProvider)
      }
      case 'web-fetch-provider': {
        if (settings.fetchProvider === undefined) return 'Automatic'
        return sanitizedPhysicalLine(this.providerLabel(WEB_FETCH_PROVIDER_CANDIDATES, settings.fetchProvider) ?? settings.fetchProvider)
      }
      case 'web-search-count': return String(settings.api.count)
      case 'web-send-original-question': return settings.api.sendOriginalQuestion ? 'on' : 'off'
      case 'web-search-billing':
        if (!this.billingProviderSelected(settings, 'search')) return 'Not selected'
        return this.billingOverridden(settings, 'search')
          ? `Overridden by Host YAML (stored: ${webBillingLabel(settings.api.searchBilling)})`
          : webBillingLabel(settings.api.searchBilling)
      case 'web-fetch-billing':
        if (!this.billingProviderSelected(settings, 'fetch')) return 'Not selected'
        return this.billingOverridden(settings, 'fetch')
          ? `Overridden by Host YAML (stored: ${webBillingLabel(settings.api.fetchBilling)})`
          : webBillingLabel(settings.api.fetchBilling)
      case 'web-search-advanced': return sanitizedPhysicalLine(webAdvancedFactsText(settings.advanced, 'search'))
      case 'web-fetch-advanced': return sanitizedPhysicalLine(webAdvancedFactsText(settings.advanced, 'fetch'))
      case 'web-credential': return this.credentialState(facts).value
    }
  }

  /** The credential row's presence/source fact (never the value). */
  private credentialState(facts: WebSettingsFacts): { readonly value: string; readonly configured: boolean; readonly available: boolean } {
    if (facts.kind === 'pending') return { value: 'Loading…', configured: false, available: false }
    if (facts.kind === 'unavailable') return { value: 'Unavailable', configured: false, available: false }
    if (!this.intents.credentialAvailable()) {
      return { value: 'Unavailable', configured: false, available: false }
    }
    const credential = facts.settings.credential
    if (!credential.configured) return { value: 'Not configured', configured: false, available: true }
    return {
      value: credential.source === undefined
        ? 'Configured'
        : `Configured · source: ${sanitizedPhysicalLine(credential.source)}`,
      configured: true,
      available: true,
    }
  }

  /** The credential actions the CURRENT facts may offer. Clear requires a fresh
   *  official `configured: true`; both require a readable authority and a
   *  mounted credential store. */
  private credentialActions(): readonly { readonly action: 'configure' | 'clear'; readonly label: string; readonly enabled: boolean }[] {
    const facts = this.intents.readFacts()
    if (facts.kind !== 'ready') return []
    if (this.intents.writableRefusal(this.selectedSettingId()) !== undefined) return []
    const state = this.credentialState(facts)
    if (!state.available) return []
    return [
      { action: 'configure', label: 'Configure in Models…', enabled: true },
      { action: 'clear', label: 'Clear in Models…', enabled: state.configured },
    ]
  }

  /** The actions the cursor may really activate right now. A DISABLED action
   *  is painted as a fact (with its reason) but is never focusable: the bar can
   *  therefore never advertise an Enter that would silently do nothing. */
  private selectableCredentialActions(): readonly { readonly action: 'configure' | 'clear'; readonly label: string; readonly enabled: boolean }[] {
    return this.credentialActions().filter(action => action.enabled)
  }

  /**
   * Reconcile the credential cursor with the CURRENT selectable set. A fresh
   * read can shrink it under the user (an external clear removes Clear while
   * the cursor sits on it): the cursor is clamped onto a still-selectable
   * action and the Detail is re-revealed, so the painted cursor, the Action Bar
   * and the Enter target can never disagree. Called from render and from every
   * cursor/activation path.
   */
  private reconcileCredentialCursor(): number {
    const count = this.selectableCredentialActions().length
    if (count === 0) return 0
    const clamped = Math.min(Math.max(0, this.actionIndex), count - 1)
    if (clamped !== this.actionIndex) {
      this.actionIndex = clamped
      this.detailOffset = 0
    }
    return clamped
  }

  /** Hand the typed page-switch intent to the ROOT: Models (never `/login`
   *  text) owns the actual credential mutation.
   *
   *  The gesture must target the action the user really SAW. Enter uses the
   *  action the LAST frame painted as the active cursor; a mouse click passes
   *  the painted hit target's identity. A fresh read that invalidated that
   *  action (an external clear while the cursor sat on Clear) REFUSES this
   *  gesture and repaints first — the reconciled Configure is selected for the
   *  NEXT gesture, never activated by the stale one. */
  private activateCredentialAction(clicked?: 'configure' | 'clear', admittedRevision?: number): void {
    // Keyboard Enter may only run the action the frame it was admitted against
    // painted. The bar path already proves its own frame revision before this.
    if (clicked === undefined && admittedRevision !== undefined
      && this.paintedCredentialRevision !== admittedRevision) {
      this.commitPresentation(() => {})
      return
    }
    const selectable = this.selectableCredentialActions()
    const index = clicked === undefined
      ? this.reconcileCredentialCursor()
      : selectable.findIndex(action => action.action === clicked)
    const action = selectable[index]
    if (action === undefined) {
      // The gesture's target no longer exists: only a repaint (never a
      // different action) may answer it.
      this.commitPresentation(() => {})
      return
    }
    const seen = clicked ?? this.paintedCredentialAction
    if (seen === undefined || seen !== action.action) {
      this.commitPresentation(() => {})
      return
    }
    if (!this.paintedActionVisible(action.action)) return
    const initial: ModelsInitialView = action.action === 'configure'
      ? { view: 'reference', ref: WEB_CREDENTIAL_REF, label: 'DeepSeek API Key' }
      : { view: 'logout', target: { kind: 'reference', ref: WEB_CREDENTIAL_REF, label: 'DeepSeek API Key' } }
    this.intents.navigateToModels(initial)
  }

  // ── layout ────────────────────────────────────────────────────────────────

  private listViewport(_width: number, bodyRows: number): number {
    return bodyRows
  }

  private detailViewport(_width: number, bodyRows: number): number {
    return bodyRows
  }

  private listColumnWidth(width: number): number {
    return elasticDualListWidth(width, {
      minListWidth: 34,
      maxListWidth: 68,
      minDetailWidth: 36,
      ratio: 0.42,
      gutter: 2,
    })
  }

  /** The REAL Detail content width for the granted local projection. A dual
   *  grant paints `List(elastic) | 2 | Details(rest)`; a single-region grant paints
   *  its one region across the whole child body width. */
  private detailWidth(width: number, _bodyRows: number): number {
    if (!this.paintsBothRegions()) return width
    return Math.max(1, width - this.listColumnWidth(width) - 2)
  }

  /** Keep the cursor inside the list viewport with the smallest rebase. */
  private rebaseList(viewport: number): number {
    const max = Math.max(0, WEB_SETTINGS_ROW_IDS.length - viewport)
    let next = this.listOffset
    if (this.cursor < next) next = this.cursor
    if (this.cursor >= next + viewport) next = this.cursor - viewport + 1
    return Math.min(Math.max(0, next), max)
  }

  /** Keep the Detail scroll on the highlighted candidate (smallest rebase). */
  private rebaseDetailForChoice(choiceIndex: number): void {
    const width = this.liveWidth()
    const viewport = this.detailViewport(width, this.liveBodyRows())
    const projection = this.detailProjection(this.detailWidth(width, this.liveBodyRows()), viewport)
    const requested = this.choiceValues()[choiceIndex]
    if (requested === undefined) return
    const entry = projection.optionLines.find(line => line.value === requested)
    if (entry === undefined) return
    const max = projection.maxOffset
    let next = this.detailOffset
    if (entry.line < next) next = entry.line
    if (entry.line >= next + viewport) next = entry.line - viewport + 1
    this.detailOffset = Math.min(Math.max(0, next), max)
  }

  /** Keep the Detail scroll on the highlighted credential action. */
  private rebaseDetailForAction(actionIndex: number): void {
    const width = this.liveWidth()
    const viewport = this.detailViewport(width, this.liveBodyRows())
    const projection = this.detailProjection(this.detailWidth(width, this.liveBodyRows()), viewport)
    const action = this.selectableCredentialActions()[actionIndex]?.action
    if (action === undefined) return
    const entry = projection.actionLines.find(line => line.value === action)
    if (entry === undefined) return
    let next = this.detailOffset
    if (entry.line < next) next = entry.line
    if (entry.line >= next + viewport) next = entry.line - viewport + 1
    this.detailOffset = Math.min(Math.max(0, next), projection.maxOffset)
  }

  /** Whether the highlighted credential action is really on the LAST PAINTED
   *  frame: it must own a painted hit target AND be inside the painted
   *  viewport. A current-facts projection alone is not enough (a list frame
   *  paints no action at all). */
  private paintedActionVisible(action: string): boolean {
    const paintedTarget = this.paint?.targetRows.some(target => target.kind === 'action' && target.id === action)
    if (paintedTarget !== true) return false
    const width = this.liveWidth()
    const viewport = this.detailViewport(width, this.liveBodyRows())
    const projection = this.detailProjection(this.detailWidth(width, this.liveBodyRows()), viewport)
    const entry = projection.actionLines.find(line => line.value === action)
    if (entry === undefined) return false
    const offset = Math.min(Math.max(0, this.detailOffset), projection.maxOffset)
    return entry.line >= offset && entry.line < offset + viewport
  }

  /** Whether the highlighted candidate line is INSIDE the painted Detail
   *  viewport: an off-screen highlight may never be confirmed by Enter. */
  private paintedChoiceVisible(value: string): boolean {
    // Same painted-frame proof as the credential action: the option must own a
    // painted hit target (a list frame paints none) and be inside the painted
    // viewport of the current facts projection.
    const paintedTarget = this.paint?.targetRows.some(target => target.kind === 'option' && target.id === value)
    if (paintedTarget !== true) return false
    const width = this.liveWidth()
    const viewport = this.detailViewport(width, this.liveBodyRows())
    const projection = this.detailProjection(this.detailWidth(width, this.liveBodyRows()), viewport)
    const entry = projection.optionLines.find(line => line.value === value)
    if (entry === undefined) return false
    const offset = Math.min(Math.max(0, this.detailOffset), projection.maxOffset)
    return entry.line >= offset && entry.line < offset + viewport
  }

  // ── rendering ─────────────────────────────────────────────────────────────

  render(width: number): string[] {
    if (this.disposed) return [fit('', width)]
    this.painting = true
    try {
      return this.renderFrame(width)
    } finally {
      this.painting = false
    }
  }

  private renderFrame(width: number): string[] {
    // The marker belongs to THIS frame only: a list/non-credential frame must
    // never retain the credential action an earlier Detail painted.
    // Same rule for the bar's clickable geometry: a frame that paints no
    // complete Esc affordance or Confirm target (a dropped wording, a
    // saving/loading fact) must not leave the previous frame's spans alive.
    this.paintedEscapeSpanValue = undefined
    this.paintedConfirmTarget = undefined
    this.paintedDecision = undefined
    this.paintedCredentialAction = undefined
    this.paintedCredentialRevision = undefined
    this.paintedBarSpansValue = []
    this.paintedBarRevision = -1
    // A fresh read can invalidate the credential cursor before this frame: clamp
    // it FIRST so the painted cursor, the bar and the Enter target agree.
    if (this.selectedRowId() === 'web-credential') {
      this.reconcileCredentialCursor()
    }
    const bodyWidth = this.bodyWidth(width)
    const barWidth = this.barWidth(width)
    const bodyRows = this.bodyRows()
    const facts = this.intents.readFacts()
    // A changed authority observation invalidates the previous gesture and
    // retires settled receipts that no longer belong to the visible facts.
    this.noteAuthority(facts)
    this.retireStalePhases(facts)
    // Anchor the placeholder highlight on the FIRST readable authority so the
    // Automatic / deployment-default row is never painted as selected while a
    // different option carries `[current]`. A later read keeps the user's draft.
    this.anchorAuthorityChoice(facts, bodyWidth, bodyRows)
    this.paintedFacts = facts
    const targets: PageTarget[] = []
    const lines: string[] = []
    const dual = this.paintsBothRegions()
    // A passive single-region grant is the rail's own `Categories │ Web List`
    // preview: it always paints the list, never a Detail the pair does not show.
    const passiveSingle = !this.focused && !dual
    // Only the ACTIVE Detail publishes option/credential targets; the preview
    // beside an active List is readable content without a write target.
    const detailActive = this.focused && this.region === 'detail'
    if (dual) {
      const listWidth = this.listColumnWidth(bodyWidth)
      const detailWidth = this.detailWidth(bodyWidth, bodyRows)
      const list = this.renderList(facts, listWidth, bodyRows)
      const detail = this.renderDetail(facts, detailWidth, bodyRows)
      for (let index = 0; index < bodyRows; index += 1) {
        lines.push(composeRow(list.lines[index] ?? '', detail.lines[index] ?? '', bodyWidth))
      }
      targets.push(...list.targets)
      if (detailActive) {
        for (const target of detail.targets) {
          targets.push({
            ...target,
            startCol: target.startCol + listWidth + 2,
            endCol: target.endCol + listWidth + 2,
          })
        }
      }
    } else if (this.region === 'list' || passiveSingle) {
      const list = this.renderList(facts, bodyWidth, bodyRows)
      lines.push(...list.lines.map(line => fit(line, bodyWidth)))
      targets.push(...list.targets)
    } else {
      const detail = this.renderDetail(facts, bodyWidth, bodyRows)
      lines.push(...detail.lines.map(line => fit(line, bodyWidth)))
      if (detailActive) targets.push(...detail.targets)
    }
    while (lines.length < bodyRows) lines.push(fit('', bodyWidth))
    const bar = this.actionBar(bodyWidth, bodyRows, barWidth)
    // `fit` below only pads (the chosen wording is already whole and in budget),
    // so the recorded spans are exactly the painted bar's geometry.
    this.paintedBarSpansValue = bar.segments.flatMap(segment => segment.id === undefined
      ? []
      : [{ id: segment.id, startCol: segment.startCol, endCol: segment.endCol }])
    this.paintedBarRevision = this.revision
    const escapeSegment = bar.segments.find(segment => segment.ink === 'escape')
    this.paintedEscapeSpanValue = escapeSegment === undefined
      ? undefined
      : { startCol: escapeSegment.startCol, endCol: escapeSegment.endCol }
    const rowId = this.selectedSettingId()
    const candidate = rowId === undefined ? undefined : this.choiceValues()[this.choiceIndex]
    // The decision may only describe a candidate this frame REALLY painted:
    // the option must own a painted hit target (a cropped candidate has none),
    // so neither Enter nor the bar can act on an unexecutable candidate.
    const paintedOption = candidate !== undefined
      && targets.some(target => target.kind === 'option' && target.id === candidate)
    if (detailActive && rowId !== undefined && candidate !== undefined && paintedOption) {
      const request = this.commitRequestFor(rowId, candidate)
      if (request !== undefined) {
        this.paintedDecision = {
          request,
          rowId,
          candidateKey: candidate,
          choiceIndex: this.choiceIndex,
          revision: this.revision,
        }
      }
    }
    const confirmSegment = bar.segments.find(segment => segment.ink === 'confirm')
    if (detailActive && confirmSegment !== undefined && this.paintedDecision !== undefined
      && rowId !== undefined && candidate !== undefined) {
      this.paintedConfirmTarget = {
        revision: this.revision,
        rowId,
        candidate,
        startCol: confirmSegment.startCol,
        endCol: confirmSegment.endCol,
      }
    }
    lines.push(fit(this.paintBarWording(bar), barWidth))
    this.paint = { width: bodyWidth, rows: bodyRows + 1, bodyRows, targetRows: targets }
    this.paintedGrant = this.grant === undefined ? undefined : { ...this.grant }
    return lines.slice(0, bodyRows + 1)
  }

  /** A changed authority observation is a new semantic frame: bump the
   *  monotonic gesture revision and drop the previous frame's decision/target.
   *  An A→B→A round trip therefore cannot revive an earlier press. */
  private noteAuthority(facts: WebSettingsFacts): void {
    const authority = facts.kind === 'ready' ? facts.settings.authority : undefined
    const changed = !sameWebAuthority(authority, this.lastAuthority)
    this.lastAuthority = authority
    if (!changed) return
    this.revision += 1
    this.paintedConfirmTarget = undefined
    this.paintedDecision = undefined
  }

  /** Retire a settled receipt when the visible observation no longer proves
   *  it. A success never survives a newer/unreadable observation; a problem
   *  receipt survives while no newer readable authority replaced it. */
  private retireStalePhases(facts: WebSettingsFacts): void {
    for (const [rowId, phase] of this.phases) {
      if (phase.kind === 'saving') continue
      if (facts.kind !== 'ready') {
        if (phase.kind === 'verified' || phase.kind === 'no-changes') this.phases.delete(rowId)
        continue
      }
      if ((phase.kind === 'verified' || phase.kind === 'no-changes') && phase.authority === undefined) {
        this.phases.delete(rowId)
        continue
      }
      if (phase.authority !== undefined && !sameWebAuthority(facts.settings.authority, phase.authority)) {
        this.phases.delete(rowId)
      }
    }
  }

  /** Point the page's placeholder highlight at the FIRST readable authority.
   *  The page is constructed while its read is pending, so the initial index 0
   *  is not a user draft: without this anchor an Automatic / deployment-default
   *  row could be painted as selected while a different option carries
   *  `[current]`. The projection uses THIS frame's real width/rows (the paint of
   *  the previous frame — possibly none — is not a layout authority). A later
   *  read never re-anchors, so a draft the user moved stays put. */
  private anchorAuthorityChoice(facts: WebSettingsFacts, width: number, bodyRows: number): void {
    if (facts.kind !== 'ready' || this.authorityAnchored) return
    this.authorityAnchored = true
    const viewport = this.detailViewport(width, bodyRows)
    const projection = this.detailProjection(this.detailWidth(width, bodyRows), viewport)
    this.detailOffset = 0
    this.choiceIndex = this.currentChoiceIndex(facts)
    const requested = this.choiceValues()[this.choiceIndex]
    const entry = requested === undefined ? undefined : projection.optionLines.find(line => line.value === requested)
    if (entry !== undefined && entry.line >= viewport) {
      this.detailOffset = Math.min(entry.line - viewport + 1, projection.maxOffset)
    }
  }

  /** The pane-header line the root paints inside the shared child grant. A dual
   *  projection names BOTH columns and exactly one is the `[Label]` active
   *  device (§4.5) — the focused region's. A passive preview names neither. */
  paneHeader(width: number): string {
    if (!this.paintsBothRegions()) {
      return this.focused
        ? color.textStrong(`[${WEB_SETTINGS_PAGE_TITLE}]`, 'primary')
        : color.textDim(WEB_SETTINGS_PAGE_TITLE)
    }
    const listActive = this.focused && this.region === 'list'
    const detailActive = this.focused && this.region === 'detail'
    const listWidth = this.listColumnWidth(width)
    const detailWidth = this.detailWidth(width, this.bodyRows())
    const left = listActive ? color.textStrong(`[${WEB_SETTINGS_PAGE_TITLE}]`, 'primary') : color.textDim(WEB_SETTINGS_PAGE_TITLE)
    const right = detailActive ? color.textStrong('[Current / Detail]', 'primary') : color.textDim('Current / Detail')
    // The titles are the REAL pane headers: each starts at its own column and
    // is fitted inside it (never right-aligned against a different pane).
    return `${fit(left, listWidth)}${' '.repeat(2)}${fit(right, detailWidth)}`
  }

  /** The truthful read-only/loading bar: the real Refresh delegate plus the
   *  root's Back. No confirm affordance exists without a writable candidate. */
  private readOnlyActionBar(barWidth: number): BarWording {
    return wholeWording(
      barWording([
        { text: 'Refresh [R]', ink: 'action', id: 'web:refresh' },
        { text: 'Back [Esc]', ink: 'escape' },
      ]),
      barWidth,
      [barWording([{ text: 'Back [Esc]', ink: 'escape' }])],
    )
  }

  /** The saving bar: the dispatched write owns the row; Back only hides it and
   *  is never described as a cancel. */
  private savingActionBar(barWidth: number): BarWording {
    return wholeWording(
      barWording([
        { text: 'Saving…', ink: 'hint' },
        { text: 'Back [Esc]', ink: 'escape' },
      ]),
      barWidth,
      [barWording([{ text: 'Back [Esc]', ink: 'escape' }])],
    )
  }

  /** A choice row's Action Bar: `Confirm [Enter]` only while the highlighted
   *  candidate is inside THIS render's Detail viewport (the same gate the
   *  dispatch uses); the real Refresh delegate and the root's Back are always
   *  offered. The commit verb is the page's delegated last-row span. */
  private choiceActionBar(width: number, bodyRows: number, barWidth: number): BarWording {
    // A dispatched write owns the row: the bar states it and never advertises a
    // Confirm that `confirmChoice()` would silently drop.
    const rowId = this.selectedSettingId()
    if (rowId !== undefined && this.phases.get(rowId)?.kind === 'saving') {
      return this.savingActionBar(barWidth)
    }
    const requested = this.choiceValues()[this.choiceIndex]
    if (requested === undefined) return this.readOnlyActionBar(barWidth)
    const viewport = this.detailViewport(width, bodyRows)
    // The Detail pane really paints inside its OWN column in a dual grant: the
    // visibility proof must wrap the SAME width the actual render used, or a
    // long fact/verdict can crop the highlighted candidate under the bar's
    // projection while the real frame no longer paints it.
    const projection = this.detailProjection(this.detailWidth(width, bodyRows), viewport)
    const entry = projection.optionLines.find(line => line.value === requested)
    const offset = Math.min(Math.max(0, this.detailOffset), projection.maxOffset)
    const visible = entry !== undefined && entry.line >= offset && entry.line < offset + viewport
    if (!visible) return this.readOnlyActionBar(barWidth)
    const confirm = { text: 'Confirm [Enter]', ink: 'confirm' as const, id: 'web:confirm' }
    const refresh = { text: 'Refresh [R]', ink: 'action' as const, id: 'web:refresh' }
    const back = { text: 'Back [Esc]', ink: 'escape' as const }
    return wholeWording(
      barWording([{ text: '↑/↓ choose', ink: 'hint' }, confirm, refresh, back]),
      barWidth,
      [
        barWording([confirm, refresh, back]),
        barWording([confirm, back]),
        barWording([refresh, back]),
        barWording([back]),
      ],
    )
  }

  /** The credential row's Action Bar. It advertises the Models deeplink ONLY
   *  while the reconciled cursor owns a selectable action that is really inside
   *  the CURRENT render's Detail viewport — an off-screen or disabled target is
   *  never described as available. */
  private credentialActionBar(width: number, bodyRows: number, barWidth: number): BarWording {
    const active = this.selectableCredentialActions()[this.reconcileCredentialCursor()]
    if (active === undefined) return this.readOnlyActionBar(barWidth)
    const viewport = this.detailViewport(width, bodyRows)
    const projection = this.detailProjection(this.detailWidth(width, bodyRows), viewport)
    const entry = projection.actionLines.find(line => line.value === active.action)
    const offset = Math.min(Math.max(0, this.detailOffset), projection.maxOffset)
    const visible = entry !== undefined && entry.line >= offset && entry.line < offset + viewport
    if (!visible) return this.readOnlyActionBar(barWidth)
    const open = { text: 'Open in Models… [Enter]', ink: 'action' as const, id: 'web:credential' }
    const refresh = { text: 'Refresh [R]', ink: 'action' as const, id: 'web:refresh' }
    const back = { text: 'Back [Esc]', ink: 'escape' as const }
    return wholeWording(
      barWording([{ text: '↑/↓ choose', ink: 'hint' }, open, refresh, back]),
      barWidth,
      [
        barWording([open, refresh, back]),
        barWording([open, back]),
        barWording([refresh, back]),
        barWording([back]),
      ],
    )
  }

  /** The ONE physical Action Bar line of the Web workbench. Whole segments
   *  only: a hint that does not fit is dropped, never cut into half a word.
   *  Every real action carries its page-owned intent id so the Settings Root
   *  can delegate the exact painted cells. */
  private actionBar(width: number, bodyRows: number, barWidth: number): BarWording {
    const rowId = this.selectedRowId()
    if (this.region === 'list') {
      const open = { text: 'Open [Enter]', ink: 'action' as const, id: 'web:open' }
      const refresh = { text: 'Refresh [R]', ink: 'action' as const, id: 'web:refresh' }
      const back = { text: 'Back [Esc]', ink: 'escape' as const }
      return wholeWording(
        barWording([open, refresh, back]),
        barWidth,
        [barWording([open, back]), barWording([back])],
      )
    }
    return rowId === 'web-credential'
      ? this.credentialActionBar(width, bodyRows, barWidth)
      // No confirmable candidate (a pending/unreadable authority, a custom
      // provider route, a read-only override row or a Billing row owned by a
      // YAML override) means NO Confirm affordance: the bar advertises only
      // what the frame really offers, and a candidate cropped out of THIS
      // frame's Detail viewport is not confirmable either (Enter is refused
      // by the same painted-visibility gate).
      : this.choiceActionBar(width, bodyRows, barWidth)
  }

  /** Paint one chosen Action Bar wording: pure browsing hints and separators
   *  stay muted, the page's real action/confirm verbs carry the primary action
   *  ink, and the root's Esc affordance keeps the secondary verb ink (both
   *  `[Key]` caps are muted by {@link paintActionSpan}). */
  private paintBarWording(wording: BarWording): string {
    if (wording.segments.length === 0) return color.textMuted(wording.text)
    return wording.segments.map(segment => {
      switch (segment.ink) {
        case 'action':
        case 'confirm': return paintActionSpan(segment.text, 'primary')
        case 'escape': return paintActionSpan(segment.text, 'secondary')
        case 'hint': return color.textMuted(segment.text)
      }
    }).join(color.textMuted(ACTION_BAR_SEPARATOR))
  }

  private renderList(
    facts: WebSettingsFacts,
    width: number,
    viewport: number,
  ): { readonly lines: string[]; readonly targets: PageTarget[] } {
    if (viewport <= 0) return { lines: [], targets: [] }
    const offset = this.rebaseList(viewport)
    this.listOffset = offset
    const lines: string[] = []
    const targets: PageTarget[] = []
    for (let index = 0; index < viewport; index += 1) {
      const rowId = WEB_SETTINGS_ROW_IDS[offset + index]
      if (rowId === undefined) {
        lines.push(fit('', width))
        continue
      }
      lines.push(this.listRow(rowId, facts, width))
      targets.push({ kind: 'row', id: rowId, row: index, startCol: 0, endCol: width })
    }
    return { lines, targets }
  }

  /** ONE list row: the cursor, the frozen label and the CURRENT value. The
   *  label keeps its head cells (truncated with `…`), the value takes what is
   *  left. A transient STATE word replaces the value while the row is writing
   *  and is NEVER truncated: the label yields instead (design language §4.5),
   *  because a cut state word is a different claim. */
  private listRow(rowId: WebSettingsRowId, facts: WebSettingsFacts, width: number): string {
    const selected = rowId === this.selectedRowId()
    const cursor = selected ? (this.focused && this.region === 'list' ? color.primary('> ') : color.textMuted('> ')) : '  '
    const phase = rowId === 'web-credential' ? undefined : this.phases.get(rowId)
    const phaseWordText = phase === undefined || phase.kind === 'verified' || phase.kind === 'no-changes'
      ? undefined
      : phase.kind === 'saving' ? 'Saving…' : phase.kind === 'not-saved' ? 'Could not save' : 'Could not confirm save'
    const labelOf = (room: number): string => {
      const label = truncateToWidth(this.rowLabel(rowId), Math.max(1, room), '…', false)
      return selected ? color.textStrong(label) : color.text(label)
    }
    if (phaseWordText !== undefined) {
      const wordCells = visibleWidth(phaseWordText)
      const label = labelOf(width - 2 - wordCells - 1)
      const lead = `${cursor}${label}`
      const gap = Math.max(1, width - visibleWidth(lead) - wordCells)
      const ink = phase?.kind === 'not-saved' ? color.error(phaseWordText)
        : phase?.kind === 'unverified' || phase?.kind === 'outcome-unconfirmed'
          ? color.warning(phaseWordText) : color.textDim(phaseWordText)
      return fit(`${lead}${' '.repeat(gap)}${ink}`, width)
    }
    const label = this.rowLabel(rowId)
    const lead = truncateToWidth(`${cursor}${selected ? color.textStrong(label) : color.text(label)}`, width, '…', false)
    const leadWidth = visibleWidth(lead)
    const valueRoom = Math.max(0, width - leadWidth - 1)
    if (valueRoom < 1) return fit(lead, width)
    const paintedValue = truncateToWidth(sanitizedPhysicalLine(this.authorityValue(rowId, facts)), valueRoom, '…', false)
    const gap = Math.max(1, width - leadWidth - visibleWidth(paintedValue))
    return fit(`${lead}${' '.repeat(gap)}${color.textMuted(paintedValue)}`, width)
  }

  private rowLabel(rowId: WebSettingsRowId): string {
    switch (rowId) {
      case 'web-search-provider': return 'Web Search Provider'
      case 'web-fetch-provider': return 'Web Fetch Provider'
      case 'web-search-count': return 'Search API Result Count'
      case 'web-send-original-question': return 'Share Original Question'
      case 'web-search-billing': return 'Search Billing'
      case 'web-fetch-billing': return 'Fetch Billing'
      case 'web-search-advanced': return 'Search API Override'
      case 'web-fetch-advanced': return 'Fetch API Override'
      case 'web-credential': return 'DeepSeek API Key'
    }
  }

  // ── the Detail projection ─────────────────────────────────────────────────

  /** The full Detail pane of the selected row, as scrollable lines plus the
   *  candidates they carry. The caller paints a viewport of it. */
  private detailProjection(width: number, viewport: number): {
    readonly lines: readonly DetailLine[]
    readonly optionLines: readonly { readonly value: string; readonly line: number }[]
    readonly actionLines: readonly { readonly value: string; readonly line: number }[]
    readonly maxOffset: number
  } {
    const lines = this.detailLines(width, this.intents.readFacts())
    const optionLines = lines.flatMap((line, index) =>
      line.option === undefined ? [] : [{ value: line.option, line: index }])
    const actionLines = lines.flatMap((line, index) =>
      line.action === undefined || line.enabled !== true ? [] : [{ value: line.action, line: index }])
    return { lines, optionLines, actionLines, maxOffset: Math.max(0, lines.length - viewport) }
  }

  private detailLines(width: number, facts: WebSettingsFacts): DetailLine[] {
    const rowId = this.selectedRowId()
    if (rowId === undefined) return []
    if (rowId === 'web-credential') return this.credentialDetail(width, facts)
    const lines: DetailLine[] = this.currentFactLines(rowId, facts, width)
    const phase = this.phases.get(rowId)
    if (phase !== undefined) lines.push(...this.phaseLines(phase, width))
    const values = this.choiceValues()
    if (values.length > 0) {
      lines.push({ text: '' })
      const committed = facts.kind === 'ready' ? this.currentChoiceValue(facts.settings, rowId) : undefined
      const settings = facts.kind === 'ready' ? facts.settings : undefined
      for (const [index, value] of values.entries()) lines.push(this.optionLine(rowId, value, index, committed, width, settings))
      lines.push({ text: '' })
    }
    lines.push(...this.rowNotes(rowId, facts, width).map(text => ({ text })))
    return lines
  }

  /** The row's `Current:` fact. EVERY Host-origin value is wrapped (a long
   *  custom provider id, a long URL, a long credential source) so the Detail
   *  can scroll to the whole value instead of claiming a truncated tail is the
   *  stored fact; short values still paint exactly one line. */
  private currentFactLines(rowId: WebSettingRowId, facts: WebSettingsFacts, width: number): DetailLine[] {
    const value = this.authorityValue(rowId, facts)
    // A readable but non-current authority is a last-known fact, never a
    // current Host claim (#893 demotion).
    const readOnly = facts.kind === 'ready' && this.intents.writableRefusal(this.selectedSettingId()) !== undefined
    const head = readOnly ? 'Last-known · read-only: ' : 'Current: '
    const headWidth = visibleWidth(head)
    const valueLines = (raw: string): DetailLine[] => {
      const wrapped = wrapTextWithAnsi(sanitizedPhysicalLine(raw), Math.max(1, width - headWidth))
      if (wrapped.length === 0) return [{ text: color.textMuted(head) }]
      return wrapped.map((chunk, index) => ({
        text: index === 0
          ? `${color.textMuted(head)}${color.text(chunk)}`
          : `${' '.repeat(headWidth)}${color.text(chunk)}`,
      }))
    }
    if (facts.kind === 'unavailable') {
      return [
        ...valueLines(value),
        // `facts.reason` is HOST-origin text: sanitize at the display boundary
        // (no raw ANSI/VT/CR/LF can ever reach the terminal) before wrapping.
        ...wrapTextWithAnsi(sanitizedPhysicalLine(facts.reason), proseWidth(width)).map(text => ({ text: color.textDim(text) })),
      ]
    }
    const refusal = this.intents.writableRefusal(this.selectedSettingId())
    if (refusal !== undefined) {
      return [
        ...valueLines(value),
        ...wrapTextWithAnsi(refusal, proseWidth(width)).map(text => ({ text: color.warning(text) })),
      ]
    }
    return valueLines(value)
  }

  /** ONE candidate line. The active cursor is `primary` only while the Detail
   *  region really owns the keyboard; the `[current]` chip is painted only on a
   *  candidate that matches the LATEST authoritative read. The chip is a
   *  CURRENT-VALUE fact and outranks the optional explanation: when the row is
   *  too narrow for both, the note is dropped and the chip stays whole. */
  private optionLine(
    rowId: WebSettingRowId,
    value: string,
    index: number,
    committed: string | undefined,
    width: number,
    settings: WebProviderSettings | undefined,
  ): DetailLine {
    const selected = index === this.choiceIndex
    const marker = selected ? (this.focused && this.region === 'detail' ? color.primary('› ') : color.textDim('› ')) : '  '
    const providerChoice = settings === undefined || (rowId !== 'web-search-provider' && rowId !== 'web-fetch-provider')
      ? undefined
      : this.providerChoices(rowId, settings).find(choice => choice.key === value)
    const label = providerChoice?.label ?? this.optionLabel(rowId, value)
    const note = providerChoice?.note ?? this.optionNote(rowId, value)
    let text = `${marker}${selected ? color.textStrong(label) : color.text(label)}`
    if (committed === value && visibleWidth(`${text} [current]`) <= width) text += ` ${color.textMuted('[current]')}`
    if (note !== '' && visibleWidth(`${text} · ${note}`) <= width) text += color.textDim(` · ${note}`)
    return { text, option: value }
  }

  private optionLabel(rowId: WebSettingRowId, value: string): string {
    switch (rowId) {
      case 'web-search-provider':
      case 'web-fetch-provider':
        return value
      case 'web-search-billing':
      case 'web-fetch-billing': return webBillingLabel(value)
      default: return value
    }
  }

  private optionNote(rowId: WebSettingRowId, value: string): string {
    switch (rowId) {
      case 'web-search-provider':
      case 'web-fetch-provider':
        return ''
      case 'web-search-count':
        return value === '10' ? 'packed default' : ''
      case 'web-send-original-question':
        return value === 'on' ? 'packed default' : ''
      case 'web-search-billing':
      case 'web-fetch-billing':
        return value === 'auto'
          ? 'follows the conversation route'
          : value === 'account' ? 'signed-in account only' : 'API key credential only'
      default: return ''
    }
  }

  /** The billing explanation ONE row's Detail freezes: the three explicit modes'
   *  credential claims, the per-API billing fact, and the override precedence. */
  private static readonly BILLING_NOTE =
    'Automatic follows the credential the CURRENT conversation\'s DeepSeek route selects (the account token in a '
      + 'DeepSeek-model conversation, otherwise the API key, then the signed-in account) and never claims a key is '
      + 'configured. Account uses only the signed-in account; API key uses only the DEEPSEEK_API_KEY credential '
      + 'reference. Each choice is explicit and persistent (Automatic is NOT a reset of an override) and applies to '
      + 'the NEXT call; the Search API is billed separately per call, and a Messages plan does not guarantee coverage.'

  /** Host-origin override facts as ONE sanitized physical line. URL masking
   *  happens in the domain projection; this display boundary additionally
   *  strips ANSI/OSC and control characters before the text reaches
   *  `wrapTextWithAnsi` (which is a wrapper, not a terminal sanitizer). */
  private overrideFactsLine(overrides: readonly { readonly field: string; readonly value: string }[]): string {
    return overrides.map(entry => `${entry.field}=${sanitizedPhysicalLine(entry.value)}`).join(' · ')
  }

  /** The provider Detail's layer-aware explanation. It is DERIVED from the
   *  latest `value`/`base`/`user` facts and states only what they prove: the
   *  deployment default, whether a reset entry exists, the routing rule when
   *  the deployment composes no provider, and the ONE residual state in which
   *  the Host keeps an explicit USER value equal to the deployment default
   *  (the official reset restores the effective value; it is not a
   *  promise that the USER field is deleted while a sibling override exists). */
  private providerLayerNotes(capability: 'search' | 'fetch', settings: WebProviderSettings | undefined): string[] {
    const notes: string[] = []
    if (settings === undefined) return notes
    const selection = capability === 'search' ? settings.providerSelection.search : settings.providerSelection.fetch
    const effective = capability === 'search' ? settings.searchProvider : settings.fetchProvider
    const candidates = capability === 'search' ? WEB_SEARCH_PROVIDER_CANDIDATES : WEB_FETCH_PROVIDER_CANDIDATES
    const official = candidates.find(candidate => candidate.id === effective) !== undefined
    if (effective !== undefined && !official) {
      notes.push(capability === 'search'
        ? 'The configured search provider is a CUSTOM route: it is displayed as-is and is not selectable here. '
          + 'The official candidates are DeepSeek server-side search and DeepSeek Search API.'
        : 'The configured fetch provider is a CUSTOM route: it is displayed as-is and is not selectable here. '
          + 'The official candidates are HTTP and DeepSeek Fetch API.')
    }
    if (selection.baseId === undefined) {
      notes.push(capability === 'search'
        ? 'This deployment composes no Search provider, so Automatic is available: with no explicit USER selection '
          + 'the Host routes AUTOMATICALLY (DSH rc.5) — a request on a DeepSeek model route PREFERS DeepSeek '
          + 'server-side search (no per-search charge), while other models and requests outside a model route prefer '
          + 'the DeepSeek Search API (billed per Search API call; a Messages plan does not guarantee coverage). An '
          + 'explicit USER selection always overrides the automatic routing. When no preferred provider is usable the '
          + 'Host may pick another single usable provider or fail with an explicit error; this page states the '
          + 'configured fact, never which provider one request actually consumed. The choice applies to the NEXT '
          + 'search. No write happens without an explicit Enter.'
        : 'This deployment composes no Fetch provider, so Automatic is available: with no explicit USER selection '
          + 'the Host auto-selects exactly one usable fetch provider, otherwise the fetch fails with an explicit '
          + 'error. HTTP calls no billed API. DeepSeek Fetch API is the opt-in alternative and is separately billed: '
          + 'a Messages plan does not guarantee coverage. The choice applies to the NEXT fetch.')
    } else {
      notes.push(capability === 'search'
        ? `The deployment default Search provider is "${sanitizedPhysicalLine(selection.baseId)}". Choosing that `
          + 'candidate runs the official reset of the USER selection (never a write of the deployment id as a '
          + 'provider); the deployment selection then applies. An explicit USER selection still overrides it until '
          + 'it is reset.'
        : `The deployment default Fetch provider is "${sanitizedPhysicalLine(selection.baseId)}". Choosing that `
          + 'candidate runs the official reset of the USER selection (never a write of the deployment id as a '
          + 'provider); the deployment selection then applies. An explicit USER selection still overrides it until '
          + 'it is reset.')
    }
    if (selection.baseId !== undefined && !candidates.some(candidate => candidate.id === selection.baseId)
      && selection.userSet) {
      notes.push('The "Use deployment default" row is the official reset of this capability\'s USER selection. '
        + 'It maps to the official unset path op only: the custom deployment id is never written and the other '
        + 'Web fields are untouched.')
    }
    if (selection.userSet && selection.baseId !== undefined && selection.userId === selection.baseId) {
      notes.push('The effective value already equals the deployment default, but the USER layer still carries this '
        + 'value explicitly. Choosing the deployment-default candidate (or "Use deployment default") replaces that '
        + 'explicit value with the official reset; the effective value stays the deployment default.')
    }
    return notes
  }

  /** The row's static explanation, wrapped to the Detail column. These are the
   *  durable product facts (defaults, billing, payload boundary, override
   *  ownership) this page freezes; they are never derived from the request. */
  private rowNotes(rowId: WebSettingRowId, facts: WebSettingsFacts, width: number): string[] {
    const notes: string[] = []
    switch (rowId) {
      case 'web-search-provider':
      case 'web-fetch-provider': {
        const capability = rowId === 'web-search-provider' ? 'search' : 'fetch'
        const settings = facts.kind === 'ready' ? facts.settings : undefined
        notes.push(...this.providerLayerNotes(capability, settings))
        break
      }
      case 'web-search-count':
        notes.push('Results requested per DeepSeek Search API call. The official limit is 1 through 50; '
          + 'a stored value outside these presets stays exactly as the Host reports it, and a smaller per-request bound still wins. '
          + 'The count applies to the NEXT search.')
        break
      case 'web-send-original-question':
        notes.push('On (packed default for the DeepSeek Search API): each call also sends up to 128 characters of the '
          + 'triggering human question as ori_question — never the full history or the system prompt. Off: never sent. '
          + 'Only the DeepSeek Search API uses this field; a running operation is unchanged.')
        break
      case 'web-search-billing':
      case 'web-fetch-billing': {
        const capability = rowId === 'web-search-billing' ? 'search' : 'fetch'
        const settings = facts.kind === 'ready' ? facts.settings : undefined
        const overrides = settings === undefined ? [] : webAdvancedOverrideFields(settings.advanced, capability)
        if (settings !== undefined && !this.billingProviderSelected(settings, capability)) {
          notes.push(capability === 'search'
            ? 'Not selected: the DeepSeek Search API Billing is EDITABLE HERE only while that API is the explicitly '
              + 'selected provider. Under Automatic the Host may still execute the Search API for other models\' '
              + 'requests, and any stored Billing stays a Host setting that can apply then; this page follows the '
              + 'official Client and does not offer its Billing editor here. This row cannot write.'
            : 'Not selected: the DeepSeek Fetch API Billing is EDITABLE HERE only while that API is the explicitly '
              + 'selected provider; under Automatic the Host auto-selects one usable fetch provider, and HTTP calls '
              + 'no billed API. This row cannot write.')
          if (overrides.length > 0) {
            notes.push(`Configured override: ${this.overrideFactsLine(overrides)}`)
          }
          break
        }
        if (overrides.length > 0) {
          notes.push('Overridden by Host YAML: the advanced '
            + `${overrides.map(entry => entry.field).join(' and ')} field(s) own this capability's endpoint/credential `
            + 'configuration, so this billing choice cannot be written here. Review profile YAML to change it; '
            + 'the stored billing mode below stays the Host value and is not lost.')
          notes.push(`Configured override: ${this.overrideFactsLine(overrides)}`)
        }
        notes.push(WebSettingsPage.BILLING_NOTE)
        break
      }
      case 'web-search-advanced':
      case 'web-fetch-advanced': {
        const settings = facts.kind === 'ready' ? facts.settings : undefined
        if (settings?.advanced.legacyOverrideDetected === true) {
          notes.push('Legacy single-endpoint fields are present in the Host configuration. '
            + 'Legacy web-deepseek-api.baseURL/apiKeyEnv/apiKey no longer control Search/Fetch. '
            + 'Review profile YAML and explicitly configure search*/fetch* overrides; no automatic conversion.')
        } else {
          notes.push('Legacy web-deepseek-api.baseURL/apiKeyEnv/apiKey no longer control Search/Fetch. '
            + 'Review profile YAML and explicitly configure search*/fetch* overrides; no automatic conversion.')
        }
        notes.push('This override is YAML-only and owned by the Host profile: it is read-only here, Enter never opens '
          + 'an editor, and a non-empty override decides the endpoint/credential for its own capability only '
          + '(Search and Fetch stay independent). Configure it in the profile YAML, never from this page.')
        break
      }
    }
    if (notes.length === 0) return []
    return ['', ...notes.flatMap(note => wrapTextWithAnsi(note, proseWidth(width)))]
  }

  /** The short state word plus its real reason, wrapped so a long Host failure
   *  text is wholly readable (scrollable) instead of being truncated
   *  mid-sentence. A settled success under a non-current authority is demoted
   *  to the #893 recovery sentence instead of claiming a current save. */
  private phaseLines(phase: WebRowPhase, width: number): DetailLine[] {
    const readOnly = this.intents.writableRefusal(this.selectedSettingId()) !== undefined
    if ((phase.kind === 'verified' || phase.kind === 'no-changes') && readOnly) {
      return [{ text: color.textDim('Previous save completed; refresh to review.') }]
    }
    const word = phaseWord(phase)
    const lines: DetailLine[] = []
    if (phase.reason === undefined || phase.reason === '') {
      lines.push({ text: word })
    } else {
      const separator = ' · '
      const headWidth = visibleWidth(word) + visibleWidth(separator)
      const wrapped = wrapTextWithAnsi(sanitizedPhysicalLine(phase.reason), proseWidth(width - headWidth))
      if (wrapped.length === 0) {
        lines.push({ text: word })
      } else {
        lines.push({
          text: `${word}${color.textDim(separator)}${color.textDim(wrapped[0] ?? '')}`,
        })
        for (const chunk of wrapped.slice(1)) {
          lines.push({ text: `${' '.repeat(headWidth)}${color.textDim(chunk)}` })
        }
      }
    }
    if (phase.kind === 'unverified' || phase.kind === 'outcome-unconfirmed') {
      lines.push(...wrapTextWithAnsi('The change may have been saved. Refresh and check.', proseWidth(width))
        .map(text => ({ text: color.textDim(text) })))
    }
    return lines
  }

  private credentialDetail(width: number, facts: WebSettingsFacts): DetailLine[] {
    const state = this.credentialState(facts)
    const stateHead = 'State: '
    const stateWrapped = wrapTextWithAnsi(sanitizedPhysicalLine(state.value), Math.max(1, width - visibleWidth(stateHead)))
    const lines: DetailLine[] = [
      { text: color.textMuted(`Reference: ${WEB_CREDENTIAL_REF}`) },
      ...stateWrapped.map((chunk, index) => ({
        text: index === 0
          ? `${color.textMuted(stateHead)}${color.text(chunk)}`
          : `${' '.repeat(visibleWidth(stateHead))}${color.text(chunk)}`,
      })),
    ]
    const actions = this.credentialActions()
    if (actions.length === 0 && facts.kind === 'ready') {
      const refusal = this.intents.writableRefusal(this.selectedSettingId())
      if (refusal !== undefined) {
        lines.push(...wrapTextWithAnsi(refusal, proseWidth(width)).map(text => ({ text: color.warning(text) })))
      } else {
        lines.push({ text: color.textDim('The official credential store is unavailable; no credential action is offered here.') })
      }
    }
    const activeIndex = this.reconcileCredentialCursor()
    let selectable = -1
    for (const action of actions) {
      if (action.enabled) selectable += 1
      // A disabled action is a painted FACT: no cursor, no hit target, and the
      // bar never advertises it (only `selectableCredentialActions()` drive the
      // cursor and the Enter affordance).
      if (!action.enabled) {
        lines.push({
          text: `${color.textMuted(truncateToWidth(`  ${action.label}`, Math.max(1, width), '…', false))}${color.textDim(' (unavailable)')}`,
        })
        continue
      }
      const active = selectable === activeIndex
      if (active && this.focused && this.region === 'detail' && this.painting) {
        this.paintedCredentialAction = action.action
        this.paintedCredentialRevision = this.revision
      }
      const marker = active ? (this.focused && this.region === 'detail' ? color.primary('› ') : color.textDim('› ')) : '  '
      const label = `${marker}${active && this.focused && this.region === 'detail' ? color.textStrong(action.label) : action.label}`
      lines.push({ text: truncateToWidth(label, Math.max(1, width), '…', false), action: action.action, enabled: true })
    }
    lines.push({ text: '' })
    for (const note of wrapTextWithAnsi(
      `The key is stored as the official credential reference "${WEB_CREDENTIAL_REF}"; its value is never shown here. `
        + 'Models owns the masked input and the clear confirmation, in this same Settings workspace.',
      proseWidth(width),
    )) {
      lines.push({ text: color.textDim(note) })
    }
    return lines
  }

  private renderDetail(
    facts: WebSettingsFacts,
    width: number,
    viewport: number,
  ): { readonly lines: string[]; readonly targets: PageTarget[]; readonly maxOffset: number } {
    if (viewport <= 0) return { lines: [], targets: [], maxOffset: 0 }
    const projection = this.detailProjection(width, viewport)
    const offset = Math.min(Math.max(0, this.detailOffset), projection.maxOffset)
    this.detailOffset = offset
    const lines: string[] = []
    const targets: PageTarget[] = []
    for (let index = 0; index < viewport; index += 1) {
      const line = projection.lines[offset + index]
      if (line === undefined) {
        lines.push(fit('', width))
        continue
      }
      lines.push(fit(line.text, width))
      if (line.option !== undefined) {
        targets.push({ kind: 'option', id: line.option, row: index, startCol: 0, endCol: width })
      } else if (line.action !== undefined && line.enabled === true) {
        targets.push({ kind: 'action', id: line.action, row: index, startCol: 0, endCol: width })
      }
    }
    return { lines, targets, maxOffset: projection.maxOffset }
  }

  // ── mouse: the page's OWN last-painted hit map + press identity ───────────

  private targetAt(x: number, y: number): PageTarget | undefined {
    return this.paint?.targetRows.find(target => target.row === y && x >= target.startCol && x < target.endCol)
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed) return undefined
    if (event.type === 'wheel') {
      const delta = event.wheelDelta ?? 0
      if (delta === 0) return undefined
      // An EFFECTIVE wheel input starts a new semantic frame even when it
      // scrolls nothing (a boundary, a short viewport): a bar press that began
      // before it can never complete against the scrolled frame.
      this.revision += 1
      this.paintedConfirmTarget = undefined
      this.paintedBarSpansValue = []
      this.paintedBarRevision = -1
      const width = this.liveWidth()
      if (this.paintsBothRegions()) {
        // The COLUMN under the pointer owns the wheel, independently of which
        // region currently owns the keyboard. The 2-cell gutter is inert and
        // never falls through to the Detail.
        const listWidth = this.listColumnWidth(width)
        if (event.x < listWidth) this.scrollList(delta)
        else if (event.x >= listWidth + 2) this.scrollDetail(delta)
        return { handled: true }
      }
      // A passive single-region grant paints the LIST (rail preview), even
      // when the preserved local region is the Detail. Route the wheel to the
      // region that is actually on screen.
      if (this.region === 'list' || !this.focused) this.scrollList(delta)
      else this.scrollDetail(delta)
      return { handled: true }
    }
    if (event.type === 'press') {
      if (!this.pointerFrameCurrent()) return undefined
      this.pressed = {
        x: event.x,
        y: event.y,
        target: this.targetAt(event.x, event.y),
        revision: this.revision,
        width: this.paint?.width ?? 0,
        rows: this.paint?.rows ?? 0,
      }
      return undefined
    }
    // click
    const pressed = this.pressed
    this.pressed = undefined
    if (pressed === undefined || pressed.target === undefined) return undefined
    if (pressed.revision !== this.revision) return undefined
    if (pressed.width !== (this.paint?.width ?? 0) || pressed.rows !== (this.paint?.rows ?? 0)) return undefined
    const target = this.targetAt(event.x, event.y)
    if (target === undefined) return undefined
    if (target.kind !== pressed.target.kind || target.id !== pressed.target.id || target.row !== pressed.target.row) return undefined
    this.activateTarget(target)
    // The click was admitted against the SAME live painted target: the Root may
    // treat this as a real child gesture (never a gutter/blank/stale miss).
    return { handled: true }
  }

  /** The wheel over the list scrolls the list by moving the SELECTION: the
   *  render-time rebase then reveals it, so the wheel's effect can never be
   *  undone by the cursor-visibility fence (and the active cursor stays
   *  visible, never a ghost action on a scrolled-out row). */
  private scrollList(delta: number): void {
    this.selectRowIndex(this.cursor + delta)
  }

  private activateTarget(target: PageTarget): void {
    if (target.kind === 'row') {
      const index = WEB_SETTINGS_ROW_IDS.indexOf(target.id as WebSettingsRowId)
      if (index < 0) return
      // SUX-06B: a row click only SELECTS and hands the keyboard to the Web
      // list. Opening the Detail stays the explicit `Open [Enter]`/Enter/Right
      // gesture; a preview click never becomes a hidden activation.
      if (index !== this.cursor) this.selectRowIndex(index)
      if (this.region !== 'list') this.commitPresentation(() => { this.region = 'list' })
      return
    }
    if (target.kind === 'option') {
      const index = this.choiceValues().indexOf(target.id)
      if (index < 0) return
      this.commitPresentation(() => { this.choiceIndex = index })
      return
    }
    // A mouse activation carries the PAINTED target identity: the same
    // seen-action fence as Enter (a stale Clear target is refused, not
    // redirected onto the reconciled Configure).
    this.activateCredentialAction(target.id as 'configure' | 'clear')
  }
}
