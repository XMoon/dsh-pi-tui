/**
 * The Client-local 0600 remote credential cache.
 *
 * Fixed location: `${dshHome}/pi-tui-remote/credentials.json`. The dedicated
 * directory is private (0700) and the file is owner-only (0600); the existing
 * DSH home is never chmod-ed. Every write goes through the official
 * `@deepseek-ai/dsh-atomic-write` `withFileLock` resolved from the installed
 * DSH anchor, then an exclusive same-directory temp file + fsync + atomic
 * rename. The cache is a map keyed by canonical trailing-slash base URL, and
 * every conditional write compares the starting `revision` while holding the
 * lock. Network waits never hold this lock.
 *
 * @module @xmoon76/dsh-pi-tui/app/remote-process/remote-credential-store
 */

import { randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ensureWin32PrivateDirectory,
  win32BridgeDiagnostic,
  win32BridgeDiagnosticText,
  win32PrivateDirectoryStatus,
  win32PrivateFileStatus,
} from '../../runtime/native-process/win32.ts'

/** The dedicated directory below the official DSH home. */
export const REMOTE_CREDENTIALS_DIRECTORY = 'pi-tui-remote'
/** The one credential cache file name. */
export const REMOTE_CREDENTIALS_FILE = 'credentials.json'
/** Hard byte cap for the whole credential cache. */
export const REMOTE_CREDENTIALS_MAX_BYTES = 64 * 1024

const MAX_COOKIE_CHARS = 32 * 1024
const MAX_REVISION_CHARS = 1024
const RECORD_KEYS = ['cookie', 'expiresAtMs', 'maxAgeMs', 'updatedAtMs', 'revision'] as const
const RECORD_KEYS_SORTED = [...RECORD_KEYS].sort()
const WINDOWS_RENAME_RETRY_INITIAL_MS = 20
const WINDOWS_RENAME_RETRY_MAX_MS = 200
const WINDOWS_RENAME_RETRY_LIMIT = 8
const WINDOWS_TRANSIENT_RENAME_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM'])

/** The stable error codes of the private credential store. */
export type RemoteCredentialStoreErrorCode =
  | 'REMOTE_CREDENTIALS_UNSAFE'
  | 'REMOTE_CREDENTIALS_MALFORMED'
  | 'REMOTE_CREDENTIALS_LIMIT'
  | 'REMOTE_CREDENTIALS_LOCK'
  | 'REMOTE_CREDENTIALS_IO'

/** A sanitized credential-store failure: never carries a cookie or token. */
export class RemoteCredentialStoreError extends Error {
  readonly code: RemoteCredentialStoreErrorCode

  constructor(code: RemoteCredentialStoreErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'RemoteCredentialStoreError'
    this.code = code
  }
}

/** One cached remote Host credential. `cookie` is the opaque `name=value` pair. */
export interface RemoteCredentialRecord {
  readonly cookie: string
  readonly expiresAtMs: number
  readonly maxAgeMs: number
  readonly updatedAtMs: number
  /** Unguessable per-write revision used for conditional commits. */
  readonly revision: string
}

/** The fields a caller supplies for one commit; the store mints the revision. */
export interface RemoteCredentialFields {
  readonly cookie: string
  readonly expiresAtMs: number
  readonly maxAgeMs: number
  readonly updatedAtMs: number
}

/** The expected current entry state for one conditional commit. */
export type RemoteCredentialExpectation =
  | { readonly kind: 'absent' }
  | { readonly kind: 'revision'; readonly revision: string }

/** What one conditional commit observed inside the lock. */
export type RemoteCredentialCommitResult =
  | { readonly saved: true; readonly entry: RemoteCredentialRecord }
  | { readonly saved: false; readonly reason: 'exists' | 'removed' | 'changed' }

/** Options for the credential store or its convenience operations. */
export interface RemoteCredentialStoreOptions {
  /** Installed `@deepseek-ai/dsh/package.json` anchor. */
  readonly dshAnchor: string
  /**
   * Optional resolved DSH home for tests. Production omits it and the official
   * `resolveDshHome()` from the anchor is used.
   */
  readonly dshHome?: string
  /** Cancellation for lock acquisition and atomic write waits. */
  readonly signal?: AbortSignal
}

interface AtomicWriteModuleLike {
  readonly withFileLock: <T>(
    filename: string,
    operation: () => Promise<T>,
    options?: { readonly signal?: AbortSignal; readonly waitMs?: number },
  ) => Promise<T>
}

interface HomePathsModuleLike {
  readonly resolveDshHome: () => string
}

const atomicWriteCache = new Map<string, Promise<AtomicWriteModuleLike>>()
const homePathsCache = new Map<string, Promise<HomePathsModuleLike>>()

function loadOfficialAtomicWrite(dshAnchor: string): Promise<AtomicWriteModuleLike> {
  let realAnchor: string
  try {
    realAnchor = realpathSync(dshAnchor)
  } catch (error) {
    return Promise.reject(new RemoteCredentialStoreError(
      'REMOTE_CREDENTIALS_IO',
      'remote credential store: the installed DSH anchor is not readable',
      error,
    ))
  }
  let pending = atomicWriteCache.get(realAnchor)
  if (pending === undefined) {
    pending = (async () => {
      const requireFromDsh = createRequire(realAnchor)
      const resolved = requireFromDsh.resolve('@deepseek-ai/dsh-atomic-write')
      const loaded = await import(pathToFileURL(resolved).href) as Partial<AtomicWriteModuleLike>
      if (typeof loaded.withFileLock !== 'function') {
        throw new RemoteCredentialStoreError(
          'REMOTE_CREDENTIALS_IO',
          'remote credential store: the installed atomic-write package has no withFileLock',
        )
      }
      return { withFileLock: loaded.withFileLock.bind(loaded) }
    })()
    // Keep the failed promise observed and cached: a missing installation must
    // fail closed without repeated import attempts on the same anchor.
    pending.catch(() => {})
    atomicWriteCache.set(realAnchor, pending)
  }
  return pending
}

function loadOfficialHomePaths(dshAnchor: string): Promise<HomePathsModuleLike> {
  let realAnchor: string
  try {
    realAnchor = realpathSync(dshAnchor)
  } catch (error) {
    return Promise.reject(new RemoteCredentialStoreError(
      'REMOTE_CREDENTIALS_IO',
      'remote credential store: the installed DSH anchor is not readable',
      error,
    ))
  }
  let pending = homePathsCache.get(realAnchor)
  if (pending === undefined) {
    pending = (async () => {
      const requireFromDsh = createRequire(realAnchor)
      const resolved = requireFromDsh.resolve('@deepseek-ai/dsh-home-paths')
      const loaded = await import(pathToFileURL(resolved).href) as Partial<HomePathsModuleLike>
      if (typeof loaded.resolveDshHome !== 'function') {
        throw new RemoteCredentialStoreError(
          'REMOTE_CREDENTIALS_IO',
          'remote credential store: the installed home-paths package has no resolveDshHome',
        )
      }
      return { resolveDshHome: loaded.resolveDshHome.bind(loaded) }
    })()
    pending.catch(() => {})
    homePathsCache.set(realAnchor, pending)
  }
  return pending
}

/**
 * Validate and normalize one remote Host base URL. It must be an absolute
 * http(s) URL with no credentials, query, fragment or whitespace and ends in
 * a canonical trailing slash.
 */
export function canonicalRemoteBaseUrl(value: string): string {
  if (typeof value !== 'string' || value === '' || /[\u0000-\u0020\u007f]/u.test(value)) {
    throw new RemoteCredentialStoreError(
      'REMOTE_CREDENTIALS_MALFORMED',
      'remote credential store: baseUrl must be a non-empty HTTP(S) URL without whitespace',
    )
  }
  if (value.includes('?') || value.includes('#') || value.includes('@')) {
    throw new RemoteCredentialStoreError(
      'REMOTE_CREDENTIALS_MALFORMED',
      'remote credential store: baseUrl must not contain credentials, a query or a fragment',
    )
  }
  if (!/^https?:\/\//iu.test(value)) {
    throw new RemoteCredentialStoreError(
      'REMOTE_CREDENTIALS_MALFORMED',
      'remote credential store: baseUrl must be an absolute http(s) URL',
    )
  }
  let url: URL
  try {
    url = new URL(value)
  } catch (error) {
    throw new RemoteCredentialStoreError(
      'REMOTE_CREDENTIALS_MALFORMED',
      'remote credential store: baseUrl is malformed',
      error,
    )
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:')
    || url.hostname === ''
    || url.username !== ''
    || url.password !== ''
    || url.search !== ''
    || url.hash !== '') {
    throw new RemoteCredentialStoreError(
      'REMOTE_CREDENTIALS_MALFORMED',
      'remote credential store: baseUrl must be a canonical http(s) URL without credentials, query or fragment',
    )
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

/** Resolve the fixed credential cache path for one DSH home. */
export function remoteCredentialStorePath(dshHome: string): string {
  return join(dshHome, REMOTE_CREDENTIALS_DIRECTORY, REMOTE_CREDENTIALS_FILE)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeCookie(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_COOKIE_CHARS) return false
  if (/[\u0000-\u001f\u007f;]/u.test(value)) return false
  const at = value.indexOf('=')
  return at > 0 && at < value.length - 1
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRevision(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_REVISION_CHARS
    && !/[\u0000-\u0020\u007f]/u.test(value)
}

function validateRecordFields(candidate: Record<string, unknown>, label: string): RemoteCredentialFields {
  const { cookie, expiresAtMs, maxAgeMs, updatedAtMs } = candidate
  if (!isSafeCookie(cookie)) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', `${label}: invalid cookie field`)
  }
  if (!Number.isSafeInteger(expiresAtMs) || (expiresAtMs as number) < 0) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', `${label}: invalid expiresAtMs`)
  }
  if (!Number.isSafeInteger(maxAgeMs) || (maxAgeMs as number) <= 0) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', `${label}: invalid maxAgeMs`)
  }
  if (!isNonNegativeSafeInteger(updatedAtMs)) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', `${label}: invalid updatedAtMs`)
  }
  return { cookie, expiresAtMs: expiresAtMs as number, maxAgeMs: maxAgeMs as number, updatedAtMs: updatedAtMs as number }
}

function validateStoredRecord(value: unknown, key: string): RemoteCredentialRecord {
  if (!isRecord(value)) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', 'remote credential store: a record must be an object')
  }
  const keys = Object.keys(value).sort()
  if (keys.length !== RECORD_KEYS_SORTED.length || keys.some((candidate, index) => candidate !== RECORD_KEYS_SORTED[index])) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', 'remote credential store: a record has an unexpected shape')
  }
  const fields = validateRecordFields(value, 'remote credential store')
  if (!isRevision(value.revision)) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', 'remote credential store: invalid revision')
  }
  return { ...fields, revision: value.revision }
}

function parseStoreText(text: string): Map<string, RemoteCredentialRecord> {
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch (error) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', 'remote credential store: the cache is not valid JSON', error)
  }
  if (!isRecord(value)) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', 'remote credential store: the cache must be an object keyed by baseUrl')
  }
  const map = new Map<string, RemoteCredentialRecord>()
  for (const key of Object.keys(value)) {
    let canonical: string
    try {
      canonical = canonicalRemoteBaseUrl(key)
    } catch (error) {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', 'remote credential store: a cache key is not a canonical baseUrl', error)
    }
    if (canonical !== key) {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', 'remote credential store: a cache key is not a canonical baseUrl')
    }
    map.set(key, validateStoredRecord(value[key], key))
  }
  return map
}

function serializeStore(map: ReadonlyMap<string, RemoteCredentialRecord>): string {
  const object: Record<string, RemoteCredentialRecord> = {}
  for (const key of [...map.keys()].sort()) object[key] = map.get(key)!
  return `${JSON.stringify(object)}\n`
}

function posixUid(): number {
  const uid = process.getuid?.()
  if (uid === undefined) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the process user id is unavailable')
  }
  return uid
}

function assertPosixDirectory(info: Stats, label: string): void {
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', `remote credential store: ${label} must be a real directory`)
  }
  if (info.uid !== posixUid() || (info.mode & 0o777) !== 0o700) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', `remote credential store: ${label} must be owned by this user with mode 0700`)
  }
}

function assertWindowsPrivateDirectory(path: string, dshAnchor: string): void {
  const status = win32PrivateDirectoryStatus(path, dshAnchor)
  if (status === 'private') return
  if (status === 'unavailable') {
    throw new RemoteCredentialStoreError(
      'REMOTE_CREDENTIALS_IO',
      `remote credential store: the Windows native bridge is unavailable (${win32BridgeDiagnosticText() ?? 'NATIVE_UNAVAILABLE'})`,
      win32BridgeDiagnostic(),
    )
  }
  throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the private directory is not private')
}

function lstatStoreDirectory(directory: string, dshAnchor: string): 'missing' | 'ok' {
  let info: ReturnType<typeof lstatSync>
  try {
    info = lstatSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the private directory is not accessible', error)
  }
  if (process.platform === 'win32') assertWindowsPrivateDirectory(directory, dshAnchor)
  else assertPosixDirectory(info, 'the private directory')
  return 'ok'
}

function ensureStoreDirectory(dshHome: string, directory: string, dshAnchor: string): void {
  // The existing DSH home is never chmod-ed; create it recursively only when absent.
  try {
    lstatSync(dshHome)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the DSH home is not accessible', error)
    }
    try {
      mkdirSync(dshHome, { recursive: true })
    } catch (mkdirError) {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_IO', 'remote credential store: the DSH home could not be created', mkdirError)
    }
  }
  if (process.platform === 'win32') {
    try {
      ensureWin32PrivateDirectory(directory, dshAnchor)
    } catch (error) {
      if (win32BridgeDiagnosticText() !== undefined) {
        throw new RemoteCredentialStoreError(
          'REMOTE_CREDENTIALS_IO',
          `remote credential store: the Windows native bridge is unavailable (${win32BridgeDiagnosticText() ?? 'NATIVE_UNAVAILABLE'})`,
          error,
        )
      }
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the private directory could not be verified or created', error)
    }
    assertWindowsPrivateDirectory(directory, dshAnchor)
    return
  }
  let created = false
  try {
    mkdirSync(directory, { mode: 0o700 })
    created = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_IO', 'remote credential store: the private directory could not be created', error)
    }
  }
  if (created) {
    try {
      const info = lstatSync(directory)
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the created private directory is not a real directory')
      }
      if ((info.mode & 0o777) !== 0o700) chmodSync(directory, 0o700)
    } catch (error) {
      if (error instanceof RemoteCredentialStoreError) throw error
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_IO', 'remote credential store: the created private directory could not be verified', error)
    }
  }
  const info = lstatSync(directory)
  assertPosixDirectory(info, 'the private directory')
}

function readStoreTextIfPresent(filePath: string, dshAnchor: string): string | undefined {
  if (process.platform === 'win32') {
    const status = win32PrivateFileStatus(filePath, dshAnchor)
    if (status === 'missing') return undefined
    if (status === 'unavailable') {
      throw new RemoteCredentialStoreError(
        'REMOTE_CREDENTIALS_IO',
        `remote credential store: the cache is unavailable (${win32BridgeDiagnosticText() ?? 'NATIVE_UNAVAILABLE'})`,
        win32BridgeDiagnostic(),
      )
    }
    if (status !== 'private') {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the cache must be a private regular file')
    }
    let info: ReturnType<typeof lstatSync>
    try {
      info = lstatSync(filePath)
    } catch (error) {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the cache is not readable', error)
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the cache must be a regular file')
    }
    if (info.size > REMOTE_CREDENTIALS_MAX_BYTES) {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_LIMIT', 'remote credential store: the cache exceeds 64 KiB')
    }
    try {
      const text = readFileSync(filePath, 'utf8')
      if (Buffer.byteLength(text, 'utf8') > REMOTE_CREDENTIALS_MAX_BYTES) {
        throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_LIMIT', 'remote credential store: the cache exceeds 64 KiB')
      }
      return text
    } catch (error) {
      if (error instanceof RemoteCredentialStoreError) throw error
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the cache is not readable', error)
    }
  }
  let fd: number
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the cache is not readable without following a link', error)
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the cache must be a regular file')
    }
    if (info.uid !== posixUid() || (info.mode & 0o777) !== 0o600) {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the cache must be owned by this user with mode 0600')
    }
    if (info.size > REMOTE_CREDENTIALS_MAX_BYTES) {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_LIMIT', 'remote credential store: the cache exceeds 64 KiB')
    }
    try {
      const text = readFileSync(fd, 'utf8')
      if (Buffer.byteLength(text, 'utf8') > REMOTE_CREDENTIALS_MAX_BYTES) {
        throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_LIMIT', 'remote credential store: the cache exceeds 64 KiB')
      }
      return text
    } catch (error) {
      if (error instanceof RemoteCredentialStoreError) throw error
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the cache is not readable', error)
    }
  } finally {
    closeSync(fd)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function renameWindowsWithRetry(temp: string, target: string): Promise<void> {
  let delay = WINDOWS_RENAME_RETRY_INITIAL_MS
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(temp, target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!WINDOWS_TRANSIENT_RENAME_ERRORS.has(code ?? '') || attempt >= WINDOWS_RENAME_RETRY_LIMIT) throw error
      await sleep(delay)
      delay = Math.min(delay * 2, WINDOWS_RENAME_RETRY_MAX_MS)
    }
  }
}

async function writeStoreAtomically(
  filePath: string,
  text: string,
  dshAnchor: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  if (Buffer.byteLength(text, 'utf8') > REMOTE_CREDENTIALS_MAX_BYTES) {
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_LIMIT', 'remote credential store: the cache would exceed 64 KiB')
  }
  const temp = join(dirname(filePath), `.${REMOTE_CREDENTIALS_FILE}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  if (process.platform === 'win32') {
    const targetStatus = win32PrivateFileStatus(filePath, dshAnchor)
    if (targetStatus === 'unavailable') {
      throw new RemoteCredentialStoreError(
        'REMOTE_CREDENTIALS_IO',
        `remote credential store: the cache is unavailable (${win32BridgeDiagnosticText() ?? 'NATIVE_UNAVAILABLE'})`,
        win32BridgeDiagnostic(),
      )
    }
    if (targetStatus === 'unsafe') {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: refusing to overwrite an unsafe cache file')
    }
    let fd: number | undefined
    try {
      fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
      const tempStatus = win32PrivateFileStatus(temp, dshAnchor)
      if (tempStatus === 'unavailable') {
        throw new RemoteCredentialStoreError(
          'REMOTE_CREDENTIALS_IO',
          `remote credential store: the Windows native bridge is unavailable (${win32BridgeDiagnosticText() ?? 'NATIVE_UNAVAILABLE'})`,
          win32BridgeDiagnostic(),
        )
      }
      if (tempStatus !== 'private') {
        throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: the temp file did not inherit private permissions')
      }
      writeFileSync(fd, text, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      signal?.throwIfAborted()
      await renameWindowsWithRetry(temp, filePath)
    } catch (error) {
      if (error instanceof RemoteCredentialStoreError) throw error
      if (signal?.aborted === true) throw signal.reason ?? error
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_IO', 'remote credential store: the cache could not be written atomically', error)
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* already closed */ }
      }
      try { unlinkSync(temp) } catch { /* the rename consumed the temp */ }
    }
    return
  }
  let fd: number | undefined
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    fchmodSync(fd, 0o600)
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    signal?.throwIfAborted()
    renameSync(temp, filePath)
  } catch (error) {
    if (error instanceof RemoteCredentialStoreError) throw error
    if (signal?.aborted === true) throw signal.reason ?? error
    throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_IO', 'remote credential store: the cache could not be written atomically', error)
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* already closed */ }
    }
    try { unlinkSync(temp) } catch { /* the rename consumed the temp */ }
  }
}

/**
 * The Client-local private remote credential cache. Use
 * {@link createRemoteCredentialStore} or the exported convenience functions.
 */
export class RemoteCredentialStore {
  readonly dshAnchor: string
  private readonly dshHomeOverride: string | undefined
  private readonly signal: AbortSignal | undefined
  private pathsPromise: Promise<{ readonly dshHome: string; readonly directory: string; readonly file: string }> | undefined

  constructor(options: RemoteCredentialStoreOptions) {
    if (typeof options.dshAnchor !== 'string' || options.dshAnchor === '') {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_IO', 'remote credential store: dshAnchor is required')
    }
    this.dshAnchor = options.dshAnchor
    this.dshHomeOverride = options.dshHome
    this.signal = options.signal
  }

  /** Resolve and cache the fixed private paths from the official DSH home. */
  async resolve(): Promise<{ readonly dshHome: string; readonly directory: string; readonly file: string }> {
    if (this.pathsPromise === undefined) {
      this.pathsPromise = (async () => {
        let dshHome = this.dshHomeOverride
        if (dshHome === undefined) {
          const homePaths = await loadOfficialHomePaths(this.dshAnchor)
          dshHome = homePaths.resolveDshHome()
        }
        if (typeof dshHome !== 'string' || dshHome === '') {
          throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_IO', 'remote credential store: the resolved DSH home is empty')
        }
        const directory = join(dshHome, REMOTE_CREDENTIALS_DIRECTORY)
        return { dshHome, directory, file: join(directory, REMOTE_CREDENTIALS_FILE) }
      })()
      this.pathsPromise.catch(() => {})
    }
    return await this.pathsPromise
  }

  private async readMap(): Promise<Map<string, RemoteCredentialRecord>> {
    const { directory, file } = await this.resolve()
    if (lstatStoreDirectory(directory, this.dshAnchor) === 'missing') return new Map()
    const text = readStoreTextIfPresent(file, this.dshAnchor)
    return text === undefined ? new Map() : parseStoreText(text)
  }

  /** Lock-free read of one canonical base URL entry. */
  async read(baseUrl: string): Promise<RemoteCredentialRecord | undefined> {
    const key = canonicalRemoteBaseUrl(baseUrl)
    return (await this.readMap()).get(key)
  }

  /** Lock-free read of the complete cache (keys are canonical base URLs). */
  async readAll(): Promise<ReadonlyMap<string, RemoteCredentialRecord>> {
    return await this.readMap()
  }

  private async withLock<T>(operation: () => Promise<T>, signal: AbortSignal | undefined = this.signal): Promise<T> {
    const { file } = await this.resolve()
    const atomic = await loadOfficialAtomicWrite(this.dshAnchor)
    try {
      return await atomic.withFileLock(
        file,
        operation,
        signal === undefined ? undefined : { signal },
      )
    } catch (error) {
      if (error instanceof RemoteCredentialStoreError) throw error
      if (signal?.aborted === true) throw error
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_LOCK', 'remote credential store: the writer lock could not be acquired', error)
    }
  }

  /**
   * Conditionally commit one entry. The starting revision is compared while
   * holding the official cross-process lock; a changed/removed entry is never
   * overwritten or resurrected.
   */
  async commit(request: {
    readonly baseUrl: string
    readonly expected: RemoteCredentialExpectation
    readonly fields: RemoteCredentialFields
    readonly signal?: AbortSignal
  }): Promise<RemoteCredentialCommitResult> {
    const key = canonicalRemoteBaseUrl(request.baseUrl)
    if (request.expected.kind !== 'absent' && (request.expected.kind !== 'revision' || !isRevision(request.expected.revision))) {
      throw new RemoteCredentialStoreError('REMOTE_CREDENTIALS_MALFORMED', 'remote credential store: invalid expected revision')
    }
    const fields = validateRecordFields(request.fields as unknown as Record<string, unknown>, 'remote credential store')
    const { dshHome, directory, file } = await this.resolve()
    if (lstatStoreDirectory(directory, this.dshAnchor) === 'missing') {
      if (request.expected.kind === 'revision') return { saved: false, reason: 'removed' } as const
    }
    ensureStoreDirectory(dshHome, directory, this.dshAnchor)
    const signal = request.signal ?? this.signal
    return await this.withLock(async () => {
      const text = readStoreTextIfPresent(file, this.dshAnchor)
      const map = text === undefined ? new Map<string, RemoteCredentialRecord>() : parseStoreText(text)
      const current = map.get(key)
      if (request.expected.kind === 'absent') {
        if (current !== undefined) return { saved: false, reason: 'exists' } as const
      } else {
        if (current === undefined) return { saved: false, reason: 'removed' } as const
        if (current.revision !== request.expected.revision) return { saved: false, reason: 'changed' } as const
      }
      const entry: RemoteCredentialRecord = Object.freeze({
        cookie: fields.cookie,
        expiresAtMs: fields.expiresAtMs,
        maxAgeMs: fields.maxAgeMs,
        updatedAtMs: fields.updatedAtMs,
        revision: randomUUID(),
      })
      map.set(key, entry)
      await writeStoreAtomically(file, serializeStore(map), this.dshAnchor, signal)
      return { saved: true, entry } as const
    }, signal)
  }

  /**
   * Delete one exact entry. A genuine missing private directory is an
   * idempotent `absent` result and creates neither the directory nor a lock.
   */
  async delete(baseUrl: string): Promise<'removed' | 'absent'> {
    const key = canonicalRemoteBaseUrl(baseUrl)
    const { directory, file } = await this.resolve()
    if (lstatStoreDirectory(directory, this.dshAnchor) === 'missing') return 'absent'
    return await this.withLock(async () => {
      const text = readStoreTextIfPresent(file, this.dshAnchor)
      const map = text === undefined ? new Map<string, RemoteCredentialRecord>() : parseStoreText(text)
      if (!map.has(key)) return 'absent' as const
      map.delete(key)
      await writeStoreAtomically(file, serializeStore(map), this.dshAnchor, this.signal)
      return 'removed' as const
    })
  }

  /** Alias for the headless logout operation. */
  async logout(baseUrl: string): Promise<'removed' | 'absent'> {
    return await this.delete(baseUrl)
  }
}

/** Create the private credential store; the official DSH home is resolved lazily. */
export async function createRemoteCredentialStore(
  options: RemoteCredentialStoreOptions,
): Promise<RemoteCredentialStore> {
  const store = new RemoteCredentialStore(options)
  await store.resolve()
  return store
}

/** Lock-free read of one cached entry from a fixed store path. */
export async function readRemoteCredential(
  options: RemoteCredentialStoreOptions,
  baseUrl: string,
): Promise<RemoteCredentialRecord | undefined> {
  return await (await createRemoteCredentialStore(options)).read(baseUrl)
}

/** Conditionally commit one entry to a fixed store. */
export async function commitRemoteCredential(
  options: RemoteCredentialStoreOptions,
  request: {
    readonly baseUrl: string
    readonly expected: RemoteCredentialExpectation
    readonly fields: RemoteCredentialFields
  },
): Promise<RemoteCredentialCommitResult> {
  return await (await createRemoteCredentialStore(options)).commit(request)
}

/** Remove one cached entry (headless `remote logout`). */
export async function logoutRemoteCredential(
  options: RemoteCredentialStoreOptions,
  baseUrl: string,
): Promise<'removed' | 'absent'> {
  return await (await createRemoteCredentialStore(options)).delete(baseUrl)
}

/** Alias for {@link logoutRemoteCredential}. */
export async function deleteRemoteCredential(
  options: RemoteCredentialStoreOptions,
  baseUrl: string,
): Promise<'removed' | 'absent'> {
  return await logoutRemoteCredential(options, baseUrl)
}
