/**
 * The `/settings → General → Remote access` page: the ONE Host network /
 * reachability page inside the existing Settings Workspace lease.
 *
 * It is a real Detail tenant (like `Web UI` and `ACP access`): the root keeps
 * the ONE physical last-row Action Bar and the ONE Esc target, and only this
 * page's body cells belong to the child. It is never a second alt-screen
 * overlay or a second Settings screen.
 *
 * Three authorities are painted as separate reading groups and are NEVER
 * merged:
 *  - `Current Host` is the live runtime network/reachability state, read
 *    through the semantic `RemoteAccessPort.getStatus()` and bound to the
 *    Connection generation it was read under. A generation change revokes the
 *    observation, the pointer map and the link action, paints `Checking…`
 *    and re-reads;
 *  - `Next Host Start` is the persisted `pi-tui-web-preferences` network
 *    preference, read through the ConfigPort and written atomically through a
 *    single revision- and generation-checked `setNetwork(...)` call. A save
 *    applies on the next Host start only — the running listener is never
 *    migrated live;
 *  - `Copy login link` is an explicit action that works with `/web` OFF: it
 *    asks the Host for the process-authenticated login URL with the observed
 *    generation, hands the URL straight to the Client-local clipboard and
 *    never paints, stores or logs it. Every failure is a fixed, credential-
 *    free sentence.
 *
 * Admission is ONE local semantic fact shared by the pointer and the keyboard:
 * only an action whose complete verb was really painted in the CURRENT frame
 * may run. A field edit is a local draft only (never an RPC); Save is a single
 * explicit write; a discarded edit is confirmed through the page's own
 * question state.
 *
 * @module @xmoon76/dsh-pi-tui/tui/panels/remote-access-settings-page
 */

import {
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@xmoon76/pi-tui'
import type { RemoteAccessStatus } from '../../runtime/remote-access-port.ts'
import type {
  RemoteNetworkPreferenceState,
  RemoteNetworkPreferenceUpdate,
  WebStartupPreferenceState,
} from '../../runtime/config-port.ts'
import {
  assertConcreteBindHost,
  assertTrustedAuthority,
  isLoopbackHostname,
  lanAutoPortAdvisory,
  parsePublicUrl,
  publicUrlTrustWarning,
} from '../../runtime/remote-access-network-policy.ts'
import { ACTION_BAR_SEPARATOR, layoutActionBarRow, type ActionBarSegment } from '../presentation/action-bar.ts'
import { paintActionSpan } from '../presentation/action-ink.ts'
import { DETAIL_READABLE_MAX_WIDTH } from '../presentation/dual-pane-layout.ts'
import { sanitizedPhysicalLine } from '../presentation/lines.ts'
import { color } from '../theme/runtime.ts'
import { sameRemoteNetworkUpdate } from './remote-access-network-commit.ts'
import type {
  EmbeddedSpecialistPage,
  SettingsWorkspaceCommitOutcome,
  SpecialistParentLeaveTarget,
} from './settings-workspace-panel.ts'

/** The page's own name (the Settings row label, the breadcrumb tail and the
 *  pane header). */
export const REMOTE_ACCESS_PAGE_TITLE = 'Remote access'

/**
 * The page's ONE transient phase. There is no second per-field state machine:
 * `editing` is the single text editor over a draft; `confirm-discard` is the
 * page's own leave question; `saving` is one admitted `setNetwork` write.
 */
export type RemoteAccessPagePhase =
  | 'loading'
  | 'ready'
  | 'editing'
  | 'confirm-discard'
  | 'saving'
  | 'settled'

type NetworkFieldId = 'bindHost' | 'port' | 'publicUrl' | 'trustedHosts'

const NETWORK_FIELDS: readonly NetworkFieldId[] = ['bindHost', 'port', 'publicUrl', 'trustedHosts']
const FIELD_LABEL: Readonly<Record<NetworkFieldId, string>> = {
  bindHost: 'Bind host',
  port: 'Port',
  publicUrl: 'Public URL',
  trustedHosts: 'Trusted hosts',
}
const FIELD_HELP: Readonly<Record<NetworkFieldId, string>> = {
  bindHost: 'A concrete IPv4 or IPv6 address literal. Wildcard addresses and non-loopback IPv6 zone addresses are refused.',
  port: '"auto" probes bindHost:3081 then falls back to any free port; 0 asks the OS for any free port; 1-65535 pins it.',
  publicUrl: 'Optional advertised base URL (http/https) for a reverse proxy, Tailscale Serve or a tunnel. A path prefix is kept.',
  trustedHosts: 'Comma- or newline-separated bare host[:port] authorities trusted by the Host Origin fence. publicUrl is never added automatically.',
}

/**
 * The CURRENT Host observation. `unavailable` covers an absent remote-access
 * port (a composition without one), an older Host without the private
 * `piTuiRemoteAccess` service, and a failed/superseded read — never a guessed
 * default.
 */
type HostObservation =
  | { readonly kind: 'checking' }
  | { readonly kind: 'current'; readonly status: RemoteAccessStatus; readonly generation: unknown }
  | { readonly kind: 'unavailable' }

/** One settled write's painted result: the status WORD, its semantic tone and
 *  the explanation kept separate so only the word takes the token. */
interface OutcomeNote {
  readonly word: string
  readonly tone: 'success' | 'error' | 'warning' | 'muted'
  readonly detail?: string
}

/** One focusable row of the current projection. */
interface RowSpec {
  readonly id: string
  readonly kind: 'action' | 'field'
  readonly label: string
  readonly value?: string
  readonly valueInk?: 'text' | 'dim'
  readonly chip?: string
  readonly affordance?: string
}

/** One painted body hit span, in this page's own columns. */
interface BodyTarget {
  readonly kind: 'select' | 'action'
  readonly id: string
  readonly startCol: number
  readonly endCol: number
}

interface ContentLine {
  readonly text: string
  readonly rowId?: string
  readonly targets?: readonly BodyTarget[]
}

interface PagePaint {
  readonly width: number
  readonly rows: number
  readonly identity: string
  readonly targets: readonly {
    readonly kind: BodyTarget['kind']
    readonly id: string
    readonly row: number
    readonly startCol: number
    readonly endCol: number
  }[]
  readonly maxOffset: number
}

type BarAction = 'refresh' | 'confirm' | 'select'
type BarSegment = ActionBarSegment & { readonly action?: BarAction; readonly escape?: boolean }

const REFRESH_KEY = 'r'
const LABEL_COLUMN = 19
const INDENT = '  '

/** The ONE fixed credential-safe failure projection: it never carries the URL,
 *  its query, a raw error message or a cause. */
const LINK_FAILURE_REASON = 'The login link could not be obtained or copied.'
const LINK_COPIED_NOTICE = 'The clipboard now contains a sign-in credential; share it only with the intended device.'
const LINK_FAILURE_WORD = 'Could not copy login link'
const LINK_COPIED_WORD = 'Login link copied'
const CLIPBOARD_UNAVAILABLE_WORD = 'Clipboard unavailable'

const PLAINTEXT_HTTP_WARNING = 'Plain HTTP on a non-loopback address: sign-in links and cookies travel unencrypted. Use HTTPS through a reverse proxy, Tailscale Serve or a tunnel.'
const STATUS_UNAVAILABLE = 'Remote access status is unavailable. This Host may be older (no piTuiRemoteAccess service) or the Client is not connected to a Host.'
const RESTART_NOTICE = 'Applies on the next Host start only; the running Host is unchanged. Run `daemon restart` when the Host is idle to apply.'

function asSentence(text: string): string {
  const trimmed = text.trim()
  const ended = /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`
  return ended.charAt(0).toUpperCase() + ended.slice(1)
}

function fit(text: string, width: number): string {
  if (width <= 0) return ''
  const line = truncateToWidth(text, Math.max(0, width), '…', false)
  return line + ' '.repeat(Math.max(0, width - visibleWidth(line)))
}

function statusInk(tone: 'success' | 'error' | 'warning' | 'muted', text: string): string {
  if (tone === 'success') return color.success(text)
  if (tone === 'error') return color.error(text)
  if (tone === 'warning') return color.warning(text)
  return color.textMuted(text)
}

function valueInk(ink: 'text' | 'dim' | 'error' | 'warning' | 'muted', text: string): string {
  if (ink === 'dim') return color.textDim(text)
  if (ink === 'error') return color.error(text)
  if (ink === 'warning') return color.warning(text)
  if (ink === 'muted') return color.textMuted(text)
  return color.text(text)
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function draftFromNetwork(network: RemoteNetworkPreferenceState): RemoteNetworkPreferenceUpdate {
  return {
    bindHost: network.bindHost,
    port: network.port,
    publicUrl: network.publicUrl,
    trustedHosts: [...network.trustedHosts],
  }
}

/** The editable text of one network field. */
function fieldText(value: RemoteNetworkPreferenceUpdate, field: NetworkFieldId): string {
  switch (field) {
    case 'bindHost': return value.bindHost
    case 'port': return value.port === 'auto' ? 'auto' : String(value.port)
    case 'publicUrl': return value.publicUrl
    case 'trustedHosts': return value.trustedHosts.join(', ')
  }
}

/** The painted display of one network field (empty lists are stated, not blank). */
function fieldDisplay(value: RemoteNetworkPreferenceUpdate, field: NetworkFieldId): string {
  if (field === 'publicUrl' && value.publicUrl === '') return '(none)'
  if (field === 'trustedHosts' && value.trustedHosts.length === 0) return '(none)'
  return fieldText(value, field)
}

/** Validate one field edit. Returns the next draft or a clear inline reason. */
function parseFieldEdit(
  base: RemoteNetworkPreferenceUpdate,
  field: NetworkFieldId,
  raw: string,
): { readonly ok: true; readonly value: RemoteNetworkPreferenceUpdate } | { readonly ok: false; readonly message: string } {
  const text = raw.trim()
  switch (field) {
    case 'bindHost': {
      try {
        assertConcreteBindHost(text)
      } catch (error) {
        return { ok: false, message: errorMessageOf(error) }
      }
      return { ok: true, value: { ...base, bindHost: text } }
    }
    case 'port': {
      if (text.toLowerCase() === 'auto') return { ok: true, value: { ...base, port: 'auto' } }
      if (!/^\d+$/u.test(text)) {
        return { ok: false, message: 'Port must be "auto", 0, or an integer from 1 to 65535.' }
      }
      const port = Number.parseInt(text, 10)
      if (!Number.isSafeInteger(port) || port > 65535) {
        return { ok: false, message: 'Port must be "auto", 0, or an integer from 1 to 65535.' }
      }
      return { ok: true, value: { ...base, port } }
    }
    case 'publicUrl': {
      if (text === '') return { ok: true, value: { ...base, publicUrl: '' } }
      try {
        return { ok: true, value: { ...base, publicUrl: parsePublicUrl(text).href } }
      } catch (error) {
        return { ok: false, message: errorMessageOf(error) }
      }
    }
    case 'trustedHosts': {
      const entries = text.split(/[\s,]+/u).map(part => part.trim()).filter(part => part !== '')
      for (const entry of entries) {
        try {
          assertTrustedAuthority(entry)
        } catch (error) {
          return { ok: false, message: errorMessageOf(error) }
        }
      }
      return { ok: true, value: { ...base, trustedHosts: entries } }
    }
  }
}

/** Re-validate the COMPLETE draft at the dispatch boundary (every field was
 *  validated individually before it could enter the draft). */
function draftProblem(update: RemoteNetworkPreferenceUpdate): string | undefined {
  try {
    assertConcreteBindHost(update.bindHost)
  } catch (error) {
    return errorMessageOf(error)
  }
  if (!(update.port === 'auto' || (Number.isInteger(update.port) && update.port >= 0 && update.port <= 65535))) {
    return 'Port must be "auto", 0, or an integer from 1 to 65535.'
  }
  if (update.publicUrl !== '') {
    try {
      parsePublicUrl(update.publicUrl)
    } catch (error) {
      return errorMessageOf(error)
    }
  }
  for (const entry of update.trustedHosts) {
    try {
      assertTrustedAuthority(entry)
    } catch (error) {
      return errorMessageOf(error)
    }
  }
  return undefined
}

/** Whether the advertised base is plaintext HTTP to a non-loopback host. */
function plaintextHttpRisk(advertisedBaseUrl: string): boolean {
  let url: URL
  try {
    url = new URL(advertisedBaseUrl)
  } catch {
    return false
  }
  return url.protocol === 'http:' && !isLoopbackHostname(url.hostname)
}

function listenerProtocol(listenOrigin: string): 'http:' | 'https:' {
  try {
    return new URL(listenOrigin).protocol === 'https:' ? 'https:' : 'http:'
  } catch {
    return 'http:'
  }
}

/** Quote a profile name for the displayed connection hint. */
function shellProfileToken(profile: string | undefined): string {
  if (profile === undefined || profile === '') return '<profile>'
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(profile)) return profile
  return `'${profile.replaceAll("'", "'\\''")}'`
}

/** The remote connection command hint (never a secret: no token or query). */
export function remoteConnectionCommand(profile: string | undefined, advertisedBaseUrl: string): string {
  return `dsh --profile ${shellProfileToken(profile)} remote ${advertisedBaseUrl}`
}

function configOutcomeNote(outcome: SettingsWorkspaceCommitOutcome): OutcomeNote {
  switch (outcome.outcome) {
    case 'verified': return { word: 'Saved', tone: 'success' }
    case 'not-saved':
      return { word: 'Could not save', tone: 'error', ...(outcome.reason === undefined ? {} : { detail: outcome.reason }) }
    case 'unverified':
    case 'indeterminate': {
      const recovery = 'The change may have been saved. Refresh and check.'
      return {
        word: 'Could not confirm save',
        tone: 'warning',
        detail: outcome.reason === undefined ? recovery : `${recovery} ${asSentence(outcome.reason)}`,
      }
    }
  }
}

function unconfirmedChange(detail: string): OutcomeNote {
  return { word: 'Could not confirm save', tone: 'warning', detail: `${asSentence(detail)} Refresh and check.` }
}

/** The ONE shared page state machine. It paints and routes input only; the
 *  two writers (the network Config writer and the login URL provider) stay the
 *  command layer's existing owners. */
export class RemoteAccessSettingsPage implements EmbeddedSpecialistPage {
  readonly title: string = REMOTE_ACCESS_PAGE_TITLE
  private readonly intents: RemoteAccessSettingsPageIntents
  private disposed = false
  private _focused = false
  private rowGrant = 8
  private phase: RemoteAccessPagePhase
  private host: HostObservation
  private preference: WebStartupPreferenceState | undefined
  private preferenceReadiness: 'ready' | 'stale' | 'unavailable'
  /** The local staged four-field candidate, presentation only (never a write). */
  private draft: RemoteNetworkPreferenceUpdate | undefined
  /** The Host authority the current draft was opened against. A moved revision
   *  or a replaced authority retires the draft instead of rebasing it. */
  private draftFence: { readonly revision: number; readonly generation: object } | undefined
  private editing: { readonly field: NetworkFieldId; readonly input: Input } | undefined
  private editError: string | undefined
  private saveOutcome: OutcomeNote | undefined
  private linkOutcome: OutcomeNote | undefined
  private preferenceSerial = 0
  private paintedPreferenceSerial = -1
  private selectedId: string | undefined
  private scrollOffset = 0
  private revealSelection = true
  private revision = 0
  private readSerial = 0
  private writeSerial = 0
  private awaitingPaint = true
  private paint: PagePaint | undefined
  private paintedActions = new Set<string>()
  private pressed: { readonly paint: PagePaint; readonly target: PagePaint['targets'][number] } | undefined
  private escapeSpan: { readonly startCol: number; readonly endCol: number } | undefined
  private barSpans: readonly { readonly id: string; readonly action: BarAction; readonly startCol: number; readonly endCol: number }[] = []
  private readonly unsubscribe: () => void

  constructor(intents: RemoteAccessSettingsPageIntents) {
    this.intents = intents
    this.preferenceReadiness = intents.configReadiness()
    this.preference = intents.readPreference()
    this.host = intents.readStatus === undefined ? { kind: 'unavailable' } : { kind: 'checking' }
    this.phase = intents.readStatus === undefined ? 'ready' : 'loading'
    this.unsubscribe = intents.subscribeGeneration(() => { this.onGenerationChanged() })
    if (intents.readStatus !== undefined) this.startStatusRead()
  }

  get focused(): boolean { return this._focused }
  set focused(value: boolean) {
    if (value === this._focused) return
    this._focused = value
    this.revoke()
  }

  setMaxRows(rows: number): void {
    const next = Math.max(1, Math.floor(rows))
    if (next === this.rowGrant) return
    this.rowGrant = next
    this.revealSelection = true
    this.revoke()
  }

  grantAwaitingPaint(): boolean { return this.awaitingPaint }
  pointerFrameCurrent(): boolean {
    return !this.awaitingPaint && this.paint !== undefined && this.paint.identity === this.gestureIdentity()
  }
  paintedEscapeSpan(): { readonly startCol: number; readonly endCol: number } | undefined { return this.escapeSpan }
  paintedBarSpans(): readonly { readonly id: string; readonly startCol: number; readonly endCol: number }[] {
    return this.barSpans
  }
  invalidate(): void {}

  /**
   * The ONE user parent-leave query of this Detail tenant: a clean browse may
   * leave immediately; an open editor, a staged draft or the discard question
   * keeps the page until the user's own Cancel/Back (a forced teardown never
   * asks this).
   */
  requestParentLeave(_target: SpecialistParentLeaveTarget, _leave: () => void): 'allow' | 'refuse' {
    if (this.disposed) return 'refuse'
    if (this.phase === 'editing' || this.phase === 'confirm-discard' || this.phase === 'saving') return 'refuse'
    return this.draft === undefined ? 'allow' : 'refuse'
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.revoke()
    this.paint = undefined
    this.unsubscribe()
  }

  /** Any state change retires the last frame's pointer grant, its action
   *  admission and the pending press; the next real paint republishes them. */
  private revoke(): void {
    this.revision += 1
    this.awaitingPaint = true
    this.pressed = undefined
    this.escapeSpan = undefined
    this.barSpans = []
    this.paintedActions.clear()
  }

  private changed(): void {
    if (this.disposed) return
    this.revoke()
    this.intents.requestRender()
  }

  /** The pointer/gesture identity: phase + selection + draft + observations.
   *  A release must re-prove the SAME value; the Config observation
   *  contributes its monotonic serial and the phase/revision cover every
   *  semantic state change. */
  gestureIdentity(): string {
    const preference = this.preference === undefined
      ? 'none'
      : `${this.preferenceSerial}:${this.preference.revision}:${this.preference.autoStart}:${this.preferenceReadiness}:${this.preference.generation === undefined ? 'no-generation' : 'current'}:${this.preference.network === undefined ? 'no-network' : 'network'}`
    const draft = this.draft === undefined
      ? 'no-draft'
      : `${this.draft.bindHost}|${this.draft.port}|${this.draft.publicUrl}|${this.draft.trustedHosts.join(',')}`
    return `${this.phase}|${this.selectedId ?? ''}|${draft}|${this.host.kind}|${preference}|${this.revision}`
  }

  // ── observations ─────────────────────────────────────────────────────────

  private hostCurrent(): { readonly status: RemoteAccessStatus; readonly generation: unknown } | undefined {
    return this.host.kind === 'current' ? this.host : undefined
  }

  private webserverOverridden(): boolean {
    return this.host.kind === 'current' && this.host.status.webserverOverridden
  }

  private networkEditable(): boolean {
    return this.preferenceReadiness === 'ready'
      && this.preference !== undefined
      && this.preference.generation !== undefined
      && this.preference.network !== undefined
      && this.host.kind === 'current'
  }

  private editableFields(): readonly NetworkFieldId[] {
    if (!this.networkEditable()) return []
    return this.webserverOverridden() ? ['publicUrl', 'trustedHosts'] : NETWORK_FIELDS
  }

  /** ONE Host status read, committed only while the LIVE Connection generation
   *  is still the one sampled before dispatch. */
  private startStatusRead(): void {
    if (this.disposed) return
    const readStatus = this.intents.readStatus
    if (readStatus === undefined) {
      this.host = { kind: 'unavailable' }
      this.settleReadPhase()
      return
    }
    const serial = ++this.readSerial
    const generation = this.intents.currentGeneration()
    this.intents.runOwned('remote access status read', async () => {
      let status: RemoteAccessStatus | undefined
      let failed = false
      try {
        status = await readStatus()
      } catch {
        failed = true
      }
      if (this.disposed || serial !== this.readSerial) return
      this.commitStatusRead(generation, status, failed)
    }, () => {
      if (this.disposed || serial !== this.readSerial) return
      this.commitStatusRead(generation, undefined, true)
    })
  }

  private commitStatusRead(generation: unknown, status: RemoteAccessStatus | undefined, failed: boolean): void {
    const live = this.intents.currentGeneration()
    if (generation === undefined && live === undefined) {
      this.host = { kind: 'unavailable' }
      this.settleReadPhase()
      return
    }
    if (generation === undefined || !Object.is(generation, live)) {
      this.host = { kind: 'checking' }
      this.settleReadPhase()
      return
    }
    this.host = failed || status === undefined
      ? { kind: 'unavailable' }
      : { kind: 'current', status, generation }
    this.settleReadPhase()
  }

  private settleReadPhase(): void {
    if (this.phase === 'loading') this.phase = 'ready'
    this.changed()
  }

  /** A Connection generation change revokes every Host-derived fact and draft
   *  and re-reads the CURRENT Host. A dispatched save keeps settling in its own
   *  owner; this page only stops painting its result. */
  private onGenerationChanged(): void {
    if (this.disposed) return
    this.readSerial += 1
    this.host = this.intents.readStatus === undefined ? { kind: 'unavailable' } : { kind: 'checking' }
    this.editing = undefined
    this.editError = undefined
    this.draft = undefined
    this.draftFence = undefined
    this.linkOutcome = undefined
    if (this.phase === 'saving') {
      this.writeSerial += 1
      this.saveOutcome = unconfirmedChange('The Host changed while the request was running; its outcome cannot be attributed.')
      this.phase = 'settled'
    } else {
      this.saveOutcome = undefined
      if (this.phase === 'editing' || this.phase === 'confirm-discard' || this.phase === 'loading' || this.phase === 'settled') {
        this.phase = 'ready'
      }
    }
    this.reconcilePreference()
    this.changed()
    this.startStatusRead()
  }

  /**
   * Read the ConfigPort mirror synchronously and retire a staged draft whose
   * captured authority is no longer current (a moved revision or a silently
   * replaced Host). Called by render, admission and settlement paths — it
   * never reads the Host and never calls `changed()` itself.
   */
  private reconcilePreference(): void {
    const readiness = this.intents.configReadiness()
    const next = this.intents.readPreference()
    const previous = this.preference
    if (
      this.preferenceReadiness !== readiness
      || (previous === undefined) !== (next === undefined)
      || (previous !== undefined && next !== undefined && (
        previous.revision !== next.revision
        || !Object.is(previous.generation, next.generation)
        || previous.autoStart !== next.autoStart
        || !sameRemoteNetworkUpdate(previous.network, next.network)
      ))
    ) {
      this.preferenceSerial += 1
    }
    this.preferenceReadiness = readiness
    this.preference = next
    if (this.draftFence !== undefined) {
      const fence = this.draftFence
      const stillCurrent = next !== undefined
        && next.generation !== undefined
        && Object.is(next.generation, fence.generation)
        && next.revision === fence.revision
        && next.network !== undefined
      if (!stillCurrent) {
        this.editing = undefined
        this.editError = undefined
        this.draft = undefined
        this.draftFence = undefined
        this.saveOutcome = {
          word: 'Draft discarded',
          tone: 'warning',
          detail: 'The Host network configuration changed; review the new value and edit again.',
        }
        if (this.phase === 'editing' || this.phase === 'confirm-discard') this.phase = 'ready'
      }
    }
    if (this.editing !== undefined && !this.networkEditable()) {
      this.editing = undefined
      this.editError = undefined
      if (this.phase === 'editing') this.phase = 'ready'
    }
  }

  // ── actions ───────────────────────────────────────────────────────────────

  private move(delta: number): void {
    const rows = this.rowSpecs()
    if (rows.length === 0) return
    const current = rows.findIndex(row => row.id === this.selectedId)
    const index = current < 0 ? 0 : (current + delta + rows.length) % rows.length
    this.selectedId = rows[index]!.id
    this.revealSelection = true
    this.changed()
  }

  private scroll(delta: number): void {
    const max = this.paint?.maxOffset ?? 0
    this.scrollOffset = Math.min(Math.max(0, this.scrollOffset + delta), max)
    this.revealSelection = false
    this.changed()
  }

  private activateSelected(): void {
    const id = this.selectedId
    if (id !== undefined) this.activateRow(id)
  }

  private activateRow(id: string): void {
    if (this.disposed) return
    // The ONE semantic admission shared by the body span, the bar span and the
    // keyboard: a row that was not completely painted/actionable in the LAST
    // frame can never write, open a confirmation or start an edit.
    if (!this.paintedActions.has(id)) return
    this.reconcilePreference()
    if (id.startsWith('field-') && this.paintedPreferenceSerial !== this.preferenceSerial) {
      this.changed()
      return
    }
    switch (id) {
      case 'link': this.copyLoginLink(); return
      case 'refresh': this.refreshAll(); return
      case 'save': this.dispatchSave(); return
      case 'discard':
        this.phase = 'confirm-discard'
        this.selectedId = 'keep-editing'
        this.revealSelection = true
        this.changed()
        return
      case 'edit-apply': this.applyEdit(); return
      case 'edit-cancel': this.cancelEdit(); return
      case 'confirm-discard':
        this.draft = undefined
        this.draftFence = undefined
        this.saveOutcome = undefined
        this.phase = 'ready'
        this.selectedId = undefined
        this.revealSelection = true
        this.changed()
        return
      case 'keep-editing':
        this.phase = 'ready'
        this.selectedId = undefined
        this.revealSelection = true
        this.changed()
        return
      default: {
        if (id.startsWith('field-')) {
          const field = id.slice('field-'.length) as NetworkFieldId
          if (this.editableFields().includes(field)) this.beginEdit(field)
        }
        return
      }
    }
  }

  private beginEdit(field: NetworkFieldId): void {
    const network = this.preference?.network
    if (network === undefined || !this.networkEditable()) return
    if (!this.editableFields().includes(field)) return
    const base = this.draft ?? draftFromNetwork(network)
    const input = new Input({ prompt: '> ' })
    input.setValue(fieldText(base, field))
    input.focused = true
    this.editing = { field, input }
    this.editError = undefined
    if (this.draftFence === undefined && this.preference?.generation !== undefined) {
      this.draftFence = { revision: this.preference.revision, generation: this.preference.generation }
    }
    this.phase = 'editing'
    this.selectedId = 'edit-apply'
    this.revealSelection = true
    this.changed()
  }

  /** Cancel the open text editor without touching the (optional) draft the
   *  user had already staged from an earlier field. */
  private cancelEdit(): void {
    const editing = this.editing
    if (editing === undefined) {
      if (this.phase === 'editing') this.phase = 'ready'
      this.changed()
      return
    }
    this.editing = undefined
    this.editError = undefined
    this.phase = 'ready'
    this.selectedId = `field-${editing.field}`
    this.revealSelection = true
    if (this.draft === undefined) this.draftFence = undefined
    this.changed()
  }

  /** Apply the input text as ONE validated local draft value (zero RPC). */
  private applyEdit(): void {
    const editing = this.editing
    if (editing === undefined) return
    const network = this.preference?.network
    if (network === undefined) return
    const base = this.draft ?? draftFromNetwork(network)
    const parsed = parseFieldEdit(base, editing.field, editing.input.getValue())
    if (!parsed.ok) {
      this.editError = parsed.message
      this.changed()
      return
    }
    const next = parsed.value
    this.editing = undefined
    this.editError = undefined
    this.phase = 'ready'
    this.selectedId = `field-${editing.field}`
    this.revealSelection = true
    if (sameRemoteNetworkUpdate(next, draftFromNetwork(network))) {
      // Unchanged value: no dirty draft, no fence.
      this.draft = undefined
      this.draftFence = undefined
    } else {
      this.draft = next
      this.saveOutcome = undefined
    }
    this.changed()
  }

  /** Re-read the live authorities. It never writes and never opens a confirm. */
  private refreshAll(): void {
    if (this.phase !== 'ready' && this.phase !== 'settled') return
    this.reconcilePreference()
    if (this.intents.readStatus === undefined) {
      this.changed()
      return
    }
    this.host = { kind: 'checking' }
    this.changed()
    this.startStatusRead()
  }

  /**
   * The ONE explicit login-link action. It works with `/web` OFF (it never
   * touches the Web frontend port): the authenticated URL is requested with
   * the generation the current status was read under, handed straight to the
   * Client-local clipboard, and NEVER painted, stored or logged. Every failure
   * is the fixed credential-free sentence.
   */
  private copyLoginLink(): void {
    const host = this.hostCurrent()
    if (host === undefined) return
    const generation = host.generation
    if (!Object.is(generation, this.intents.currentGeneration())) {
      this.linkOutcome = {
        word: LINK_FAILURE_WORD,
        tone: 'error',
        detail: 'The Host changed before the link was requested; nothing was copied.',
      }
      this.host = { kind: 'checking' }
      this.startStatusRead()
      this.changed()
      return
    }
    this.linkOutcome = undefined
    this.intents.runOwned('remote access copy login link', async () => {
      let url: string
      try {
        url = (await this.intents.getLoginUrl(generation)).url
      } catch {
        this.reportLinkFailure()
        return
      }
      if (this.disposed) return
      if (!Object.is(generation, this.intents.currentGeneration())) {
        this.linkOutcome = {
          word: LINK_FAILURE_WORD,
          tone: 'error',
          detail: 'The Host changed before the link was handed over.',
        }
        this.changed()
        return
      }
      let copied: boolean
      try {
        copied = await this.intents.copyToClipboard(url)
      } catch {
        this.reportLinkFailure()
        return
      }
      if (this.disposed) return
      if (!Object.is(generation, this.intents.currentGeneration())) {
        this.linkOutcome = {
          word: LINK_FAILURE_WORD,
          tone: 'error',
          detail: 'The Host changed before the link was handed over.',
        }
        this.changed()
        return
      }
      this.linkOutcome = copied
        ? { word: LINK_COPIED_WORD, tone: 'success', detail: LINK_COPIED_NOTICE }
        : { word: CLIPBOARD_UNAVAILABLE_WORD, tone: 'error', detail: LINK_FAILURE_REASON }
      this.changed()
    }, () => { this.reportLinkFailure() })
  }

  /** The ONE credential-safe failure projection (no URL, query, error text or
   *  cause ever reaches the cell, the task owner or the diagnostic). */
  private reportLinkFailure(): void {
    if (this.disposed) return
    this.linkOutcome = { word: LINK_FAILURE_WORD, tone: 'error', detail: LINK_FAILURE_REASON }
    this.changed()
  }

  /** The ONE next-start network write: the ConfigPort's revision- and
   *  generation-checked `setNetwork(...)`, after the client-side validation.
   */
  private dispatchSave(): void {
    this.reconcilePreference()
    const draft = this.draft
    const state = this.preference
    const fence = this.draftFence
    if (draft === undefined || state === undefined || fence === undefined || !this.networkEditable()) return
    if (state.revision !== fence.revision || state.generation === undefined || !Object.is(state.generation, fence.generation)) {
      this.draft = undefined
      this.draftFence = undefined
      this.saveOutcome = {
        word: 'Could not save',
        tone: 'error',
        detail: 'the configuration changed since this edit was opened; review the new value and edit again',
      }
      this.phase = 'settled'
      this.changed()
      return
    }
    const problem = draftProblem(draft)
    if (problem !== undefined) {
      this.saveOutcome = { word: 'Could not save', tone: 'error', detail: problem }
      this.changed()
      return
    }
    const serial = ++this.writeSerial
    this.phase = 'saving'
    this.saveOutcome = undefined
    this.selectedId = undefined
    this.changed()
    this.intents.runOwned('remote access network save', async () => {
      const outcome = await this.intents.commitNetwork(draft, fence.revision, fence.generation)
      if (this.disposed || serial !== this.writeSerial) {
        this.intents.diagnose('remote access network write', { outcome: outcome.outcome })
        return
      }
      // The draft was the one this write carried: retire it before the fresh
      // observation is reconciled so a moved revision is not mistaken for an
      // external writer retiring a still-staged draft.
      this.draft = undefined
      this.draftFence = undefined
      this.reconcilePreference()
      this.saveOutcome = configOutcomeNote(outcome)
      this.phase = 'settled'
      this.revealSelection = true
      this.changed()
    }, (error) => {
      if (this.disposed || serial !== this.writeSerial) return
      this.draft = undefined
      this.draftFence = undefined
      this.reconcilePreference()
      this.saveOutcome = configOutcomeNote({
        outcome: 'indeterminate',
        reason: error instanceof Error ? error.message : String(error),
      })
      this.phase = 'settled'
      this.revealSelection = true
      this.changed()
    })
  }

  /** The page's Esc ladder: cancel the editor, answer the discard question,
   *  discard a staged draft before leaving, or leave a clean page. A dispatched
   *  write is never cancelled: leaving only retires this page's paint right. */
  private cancelPhase(): void {
    switch (this.phase) {
      case 'editing': this.cancelEdit(); return
      case 'confirm-discard':
        this.phase = 'ready'
        this.selectedId = undefined
        this.revealSelection = true
        this.changed()
        return
      case 'saving':
        this.intents.done()
        return
      default:
        if (this.draft !== undefined) {
          this.phase = 'confirm-discard'
          this.selectedId = 'keep-editing'
          this.revealSelection = true
          this.changed()
          return
        }
        this.intents.done()
    }
  }

  // ── input ─────────────────────────────────────────────────────────────────

  handleInput(data: string): void {
    if (this.disposed) return
    // Every real key starts a new semantic frame: a bar press that began before
    // it can never complete against the state this key changes.
    this.revision += 1
    this.pressed = undefined
    if (matchesKey(data, 'escape')) { this.cancelPhase(); return }
    if (this.phase === 'saving') return
    if (this.phase === 'editing') {
      if (matchesKey(data, 'enter')) { this.activateRow('edit-apply'); return }
      const editing = this.editing
      if (editing === undefined) return
      // The vendored Input strips newlines from a bracketed paste. The trusted
      // hosts list explicitly accepts newline-separated authorities, so turn
      // them into the list separator BEFORE the editor can drop them.
      const payload = editing.field === 'trustedHosts' ? data.replace(/\r?\n|\r/gu, ',') : data
      editing.input.handleInput(payload)
      if (this.editError !== undefined) this.editError = undefined
      this.changed()
      return
    }
    if (data === REFRESH_KEY || data === REFRESH_KEY.toUpperCase()) {
      if (this.paintedActions.has('refresh')) this.refreshAll()
      return
    }
    if (matchesKey(data, 'up')) { this.move(-1); return }
    if (matchesKey(data, 'down')) { this.move(1); return }
    if (matchesKey(data, 'pageUp')) { this.scroll(-Math.max(1, this.bodyRows() - 2)); return }
    if (matchesKey(data, 'pageDown')) { this.scroll(Math.max(1, this.bodyRows() - 2)); return }
    if (matchesKey(data, 'home')) { this.scroll(-Number.MAX_SAFE_INTEGER); return }
    if (matchesKey(data, 'end')) { this.scroll(Number.MAX_SAFE_INTEGER); return }
    if (matchesKey(data, 'enter')) { this.activateSelected(); return }
    // Everything else is inert inside this page: no key leaks to the hidden
    // editor, the transcript or a Host composer action.
  }

  /** Invoke one delegated Action Bar intent. The id came from the LAST painted
   *  frame; the live page re-proves the SAME semantic admission as the
   *  keyboard and body pointer. */
  activateBarSpan(id: string): void {
    if (this.disposed || this.awaitingPaint) return
    if (this.paint !== undefined && this.paint.identity !== this.gestureIdentity()) return
    const span = this.barSpans.find(candidate => candidate.id === id)
    if (span === undefined) return
    switch (span.action) {
      case 'refresh': if (this.paintedActions.has('refresh')) this.refreshAll(); return
      case 'select': this.activateSelected(); return
      case 'confirm':
        if (this.selectedId !== undefined && this.paintedActions.has(this.selectedId)) this.activateRow(this.selectedId)
        return
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const pressed = this.pressed
    // Only a NEW press or a wheel retires the previous gesture. A release may
    // arrive through more than one screen event around a Root body grant.
    if (event.type === 'press' || event.type === 'wheel') this.pressed = undefined
    const paint = this.paint
    const sizeOnlyDuplicate = event.type === 'click' && paint !== undefined
      && event.width === paint.width && event.height !== paint.rows && event.height !== paint.rows - 1
    if (this.disposed || this.awaitingPaint || paint === undefined || paint.identity !== this.gestureIdentity()
      || event.width !== paint.width || (event.height !== paint.rows && event.height !== paint.rows - 1)
      || event.y < 0 || event.y >= paint.rows - 1) {
      if (event.type === 'click' && !sizeOnlyDuplicate) this.pressed = undefined
      return undefined
    }
    if (event.type === 'wheel') {
      if (event.y < 0 || event.y >= paint.rows - 1 || !event.wheelDelta) return undefined
      this.scroll(event.wheelDelta < 0 ? -1 : 1)
      return { handled: true }
    }
    // A complete ACTION span wins over the row's select-only surface: blank and
    // padding cells can only move the cursor, never write.
    const target = paint.targets.find(candidate => candidate.kind === 'action'
      && candidate.row === event.y && event.x >= candidate.startCol && event.x < candidate.endCol)
      ?? paint.targets.find(candidate => candidate.kind === 'select'
        && candidate.row === event.y && event.x >= candidate.startCol && event.x < candidate.endCol)
    if (target === undefined || event.button !== 'left') {
      if (event.type === 'click') this.pressed = undefined
      return undefined
    }
    if (event.type === 'press') {
      this.pressed = { paint, target }
      return { handled: true }
    }
    if (event.type !== 'click' || pressed === undefined
      || pressed.paint.identity !== paint.identity || pressed.paint.width !== paint.width || pressed.paint.rows !== paint.rows
      || pressed.target.kind !== target.kind || pressed.target.id !== target.id || pressed.target.row !== target.row
      || pressed.target.startCol !== target.startCol || pressed.target.endCol !== target.endCol) {
      if (event.type === 'click') this.pressed = undefined
      return undefined
    }
    this.pressed = undefined
    // A click always SELECTS the row it landed on first (the visible cursor
    // must match what the pointer acts on); only a complete action span runs
    // the row's explicit intent.
    this.selectedId = target.id
    this.revealSelection = true
    this.revision += 1
    if (target.kind === 'action') this.activateRow(target.id)
    this.intents.requestRender()
    return { handled: true }
  }

  // ── projection ────────────────────────────────────────────────────────────

  private bodyRows(): number {
    return Math.max(0, this.rowGrant - 1)
  }

  /** The focusable rows the current phase paints, in keyboard order. */
  private rowSpecs(): readonly RowSpec[] {
    switch (this.phase) {
      case 'loading':
      case 'saving':
        return []
      case 'editing':
        return [
          { id: 'edit-apply', kind: 'action', label: 'Apply' },
          { id: 'edit-cancel', kind: 'action', label: 'Cancel' },
        ]
      case 'confirm-discard':
        return [
          { id: 'confirm-discard', kind: 'action', label: 'Discard changes' },
          { id: 'keep-editing', kind: 'action', label: 'Keep editing' },
        ]
      case 'ready':
      case 'settled':
        break
    }
    const rows: RowSpec[] = []
    if (this.host.kind === 'current') {
      rows.push({
        id: 'link',
        kind: 'action',
        label: 'Copy login link',
        value: 'Contains a sign-in token',
        valueInk: 'dim',
      })
    }
    rows.push({ id: 'refresh', kind: 'action', label: 'Refresh' })
    const network = this.preference?.network
    if (network !== undefined) {
      const values = this.draft ?? draftFromNetwork(network)
      for (const field of this.editableFields()) {
        rows.push({
          id: `field-${field}`,
          kind: 'field',
          label: FIELD_LABEL[field],
          value: fieldDisplay(values, field),
          valueInk: 'text',
          affordance: 'Change…',
        })
      }
    }
    if (this.draft !== undefined) {
      rows.push({ id: 'save', kind: 'action', label: 'Save changes' })
      rows.push({ id: 'discard', kind: 'action', label: 'Discard changes' })
    }
    return rows
  }

  private firstFocusId(): string | undefined {
    if (this.phase === 'editing') return 'edit-apply'
    if (this.phase === 'confirm-discard') return 'keep-editing'
    return this.rowSpecs()[0]?.id
  }

  private ensureSelection(): void {
    const rows = this.rowSpecs()
    if (this.selectedId !== undefined && rows.some(row => row.id === this.selectedId)) return
    const next = this.firstFocusId()
    if (next !== this.selectedId) this.revealSelection = true
    this.selectedId = next
  }

  private header(label: string): ContentLine {
    return { text: color.textDim(label) }
  }

  private wrapped(text: string, ink: 'text' | 'dim' | 'error' | 'warning', width: number): ContentLine[] {
    return wrapTextWithAnsi(sanitizedPhysicalLine(text), Math.max(1, width)).map(line => ({
      text: valueInk(ink, line),
    }))
  }

  private factLines(label: string, paintedValue: string, width: number): ContentLine[] {
    const indentCells = INDENT.length
    const labelRoom = Math.max(1, Math.min(LABEL_COLUMN, width - indentCells - 1))
    const labelCells = visibleWidth(label)
    if (labelCells > labelRoom) {
      const lines: ContentLine[] = wrapTextWithAnsi(color.textDim(sanitizedPhysicalLine(label)), Math.max(1, width))
        .map(text => ({ text }))
      for (const line of wrapTextWithAnsi(paintedValue, Math.max(1, width - indentCells))) {
        lines.push({ text: `${INDENT}${line}` })
      }
      return lines
    }
    const valueRoom = Math.min(DETAIL_READABLE_MAX_WIDTH, width - indentCells - labelRoom - 1)
    const labelPad = ' '.repeat(Math.max(0, labelRoom - labelCells))
    const paintedLabel = `${INDENT}${color.textDim(label)}${labelPad} `
    if (valueRoom >= 1) {
      const valueLines = wrapTextWithAnsi(paintedValue, valueRoom)
      const lines: ContentLine[] = [{ text: `${paintedLabel}${valueLines[0] ?? ''}` }]
      const contPrefix = ' '.repeat(indentCells + labelRoom + 1)
      for (const line of valueLines.slice(1)) lines.push({ text: `${contPrefix}${line}` })
      return lines
    }
    const lines: ContentLine[] = [{ text: `${INDENT}${color.textDim(label)}` }]
    for (const line of wrapTextWithAnsi(paintedValue, Math.max(1, width - indentCells))) {
      lines.push({ text: `${INDENT}${line}` })
    }
    return lines
  }

  private entryLines(row: RowSpec, width: number): ContentLine[] {
    const selected = this.selectedId === row.id
    const markerCells = 2
    const marker = selected ? color.primary('> ') : '  '
    const verb = sanitizedPhysicalLine(row.label)
    const verbCells = visibleWidth(verb)
    // A partial verb is never painted: the row is simply absent from this
    // frame (and therefore from the keyboard admission too).
    if (markerCells + verbCells > width) return []
    const labelRoom = Math.max(verbCells, Math.min(LABEL_COLUMN, Math.max(1, width - markerCells - 1)))
    const padToLabel = ' '.repeat(labelRoom - verbCells)
    const paintedLabel = selected ? color.textStrong(verb) : color.text(verb)
    const chipText = row.chip === undefined ? '' : `  ${row.chip}`
    const chipCells = visibleWidth(chipText)
    const sanitizedValue = row.value === undefined ? undefined : sanitizedPhysicalLine(row.value)
    const paintedValue = sanitizedValue === undefined ? '' : valueInk(row.valueInk ?? 'text', sanitizedValue)
    const valueCells = sanitizedValue === undefined ? 0 : visibleWidth(sanitizedValue)
    const affordance = row.affordance === undefined ? '' : row.affordance
    const affordanceCells = visibleWidth(affordance)
    const selectTarget = (): BodyTarget => ({ kind: 'select', id: row.id, startCol: 0, endCol: width })
    const verbActionStart = markerCells
    const verbActionEnd = markerCells + verbCells

    if (row.value === undefined) {
      if (markerCells + verbCells + chipCells > width) {
        if (chipCells > 0) {
          const line = `${marker}${paintedLabel}`
          return [{ text: line, rowId: row.id, targets: [selectTarget(), { kind: 'action', id: row.id, startCol: verbActionStart, endCol: verbActionEnd }] }]
        }
        return []
      }
      const chipPainted = chipCells === 0 ? '' : color.textMuted(chipText)
      return [{
        text: `${marker}${paintedLabel}${chipPainted}`,
        rowId: row.id,
        targets: [selectTarget(), { kind: 'action', id: row.id, startCol: verbActionStart, endCol: verbActionEnd + chipCells }],
      }]
    }

    const valueRoom = width - markerCells - labelRoom - 1
    const singleValueCells = markerCells + labelRoom + 1 + valueCells
    const affordanceSuffixCells = affordanceCells === 0 ? 0 : 3 + affordanceCells
    if (valueRoom >= 1 && singleValueCells + affordanceSuffixCells <= width) {
      const affordanceStart = singleValueCells + 3
      const actionTarget: BodyTarget | undefined = affordanceCells === 0
        ? { kind: 'action', id: row.id, startCol: verbActionStart, endCol: verbActionEnd }
        : { kind: 'action', id: row.id, startCol: affordanceStart, endCol: affordanceStart + affordanceCells }
      return [{
        text: `${marker}${paintedLabel}${padToLabel} ${paintedValue}${affordanceCells === 0 ? '' : ` · ${color.primary(affordance)}`}`,
        rowId: row.id,
        targets: [selectTarget(), actionTarget],
      }]
    }
    if (valueRoom >= 1 && singleValueCells <= width) {
      const lines: ContentLine[] = [{
        text: `${marker}${paintedLabel}${padToLabel} ${paintedValue}`,
        rowId: row.id,
        targets: [selectTarget(), ...(affordanceCells === 0
          ? [{ kind: 'action', id: row.id, startCol: verbActionStart, endCol: verbActionEnd } satisfies BodyTarget]
          : [])],
      }]
      if (affordanceCells > 0) {
        if (INDENT.length + affordanceCells > width) return lines
        lines.push({
          text: `${INDENT}${color.primary(affordance)}`,
          rowId: row.id,
          targets: [selectTarget(), { kind: 'action', id: row.id, startCol: INDENT.length, endCol: INDENT.length + affordanceCells }],
        })
      }
      return lines
    }
    const lines: ContentLine[] = [{
      text: `${marker}${paintedLabel}`,
      rowId: row.id,
      targets: [selectTarget(), ...(affordanceCells === 0
        ? [{ kind: 'action', id: row.id, startCol: verbActionStart, endCol: verbActionEnd } satisfies BodyTarget]
        : [])],
    }]
    const valueLines = wrapTextWithAnsi(paintedValue, Math.max(1, width - INDENT.length))
    for (const [index, line] of valueLines.entries()) {
      const isLast = index === valueLines.length - 1
      const paintedLine = `${INDENT}${line}`
      const canJoinAffordance = isLast && affordanceCells > 0
        && visibleWidth(paintedLine) + 3 + affordanceCells <= width
      if (canJoinAffordance) {
        const affordanceStart = visibleWidth(paintedLine) + 3
        lines.push({
          text: `${paintedLine} · ${color.primary(affordance)}`,
          rowId: row.id,
          targets: [selectTarget(), { kind: 'action', id: row.id, startCol: affordanceStart, endCol: affordanceStart + affordanceCells }],
        })
      } else {
        lines.push({ text: paintedLine, rowId: row.id, targets: [selectTarget()] })
      }
    }
    if (affordanceCells > 0 && !lines.some(line => line.targets?.some(target => target.kind === 'action'))) {
      if (INDENT.length + affordanceCells <= width) {
        lines.push({
          text: `${INDENT}${color.primary(affordance)}`,
          rowId: row.id,
          targets: [selectTarget(), { kind: 'action', id: row.id, startCol: INDENT.length, endCol: INDENT.length + affordanceCells }],
        })
      }
    }
    return lines
  }

  // ── content ──────────────────────────────────────────────────────────────

  private outcomeLines(note: OutcomeNote, width: number): ContentLine[] {
    const lines: ContentLine[] = []
    lines.push(...this.factLines('Status', statusInk(note.tone, note.word), width))
    if (note.detail !== undefined) {
      lines.push(...this.wrapped(
        note.detail,
        note.tone === 'error' ? 'error' : note.tone === 'warning' ? 'warning' : 'dim',
        width,
      ))
    }
    return lines
  }

  private hostFacts(width: number): ContentLine[] {
    const lines: ContentLine[] = [this.header('Current Host')]
    const host = this.hostCurrent()
    if (host === undefined) {
      const checking = this.host.kind === 'checking'
      lines.push(...this.factLines(
        'Status',
        checking ? color.textDim('Checking…') : color.error('Unavailable'),
        width,
      ))
      if (!checking) lines.push(...this.wrapped(STATUS_UNAVAILABLE, 'dim', width))
      return lines
    }
    const status = host.status
    lines.push(...this.factLines('Reachability', color.text(sanitizedPhysicalLine(status.reachability)), width))
    lines.push(...this.factLines('Bind host', color.text(sanitizedPhysicalLine(status.bindHost)), width))
    lines.push(...this.factLines('Port', color.text(String(status.port)), width))
    lines.push(...this.factLines(
      'Public URL',
      status.publicUrl === '' ? color.textDim('(none)') : color.text(sanitizedPhysicalLine(status.publicUrl)),
      width,
    ))
    lines.push(...this.factLines(
      'Trusted hosts',
      status.trustedHosts.length === 0
        ? color.textDim('(none)')
        : color.text(sanitizedPhysicalLine(status.trustedHosts.join(', '))),
      width,
    ))
    lines.push(...this.factLines('Advertised base', color.text(sanitizedPhysicalLine(status.advertisedBaseUrl)), width))
    lines.push(...this.factLines(
      'Webserver override',
      status.webserverOverridden
        ? color.warning('Active · the advanced webserver override owns the listen address')
        : color.textDim('Not active'),
      width,
    ))
    if (plaintextHttpRisk(status.advertisedBaseUrl)) {
      lines.push(...this.wrapped(PLAINTEXT_HTTP_WARNING, 'warning', width))
    }
    const trustWarning = publicUrlTrustWarning({
      bindHost: status.bindHost,
      publicUrl: status.publicUrl,
      trustedHosts: status.trustedHosts,
      protocol: listenerProtocol(status.listenOrigin),
    })
    if (trustWarning !== undefined) lines.push(...this.wrapped(trustWarning, 'warning', width))
    return lines
  }

  private nextStartContent(width: number): ContentLine[] {
    const lines: ContentLine[] = [this.header('Next Host Start')]
    const network = this.preference?.network
    if (network === undefined) {
      lines.push(...this.wrapped(
        this.preferenceReadiness === 'ready'
          ? 'Network preferences are unavailable on this Host (older Host). The existing Web UI controls are unaffected.'
          : `The Host configuration is ${this.preferenceReadiness}; network editing is read-only.`,
        'dim',
        width,
      ))
      return lines
    }
    const rows = this.rowSpecs()
    const byId = new Map(rows.map(row => [row.id, row]))
    const values = this.draft ?? draftFromNetwork(network)
    for (const field of NETWORK_FIELDS) {
      const row = byId.get(`field-${field}`)
      if (row !== undefined) {
        lines.push(...this.entryLines(row, width))
      } else {
        const editable = this.editableFields().includes(field)
        const suffix = editable ? '' : ' · read-only'
        lines.push(...this.factLines(
          FIELD_LABEL[field],
          color.textDim(sanitizedPhysicalLine(`${fieldDisplay(values, field)}${suffix}`)),
          width,
        ))
      }
    }
    if (this.webserverOverridden()) {
      lines.push(...this.wrapped(
        'The advanced webserver config override sets bindHost and port for this Host; they are read-only here and are never overwritten. publicUrl and trustedHosts remain editable and saveable.',
        'warning',
        width,
      ))
    }
    const advisory = lanAutoPortAdvisory({ bindHost: values.bindHost, port: values.port })
    if (advisory !== undefined) lines.push(...this.wrapped(advisory, 'warning', width))
    if (!this.networkEditable() && this.preferenceReadiness === 'ready' && this.host.kind === 'unavailable') {
      lines.push(...this.wrapped('Network editing waits for the current Host network status.', 'dim', width))
    }
    for (const id of ['save', 'discard']) {
      const row = byId.get(id)
      if (row !== undefined) lines.push(...this.entryLines(row, width))
    }
    if (this.saveOutcome !== undefined) lines.push(...this.outcomeLines(this.saveOutcome, width))
    lines.push(...this.wrapped(RESTART_NOTICE, 'dim', width))
    return lines
  }

  private browseContent(width: number): ContentLine[] {
    const lines = this.hostFacts(width)
    if (this.phase === 'loading') {
      lines.push(...this.wrapped('Reading the Host network state…', 'dim', width))
      return lines
    }
    const host = this.hostCurrent()
    if (host !== undefined) {
      lines.push(this.header('Remote connection'))
      lines.push(...this.wrapped(
        remoteConnectionCommand(this.intents.profileName, host.status.advertisedBaseUrl),
        'text',
        width,
      ))
      lines.push(...this.wrapped('Run it on the remote device. The copy action works with /web OFF.', 'dim', width))
    }
    const rows = this.rowSpecs()
    const byId = new Map(rows.map(row => [row.id, row]))
    for (const id of ['link', 'refresh']) {
      const row = byId.get(id)
      if (row !== undefined) lines.push(...this.entryLines(row, width))
    }
    if (this.linkOutcome !== undefined) lines.push(...this.outcomeLines(this.linkOutcome, width))
    if (this.phase === 'saving') {
      lines.push(...this.wrapped('Saving the next Host start network settings…', 'dim', width))
      return lines
    }
    lines.push(...this.nextStartContent(width))
    return lines
  }

  private editingContent(width: number): ContentLine[] {
    const editing = this.editing
    if (editing === undefined) return []
    const lines: ContentLine[] = []
    lines.push(this.header(`Edit ${FIELD_LABEL[editing.field]}`))
    const network = this.preference?.network
    if (network !== undefined) {
      lines.push(...this.factLines(
        'Saved value',
        color.text(sanitizedPhysicalLine(fieldDisplay(draftFromNetwork(network), editing.field))),
        width,
      ))
    }
    lines.push(...this.wrapped(FIELD_HELP[editing.field], 'dim', width))
    const inputLine = editing.input.render(Math.max(1, width))[0] ?? ''
    lines.push({ text: inputLine })
    if (this.editError !== undefined) lines.push(...this.wrapped(this.editError, 'error', width))
    for (const row of this.rowSpecs()) lines.push(...this.entryLines(row, width))
    return lines
  }

  private confirmDiscardContent(width: number): ContentLine[] {
    const lines: ContentLine[] = [
      ...this.wrapped('Discard the unsaved network changes?', 'text', width),
      ...this.wrapped('The next Host start still uses the saved values.', 'dim', width),
    ]
    for (const row of this.rowSpecs()) lines.push(...this.entryLines(row, width))
    return lines
  }

  private content(width: number): ContentLine[] {
    switch (this.phase) {
      case 'editing': return this.editingContent(width)
      case 'confirm-discard': return this.confirmDiscardContent(width)
      default: return this.browseContent(width)
    }
  }

  render(width: number): string[] {
    if (this.disposed) return [fit('', width)]
    // The painted Config fact and the edit grant come from THIS frame's live
    // read, so a non-current authority can never survive as an affordance.
    this.reconcilePreference()
    this.ensureSelection()
    const bodyRows = this.bodyRows()
    const content = this.content(width)
    const selectedLines: number[] = []
    content.forEach((line, index) => { if (line.rowId !== undefined && line.rowId === this.selectedId) selectedLines.push(index) })
    const maxOffset = Math.max(0, content.length - bodyRows)
    let offset = Math.min(this.scrollOffset, maxOffset)
    if (this.revealSelection && bodyRows > 0 && selectedLines.length > 0) {
      const start = selectedLines[0]!
      const end = selectedLines[selectedLines.length - 1]!
      if (start < offset) offset = start
      if (end >= offset + bodyRows) offset = end - bodyRows + 1
      if (start < offset) offset = start
    }
    offset = Math.min(Math.max(0, offset), maxOffset)
    this.scrollOffset = offset
    const lines: string[] = []
    const targets: PagePaint['targets'][number][] = []
    this.escapeSpan = undefined
    this.barSpans = []
    this.paintedActions.clear()
    for (let index = 0; index < bodyRows; index += 1) {
      const line = content[offset + index]
      lines.push(fit(line?.text ?? '', width))
      if (line !== undefined) {
        for (const target of line.targets ?? []) {
          targets.push({ kind: target.kind, id: target.id, row: index, startCol: target.startCol, endCol: target.endCol })
          if (target.kind === 'action') this.paintedActions.add(target.id)
        }
      }
    }
    while (lines.length < bodyRows) lines.push(fit('', width))
    const bar = this.renderBar(width)
    lines.push(bar.text)
    this.escapeSpan = bar.escapeSpan
    this.barSpans = bar.spans
    this.paint = {
      width,
      rows: this.rowGrant,
      identity: this.gestureIdentity(),
      targets,
      maxOffset,
    }
    this.paintedPreferenceSerial = this.preferenceSerial
    this.awaitingPaint = false
    return lines
  }

  /** The physical last row. Only actions admitted by THIS frame are painted;
   *  `Esc` is always last and always complete. */
  private renderBar(width: number): {
    readonly text: string
    readonly escapeSpan?: { readonly startCol: number; readonly endCol: number }
    readonly spans: readonly { readonly id: string; readonly action: BarAction; readonly startCol: number; readonly endCol: number }[]
  } {
    const segments: BarSegment[] = []
    const barVerb: Record<string, string> = {
      link: 'Copy',
      refresh: 'Refresh',
      save: 'Save',
      discard: 'Discard',
      'edit-apply': 'Apply',
      'edit-cancel': 'Cancel',
      'confirm-discard': 'Discard changes',
      'keep-editing': 'Keep editing',
    }
    const selected = this.selectedId
    if (this.phase === 'editing') {
      if (selected !== undefined && this.paintedActions.has(selected)) {
        segments.push({ text: `${barVerb[selected] ?? 'Select'} [Enter]`, priority: 900, action: 'select' })
      }
    } else if (this.phase === 'confirm-discard') {
      if (selected !== undefined && this.paintedActions.has(selected)) {
        segments.push({ text: `${barVerb[selected] ?? 'Select'} [Enter]`, priority: 900, action: 'select' })
      }
    } else if (this.phase === 'ready' || this.phase === 'settled') {
      const verb = selected === undefined ? undefined : barVerb[selected]
      if (verb !== undefined && selected !== undefined && this.paintedActions.has(selected)) {
        segments.push({ text: `${verb} [Enter]`, priority: 900, action: 'select' })
      }
      if (this.paintedActions.has('refresh')) {
        segments.push({ text: `Refresh [${REFRESH_KEY.toUpperCase()}]`, short: 'Refresh', priority: 800, action: 'refresh' })
      }
    }
    const escapeVerb = this.phase === 'editing' || this.phase === 'confirm-discard'
      ? 'Cancel'
      : (this.phase === 'ready' || this.phase === 'settled') && this.draft !== undefined
        ? 'Discard'
        : 'Back'
    segments.push({ text: `${escapeVerb} [Esc]`, priority: 1000, escape: true })
    const layout = layoutActionBarRow(segments, width)
    if (layout.truncated) return { text: fit(color.textMuted(layout.text), width), spans: [] }
    const painted: string[] = []
    const spans: { id: string; action: BarAction; startCol: number; endCol: number }[] = []
    let escapeSpan: { readonly startCol: number; readonly endCol: number } | undefined
    for (const span of layout.spans) {
      const segment = segments[span.inputIndex]!
      painted.push(paintActionSpan(span.text, segment.action === 'confirm' || segment.action === 'select' ? 'primary' : 'secondary'))
      if (segment.escape) escapeSpan = { startCol: span.startCol, endCol: span.endCol }
      else if (segment.action !== undefined) spans.push({ id: `bar:${segment.action}`, action: segment.action, startCol: span.startCol, endCol: span.endCol })
    }
    return { text: fit(painted.join(ACTION_BAR_SEPARATOR), width), ...(escapeSpan === undefined ? {} : { escapeSpan }), spans }
  }
}

export interface RemoteAccessSettingsPageIntents {
  /** ONE Host status read; `undefined` = this composition has no remote-access port. */
  readonly readStatus?: () => Promise<RemoteAccessStatus>
  /** ONE explicit official login URL request, fenced to the observed generation. */
  readonly getLoginUrl: (expectedGeneration?: unknown) => Promise<{ readonly url: string }>
  /** The Client-local clipboard; resolves whether the URL was copied. */
  readonly copyToClipboard: (text: string) => Promise<boolean>
  /** The opaque current Connection generation (object identity). */
  readonly currentGeneration: () => unknown
  /** Observe Connection generation changes. */
  readonly subscribeGeneration: (listener: () => void) => () => void
  /** The persisted next-launch preference (with the optional network fields). */
  readonly readPreference: () => WebStartupPreferenceState | undefined
  /** The live Config readiness (`ready` is the only writable state). */
  readonly configReadiness: () => 'ready' | 'stale' | 'unavailable'
  /** The revision- and generation-checked `setNetwork` write. */
  readonly commitNetwork: (
    value: RemoteNetworkPreferenceUpdate,
    revision: number,
    generation: object,
  ) => Promise<SettingsWorkspaceCommitOutcome>
  /** The OFFICIAL current Profile identity when this composition proves it. */
  readonly profileName: string | undefined
  /** The owned-task entry (the runner's diagnostics pre-attached). */
  readonly runOwned: (label: string, task: () => Promise<void>, onError: (error: unknown) => void) => void
  /** The write OWNER's diagnostics (never a secret-bearing detail). */
  readonly diagnose: (label: string, detail: Record<string, unknown>) => void
  readonly requestRender: () => void
  /** Leave the page (the root keeps Settings and returns to the General rows). */
  readonly done: () => void
}
