/**
 * Managed supervisor fast-startup overlay schema, canonical serialization and
 * read-only on-disk inspection. This module is the single format authority
 * shared by the projection producer and the Program Resume verifier; it has no
 * repository dependencies beyond Node built-ins.
 *
 * @module @xmoon76/dsh-pi-tui/client/supervisor-overlay/schema
 */

import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute } from 'node:path'

export const SUPERVISOR_OVERLAY_SCHEMA_VERSION = 1 as const
export const SUPERVISOR_OVERLAY_NAMESPACE_SEGMENTS = ['dsh-pi-ctl', 'startup-overlays', 'v1'] as const
export const MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES = 512 * 1024
export const MANAGED_FAST_RETRY_HINT = 'If this launch used fast startup, retry with: dsh-pi-ctl --no-fast (keeping your original arguments).'

export interface ManagedSupervisorOverlayEntry {
  readonly id: string
  readonly name: string
  readonly disabled: true
}

export type ManagedOverlayFileInspection =
  | {
      readonly ok: true
      readonly path: string
      readonly content: string
    }
  | {
      readonly ok: false
      readonly looksManaged: boolean
      readonly reason:
        | 'invalid-path'
        | 'not-managed-namespace'
        | 'invalid-filename'
        | 'unsafe-permissions'
        | 'symlink-or-non-regular'
        | 'read-failed'
        | 'empty'
        | 'oversize'
    }

const FILENAME_PATTERN = /^overlay-[0-9a-f]{16}\.json$/u
const CONTROL_TEXT = /[\u0000-\u001F\u007F-\u009F]/u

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

/** Whether a path sits directly inside the private managed overlay namespace. */
export function hasManagedOverlayNamespace(filePath: string): boolean {
  if (!controlFreeAbsolutePath(filePath)) return false
  const v1Dir = dirname(filePath)
  const overlaysDir = dirname(v1Dir)
  const ctlDir = dirname(overlaysDir)
  return basename(v1Dir) === 'v1'
    && basename(overlaysDir) === 'startup-overlays'
    && basename(ctlDir) === 'dsh-pi-ctl'
}

/** Serialize the canonical disabled-only overlay bytes. */
export function serializeCanonicalManagedOverlay(entries: readonly ManagedSupervisorOverlayEntry[]): string {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('managed overlay entries must be a non-empty array')
  const seen = new Set<string>()
  const normalized: ManagedSupervisorOverlayEntry[] = []
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('managed overlay entry must be an object')
    }
    const { id, name, disabled } = entry as { readonly id?: unknown; readonly name?: unknown; readonly disabled?: unknown }
    if (typeof id !== 'string' || id === '') throw new Error('managed overlay entry id must be a non-empty string')
    if (typeof name !== 'string' || name === '') throw new Error('managed overlay entry name must be a non-empty string')
    if (disabled !== true) throw new Error('managed overlay entry disabled must be true')
    if (seen.has(id)) throw new Error(`duplicate managed overlay entry id: ${id}`)
    seen.add(id)
    normalized.push({ id, name, disabled: true })
  }
  normalized.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  return `${JSON.stringify(normalized)}\n`
}

function failure(
  looksManaged: boolean,
  reason: Extract<ManagedOverlayFileInspection, { readonly ok: false }>['reason'],
): Extract<ManagedOverlayFileInspection, { readonly ok: false }> {
  return { ok: false, looksManaged, reason }
}

function checkOwnerAndMode(stat: { readonly uid: number; readonly mode: number }, forbiddenBits: number): boolean {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return true
  return stat.uid === process.getuid() && (stat.mode & forbiddenBits) === 0
}

function inspectManagedOverlayPath(
  filePath: string,
): { readonly ok: true } | Extract<ManagedOverlayFileInspection, { readonly ok: false }> {
  if (!controlFreeAbsolutePath(filePath)) return failure(false, 'invalid-path')
  if (!hasManagedOverlayNamespace(filePath)) return failure(false, 'not-managed-namespace')
  if (!isManagedOverlayFilename(basename(filePath))) return failure(true, 'invalid-filename')
  const v1Dir = dirname(filePath)
  const overlaysDir = dirname(v1Dir)
  const ctlDir = dirname(overlaysDir)
  let fileStat
  let v1DirStat
  let overlaysDirStat
  let ctlDirStat
  try {
    fileStat = lstatSync(filePath)
    v1DirStat = lstatSync(v1Dir)
    overlaysDirStat = lstatSync(overlaysDir)
    ctlDirStat = lstatSync(ctlDir)
  } catch {
    return failure(true, 'read-failed')
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) return failure(true, 'symlink-or-non-regular')
  if (!v1DirStat.isDirectory() || v1DirStat.isSymbolicLink()) return failure(true, 'symlink-or-non-regular')
  if (!overlaysDirStat.isDirectory() || overlaysDirStat.isSymbolicLink()) return failure(true, 'symlink-or-non-regular')
  if (!ctlDirStat.isDirectory() || ctlDirStat.isSymbolicLink()) return failure(true, 'symlink-or-non-regular')
  try {
    if (realpathSync(filePath) !== filePath) return failure(true, 'symlink-or-non-regular')
  } catch {
    return failure(true, 'read-failed')
  }
  if (!checkOwnerAndMode(fileStat, 0o077)
    || !checkOwnerAndMode(v1DirStat, 0o077)
    || !checkOwnerAndMode(overlaysDirStat, 0o077)
    || !checkOwnerAndMode(ctlDirStat, 0o022)) {
    return failure(true, 'unsafe-permissions')
  }
  if (fileStat.size === 0) return failure(true, 'empty')
  if (fileStat.size > MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES) return failure(true, 'oversize')
  return { ok: true }
}

/**
 * Whether a path satisfies the managed overlay namespace, filename, directory
 * and file metadata contract without reading or hashing the file content.
 */
export function isSafeManagedOverlayPath(filePath: string): boolean {
  return inspectManagedOverlayPath(filePath).ok
}

/**
 * Inspect one managed overlay path without writing anything. Every failure
 * mode of the on-disk security contract is rejected fail-closed. Content is
 * returned raw; the verifier compares it directly with the live projection.
 */
export function inspectManagedSupervisorOverlayFile(filePath: string): ManagedOverlayFileInspection {
  const checked = inspectManagedOverlayPath(filePath)
  if (!checked.ok) return checked
  let fd: number | undefined
  let rawBytes: Buffer
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = fstatSync(fd)
    if (!opened.isFile()) return failure(true, 'symlink-or-non-regular')
    if (!checkOwnerAndMode(opened, 0o077)) return failure(true, 'unsafe-permissions')
    if (opened.size === 0) return failure(true, 'empty')
    if (opened.size > MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES) return failure(true, 'oversize')
    rawBytes = readFileSync(fd)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ELOOP') return failure(true, 'symlink-or-non-regular')
    return failure(true, 'read-failed')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  if (rawBytes.length === 0) return failure(true, 'empty')
  if (rawBytes.length > MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES) return failure(true, 'oversize')
  return { ok: true, path: filePath, content: rawBytes.toString('utf8') }
}
