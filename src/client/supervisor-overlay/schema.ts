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

export interface ParsedManagedOverlayFilename {
  readonly schemaVersion: 1
  readonly dshVersion: string
  readonly pituiVersion: string
  readonly sha256: string
}

export type ManagedOverlayFileInspection =
  | {
      readonly ok: true
      readonly path: string
      readonly dshVersion: string
      readonly pituiVersion: string
      readonly sha256: string
      readonly content: string
      readonly entries: readonly ManagedSupervisorOverlayEntry[]
    }
  | {
      readonly ok: false
      readonly looksManaged: boolean
      readonly reason:
        | 'invalid-path'
        | 'not-managed-namespace'
        | 'invalid-filename'
        | 'version-mismatch'
        | 'unsafe-permissions'
        | 'symlink-or-non-regular'
        | 'read-failed'
        | 'oversize'
        | 'invalid-canonical-content'
        | 'digest-mismatch'
    }

const VERSION_SEGMENT = '[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?'
const VERSION_TOKEN = new RegExp(`^${VERSION_SEGMENT}$`, 'u')
const FILENAME_PATTERN = new RegExp(
  `^v1-dsh-(${VERSION_SEGMENT})-pitui-(${VERSION_SEGMENT})-([0-9a-f]{64})\\.json$`,
  'u',
)
const SHA256_PATTERN = /^[0-9a-f]{64}$/u
const CONTROL_TEXT = /[\u0000-\u001F\u007F-\u009F]/u
const MAX_VERSION_LENGTH = 64

function versionTokenAdmitted(value: string): boolean {
  return value.length > 0 && value.length <= MAX_VERSION_LENGTH && VERSION_TOKEN.test(value)
}

function controlFreeAbsolutePath(filePath: string): boolean {
  return isAbsolute(filePath) && !CONTROL_TEXT.test(filePath)
}

/** Build the rigid managed overlay filename from its exact identities. */
export function formatManagedOverlayFilename(dshVersion: string, pituiVersion: string, sha256: string): string {
  if (!versionTokenAdmitted(dshVersion)) throw new Error(`invalid managed overlay dsh version: ${JSON.stringify(dshVersion)}`)
  if (!versionTokenAdmitted(pituiVersion)) throw new Error(`invalid managed overlay pitui version: ${JSON.stringify(pituiVersion)}`)
  if (!SHA256_PATTERN.test(sha256)) throw new Error('invalid managed overlay sha256 digest')
  return `v1-dsh-${dshVersion}-pitui-${pituiVersion}-${sha256}.json`
}

/** Parse the exact managed overlay filename, or undefined for any other name. */
export function parseManagedOverlayFilename(filename: string): ParsedManagedOverlayFilename | undefined {
  const match = FILENAME_PATTERN.exec(filename)
  if (match === null) return undefined
  const dshVersion = match[1]
  const pituiVersion = match[2]
  const sha256 = match[3]
  if (dshVersion === undefined || pituiVersion === undefined || sha256 === undefined) return undefined
  if (!versionTokenAdmitted(dshVersion) || !versionTokenAdmitted(pituiVersion)) return undefined
  return { schemaVersion: 1, dshVersion, pituiVersion, sha256 }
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

/** Lowercase 64-hex SHA-256 over the exact bytes. */
export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * Parse and validate the exact canonical managed overlay JSON. Any whitespace,
 * key-order, extra-field, duplicate-id or sort-order drift is rejected.
 */
export function parseCanonicalManagedOverlay(rawText: string): readonly ManagedSupervisorOverlayEntry[] | undefined {
  if (Buffer.byteLength(rawText, 'utf8') > MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined
  const entries: ManagedSupervisorOverlayEntry[] = []
  let previousId: string | undefined
  for (const item of parsed) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
    const record = item as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length !== 3
      || !Object.hasOwn(record, 'id') || !Object.hasOwn(record, 'name') || !Object.hasOwn(record, 'disabled')) {
      return undefined
    }
    const { id, name, disabled } = record
    if (typeof id !== 'string' || id === '') return undefined
    if (typeof name !== 'string' || name === '') return undefined
    if (disabled !== true) return undefined
    if (previousId !== undefined && !(previousId < id)) return undefined
    previousId = id
    entries.push({ id, name, disabled: true })
  }
  if (rawText !== serializeCanonicalManagedOverlay(entries)) return undefined
  return entries
}

function failure(
  looksManaged: boolean,
  reason: Extract<ManagedOverlayFileInspection, { readonly ok: false }>['reason'],
): Extract<ManagedOverlayFileInspection, { readonly ok: false }> {
  return { ok: false, looksManaged, reason }
}

/**
 * Inspect one managed overlay path without writing anything. Every failure
 * mode of the on-disk security contract is rejected fail-closed.
 */
export function inspectManagedSupervisorOverlayFile(
  filePath: string,
  expected?: { readonly dshVersion?: string; readonly pituiVersion?: string; readonly sha256?: string },
): ManagedOverlayFileInspection {
  if (!controlFreeAbsolutePath(filePath)) return failure(false, 'invalid-path')
  if (!hasManagedOverlayNamespace(filePath)) return failure(false, 'not-managed-namespace')
  const parsed = parseManagedOverlayFilename(basename(filePath))
  if (parsed === undefined) return failure(true, 'invalid-filename')
  if (expected?.dshVersion !== undefined && parsed.dshVersion !== expected.dshVersion) {
    return failure(true, 'version-mismatch')
  }
  if (expected?.pituiVersion !== undefined && parsed.pituiVersion !== expected.pituiVersion) {
    return failure(true, 'version-mismatch')
  }
  if (expected?.sha256 !== undefined && parsed.sha256 !== expected.sha256) {
    return failure(true, 'digest-mismatch')
  }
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
  const checkOwnerAndMode = (stat: { readonly uid: number; readonly mode: number }): boolean => {
    if (process.platform === 'win32' || typeof process.getuid !== 'function') return true
    return stat.uid === process.getuid() && (stat.mode & 0o077) === 0
  }
  if (!checkOwnerAndMode(fileStat) || !checkOwnerAndMode(v1DirStat)
    || !checkOwnerAndMode(overlaysDirStat) || !checkOwnerAndMode(ctlDirStat)) {
    return failure(true, 'unsafe-permissions')
  }
  if (fileStat.size > MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES) return failure(true, 'oversize')
  let fd: number | undefined
  let rawBytes: Buffer
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = fstatSync(fd)
    if (!opened.isFile()) return failure(true, 'symlink-or-non-regular')
    if (!checkOwnerAndMode(opened)) return failure(true, 'unsafe-permissions')
    if (opened.size > MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES) return failure(true, 'oversize')
    rawBytes = readFileSync(fd)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ELOOP') return failure(true, 'symlink-or-non-regular')
    return failure(true, 'read-failed')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  if (rawBytes.length > MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES) return failure(true, 'oversize')
  if (sha256Hex(rawBytes) !== parsed.sha256) return failure(true, 'digest-mismatch')
  const rawText = rawBytes.toString('utf8')
  const entries = parseCanonicalManagedOverlay(rawText)
  if (entries === undefined) return failure(true, 'invalid-canonical-content')
  return {
    ok: true,
    path: filePath,
    dshVersion: parsed.dshVersion,
    pituiVersion: parsed.pituiVersion,
    sha256: parsed.sha256,
    content: rawText,
    entries,
  }
}
