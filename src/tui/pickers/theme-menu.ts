import type { ThemeRegistry } from '../../extension/internal/theme-registry.ts'
import { themePickerRows } from '../../app/surface/theme-selection.ts'
import { normalizePersistedTheme } from '../../domain/display/theme-selection.ts'

/** The FRIENDLY display name of one persisted/selectable theme value:
 * builtins as-is, `file:X` → X, `custom:X` → X, a LIVE `plugin:…` → its
 * contribution name (a gone plugin's value falls back to the raw value —
 * it IS a broken state, and hiding it would make the picker lie). The
 * persisted value is normalized FIRST (a legacy `custom:X` becomes the
 * `file:X` row), so the label matches the row the current selection
 * points at. This is display-only — never an identity. */
export function themeDisplayName(value: string | undefined, themes: ThemeRegistry | undefined): string {
  const normalized = normalizePersistedTheme(value)
  const rows = themePickerRows(themes)
  const current = rows.find(row => row.value === normalized)
  if (current !== undefined) return current.displayName
  if (normalized === 'auto' || normalized === 'dark' || normalized === 'light') return normalized
  if (normalized.startsWith('file:')) return normalized.slice('file:'.length)
  // A plugin value whose source is gone: show the value itself — the
  // picker must never claim a live selection that does not exist.
  return normalized
}
