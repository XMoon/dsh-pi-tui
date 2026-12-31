/**
 * Headless tests for the startup row's missing-surface readiness handshake.
 *
 * The handshake exists so an explicitly requested TUI never reports a
 * successful startup that never mounted. Its correctness depends on the
 * launcher's readiness contract, which these tests model EXACTLY as DSH's
 * `apps/cli/src/profile-boot.ts` implements it:
 *
 *   - a listener registered BEFORE the commit runs LATER, at commit time;
 *   - a listener registered AFTER the commit runs SYNCHRONOUSLY, inside the
 *     `onReady` call itself.
 *
 * The synchronous case is reachable at runtime: DSH's HMR recomposition stops
 * the `tui-startup` and `tui-app` rows and starts them again with the
 * current files. The re-applied startup row registers its readiness listener
 * AFTER the launcher committed readiness, so the listener runs synchronously
 * inside that row's own `apply()`. A handshake that treats that synchronous
 * call as "the tree booted without a TUI" exits the running application.
 *
 * @module @xmoon76/dsh-pi-tui/startup-readiness.vitest
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyStartup, TUI_STARTUP_SERVICE, TUI_DAEMON_STARTUP_SERVICE } from '../../src/startup.ts'
import {
  MANAGED_FAST_RETRY_HINT,
  managedOverlayFilename,
  serializeCanonicalManagedOverlay,
} from '../../src/client/supervisor-overlay/index.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

/** The launcher's readiness signal, modelled exactly as DSH's
 * `apps/cli/src/profile-boot.ts` implements it. */
class LauncherReadiness {
  private ready = false
  private readonly listeners = new Set<() => void>()

  /** The `appReady` service handed to the plugin. */
  readonly service = {
    onReady: (listener: () => void): (() => void) => {
      if (this.ready) {
        // The official contract: readiness was already committed, so the
        // listener runs SYNCHRONOUSLY, inside this call.
        listener()
        return () => {}
      }
      this.listeners.add(listener)
      return () => { this.listeners.delete(listener) }
    },
  }

  /** Commit readiness: every pending listener runs now. */
  commit(): void {
    if (this.ready) return
    this.ready = true
    for (const listener of [...this.listeners]) listener()
    this.listeners.clear()
  }
}

/** Force stdin/stdout TTY facts for interactive CLI tests. */
function forceInteractiveTty(t: TestContext): void {
  const stdinDesc = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
  const stdoutDesc = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, enumerable: true, value: true })
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, enumerable: true, value: true })
  t.onTestFinished(() => {
    if (stdinDesc === undefined) delete (process.stdin as unknown as Record<string, unknown>).isTTY
    else Object.defineProperty(process.stdin, 'isTTY', stdinDesc)
    if (stdoutDesc === undefined) delete (process.stdout as unknown as Record<string, unknown>).isTTY
    else Object.defineProperty(process.stdout, 'isTTY', stdoutDesc)
  })
}

/** Mount the startup row against a launcher that owns readiness and exit. */
function mountStartup(
  t: TestContext,
  readiness: LauncherReadiness,
  exitCodes: number[],
  options?: { readonly interactiveTty?: boolean; readonly overlayPaths?: readonly string[] },
): Context {
  if (options?.interactiveTty !== false) forceInteractiveTty(t)
  const ctx = new Context()
  ctx.provide('cmdlineArgs', { get: () => [] })
  ctx.provide('appExit', ((code: number) => { exitCodes.push(code) }) as never)
  // The official Profile Loader identity; the missing-coordinator recovery text
  // must name the Profile the user actually launched.
  ctx.provide('profileContext', ({
    name: 'tui-custom',
    ...(options?.overlayPaths === undefined ? {} : { overlayPaths: options.overlayPaths }),
  }) as never)
  ctx.provide('appReady', readiness.service as never)
  t.onTestFinished(async () => { await ctx.fiber.dispose() })
  applyStartup(ctx)
  return ctx
}

/** Capture stderr writes into an array. */
function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string) => { lines.push(chunk); return true }) as typeof process.stderr.write
  return { lines, restore: () => { process.stderr.write = original } }
}

/** The daemon launcher's mount seam: the launcher row calls it once its
 * synchronous initialization succeeded. */
function markMounted(ctx: Context): void {
  const startup = ctx.get(TUI_DAEMON_STARTUP_SERVICE) as { markCoordinatorMounted?: () => void } | undefined
  startup?.markCoordinatorMounted?.()
}

// ── the cold start ──────────────────────────────────────────────────────────

test('a cold startup whose daemon launcher never mounts exits nonzero', (t) => {
  // The cold-start contract: readiness is committed AFTER the tree mounted, so
  // the handshake observes the missing coordinator and the invocation fails loudly.
  const readiness = new LauncherReadiness()
  const exitCodes: number[] = []
  mountStartup(t, readiness, exitCodes)
  const stderr = captureStderr()
  try {
    readiness.commit()
  } finally {
    stderr.restore()
  }
  assert.deepEqual(exitCodes, [1], 'a missing required daemon launcher must exit nonzero')
  assert.match(stderr.lines.join(''), /daemon launcher row did not mount/u)
  assert.match(stderr.lines.join(''), /--profile tui-custom/u)
  assert.doesNotMatch(stderr.lines.join(''), /--profile pi-tui/u, 'must not name the default Profile')
})

test('a cold startup whose daemon launcher mounted does not exit', (t) => {
  const readiness = new LauncherReadiness()
  const exitCodes: number[] = []
  const ctx = mountStartup(t, readiness, exitCodes)
  markMounted(ctx)
  const stderr = captureStderr()
  try {
    readiness.commit()
  } finally {
    stderr.restore()
  }
  assert.deepEqual(exitCodes, [], 'a mounted daemon launcher must not exit')
  assert.deepEqual(stderr.lines, [])
})

// ── the runtime replacement ─────────────────────────────────────────────────

test('a re-applied row whose daemon launcher is never restored delivers no verdict at all', (t) => {
  const readiness = new LauncherReadiness()
  readiness.commit()
  const exitCodes: number[] = []
  const stderr = captureStderr()
  try {
    mountStartup(t, readiness, exitCodes)
    readiness.commit()
  } finally {
    stderr.restore()
  }
  assert.deepEqual(exitCodes, [], 'the re-applied row must not report the missing coordinator at runtime')
  assert.deepEqual(stderr.lines, [], 'the re-applied row must not print the missing-coordinator notice at runtime')
})

test('a re-applied row that IS told its daemon launcher mounted stays silent', (t) => {
  const readiness = new LauncherReadiness()
  readiness.commit()
  const exitCodes: number[] = []
  const stderr = captureStderr()
  try {
    const ctx = mountStartup(t, readiness, exitCodes)
    markMounted(ctx)
  } finally {
    stderr.restore()
  }
  assert.deepEqual(exitCodes, [])
  assert.deepEqual(stderr.lines, [])
})

test('the readiness listener is cancelled when the row is unloaded BEFORE the commit', async (t) => {
  const readiness = new LauncherReadiness()
  const exitCodes: number[] = []
  const ctx = mountStartup(t, readiness, exitCodes)
  await ctx.fiber?.dispose()
  const stderr = captureStderr()
  try {
    readiness.commit()
  } finally {
    stderr.restore()
  }
  assert.deepEqual(exitCodes, [], 'an unloaded row must not judge the startup')
  assert.deepEqual(stderr.lines, [])
})

// ── the M4-A0 Host-only role ────────────────────────────────────────────────

test('a host-only process provides tuiStartup but does not deliver the TUI-surface verdict', (t) => {
  // A Host-only process (the M4-A0 local-host entry) composes the production
  // Host rows gated on `tuiStartup` but never mounts a TUI surface. The launcher
  // role fact suppresses only the TUI-surface verdict; the parsed startup facts
  // stay available to the Host rows.
  const previousRole = process.env.DSH_PI_TUI_ROLE
  const previousEntry = process.env.DSH_PI_TUI_HOST_ENTRY
  const previousArgv1 = process.argv[1]
  const dir = testLifecycle({ after: t.onTestFinished }).tempDir('m4a0-host-role-')
  const entry = join(dir, 'local-host.mjs')
  writeFileSync(entry, '')
  process.env.DSH_PI_TUI_ROLE = 'host'
  process.env.DSH_PI_TUI_HOST_ENTRY = entry
  process.argv[1] = entry
  const readiness = new LauncherReadiness()
  const exitCodes: number[] = []
  const stderr = captureStderr()
  try {
    const ctx = mountStartup(t, readiness, exitCodes, { interactiveTty: false })
    assert.notEqual(ctx.get(TUI_STARTUP_SERVICE), undefined, 'the Host rows still need the startup facts')
    readiness.commit()
  } finally {
    stderr.restore()
    if (previousRole === undefined) delete process.env.DSH_PI_TUI_ROLE
    else process.env.DSH_PI_TUI_ROLE = previousRole
    if (previousEntry === undefined) delete process.env.DSH_PI_TUI_HOST_ENTRY
    else process.env.DSH_PI_TUI_HOST_ENTRY = previousEntry
    if (previousArgv1 !== undefined) process.argv[1] = previousArgv1
  }
  assert.deepEqual(exitCodes, [], 'a Host-only process must not exit for its absent TUI surface')
  assert.deepEqual(stderr.lines, [])
})

test('an ordinary CLI that merely inherits the host role string still delivers the missing-surface verdict', (t) => {
  const previousRole = process.env.DSH_PI_TUI_ROLE
  const previousEntry = process.env.DSH_PI_TUI_HOST_ENTRY
  process.env.DSH_PI_TUI_ROLE = 'host'
  delete process.env.DSH_PI_TUI_HOST_ENTRY
  const readiness = new LauncherReadiness()
  const exitCodes: number[] = []
  const stderr = captureStderr()
  try {
    mountStartup(t, readiness, exitCodes)
    readiness.commit()
  } finally {
    stderr.restore()
    if (previousRole === undefined) delete process.env.DSH_PI_TUI_ROLE
    else process.env.DSH_PI_TUI_ROLE = previousRole
    if (previousEntry === undefined) delete process.env.DSH_PI_TUI_HOST_ENTRY
    else process.env.DSH_PI_TUI_HOST_ENTRY = previousEntry
  }
  assert.deepEqual(exitCodes, [1], 'the role string alone is not Host-entry admission')
})

function managedOverlayFixture(t: TestContext, options: {
  readonly content?: string
  readonly mode?: number
} = {}): string {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('startup-readiness-overlay-')
  const dir = join(root, 'flat-overlays')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const content = options.content ?? serializeCanonicalManagedOverlay([
    { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', disabled: true },
  ])
  const filePath = join(dir, managedOverlayFilename(content))
  writeFileSync(filePath, content)
  chmodSync(filePath, options.mode ?? 0o600)
  return filePath
}

test('a missing launcher under a managed fast overlay path appends the actionable --no-fast retry hint', (t) => {
  const overlayPath = managedOverlayFixture(t)
  const readiness = new LauncherReadiness()
  const exitCodes: number[] = []
  const stderr = captureStderr()
  try {
    mountStartup(t, readiness, exitCodes, { overlayPaths: [overlayPath] })
    readiness.commit()
  } finally {
    stderr.restore()
  }
  const text = stderr.lines.join('')
  assert.deepEqual(exitCodes, [1])
  assert.match(text, /daemon launcher row did not mount/u)
  assert.match(text, /--profile tui-custom/u)
  assert.ok(text.includes(MANAGED_FAST_RETRY_HINT), `the managed fast hint must be appended:\n${text}`)
  assert.match(text, /If this launch used fast startup, retry with: dsh-pi-ctl --no-fast \(keeping your original arguments\)\./u)
})

test('an ordinary launch, a user overlay and a non-managed filename keep the original missing-launcher message', (t) => {
  const cases: Array<{ readonly name: string; readonly overlayPaths: readonly string[] }> = []
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('startup-readiness-user-overlay-')
  const userOverlay = join(root, 'user.patch.yml')
  writeFileSync(userOverlay, '[]\n')
  cases.push({ name: 'ordinary launch', overlayPaths: [] })
  cases.push({ name: 'user overlay', overlayPaths: [userOverlay] })
  cases.push({
    name: 'non-overlay filename',
    overlayPaths: [join(root, 'dsh-pi-ctl', 'startup-overlays', 'v1', 'file.json')],
  })
  for (const scenario of cases) {
    const readiness = new LauncherReadiness()
    const exitCodes: number[] = []
    const stderr = captureStderr()
    try {
      mountStartup(t, readiness, exitCodes, { overlayPaths: scenario.overlayPaths })
      readiness.commit()
    } finally {
      stderr.restore()
    }
    const text = stderr.lines.join('')
    assert.deepEqual(exitCodes, [1], scenario.name)
    assert.match(text, /daemon launcher row did not mount/u, scenario.name)
    assert.match(text, /--profile tui-custom/u, scenario.name)
    assert.equal(text.includes('--no-fast'), false, `${scenario.name}: the fast hint must not be shown`)
    assert.equal(text.includes('fast startup'), false, `${scenario.name}: the fast hint must not be shown`)
  }
})

test('a managed overlay filename gets the retry hint regardless of directory or relative form', (t) => {
  for (const overlayPath of [
    join('/arbitrary', 'directory', 'overlay-0123456789abcdef.json'),
    'dsh-pi-ctl/startup-overlays/v1/overlay-0123456789abcdef.json',
  ]) {
    const readiness = new LauncherReadiness()
    const exitCodes: number[] = []
    const stderr = captureStderr()
    try {
      mountStartup(t, readiness, exitCodes, { overlayPaths: [overlayPath] })
      readiness.commit()
    } finally {
      stderr.restore()
    }
    const text = stderr.lines.join('')
    assert.deepEqual(exitCodes, [1], overlayPath)
    assert.ok(text.includes(MANAGED_FAST_RETRY_HINT), `${overlayPath}: the managed fast hint must be appended`)
  }
})
