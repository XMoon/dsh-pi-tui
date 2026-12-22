/**
 * Pure parsing of the companion-pane preferences. Stored values are strings
 * (the profile preferences are string scalars); invalid or out-of-range values
 * fail closed to the documented defaults.
 *
 * @module @xmoon76/dsh-pi-tui/app/companion/settings
 */

import type { PaneHostId } from '../../client/companion-pane/types.ts'
import type { TuiSettingsDoc } from '../../runtime/config-port.ts'

export type CompanionOpenMode = 'auto' | 'split' | 'fullscreen'
export type CompanionHostSetting = 'auto' | PaneHostId

export interface CompanionSettings {
  readonly openMode: CompanionOpenMode
  readonly host: CompanionHostSetting
  readonly minColumns: number
  readonly splitPercent: number
  readonly disabledPanels: ReadonlySet<string>
}

export const COMPANION_SETTINGS_DEFAULTS: CompanionSettings = Object.freeze({
  openMode: 'auto',
  host: 'auto',
  minColumns: 120,
  splitPercent: 45,
  disabledPanels: new Set<string>(),
})

export const COMPANION_OPEN_MODES = Object.freeze(['auto', 'split', 'fullscreen'] as const)
export const COMPANION_HOST_SETTINGS = Object.freeze([
  'auto', 'tmux', 'zellij', 'wezterm', 'tern', 'rex', 'herdr-app',
] as const)

export const COMPANION_DISABLED_PANELS_MAX_ENTRIES = 128
export const COMPANION_DISABLED_PANELS_MAX_BYTES = 8192

const BUILTIN_PANEL_IDS: ReadonlySet<string> = new Set(['terminal', 'job', 'subagent', 'side'])
const PLUGIN_PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const UNSAFE_CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/u

function hasUnsafeControlChars(value: string): boolean {
  return UNSAFE_CONTROL_CHARS.test(value)
}

/**
 * Whether `id` is one of the four built-in panel ids or a canonical encoded
 * plugin id (`ext:<owner>/<id>`). Control characters are rejected before and
 * after URI decoding so a persisted value can never carry terminal controls.
 */
export function isCanonicalCompanionPanelId(id: string): boolean {
  if (BUILTIN_PANEL_IDS.has(id)) return true
  if (!id.startsWith('ext:') || hasUnsafeControlChars(id)) return false
  const segments = id.slice('ext:'.length).split('/')
  if (segments.length !== 2) return false
  const [encodedOwner, encodedId] = segments
  if (encodedOwner === undefined || encodedId === undefined || encodedOwner === '' || encodedId === '') return false
  let owner: string
  let decodedId: string
  try {
    owner = decodeURIComponent(encodedOwner)
    decodedId = decodeURIComponent(encodedId)
  } catch {
    return false
  }
  if (hasUnsafeControlChars(owner) || hasUnsafeControlChars(decodedId)) return false
  return PLUGIN_PANEL_ID_PATTERN.test(decodedId)
}

/** Parse the comma-separated opt-out list, ignoring malformed tokens. */
export function parseDisabledPanels(raw: string | undefined): ReadonlySet<string> {
  const parsed = new Set<string>()
  if (raw === undefined) return parsed
  for (const token of raw.split(',')) {
    const trimmed = token.trim()
    if (trimmed !== '' && isCanonicalCompanionPanelId(trimmed)) parsed.add(trimmed)
  }
  return parsed
}

/** Canonicalize and cap the opt-out list before a write. */
export function serializeDisabledPanels(ids: Iterable<string>): string {
  const canonical = new Set<string>()
  for (const raw of ids) {
    const trimmed = raw.trim()
    if (trimmed !== '' && isCanonicalCompanionPanelId(trimmed)) canonical.add(trimmed)
  }
  const serialized = Array.from(canonical).sort().join(',')
  if (canonical.size > COMPANION_DISABLED_PANELS_MAX_ENTRIES) {
    throw new RangeError(`companionDisabledPanels exceeds ${COMPANION_DISABLED_PANELS_MAX_ENTRIES} entries`)
  }
  if (Buffer.byteLength(serialized, 'utf8') > COMPANION_DISABLED_PANELS_MAX_BYTES) {
    throw new RangeError(`companionDisabledPanels exceeds ${COMPANION_DISABLED_PANELS_MAX_BYTES} bytes`)
  }
  return serialized
}

export function isPanelSplitEnabled(settings: CompanionSettings, panelId: string): boolean {
  return !settings.disabledPanels.has(panelId)
}

function parseIntegerInRange(raw: string | undefined, min: number, max: number, fallback: number): number {
  const trimmed = raw?.trim()
  if (trimmed === undefined || !/^\d+$/.test(trimmed)) return fallback
  const value = Number(trimmed)
  return value >= min && value <= max ? value : fallback
}

export function parseCompanionSettings(doc?: Partial<TuiSettingsDoc>): CompanionSettings {
  const mode = doc?.companionOpenMode
  const host = doc?.companionHost
  return {
    openMode: (COMPANION_OPEN_MODES as readonly string[]).includes(mode as string)
      ? mode as CompanionOpenMode
      : COMPANION_SETTINGS_DEFAULTS.openMode,
    host: (COMPANION_HOST_SETTINGS as readonly string[]).includes(host as string)
      ? host as CompanionHostSetting
      : COMPANION_SETTINGS_DEFAULTS.host,
    minColumns: parseIntegerInRange(
      doc?.companionMinColumns,
      80,
      300,
      COMPANION_SETTINGS_DEFAULTS.minColumns,
    ),
    splitPercent: parseIntegerInRange(
      doc?.companionSplitPercent,
      25,
      65,
      COMPANION_SETTINGS_DEFAULTS.splitPercent,
    ),
    disabledPanels: parseDisabledPanels(doc?.companionDisabledPanels),
  }
}
