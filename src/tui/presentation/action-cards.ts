/**
 * Pure Action Cards presentation projections: hide answer fences, select the
 * card that belongs to a turn, and derive the read-only view model every
 * Action Card surface (transcript tail, `/card` overlay, confirmation) reads.
 *
 * The official Host projection and action results remain the only authority;
 * this module owns no IO, cache or lifecycle state.
 *
 * @module @xmoon76/dsh-pi-tui/tui/presentation/action-cards
 */

import { sanitizeDisplayText } from './terminal-text.ts'
import type {
  ActionCardDecision,
  ActionCardId,
  ActionCardProposal,
  ActionCardView,
} from '@deepseek-ai/dsh-action-cards/types'
import type { RecommendationDetails } from '@deepseek-ai/dsh-plugin-recommendations/types'

/** Localized catalog text carried by the official plugin descriptors. */
export type LocalizedText = string | { readonly en: string; readonly [locale: string]: string }

/** The official catalog text shape an available plugin uses. */
export type AvailableRecommendation = Extract<RecommendationDetails, { readonly status: 'available' }>

/** Action Card surface ink, mapped to theme tokens by the renderer. */
export type ActionCardTone = 'textDim' | 'textMuted' | 'warning' | 'error'

/** One user action painted by a card surface. */
export interface ActionCardAction {
  /** Stable identity across a repaint, used by pointer/activation fences. */
  readonly id: string
  readonly label: string
  readonly kind: 'act' | 'details' | 'retry-lookup' | 'connect'
  /** Official Host verb for an `act` action. */
  readonly verb?: string
}

/** One rendered card's complete local state projection. */
export interface ActionCardViewModel {
  readonly kind: 'plugin' | 'fallback'
  readonly cardId: ActionCardId
  readonly action: string
  readonly headerContext: string
  readonly title: string
  readonly packageName?: string
  readonly brief: string
  readonly description: string
  readonly status?: string
  readonly statusTone: ActionCardTone
  readonly pendingBuilds: readonly string[]
  readonly error?: string
  readonly lookupProblem?: string
  readonly settled: boolean
  readonly readOnly: boolean
  readonly inFlight: boolean
  readonly headerAction?: ActionCardAction
  readonly actions: readonly ActionCardAction[]
}

/** Up to three spaces, an optional list item marker, then a fence and its info string. */
const OPENING = /^( {0,3})((?:[-+*]|\d{1,9}[.)]) {1,4})?(`{3,}|~{3,})(.*)$/u

/** Lowercased leading word of an info string, matching the official fence reader. */
function languageOf(info: string): string {
  return info.trim().replace(/[^\w-][\s\S]*$/u, '').toLowerCase()
}

interface OpenFence {
  readonly closing: RegExp
  readonly actionCard: boolean
}

function openedFence(line: string): OpenFence | undefined {
  const opening = OPENING.exec(line)
  if (opening === null) return undefined
  const indent = String(opening[1])
  const item: string | undefined = opening[2]
  const marker = String(opening[3])
  const info = String(opening[4])
  if (marker.startsWith('`') && info.includes('`')) return undefined
  const width = indent.length + (item?.length ?? 0)
  const closingIndent = (item === undefined ? 0 : width) + 3
  return {
    closing: new RegExp(`^ {0,${String(closingIndent)}}${marker.charAt(0)}{${String(marker.length)},}[ \\t]*$`, 'u'),
    actionCard: languageOf(info) === 'action-card',
  }
}

/** Whether a line is empty or only horizontal whitespace. */
function isBlankLine(line: string): boolean {
  return /^[ \t]*$/u.test(line)
}

/**
 * Hide every `action-card` fenced block from Markdown answer text without
 * changing the durable/source text. The fence grammar mirrors the official
 * `@deepseek-ai/dsh-action-cards` reader, including list-item fences, tilde
 * fences and an unclosed streaming fence running to the end of the text.
 *
 * Only an answer that actually carried an action-card fence is normalized:
 * otherwise the original string is returned byte-for-byte.
 */
export function stripActionCardFences(text: string): string {
  const lines = text.split(/\r?\n/u)
  const kept: Array<{ readonly line: string; readonly protected: boolean }> = []
  let fence: OpenFence | undefined
  let removed = false
  for (const line of lines) {
    if (fence === undefined) {
      const next = openedFence(line)
      if (next === undefined) {
        kept.push({ line, protected: false })
      } else if (next.actionCard) {
        fence = next
        removed = true
      } else {
        fence = next
        kept.push({ line, protected: true })
      }
      continue
    }
    if (fence.closing.test(line)) {
      if (!fence.actionCard) kept.push({ line, protected: true })
      fence = undefined
      continue
    }
    if (!fence.actionCard) kept.push({ line, protected: true })
  }
  if (!removed) return text

  const normalized: Array<{ readonly line: string; readonly protected: boolean }> = []
  for (const entry of kept) {
    if (!entry.protected && isBlankLine(entry.line)) {
      const previous = normalized[normalized.length - 1]
      if (previous === undefined || (!previous.protected && isBlankLine(previous.line))) continue
    }
    normalized.push(entry)
  }
  while (normalized.length > 0) {
    const last = normalized[normalized.length - 1]!
    if (!last.protected && isBlankLine(last.line)) normalized.pop()
    else break
  }
  if (normalized.length === 0) return ''
  return normalized.map(entry => entry.line).join('\n').trimEnd()
}

/**
 * Pick the card a closing answer owns: the official projection admits one per
 * turn; if several are present, the lexicographically lowest card id wins.
 */
export function proposalForTurn(
  view: ActionCardView | undefined,
  turn: number,
): ActionCardProposal | undefined {
  if (view === undefined) return undefined
  let found: ActionCardProposal | undefined
  for (const proposal of Object.values(view.proposals)) {
    if (proposal.turn !== turn) continue
    if (found === undefined || proposal.cardId < found.cardId) found = proposal
  }
  return found
}

/**
 * Resolve one localized catalog text. A plain string is returned as-is; an
 * object tries the current locale, then English, then the first non-empty
 * entry, and is sanitized at this display boundary.
 */
export function resolveLocalizedText(text: LocalizedText, locale = 'en'): string {
  if (typeof text === 'string') return text
  const record = text as Readonly<Record<string, string>>
  const candidates: string[] = []
  const rawLocale = locale.trim().toLowerCase()
  if (rawLocale !== '') {
    candidates.push(rawLocale)
    const separator = rawLocale.search(/[-_]/u)
    if (separator > 0) candidates.push(rawLocale.slice(0, separator))
  }
  candidates.push('en')
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== 'string' || value === '') continue
    if (!candidates.includes(key)) candidates.push(key)
  }
  for (const key of candidates) {
    if (!Object.hasOwn(record, key)) continue
    const value = record[key]
    if (typeof value === 'string' && value !== '') return sanitizeDisplayText(value)
  }
  return ''
}

function ownRecord<T>(value: unknown): Readonly<Record<string, T>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Readonly<Record<string, T>>
}

function ownString(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  if (!Object.hasOwn(record, key)) return undefined
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function pendingBuildsOf(decision: ActionCardDecision | undefined): readonly string[] | undefined {
  const data = ownRecord<unknown>(decision?.data)
  if (data === undefined || !Object.hasOwn(data, 'pendingBuilds')) return undefined
  const raw = data['pendingBuilds']
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  if (!raw.every((entry): entry is string => typeof entry === 'string' && entry !== '')) return undefined
  return raw
}

function failureOf(
  phase: string | undefined,
  errorCode: string | undefined,
  installable: boolean,
  silent: boolean,
): string | undefined {
  if (silent || phase !== 'failed' || errorCode === undefined || installable) return undefined
  if (errorCode === 'incompatible-version') return 'This plugin is incompatible with this DSH version. Update DSH and retry.'
  return 'Could not enable the plugin. Open Details or Plugins to inspect.'
}

function titleCase(value: string): string {
  if (value === '') return value
  return value.charAt(0).toUpperCase() + value.slice(1)
}

const OPEN_PHASES: readonly string[] = ['failed', 'unconfirmed']

function refusedReason(reason: string): string {
  switch (reason) {
    case 'unknown': return 'Unknown recommendation'
    case 'unavailable': return 'Unavailable'
    case 'closing': return 'Service reloading'
    case 'access-denied': return 'Access denied'
    case 'not-live-root': return 'Not a live root'
    default: return titleCase(reason.replace(/[-_]+/gu, ' '))
  }
}

/**
 * Project one card's official inputs into the deterministic display state.
 * The rules mirror the official Web plugin card, with the PiTui design
 * vocabulary (one `‣` status marker and Title Case status words).
 */
export function projectActionCardState(
  proposal: ActionCardProposal,
  decision: ActionCardDecision | undefined,
  lookup: RecommendationDetails | null | undefined,
  cachedCatalog: AvailableRecommendation | undefined,
  pendingVerb: string | undefined,
  transportError: string | undefined,
  isSubagentView: boolean,
): ActionCardViewModel {
  const phase = decision?.phase
  const inFlight = pendingVerb !== undefined
  const data = ownRecord<unknown>(decision?.data)

  if (proposal.action !== 'enable_official_plugin') {
    const dismissed = phase === 'dismissed'
    const readOnly = isSubagentView
    const status = inFlight ? '‣ Working…' : dismissed ? '‣ Dismissed' : undefined
    const error = readOnly ? undefined : transportError
    const actions: ActionCardAction[] = readOnly || decision !== undefined || inFlight
      ? []
      : [{ id: 'dismiss', label: 'Not now', kind: 'act', verb: 'dismiss' }]
    return {
      kind: 'fallback',
      cardId: proposal.cardId,
      action: proposal.action,
      headerContext: 'Action card',
      title: proposal.title,
      brief: proposal.brief,
      description: proposal.brief,
      ...(status === undefined ? {} : { status }),
      statusTone: inFlight ? 'textMuted' : 'textDim',
      pendingBuilds: [],
      ...(error === undefined ? {} : { error }),
      settled: dismissed || (phase !== undefined && !OPEN_PHASES.includes(phase)),
      readOnly,
      inFlight,
      actions,
    }
  }

  const detailsName = ownRecord<unknown>(proposal.details)
  const rawName = detailsName === undefined ? undefined : ownString(detailsName, 'name')
  const name = rawName === undefined ? undefined : rawName.trim()
  if (name === undefined || name === '') {
    const readOnly = isSubagentView
    const status = inFlight ? '‣ Working…' : phase === 'dismissed' ? '‣ Dismissed' : undefined
    const actions: ActionCardAction[] = readOnly || decision !== undefined || inFlight
      ? []
      : [{ id: 'dismiss', label: 'Not now', kind: 'act', verb: 'dismiss' }]
    return {
      kind: 'fallback',
      cardId: proposal.cardId,
      action: proposal.action,
      headerContext: 'Action card',
      title: proposal.title,
      brief: proposal.brief,
      description: proposal.brief,
      ...(status === undefined ? {} : { status }),
      statusTone: inFlight ? 'textMuted' : 'textDim',
      pendingBuilds: [],
      ...(readOnly || transportError === undefined ? {} : { error: transportError }),
      settled: phase === 'dismissed' || (phase !== undefined && !OPEN_PHASES.includes(phase)),
      readOnly,
      inFlight,
      actions,
    }
  }

  const settled = phase !== undefined && !OPEN_PHASES.includes(phase)
  const application = data === undefined ? undefined : ownString(data, 'application')
  const errorCode = data === undefined ? undefined : ownString(data, 'errorCode')
  const recordedBuilds = pendingBuildsOf(decision)
  const current: RecommendationDetails | null | undefined =
    lookup === null || lookup?.status === 'refused' || lookup?.status === 'installable'
      ? lookup
      : cachedCatalog ?? lookup
  const available = current?.status === 'available' ? current : undefined
  const installable = current?.status === 'installable' ? current : undefined
  const loading = current === undefined
  const silentReadOnly = lookup?.status === 'refused' && lookup.reason === 'not-live-root' && !settled
  const readOnly = isSubagentView || silentReadOnly
  const builds = installable && phase === 'failed' && recordedBuilds !== undefined ? recordedBuilds : undefined
  const offered = !settled && available?.enabled !== true && !readOnly
  // While the first lookup is in flight the official card holds a disabled
  // placeholder; the text surface paints no dead action target. A remembered
  // catalog entry already resolved `available`/`installable`, so it re-opens
  // the action without waiting for this card's own lookup.
  const enable = offered && (available !== undefined || installable !== undefined)
  const connect = !isSubagentView
    && available?.connector === true
    && available.enabled
    && phase !== 'dismissed'
    && phase !== 'failed'
  const lookupProblem = settled || readOnly
    ? undefined
    : current === null
      ? 'lookup-failed'
      : current?.status === 'refused'
        ? current.reason
        : undefined

  const resolvedTitle = available !== undefined
    ? resolveLocalizedText(available.title)
    : installable !== undefined
      ? resolveLocalizedText(installable.title)
      : ''
  const resolvedDescription = available !== undefined
    ? resolveLocalizedText(available.description)
    : installable !== undefined
      ? resolveLocalizedText(installable.description)
      : ''
  const title = resolvedTitle !== '' ? resolvedTitle : proposal.title
  const description = resolvedDescription !== '' ? resolvedDescription : proposal.brief

  let status: string | undefined
  let statusTone: ActionCardTone = 'textDim'
  if (inFlight) {
    status = '‣ Working…'
    statusTone = 'textMuted'
  } else if (readOnly && silentReadOnly) {
    if (phase !== undefined) {
      status = phase === 'enabled' && application === 'restart-required'
        ? '‣ Enabled — restart DSH to apply'
        : phase === 'enabled'
          ? '‣ Enabled'
          : phase === 'already-enabled'
            ? '‣ Already enabled'
            : phase === 'failed'
              ? '‣ Failed'
              : phase === 'unconfirmed'
                ? '‣ Unconfirmed'
                : phase === 'dismissed'
                  ? '‣ Dismissed'
                  : `‣ ${titleCase(phase)}`
    }
    statusTone = 'textDim'
  } else if (isSubagentView && phase !== undefined) {
    status = phase === 'dismissed' ? '‣ Dismissed' : `‣ ${titleCase(phase)}`
    statusTone = 'textDim'
  } else if (builds !== undefined) {
    status = `‣ Build scripts require approval (${builds.length} packages)`
    statusTone = 'warning'
  } else if (phase === 'failed') {
    status = '‣ Failed'
    statusTone = 'error'
  } else if (phase === 'unconfirmed') {
    status = '‣ Unconfirmed'
    statusTone = 'textDim'
  } else if (phase === 'dismissed') {
    status = '‣ Dismissed'
    statusTone = 'textDim'
  } else if (phase === 'already-enabled') {
    status = '‣ Already enabled'
    statusTone = 'textDim'
  } else if (phase === 'enabled') {
    status = application === 'restart-required'
      ? '‣ Enabled — restart DSH to apply'
      : '‣ Enabled'
    statusTone = application === 'restart-required' ? 'warning' : 'textDim'
  } else if (phase !== undefined) {
    status = `‣ ${titleCase(phase)}`
    statusTone = 'textDim'
  } else if (available?.enabled === true) {
    status = '‣ Already enabled'
    statusTone = 'textDim'
  } else if (lookupProblem !== undefined) {
    status = lookupProblem === 'lookup-failed'
      ? '‣ Lookup failed'
      : `‣ ${refusedReason(lookupProblem)}`
    statusTone = 'error'
  } else if (loading) {
    status = '‣ Working…'
    statusTone = 'textMuted'
  }

  const actions: ActionCardAction[] = []
  if (!readOnly) {
    if (lookupProblem !== undefined) {
      actions.push({ id: 'retry-lookup', label: 'Retry lookup', kind: 'retry-lookup' })
      if (offered) actions.push({ id: 'dismiss', label: 'Not now', kind: 'act', verb: 'dismiss' })
    } else {
      if (offered && builds !== undefined) {
        actions.push({ id: 'approve', label: 'Allow scripts & install', kind: 'act', verb: 'approve' })
      } else if (offered && enable) {
        actions.push({
          id: 'enable',
          label: installable !== undefined ? 'Install & enable' : 'Enable',
          kind: 'act',
          verb: 'enable',
        })
      }
      if (offered) actions.push({ id: 'dismiss', label: 'Not now', kind: 'act', verb: 'dismiss' })
      if (connect) actions.push({ id: 'connect', label: 'Connect', kind: 'connect' })
    }
  }

  const headerAction: ActionCardAction | undefined = !isSubagentView && lookup?.status === 'available'
    ? { id: 'details', label: 'Details', kind: 'details' }
    : undefined
  const error = readOnly
    ? undefined
    : transportError ?? failureOf(phase, errorCode, installable !== undefined, silentReadOnly)

  return {
    kind: 'plugin',
    cardId: proposal.cardId,
    action: proposal.action,
    headerContext: 'Action card · official',
    title,
    packageName: name,
    brief: proposal.brief,
    description,
    ...(status === undefined ? {} : { status }),
    statusTone,
    pendingBuilds: builds ?? [],
    ...(error === undefined ? {} : { error }),
    ...(lookupProblem === undefined ? {} : { lookupProblem }),
    settled,
    readOnly,
    inFlight,
    ...(headerAction === undefined ? {} : { headerAction }),
    actions,
  }
}
