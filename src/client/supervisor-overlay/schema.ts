/**
 * Managed supervisor fast-startup overlay schema, canonical serialization and
 * read-only on-disk inspection. This module is the single format authority
 * shared by the projection producer and the Program Resume verifier; it has no
 * repository dependencies beyond Node built-ins.
 *
 * @module @xmoon76/dsh-pi-tui/client/supervisor-overlay/schema
 */

import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'

export const SUPERVISOR_OVERLAY_SCHEMA_VERSION = 1 as const
export const MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES = 512 * 1024
export const MANAGED_FAST_RETRY_HINT = 'If this launch used fast startup, retry with: dsh-pi-ctl --no-fast (keeping your original arguments).'

/** Rows a managed disabled-only overlay may never touch. */
export const STARTUP_ROW_IDS: ReadonlySet<string> = new Set(['tui-startup', 'pi-tui-daemon-launcher'])

export interface ManagedSupervisorOverlayEntry {
  readonly id: string
  readonly name: string
  readonly disabled: true
  /** Clears a group carrier flag so the Loader honors `disabled`. */
  readonly group?: false
}

export type ManagedOverlayFileFailureReason =
  | 'invalid-path'
  | 'invalid-filename'
  | 'unsafe-permissions'
  | 'not-regular-file'
  | 'read-failed'
  | 'empty'
  | 'oversize'
  | 'invalid-content'

export type ManagedOverlayFileInspection =
  | {
      readonly ok: true
      readonly path: string
      readonly content: string
      readonly entries: readonly ManagedSupervisorOverlayEntry[]
    }
  | {
      readonly ok: false
      readonly looksManaged: boolean
      readonly reason: ManagedOverlayFileFailureReason
    }

const FILENAME_PATTERN = /^overlay-[0-9a-f]{16}\.json$/u
const CONTROL_TEXT = /[\u0000-\u001F\u007F-\u009F]/u
const ENTRY_KEYS = new Set(['id', 'name', 'disabled', 'group'])

function controlFreeAbsolutePath(filePath: string): boolean {
  return isAbsolute(filePath) && !CONTROL_TEXT.test(filePath)
}

/** Build the content-addressed managed overlay filename. */
export function managedOverlayFilename(content: string): string {
  return `overlay-${createHash('sha256').update(content).digest('hex').slice(0, 16)}.json`
}

/** Whether a filename is the managed overlay form. */
export function isManagedOverlayFilename(filename: string): boolean {
  return FILENAME_PATTERN.test(filename)
}

function normalizeManagedOverlayEntries(
  entries: readonly ManagedSupervisorOverlayEntry[],
): ManagedSupervisorOverlayEntry[] {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('managed overlay entries must be a non-empty array')
  const seen = new Set<string>()
  const normalized: ManagedSupervisorOverlayEntry[] = []
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('managed overlay entry must be an object')
    }
    const record = entry as unknown as Record<string, unknown>
    if (Object.keys(record).some(key => !ENTRY_KEYS.has(key))) {
      throw new Error('managed overlay entry must contain only id, name, disabled and optional group')
    }
    const { id, name, disabled, group } = record
    if (typeof id !== 'string' || id === '') throw new Error('managed overlay entry id must be a non-empty string')
    if (STARTUP_ROW_IDS.has(id)) throw new Error(`managed overlay must not touch startup row: ${id}`)
    if (typeof name !== 'string' || name === '') throw new Error('managed overlay entry name must be a non-empty string')
    if (disabled !== true) throw new Error('managed overlay entry disabled must be true')
    if (group !== undefined && group !== false) throw new Error('managed overlay entry group must be false')
    if (seen.has(id)) throw new Error(`duplicate managed overlay entry id: ${id}`)
    seen.add(id)
    normalized.push(group === false ? { id, name, disabled: true, group: false } : { id, name, disabled: true })
  }
  normalized.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  return normalized
}

/** Serialize the canonical disabled-only overlay bytes. */
export function serializeCanonicalManagedOverlay(entries: readonly ManagedSupervisorOverlayEntry[]): string {
  return `${JSON.stringify(normalizeManagedOverlayEntries(entries))}\n`
}

/**
 * Parse and validate one strict disabled-only canonical overlay document.
 * Any non-canonical ordering/keying/whitespace, extra field, enabling row,
 * duplicate id or startup-row touch is rejected.
 */
export function parseCanonicalManagedOverlay(content: string): readonly ManagedSupervisorOverlayEntry[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    throw new Error('managed overlay must be valid canonical JSON')
  }
  if (!Array.isArray(parsed)) throw new Error('managed overlay entries must be a non-empty array')
  const normalized = normalizeManagedOverlayEntries(parsed as readonly ManagedSupervisorOverlayEntry[])
  if (`${JSON.stringify(normalized)}\n` !== content) {
    throw new Error('managed overlay content must use canonical serialization')
  }
  return normalized
}

function failure(
  looksManaged: boolean,
  reason: ManagedOverlayFileFailureReason,
): Extract<ManagedOverlayFileInspection, { readonly ok: false }> {
  return { ok: false, looksManaged, reason }
}

function writableByGroupOrOther(stat: { readonly mode: number }): boolean {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return false
  return (stat.mode & 0o022) !== 0
}

/**
 * Whether a path is an absolute control-free managed-filename path naming a
 * regular file that no POSIX group/other user may write, with a bounded size.
 * It never reads file content, so symlinked dotfiles and group-readable
 * files are allowed.
 */
export function isSafeManagedOverlayPath(filePath: string): boolean {
  if (!controlFreeAbsolutePath(filePath) || !isManagedOverlayFilename(basename(filePath))) return false
  let fileStat
  try {
    fileStat = statSync(filePath)
  } catch {
    return false
  }
  if (!fileStat.isFile() || writableByGroupOrOther(fileStat)) return false
  return fileStat.size > 0 && fileStat.size <= MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES
}

/**
 * Inspect one managed overlay path without writing anything. The file is a
 * control-free absolute managed-filename path, a regular readable file, not
 * group/world-writable on POSIX, bounded in size, and strictly canonical
 * disabled-only JSON that never touches a startup row.
 */
export function inspectManagedSupervisorOverlayFile(filePath: string): ManagedOverlayFileInspection {
  if (!controlFreeAbsolutePath(filePath)) return failure(false, 'invalid-path')
  if (!isManagedOverlayFilename(basename(filePath))) return failure(false, 'invalid-filename')
  let fileStat
  try {
    fileStat = statSync(filePath)
  } catch {
    return failure(true, 'read-failed')
  }
  if (!fileStat.isFile()) return failure(true, 'not-regular-file')
  if (writableByGroupOrOther(fileStat)) return failure(true, 'unsafe-permissions')
  if (fileStat.size === 0) return failure(true, 'empty')
  if (fileStat.size > MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES) return failure(true, 'oversize')
  let rawBytes: Buffer
  try {
    rawBytes = readFileSync(filePath)
  } catch {
    return failure(true, 'read-failed')
  }
  if (rawBytes.byteLength === 0) return failure(true, 'empty')
  if (rawBytes.byteLength > MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES) return failure(true, 'oversize')
  const content = rawBytes.toString('utf8')
  let entries: readonly ManagedSupervisorOverlayEntry[]
  try {
    entries = parseCanonicalManagedOverlay(content)
  } catch {
    return failure(true, 'invalid-content')
  }
  return { ok: true, path: filePath, content, entries }
}
