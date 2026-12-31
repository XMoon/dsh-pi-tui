/**
 * Local Host/Client scope, process seats and installed-build identity.
 *
 * The ordinary DSH profile is the scope authority: this module derives a
 * stable id from the canonical profile directory and the current UID, then
 * owns the private run directory, the Host Singleton seat and the
 * qualification-only Client seat. The installed-build fingerprint remains the
 * Host's own publication/identity material; `LOCAL_PROTOCOL` below is the
 * Host/Client compatibility contract and is independent of package builds.
 *
 * The abstract sockets are admission primitives only. No business traffic
 * travels over them, and no PID file, registry record or `O_EXCL` marker can
 * substitute for the kernel's exclusive bind.
 *
 * @module app/remote-process/local-scope
 */

import { createHash } from 'node:crypto'
import { readKernelProcess, readProcessStarttime } from '../../runtime/native-process/identity.ts'
import {
  acquireWin32KernelSeat,
  ensureWin32PrivateDirectory,
  isWin32LocalFixedNtfs,
  win32BridgeDiagnosticText,
  win32CurrentTokenSid,
  win32SeatName,
} from '../../runtime/native-process/win32.ts'
import { runSyncDisposalStepsWithPrimary } from '../../runtime/process/disposal.ts'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, type Stats } from 'node:fs'
import { createServer } from 'node:net'
import { userInfo } from 'node:os'
import { Buffer } from 'node:buffer'
import { basename, dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The required local Host/Client wire contract, independent of package builds.
 * Both sides must name exactly this value and the same DSH runtime version.
 *
 * `local/3` is the required baseline from the daemon blank-allocation change:
 * a v3 peer guarantees the v2 semantics plus the required
 * `piTuiSessionAllocation` allocator (atomic Host allocation/reservation and
 * the Client-root claim sync) every Daemon TUI surface depends on. There is no
 * silent local/2 fallback: a different protocol is refused at connect
 * (`HOST_PROTOCOL_INCOMPATIBLE`), and two builds that both name `local/3` still
 * interoperate across versions.
 */
export const LOCAL_PROTOCOL = 'dsh-pi-tui/local/3'

/** Private scope directory below the official DSH home. */
const RUN_ROOT_NAME = 'run'
const SCOPE_ROOT_NAME = 'dsh-pi-tui'

/** Linux abstract-socket prefixes; both names stay well below `sun_path`. The
 *  Host prefix is the singleton admission seat; the Client prefix is held by
 *  the frozen `qualification` mode only. */
const HOST_SEAT_PREFIX = '\0dsh-pi-tui-h-'
const CLIENT_SEAT_PREFIX = '\0dsh-pi-tui-c-'

/**
 * Fixed local Host/Client failure codes. The qualification harness asserts
 * these strings, so they are part of the internal contract.
 */
export type LocalScopeErrorCode =
  | 'B1_PLATFORM_UNSUPPORTED'
  | 'SCOPE_DIRECTORY_UNSAFE'
  | 'LOCAL_FILE_UNSAFE'
  | 'LOCAL_FILE_UNAVAILABLE'
  | 'HOST_ALREADY_OWNED'
  | 'CLIENT_ALREADY_ACTIVE'
  | 'HOST_PROTOCOL_INCOMPATIBLE'
  | 'HOST_BUILD_INCOMPATIBLE'
  | 'HOST_IDENTITY_MISMATCH'
  | 'HOST_HANDOFF_UNAVAILABLE'
  | 'HOST_UNRESPONSIVE'
  | 'HOST_AUTH_FAILED'
  | 'HOST_START_TIMEOUT'
  | 'HOST_START_FAILED'
  | 'HOST_MANAGER_ERROR'
  | 'HOST_MANAGER_UNIT_CONFLICT'
  | 'HOST_MANAGER_START_FAILED'
  | 'HOST_STOP_TIMEOUT'
  | 'DAEMON_CONTROL_BUSY'
  | 'PROCESS_STARTTIME_UNAVAILABLE'

/** A failure that carries one stable B1 classification code. */
export class LocalScopeError extends Error {
  /** Stable classification asserted by callers and the qualification lane. */
  readonly code: LocalScopeErrorCode

  constructor(code: LocalScopeErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'LocalScopeError'
    this.code = code
  }
}

/** Why a remote authentication failure was reported (401 vs 403 copy). */
export type RemoteAuthFailureKind = 'expired' | 'access-denied'

/**
 * A CURRENT remote authentication failure (401 expired Cookie or 403 access
 * denied). It carries the stable `HOST_AUTH_FAILED` code and never any Cookie
 * or token value.
 */
export class RemoteAuthFailureError extends LocalScopeError {
  readonly kind: RemoteAuthFailureKind
  readonly status: 401 | 403

  constructor(kind: RemoteAuthFailureKind, status: 401 | 403, message: string) {
    super('HOST_AUTH_FAILED', message)
    this.name = 'RemoteAuthFailureError'
    this.kind = kind
    this.status = status
  }
}

/** The two exact publication transitions that may precede a Host replacement. */
export type HostPublicationChangeKind = 'launch-missing' | 'instance-replaced'

/**
 * A publication change is only a candidate cause for Client recovery. Keep
 * the public LocalScopeError code, but make the two exact producers explicit
 * so unrelated unsafe files and identity mismatches never enter that path.
 */
export class LocalHostPublicationChangedError extends LocalScopeError {
  readonly publicationChange: HostPublicationChangeKind

  constructor(
    code: 'LOCAL_FILE_UNSAFE' | 'HOST_IDENTITY_MISMATCH',
    publicationChange: HostPublicationChangeKind,
    message: string,
  ) {
    super(code, message)
    this.name = 'LocalHostPublicationChangedError'
    this.publicationChange = publicationChange
  }
}

/** Controlled outcome when no successor publication can be selected. */
export class LocalHostReplacementObservationError extends LocalScopeError {
  readonly observation: 'old-host-alive' | 'no-successor'

  constructor(observation: 'old-host-alive' | 'no-successor', message: string) {
    super('HOST_HANDOFF_UNAVAILABLE', message)
    this.name = 'LocalHostReplacementObservationError'
    this.observation = observation
  }
}

/** The installed-profile facts the caller resolves through official DSH APIs. */
export interface InstalledProfileFacts {
  /** Canonical official DSH home (`resolveDshHome()` result). */
  readonly dshHome: string
  /** Official profile directory (`resolveProfileDir()` result). */
  readonly profileDir: string
  /** Installed `@xmoon76/dsh-pi-tui` package root. */
  readonly packageRoot: string
  /** Installed `@deepseek-ai/dsh` package version. */
  readonly dshVersion: string
  /** Already-read installed bundle version; callers that resolved the package
   * manifest supply it to avoid reading the same `package.json` again. */
  readonly bundleVersion?: string
}

/**
 * The stable, metadata-free identity of one locally installed Profile scope.
 * This is sufficient to find the private run directory, kernel seats and
 * unauthenticated registry candidate without reading installed package or DSH
 * version manifests.
 */
export interface ProfileScopeIdentity {
  /** sha256 over UID + canonical profile directory (or Win32 token SID + canonical profile directory). */
  readonly scopeId: string
  /**
   * The canonical official DSH home (`resolveDshHome()` result) the private run
   * directory lives under. It is the already-resolved official fact, never
   * derived from `scope.dir` or a Client cwd; the managed Host unit needs it to
   * set a truthful `DSH_HOME`.
   */
  readonly dshHome: string
  /** Canonical profile directory the scope belongs to. */
  readonly profileRealpath: string
  /** Private 0700 run directory. */
  readonly dir: string
  /** Linux abstract Host claim name (absent on Windows, which uses a named mutex). */
  readonly hostSocketName?: string
  /** Linux abstract qualification-only Client seat name (absent on Windows). */
  readonly clientSeatSocketName?: string
}

/**
 * The full identity of one locally installed Profile scope, including the
 * installed bundle and DSH runtime versions. It deliberately carries no build
 * fingerprint: diagnostics that only need identity must not walk `dist`.
 */
export interface LocalScopeIdentity extends ProfileScopeIdentity {
  /** Installed bundle version from the package manifest. */
  readonly bundleVersion: string
  /** Installed DSH runtime version. */
  readonly dshVersion: string
}

/** A scope whose installed build fingerprint has been strictly materialized. */
export interface LocalScope extends LocalScopeIdentity {
  /**
   * Installed-build fingerprint described below. The Host publishes and the
   * authenticated identity echoes it; Client admission does not compare it.
   */
  readonly buildId: string
}

/** One held process seat; closing it releases the kernel claim. */
export interface ProcessSeat {
  /**
   * Prove the ONE kernel claim this seat represents is still the holder. The
   * Host calls this at startup and again before publishing its registry/Ready
   * fact: a seat whose file was replaced, linked, re-permissioned or moved is
   * no longer ownership, so the caller must stop instead of continuing.
   */
  assertCurrent(): void
  /** Release the kernel claim. Idempotent; never removes a foreign file. */
  close(): Promise<void>
}

/** The three independent Darwin seat purposes. Each purpose owns its own
 * deterministic file in the private per-profile scope directory, so a
 * qualification Client or a short-lived daemon-control claim can never
 * conflict with the Host Singleton (and a real surface Client holds none). */
export type ProcessSeatKind = 'host' | 'qualification-client' | 'admin'

/** The no-op seat for a caller that holds no kernel claim (every real
 * `surface` Client): nothing is held, so nothing can be lost or asserted. */
export const NO_PROCESS_SEAT: ProcessSeat = Object.freeze({
  assertCurrent: () => {},
  close: async () => {},
})

/** Darwin numeric `open(2)` flags: O_RDWR|O_CREAT|O_EXLOCK|O_NONBLOCK|
 * O_NOFOLLOW|O_CLOEXEC = 16778022 on the qualified macOS ABI (Q0: the values
 * come from the real SDK headers, not from a portable guess). */
const DARWIN_SEAT_FLAGS = 2 | 512 | 32 | 4 | 256 | 16777216
/** A seat file is created 0600; an EXISTING file must already be exactly this. */
const DARWIN_SEAT_FILE_MODE = 0o600

/** Fail before any runtime file is written on a platform the seat does not
 * implement. */
function assertDarwin(): number {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') {
    throw new LocalScopeError(
      'B1_PLATFORM_UNSUPPORTED',
      'local scope: file-backed kernel seats require Darwin',
    )
  }
  return process.getuid()
}

/** The ONE deterministic seat-file path per scope and purpose. */
export function processSeatPath(scopeDir: string, scopeId: string, kind: ProcessSeatKind): string {
  return join(scopeDir, `seat-${kind}-${scopeId}.lock`)
}

/** Read and validate one seat file: a real regular file owned by this user.
 * Its exact mode and link count are not ownership requirements; the kernel
 * `O_EXLOCK` on the held inode is the seat. Absence is the normal create
 * path; every other read or validation failure is unsafe. */
function readSafeSeatFile(path: string, uid: number): Stats | undefined {
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: seat ${path} is not accessible`, error)
  }
  if (info.isSymbolicLink()) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: seat ${path} must not be a symlink`)
  }
  if (!info.isFile()) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: seat ${path} must be a regular file`)
  }
  if (info.uid !== uid) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: seat ${path} must be owned by uid ${String(uid)}`)
  }
  return info
}

/** Resolve and validate the directory the seat file lives in. Existing user
 * directories may be 0755 or resolvable directory symlinks, matching the Linux
 * scope chain; only a non-directory or inaccessible path is refused. */
function assertSeatDirectorySafe(dir: string): { readonly dev: number; readonly ino: number } {
  let real: string
  try {
    real = realpathSync(dir)
  } catch (error) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: seat directory ${dir} is not accessible`, error)
  }
  const info = lstatSync(real)
  if (!info.isDirectory()) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: seat directory ${dir} must be a directory`)
  }
  return { dev: info.dev, ino: info.ino }
}

/**
 * One held Darwin kernel seat: the kernel's exclusive `O_EXLOCK` claim on one
 * fixed inode, kept for the whole lifetime of the owning process. The FD is
 * close-on-exec, so a spawned child never inherits the Host's claim.
 */
class DarwinKernelSeat implements ProcessSeat {
  private fd: number | undefined
  private readonly path: string
  private readonly dir: string
  private readonly uid: number
  private readonly dirDev: number
  private readonly dirIno: number

  constructor(fd: number, path: string, dir: string, uid: number, dirIdentity: { readonly dev: number; readonly ino: number }) {
    this.fd = fd
    this.path = path
    this.dir = dir
    this.uid = uid
    this.dirDev = dirIdentity.dev
    this.dirIno = dirIdentity.ino
  }

  /** Re-prove the directory, the path and the held FD still name ONE inode
   * owned by this user. Called right after the claim and before Ready. */
  assertCurrent(): void {
    if (this.fd === undefined) {
      throw new LocalScopeError('HOST_IDENTITY_MISMATCH', `local scope: seat ${this.path} was already closed`)
    }
    const directory = assertSeatDirectorySafe(this.dir)
    if (directory.dev !== this.dirDev || directory.ino !== this.dirIno) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: seat directory ${this.dir} was replaced`)
    }
    const pathInfo = readSafeSeatFile(this.path, this.uid)
    if (pathInfo === undefined) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: seat ${this.path} is no longer present`)
    }
    const held = fstatSync(this.fd)
    if (held.dev !== pathInfo.dev
      || held.ino !== pathInfo.ino
      || held.uid !== pathInfo.uid) {
      // The path no longer names the inode this FD holds: unlink/recreate (or a
      // rename) produced a double owner. Refuse further use; the holder must
      // stop and let PR-2's admission handle the split-brain.
      throw new LocalScopeError('HOST_IDENTITY_MISMATCH', `local scope: seat ${this.path} no longer matches the held inode`)
    }
  }

  /**
   * Release the held descriptor synchronously. Idempotent: the FD is cleared
   * FIRST, so a throwing close can never leave a stale descriptor for a second
   * close, and an unpublished seat's rollback can run without a promise.
   */
  releaseSync(): void {
    const fd = this.fd
    if (fd === undefined) return
    this.fd = undefined
    closeSync(fd)
  }

  async close(): Promise<void> {
    this.releaseSync()
  }
}

/** Claim one Darwin seat file. `EAGAIN`/`EWOULDBLOCK` means another process of
 * this scope already holds this purpose; every other open failure is real and
 * is reported as-is (never re-labelled "already owned"). */
export async function bindDarwinKernelSeat(scopeDir: string, scopeId: string, kind: ProcessSeatKind, conflictCode: ProcessSeatConflictCode): Promise<ProcessSeat> {
  const uid = assertDarwin()
  const dirIdentity = assertSeatDirectorySafe(scopeDir)
  const path = processSeatPath(scopeDir, scopeId, kind)
  let fd: number
  try {
    fd = openSync(path, DARWIN_SEAT_FLAGS, DARWIN_SEAT_FILE_MODE)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EAGAIN' || code === 'EWOULDBLOCK') {
      throw new LocalScopeError(conflictCode, `local scope: the ${kind} seat of this profile is already held by another live process`, error)
    }
    if (code === 'ELOOP') {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: seat ${path} must not be a symlink`, error)
    }
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: the ${kind} seat could not be opened`, error)
  }
  const seat = new DarwinKernelSeat(fd, path, scopeDir, uid, dirIdentity)
  try {
    seat.assertCurrent()
  } catch (error) {
    // A failed post-open proof must release the claim it just took. This is a
    // PRIMARY-failure rollback, so it runs synchronously through the owning
    // disposal primitive: the proof failure is never replaced by a release
    // failure, and no fire-and-forget promise is discarded.
    runSyncDisposalStepsWithPrimary('release unproven Darwin seat', error, [() => seat.releaseSync()])
  }
  return seat
}

/** Fail before any runtime file is written on a platform B1 does not implement. */
function assertLinux(): number {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') {
    throw new LocalScopeError(
      'B1_PLATFORM_UNSUPPORTED',
      'local B1 split process requires Linux abstract AF_UNIX sockets',
    )
  }
  return process.getuid()
}

/** The profile scope itself is OS-neutral POSIX state: the canonical official
 *  DSH home/profile directory object plus the current UID. Linux and Darwin
 *  both derive the same hash domain and private 0700 run directory; only the
 *  kernel CLAIM below differs per platform. */
function assertSupportedPosixScopePlatform(): number {
  if ((process.platform !== 'linux' && process.platform !== 'darwin') || typeof process.getuid !== 'function') {
    throw new LocalScopeError(
      'B1_PLATFORM_UNSUPPORTED',
      `local scope: the local split backend requires Linux or macOS (this is ${process.platform})`,
    )
  }
  return process.getuid()
}

/** Read a real directory and reject a non-directory or a different owner. */
function canonicalOwnedDirectory(path: string, uid: number, label: string): string {
  let real: string
  try {
    real = realpathSync(path)
  } catch (error) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${label} is not a readable directory`, error)
  }
  const info = lstatSync(real)
  if (!info.isDirectory() || info.uid !== uid) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${label} must be a real directory owned by uid ${String(uid)}`)
  }
  return real
}

/**
 * Resolve an official caller-given directory (DSH home, profile directory) and
 * prove it is accessible and a directory. The user's install layout (owner,
 * mode, legal directory symlink) is not judged here; the path itself comes from
 * the official profile resolution, never from a guess.
 */
function canonicalDirectory(path: string, label: string): string {
  let real: string
  try {
    real = realpathSync(path)
  } catch (error) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${label} is not a readable directory`, error)
  }
  if (!statSync(real).isDirectory()) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${label} is not a directory`)
  }
  return real
}

/**
 * Ensure one directory component exists as a resolvable directory. Existing
 * user directories (including 0755 directories and directory symlinks) are
 * accepted as the user's layout; a missing component is created 0700 and never
 * chmodded afterwards.
 */
function ensureResolvableDirectory(path: string): void {
  let real: string
  try {
    real = realpathSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${path} is not accessible`, error)
    }
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${path} could not be created safely`, mkdirError)
      }
    }
    try {
      real = realpathSync(path)
    } catch (realpathError) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${path} is not accessible after creation`, realpathError)
    }
  }
  if (!statSync(real).isDirectory()) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${path} is not a directory`)
  }
}

/**
 * Create and prove the private run chain. A component missing from the user's
 * existing layout is created 0700 and an existing component is accepted as a
 * real directory or a resolvable directory symlink regardless of owner/mode
 * (D0 keeps the user's install layout); it is never chmodded. Only an
 * inaccessible path, a non-directory, or a real filesystem failure is refused.
 * A concurrent first start may win the mkdir with EEXIST; that normal
 * kernel-seat race re-reads the winner.
 */
function ensureScopeDirectory(dshHome: string, scopeId: string): string {
  const runRoot = join(dshHome, RUN_ROOT_NAME)
  const scopeRoot = join(runRoot, SCOPE_ROOT_NAME)
  const dir = join(scopeRoot, scopeId)
  for (const path of [runRoot, scopeRoot, dir]) ensureResolvableDirectory(path)
  return dir
}

/**
 * The per-UID Darwin Host seat directory. The local Host singleton must not
 * depend on which DSH_HOME resolved the profile, so the Host seat lives under
 * the OS ACCOUNT home (`os.userInfo().homedir`, never `$HOME`/`DSH_HOME`/
 * `$TMPDIR`), keyed only by the scope id. The qualification-only Client seat
 * remains in the per-DSH-home scope directory.
 */
export function darwinHostProfileSeatDir(scopeId: string, accountHome?: string): string {
  const uid = assertDarwin()
  const home = accountHome === undefined
    ? resolveDarwinAccountHome(uid)
    : canonicalOwnedDirectory(accountHome, uid, 'Darwin test account home')
  // `~/.dsh-pi-tui` may already exist as the user's 0755 theme/config
  // directory or a resolvable symlink; it and the `run` chain follow the same
  // resolvable-directory policy as the Linux scope chain. Missing components
  // are created 0700 and an existing layout is never chmodded.
  let dir = home
  for (const component of ['.dsh-pi-tui', RUN_ROOT_NAME, scopeId]) {
    dir = join(dir, component)
    ensureResolvableDirectory(dir)
  }
  return dir
}

/** Resolve the REAL account home for the effective UID. */
function resolveDarwinAccountHome(uid: number): string {
  let home: string
  try {
    const info = userInfo()
    if (info.uid !== uid) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: the OS account uid does not match this process uid')
    }
    home = info.homedir
  } catch (error) {
    if (error instanceof LocalScopeError) throw error
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: the OS account home is unavailable', error)
  }
  return canonicalOwnedDirectory(home, uid, 'Darwin account home')
}

/** The installed package root and its validated manifest, read once. */
export interface InstalledPackageEntry {
  readonly packageRoot: string
  readonly manifest: Record<string, unknown>
}

function pathInside(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`)
}

/**
 * Resolve the installed package root from one built entry's own URL and return
 * the validated manifest read by the same pass.
 *
 * The package boundary is found by walking the INVOKED (lexical) entry path so
 * a legal shared-store package symlink or a `dist` directory symlink still
 * finds the package manifest; the result is the canonical package root. The
 * entry's real target must remain within that root or within its own resolved
 * entry directory, so a final entry symlink cannot silently point at another
 * package while a shared `dist` directory symlink remains supported. The
 * nearest `package.json` must be this product; a first manifest of another
 * package is a hard failure (never walk past it).
 */
export function installedPackageFromEntry(entryUrl: string): InstalledPackageEntry {
  let entryPath: string
  try {
    entryPath = fileURLToPath(entryUrl)
  } catch (error) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: this entry is not a readable installed file', error)
  }
  let current = dirname(entryPath)
  let found: { readonly lexicalRoot: string; readonly manifest: Record<string, unknown> } | undefined
  for (let depth = 0; depth < 64; depth += 1) {
    let text: string | undefined
    try {
      text = readFileSync(join(current, 'package.json'), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: a package manifest above this entry is not readable', error)
      }
    }
    if (text !== undefined) {
      let manifest: unknown
      try {
        manifest = JSON.parse(text)
      } catch (error) {
        throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: the nearest package manifest is not valid JSON', error)
      }
      if (manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest)
        && (manifest as { readonly name?: unknown }).name === '@xmoon76/dsh-pi-tui') {
        found = { lexicalRoot: current, manifest: manifest as Record<string, unknown> }
        break
      }
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: the nearest package manifest is not @xmoon76/dsh-pi-tui')
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  if (found === undefined) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: this entry is not running from an installed @xmoon76/dsh-pi-tui package')
  }
  let realRoot: string
  let realEntry: string
  let realEntryDir: string
  try {
    realRoot = realpathSync(found.lexicalRoot)
    realEntry = realpathSync(entryPath)
    realEntryDir = realpathSync(dirname(entryPath))
  } catch (error) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: this installed entry or package root is not readable', error)
  }
  if (!pathInside(realEntry, realRoot) && !pathInside(realEntry, realEntryDir)) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: this installed entry resolves outside its package')
  }
  return { packageRoot: realRoot, manifest: found.manifest }
}

/** Resolve the installed package root from one built entry's own URL. */
export function installedPackageRootFromEntry(entryUrl: string): string {
  return installedPackageFromEntry(entryUrl).packageRoot
}

/** Read the installed DSH version from the launcher's package anchor. */
export function readInstalledDshVersion(dshAnchor: string): string {
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(realpathSync(dshAnchor), 'utf8'))
  } catch (error) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: the installed DSH manifest is unreadable', error)
  }
  const version = manifest === null || typeof manifest !== 'object' ? undefined : (manifest as { readonly version?: unknown }).version
  if (typeof version !== 'string' || version === '') {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: the installed DSH manifest has no version')
  }
  return version
}

/** Read and validate the installed bundle manifest once. */
function readBundleManifest(packageRoot: string): { readonly name: string; readonly version: string } {
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
  } catch (error) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: the installed package manifest is unreadable', error)
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: the installed package manifest is not an object')
  }
  const record = manifest as Record<string, unknown>
  if (record.name !== '@xmoon76/dsh-pi-tui' || typeof record.version !== 'string' || record.version === '') {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', 'local scope: the installed package manifest is not @xmoon76/dsh-pi-tui')
  }
  return { name: record.name, version: record.version }
}

/** Read and validate the installed bundle manifest. */
export function readBundleVersion(packageRoot: string): string {
  return readBundleManifest(packageRoot).version
}

/**
 * Every `.mjs` file below `dist`, sorted by UTF-8 bytes.
 *
 * A normal npm install may materialize the package through a shared store, so a
 * `dist` directory or an individual `.mjs` entry may be a symlink. The walk
 * follows a resolvable symlink to its real regular file (or real directory),
 * keeps the relative path exactly as installed, and refuses a dangling target, a
 * non-file target or a directory cycle. It never skips a `.mjs` that a symlink
 * exposes, because that would produce a false build identity.
 */
function listInstalledDistFiles(packageRoot: string): readonly string[] {
  const distDir = join(packageRoot, 'dist')
  const files: string[] = []
  const ancestors = new Set<string>()
  const walk = (dir: string): void => {
    let realDir: string
    try {
      realDir = realpathSync(dir)
    } catch (error) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: installed payload directory is not readable: ${dir}`, error)
    }
    if (!statSync(realDir).isDirectory()) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: installed payload contains a non-directory: ${dir}`)
    }
    if (ancestors.has(realDir)) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: installed payload contains a directory symlink cycle: ${dir}`)
    }
    ancestors.add(realDir)
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isSymbolicLink()) {
          let target: string
          try {
            target = realpathSync(path)
          } catch (error) {
            throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: installed payload contains an unresolvable symlink: ${path}`, error)
          }
          if (statSync(target).isDirectory()) {
            walk(path)
            continue
          }
          if (!statSync(target).isFile()) {
            throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: installed payload contains a non-file symlink target: ${path}`)
          }
          if (entry.name.endsWith('.mjs')) files.push(relative(packageRoot, path).split(sep).join('/'))
          continue
        }
        if (entry.isDirectory()) {
          walk(path)
          continue
        }
        if (!entry.isFile()) {
          throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: installed payload contains a non-file: ${path}`)
        }
        if (entry.name.endsWith('.mjs')) files.push(relative(packageRoot, path).split(sep).join('/'))
      }
    } finally {
      ancestors.delete(realDir)
    }
  }
  walk(distDir)
  files.sort((left, right) => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')))
  return files
}

/**
 * Fingerprint the actual installed payload. Every regular `dist/**` `.mjs`
 * contributes `relative-posix-name NUL sha256(content) LF` in UTF-8 byte
 * order; the bundle and DSH versions close the stream. The value is computed
 * once by the Host at startup and by surface Client startup/reexec paths that
 * need exact process identity.
 */
function computeBuildIdFromManifest(
  packageRoot: string,
  dshVersion: string,
  manifest: { readonly name: string; readonly version: string },
): string {
  if (dshVersion === '') throw new Error('local scope: the installed DSH version must not be empty')
  const hash = createHash('sha256')
  for (const relativeName of listInstalledDistFiles(packageRoot)) {
    const content = readFileSync(join(packageRoot, ...relativeName.split('/')))
    hash.update(relativeName)
    hash.update('\0')
    hash.update(createHash('sha256').update(content).digest('hex'))
    hash.update('\n')
  }
  hash.update('package.json\0')
  hash.update(manifest.name)
  hash.update('\0')
  hash.update(manifest.version)
  hash.update('\n')
  hash.update('@deepseek-ai/dsh\0')
  hash.update(dshVersion)
  hash.update('\n')
  return hash.digest('hex')
}

export function computeBuildId(packageRoot: string, dshVersion: string): string {
  return computeBuildIdFromManifest(packageRoot, dshVersion, readBundleManifest(packageRoot))
}

/** Canonicalize one official Windows directory to the local fixed-NTFS domain. */
function canonicalWin32Directory(pathValue: string, label: string, dshAnchor?: string): string {
  let real: string
  try {
    real = realpathSync.native(pathValue)
  } catch (error) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${label} is not a readable directory`, error)
  }
  if (!/^[A-Za-z]:\\/u.test(real)) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${label} must be a local drive path`)
  }
  // Canonicalize only the drive prefix: the rest keeps the case the filesystem
  // returned, so a case-sensitive directory is never merged with another.
  const canonical = real.slice(0, 1).toUpperCase() + real.slice(1)
  if (!isWin32LocalFixedNtfs(canonical, dshAnchor)) {
    const diagnostic = win32BridgeDiagnosticText()
    throw new LocalScopeError(
      'SCOPE_DIRECTORY_UNSAFE',
      `local scope: ${label} must be on a local fixed NTFS volume${diagnostic === undefined ? '' : ` (${diagnostic})`}`,
      diagnostic === undefined ? undefined : new Error(diagnostic),
    )
  }
  if (!statSync(canonical).isDirectory()) {
    throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${label} must be a directory`)
  }
  return canonical
}

/** The read-only Win32 scope: SID + canonical profile path, fixed hash domain. */
function inspectWin32ProfileScope(facts: Pick<InstalledProfileFacts, 'dshHome' | 'profileDir'>, dshAnchor?: string): ProfileScopeIdentity {
  const dshHome = canonicalWin32Directory(facts.dshHome, 'DSH home', dshAnchor)
  const profileRealpath = canonicalWin32Directory(facts.profileDir, 'profile directory', dshAnchor)
  const sid = win32CurrentTokenSid(dshAnchor)
  if (sid === undefined) {
    const diagnostic = win32BridgeDiagnosticText()
    throw new LocalScopeError(
      'SCOPE_DIRECTORY_UNSAFE',
      `local scope: the current token SID is unavailable${diagnostic === undefined ? '' : ` (${diagnostic})`}`,
      diagnostic === undefined ? undefined : new Error(diagnostic),
    )
  }
  const scopeId = createHash('sha256')
    .update(`dsh-pi-tui/local-scope/win32/1\0${sid}\0${profileRealpath}`)
    .digest('hex')
  return Object.freeze({
    scopeId,
    dshHome,
    profileRealpath,
    dir: join(dshHome, RUN_ROOT_NAME, SCOPE_ROOT_NAME, scopeId),
  })
}

/** Create the Win32 private run chain with protected owner-only DACLs on new
 * directories; existing directories are reused under the shared private-object
 * predicate, and files inside inherit the directory ACL and are admitted by the
 * shared private-file predicate. */
function ensureWin32ScopeDirectory(dshHome: string, scopeId: string): string {
  const dir = join(dshHome, RUN_ROOT_NAME, SCOPE_ROOT_NAME, scopeId)
  for (const path of [join(dshHome, RUN_ROOT_NAME), join(dshHome, RUN_ROOT_NAME, SCOPE_ROOT_NAME), dir]) {
    try {
      ensureWin32PrivateDirectory(path)
    } catch (error) {
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: ${path} is not a private product directory`, error)
    }
  }
  return dir
}

/**
 * Compute the READ-ONLY, metadata-free identity of one Profile scope. The
 * caller supplies only the official DSH home and profile directory; this
 * module never guesses a path and reads no package or DSH manifests.
 */
export function inspectProfileScope(facts: Pick<InstalledProfileFacts, 'dshHome' | 'profileDir'>, dshAnchor?: string): ProfileScopeIdentity {
  if (process.platform === 'win32') return inspectWin32ProfileScope(facts, dshAnchor)
  const uid = assertSupportedPosixScopePlatform()
  const dshHome = process.platform === 'darwin'
    ? canonicalOwnedDirectory(facts.dshHome, uid, 'DSH home')
    : canonicalDirectory(facts.dshHome, 'DSH home')
  const profileRealpath = canonicalDirectory(facts.profileDir, 'profile directory')
  // Fixed hash domain: the scope id names one canonical profile + uid pair for
  // the local protocol family. It is not a package-build compatibility key. The
  // read-only inspection uses exactly this domain; the mutation form below must
  // never drift from it.
  const scopeId = createHash('sha256')
    .update(`dsh-pi-tui/local-scope/1\0${String(uid)}\0${profileRealpath}`)
    .digest('hex')
  return Object.freeze({
    scopeId,
    dshHome,
    profileRealpath,
    dir: join(dshHome, RUN_ROOT_NAME, SCOPE_ROOT_NAME, scopeId),
    hostSocketName: `${HOST_SEAT_PREFIX}${scopeId.slice(0, 40)}`,
    clientSeatSocketName: `${CLIENT_SEAT_PREFIX}${scopeId.slice(0, 40)}`,
  })
}

/**
 * Compute the READ-ONLY identity of one installed profile scope. The caller
 * supplies the official DSH home/profile resolution results; this module never
 * guesses a path. This function performs NO filesystem mutation: it does not
 * `mkdir`, does not touch the registry or a unit, and returns the scope with
 * `dir` as the EXPECTED private run directory path (which may not exist yet).
 * It is the single scope-id authority; `scopeFromInstalledProfile()` composes
 * the exact same computation with the one directory-creation step.
 */
export function inspectInstalledProfileScope(facts: InstalledProfileFacts, dshAnchor?: string): LocalScopeIdentity {
  const scope = inspectProfileScope(facts, dshAnchor)
  const bundleVersion = facts.bundleVersion ?? readBundleVersion(facts.packageRoot)
  return Object.freeze({
    ...scope,
    bundleVersion,
    dshVersion: facts.dshVersion,
  })
}

/**
 * Strictly materialize the current installed build for one previously resolved
 * scope identity. Callers that publish a Host or start a detached process call
 * this explicitly; a failed walk cannot be hidden
 * by a placeholder or replaced by a version/mtime.
 */
export function materializeBuild(identity: LocalScopeIdentity, packageRoot: string): LocalScope {
  return Object.freeze({ ...identity, buildId: computeBuildId(packageRoot, identity.dshVersion) })
}

/**
 * Create/prove the private run directory for one scope identity, preserving the
 * caller's exact scope type. This directory step does not materialize a build.
 */
export function ensureInstalledProfileScopeDirectory<T extends ProfileScopeIdentity>(scope: T): T {
  if (process.platform === 'win32') {
    return Object.freeze({ ...scope, dir: ensureWin32ScopeDirectory(scope.dshHome, scope.scopeId) }) as T
  }
  assertSupportedPosixScopePlatform()
  const dir = ensureScopeDirectory(scope.dshHome, scope.scopeId)
  return Object.freeze({ ...scope, dir }) as T
}

/**
 * Build the one scope for an installed profile AND create/prove its private
 * 0700 run directory, before any process seat or Host Context exists. The
 * scope identity comes from the same read-only computation above; only the
 * strict build materialization and directory creation are added here, so Host
 * admission and stdout/qualification shapes stay unchanged. A build failure
 * happens before any directory creation.
 */
export function scopeFromInstalledProfile(facts: InstalledProfileFacts): LocalScope {
  const scope = inspectProfileScope(facts)
  const manifest = readBundleManifest(facts.packageRoot)
  const identity = Object.freeze({ ...scope, bundleVersion: manifest.version, dshVersion: facts.dshVersion })
  const buildId = computeBuildIdFromManifest(facts.packageRoot, identity.dshVersion, manifest)
  return ensureInstalledProfileScopeDirectory(Object.freeze({ ...identity, buildId }))
}

/**
 * The `/proc/<pid>/stat` parser and best-effort starttime reader moved to the
 * shared kernel-identity seam (`runtime/native-process/identity.ts`), which is
 * now the ONLY owner of that parsing. These re-exports preserve the long-lived
 * local-scope surface (and its external behavior) for existing callers and
 * tests.
 */
export {
  parseProcessStat,
  parseProcessStatStarttime,
  readProcessStarttime,
  type LinuxProcessStat,
} from '../../runtime/native-process/identity.ts'

/**
 * Strict Linux process-start identity. B1 identity comparison never falls
 * back to a bare PID: a missing `/proc` value is a hard failure.
 */
export function readLinuxStarttime(pid: number = process.pid): string {
  assertLinux()
  const value = readProcessStarttime(pid)
  if (value === undefined) {
    throw new LocalScopeError(
      'PROCESS_STARTTIME_UNAVAILABLE',
      `local scope: /proc/${String(pid)}/stat does not expose a starttime`,
    )
  }
  return value
}

/**
 * A qualification-only process-start diagnostic for the CURRENT process. It is
 * never an identity authority: Linux keeps its original `/proc` starttime
 * string, Darwin uses the exact boot-session/unique/start tuple so the value is
 * stable and ABI-safe, and an unverifiable read yields `undefined`.
 */
export function readProcessStartDiagnostic(pid: number = process.pid): string | undefined {
  if (process.platform === 'linux') return readProcessStarttime(pid)
  if (process.platform === 'win32') {
    const observed = readKernelProcess(pid)
    if (observed.kind !== 'alive' || observed.identity.platform !== 'win32') return undefined
    return `${observed.identity.ownerSid}:${observed.identity.creationFiletime}`
  }
  if (process.platform === 'darwin') {
    const observed = readKernelProcess(pid)
    if (observed.kind !== 'alive' || observed.identity.platform !== 'darwin') return undefined
    const identity = observed.identity
    return `${identity.bootUUID}:${identity.uniqueId}:${identity.startSec}.${identity.startUsec}`
  }
  return undefined
}

/** The stable conflict classification each seat purpose reports. */
type ProcessSeatConflictCode = 'HOST_ALREADY_OWNED' | 'CLIENT_ALREADY_ACTIVE' | 'DAEMON_CONTROL_BUSY'

/**
 * Claim one kernel abstract-socket seat. `EADDRINUSE` means another process
 * of this scope already holds the seat and is the sole winner; any other
 * listen error is a real failure. The Host Singleton, the frozen
 * `qualification` Client and the short-lived daemon-control seat are the live
 * users; a real `surface` Client holds no seat. The returned close is
 * idempotent.
 */
function bindLinuxAbstractSeat(
  name: string,
  conflictCode: ProcessSeatConflictCode,
): Promise<ProcessSeat> {
  if (!name.startsWith('\0')) {
    return Promise.reject(new Error('local scope: process seats require a Linux abstract socket name'))
  }
  return new Promise<ProcessSeat>((resolve, reject) => {
    const server = createServer()
    let settled = false
    let closed: Promise<void> | undefined
    server.once('error', error => {
      if (settled) return
      settled = true
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE') {
        reject(new LocalScopeError(conflictCode, `local scope: ${name.slice(1)} is already owned by another live process`, error))
        return
      }
      reject(error)
    })
    server.listen(name, () => {
      if (settled) return
      settled = true
      resolve({
        assertCurrent(): void {
          if (!server.listening) {
            throw new LocalScopeError('HOST_IDENTITY_MISMATCH', `local scope: ${name.slice(1)} seat is no longer held`)
          }
        },
        close(): Promise<void> {
          if (closed !== undefined) return closed
          closed = new Promise<void>((resolveClose, rejectClose) => {
            server.close(error => {
              if (error === undefined) resolveClose()
              else rejectClose(error)
            })
          })
          return closed
        },
      })
    })
  })
}

/** One kernel-claim request: the Linux abstract socket name or the Darwin
 * per-purpose file. Both variants are claimed ONLY through {@link bindKernelSeat}
 * so the ProcessSeat contract (idempotent close, currentness proof) has one
 * implementation family and one error taxonomy. */
type KernelSeatClaim =
  | { readonly claim: 'linux-abstract'; readonly name: string }
  | { readonly claim: 'darwin-file'; readonly dir: string; readonly scopeId: string; readonly kind: ProcessSeatKind }

function bindKernelSeat(claim: KernelSeatClaim, conflictCode: ProcessSeatConflictCode): Promise<ProcessSeat> {
  return claim.claim === 'linux-abstract'
    ? bindLinuxAbstractSeat(claim.name, conflictCode)
    : bindDarwinKernelSeat(claim.dir, claim.scopeId, claim.kind, conflictCode)
}

/**
 * Claim one kernel abstract-socket seat. `EADDRINUSE` means another process
 * of this scope already holds the seat and is the sole winner; any other
 * listen error is a real failure. The Host Singleton, the frozen
 * `qualification` Client and the short-lived daemon-control seat are the live
 * users; a real `surface` Client holds no seat. The returned close is
 * idempotent.
 */
export function bindProcessSeat(
  name: string,
  conflictCode: ProcessSeatConflictCode,
): Promise<ProcessSeat> {
  assertLinux()
  return bindKernelSeat({ claim: 'linux-abstract', name }, conflictCode)
}

/**
 * Claim the profile-scoped kernel seat for one Host or qualification-Client
 * purpose. Linux keeps its original abstract-socket binder; Darwin claims the
 * per-purpose `O_EXLOCK` file seat in the same private scope directory. This is
 * the ONLY seat dispatch the Host and the qualification Client use.
 * `bindProcessSeat` remains the Linux abstract binder for the separate
 * daemon-control purpose (PR-3 owns a Darwin admin seat).
 */
export interface ProfileKernelSeatOptions {
  /** Test-only account home; production resolves `os.userInfo().homedir`. */
  readonly accountHome?: string
}

export async function bindProfileKernelSeat(
  scope: ProfileScopeIdentity,
  kind: ProcessSeatKind,
  conflictCode: ProcessSeatConflictCode,
  options: ProfileKernelSeatOptions = {},
): Promise<ProcessSeat> {
  if (process.platform === 'linux') {
    if (kind === 'admin') {
      throw new LocalScopeError('B1_PLATFORM_UNSUPPORTED', 'local scope: the Linux admin seat uses bindProcessSeat')
    }
    return bindKernelSeat(
      { claim: 'linux-abstract', name: kind === 'host' ? scope.hostSocketName! : scope.clientSeatSocketName! },
      conflictCode,
    )
  }
  if (process.platform === 'darwin') {
    const dir = kind === 'host'
      ? darwinHostProfileSeatDir(scope.scopeId, options.accountHome)
      : scope.dir
    return bindKernelSeat({ claim: 'darwin-file', dir, scopeId: scope.scopeId, kind }, conflictCode)
  }
  if (process.platform === 'win32') {
    if (kind === 'qualification-client') {
      throw new LocalScopeError('B1_PLATFORM_UNSUPPORTED', 'local scope: the Windows qualification Client seat is not available')
    }
    try {
      return await acquireWin32KernelSeat(win32SeatName(scope.scopeId, kind), conflictCode)
    } catch (error) {
      const code = (error as { readonly code?: unknown }).code
      if (code === conflictCode) {
        throw new LocalScopeError(conflictCode, `local scope: the ${kind} seat of this profile is already held by another live process`, error)
      }
      throw new LocalScopeError('SCOPE_DIRECTORY_UNSAFE', `local scope: the ${kind} seat could not be acquired`, error)
    }
  }
  throw new LocalScopeError(
    'B1_PLATFORM_UNSUPPORTED',
    `local scope: no profile kernel seat is implemented for ${process.platform}`,
  )
}

/**
 * Remove one scratch directory only when it is exactly a Client-created
 * `host-scratch-*` child of this scope. A SIGKILL leaves it for deferred
 * cleanup; an active Host's scratch is never touched by a new Client.
 */
export function removeOwnedScratch(scopeDir: string, scratchDir: string): void {
  if (dirname(scratchDir) !== scopeDir) return
  if (!basename(scratchDir).startsWith('host-scratch-')) return
  rmSync(scratchDir, { recursive: true, force: true })
}
