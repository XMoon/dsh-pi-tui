/**
 * Pure parsing of the four concentrated companion-pane preferences. Stored
 * values are strings (the profile preferences are string scalars); invalid
 * or out-of-range values fail closed to the documented defaults.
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
}

export const COMPANION_SETTINGS_DEFAULTS: CompanionSettings = Object.freeze({
  openMode: 'auto',
  host: 'auto',
  minColumns: 120,
  splitPercent: 45,
})

const OPEN_MODES: readonly CompanionOpenMode[] = ['auto', 'split', 'fullscreen']
const HOST_SETTINGS: readonly CompanionHostSetting[] = [
  'auto', 'tmux', 'zellij', 'wezterm', 'tern', 'rex', 'herdr-app',
]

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
    openMode: OPEN_MODES.includes(mode as CompanionOpenMode)
      ? mode as CompanionOpenMode
      : COMPANION_SETTINGS_DEFAULTS.openMode,
    host: HOST_SETTINGS.includes(host as CompanionHostSetting)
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
  }
}
