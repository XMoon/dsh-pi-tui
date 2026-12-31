/**
 * Headless tests for the startup compatibility notice: on a DeepSeek Harness
 * older than the published npm floor (dsh-v0.4.0-rc.1) the TUI prints
 * npm-aware upgrade guidance when it can prove the version, but does not make
 * concurrent Loader ordering a hard startup contract. The recommended published
 * upgrade target (and its native install scripts) follows the shared compat
 * matrix, so the recovery target may be newer than the floor. Future runtime
 * lines outside the declared compatibility window receive recovery guidance. `--help` stays available
 * on any harness (the action never runs).
 * @module @xmoon76/dsh-pi-tui/startup.vitest
 */

import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { apply as applyStartup, TUI_STARTUP_SERVICE, TUI_DAEMON_STARTUP_SERVICE, harnessCompatEntryFor, incompatibleHarnessMessage } from '../../src/startup.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

/** The recovery expectations every below-floor notice shares, derived from the
 * same compat matrix the startup island inlines — never a second hand-written
 * copy of the requirement or the upgrade command. */
const FLOOR_ENTRY = harnessCompatEntryFor('0.1.0-rc.8')
const EXPECTED_REQUIREMENT = FLOOR_ENTRY?.requires ?? ''
const EXPECTED_UPGRADE = FLOOR_ENTRY?.upgradeCommand ?? ''

/** Point process.argv[1] at a fabricated @deepseek-ai/dsh package whose
 * version the launcher walk resolves. */
function fakeLauncher(life: TestLifecycle, version: string): { restore: () => void; manifestPath: string } {
  const root = life.tempDir('dsh-startup-gate-')
  const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(join(dshDir, 'bin'), { recursive: true })
  const manifestPath = join(dshDir, 'package.json')
  writeFileSync(manifestPath, JSON.stringify({ name: '@deepseek-ai/dsh', version }))
  const bin = join(dshDir, 'bin', 'dsh')
  writeFileSync(bin, '')
  const previous = process.argv[1]
  process.argv[1] = bin
  return { restore: () => { process.argv[1] = previous }, manifestPath }
}

/** Capture stderr writes into an array. */
function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string) => { lines.push(chunk); return true }) as typeof process.stderr.write
  return { lines, restore: () => { process.stderr.write = original } }
}

/** Force stdin/stdout TTY facts for interactive daemon CLI tests. */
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

function mountStartup(t: TestContext, args: string[] = []): Context {
  forceInteractiveTty(t)
  const ctx = new Context()
  ctx.provide('cmdlineArgs', { get: () => args })
  // parseCmdline requires the launcher pair (cmdlineArgs + appExit).
  ctx.provide('appExit', ((code: number) => { void code }) as never)
  // The official Profile Loader identity every runtime recovery message must
  // name; a non-default value makes the authority observable in the tests.
  ctx.provide('profileContext', ({ name: 'tui-custom' }) as never)
  t.onTestFinished(async () => { await ctx.fiber.dispose() })
  applyStartup(ctx)
  return ctx
}

// ── the compatibility boundary selection (the startup-local comparator) ────
// The runner's shared `versionAtLeast` was retired (TS8-F2), so the
// startup-local comparator is exercised through its only surviving consumer,
// the matrix selection, at the exact prerelease/range boundaries.

test('the startup row withdraws all three OSC 7577 ambient fields as its first step', t => {
  const previousToken = process.env.OSC7577_TOKEN
  const previousHandoff = process.env.SPLIT_PROCESS_OSC7577_V1
  const previousHandoffV2 = process.env.SPLIT_PROCESS_OSC7577_V2
  process.env.OSC7577_TOKEN = 'dummy-token-replace-me'
  process.env.SPLIT_PROCESS_OSC7577_V1 = '{"version":1}'
  process.env.SPLIT_PROCESS_OSC7577_V2 = '{"version":2}'
  t.onTestFinished(() => {
    if (previousToken === undefined) delete process.env.OSC7577_TOKEN
    else process.env.OSC7577_TOKEN = previousToken
    if (previousHandoff === undefined) delete process.env.SPLIT_PROCESS_OSC7577_V1
    else process.env.SPLIT_PROCESS_OSC7577_V1 = previousHandoff
    if (previousHandoffV2 === undefined) delete process.env.SPLIT_PROCESS_OSC7577_V2
    else process.env.SPLIT_PROCESS_OSC7577_V2 = previousHandoffV2
  })
  mountStartup(t)
  assert.equal(process.env.OSC7577_TOKEN, undefined)
  assert.equal(process.env.SPLIT_PROCESS_OSC7577_V1, undefined)
  assert.equal(process.env.SPLIT_PROCESS_OSC7577_V2, undefined)
})

test('harnessCompatEntryFor selects the range whose inclusive min the version reaches', () => {
  assert.equal(harnessCompatEntryFor('0.1.0-rc.8')?.min, '0.1.0-rc.8', 'an inclusive lower bound belongs to its own range')
  assert.equal(harnessCompatEntryFor('0.1.1-rc.1')?.min, '0.1.1-rc.1')
  assert.equal(harnessCompatEntryFor('0.1.2-alpha.1')?.min, '0.1.2-alpha.1')
  assert.equal(harnessCompatEntryFor('0.1.3-alpha.1')?.min, '0.1.3-alpha.1')
  assert.equal(harnessCompatEntryFor('0.3.0-rc.2')?.fallbackTui, '0.7.1',
    'the previous rc.2 row keeps its published 0.7.1 pairing below the current floor')
  assert.equal(harnessCompatEntryFor('0.2.2-rc.2')?.fallbackTui, undefined,
    'the rc.2 row is below the current floor and no longer claims a published TUI pairing')
  assert.equal(harnessCompatEntryFor('0.2.2-rc.1')?.fallbackTui, '0.5.6', 'the previous rc.1 pairing is below the current floor')
  assert.equal(harnessCompatEntryFor('0.3.0')?.fallbackTui, '0.7.1')
  assert.equal(harnessCompatEntryFor('0.4.0-alpha.3')?.fallbackTui, undefined,
    'the unsupported alpha gap claims no released TUI pairing')
  assert.equal(harnessCompatEntryFor('0.4.0-rc.1'), undefined, 'the current supported line has no incompatible entry')
  assert.equal(harnessCompatEntryFor('0.4.0'), undefined)
  // The previous 0.2.1-rc.* family is now BELOW the floor and notices its
  // published 0.5.5 pairing; 0.2.1-rc.1 (a matrix row without a TUI) and the
  // 0.2.0-rc.2 family keep their historical entries.
  assert.equal(harnessCompatEntryFor('0.2.1-rc.5')?.fallbackTui, '0.5.5',
    'the previous family notices its published 0.5.5 TUI pairing')
  assert.equal(harnessCompatEntryFor('0.2.1-rc.1')?.fallbackTui, undefined)
  assert.equal(harnessCompatEntryFor('0.2.0-rc.2')?.fallbackTui, '0.5.2-rc.1',
    'the previous family notices its published next-channel TUI pairing')
})

test('harnessCompatEntryFor compares prerelease identifiers the semver way', () => {
  // A release beats any prerelease of the same core: 0.1.1 stays in the range
  // whose inclusive min is 0.1.1-rc.1.
  assert.equal(harnessCompatEntryFor('0.1.1')?.min, '0.1.1-rc.1')
  // rc.0 precedes rc.1 (and alpha.0 precedes alpha.1), so each stays in the
  // PREVIOUS range: prerelease identifiers order below the next bound.
  assert.equal(harnessCompatEntryFor('0.1.1-rc.0')?.min, '0.1.0-rc.8')
  assert.equal(harnessCompatEntryFor('0.1.2-alpha.0')?.min, '0.1.1-rc.1')
  // The exclusive upper bound belongs to the next range, never this one.
  assert.equal(harnessCompatEntryFor('0.1.0-rc.7')?.max, '0.1.0-rc.8')
  assert.equal(harnessCompatEntryFor('0.1.2-alpha.2')?.min, '0.1.2-alpha.2')
})

// ── the gate itself ────────────────────────────────────────────────────────

test('an older harness gets actionable npm upgrade guidance without a hard Loader-ordering throw', (t) => {
  forceInteractiveTty(t)
  const life = testLifecycle({ after: t.onTestFinished })
  const launcher = fakeLauncher(life, '0.1.0-rc.8')
  const stderr = captureStderr()
  try {
    const ctx = new Context()
    ctx.provide('cmdlineArgs', { get: () => ['--session', 's1'] })
    ctx.provide('appExit', ((code: number) => { void code }) as never)
    ctx.provide('profileContext', ({ name: 'tui-custom' }) as never)
    t.onTestFinished(async () => { await ctx.fiber.dispose() })
    assert.doesNotThrow(() => applyStartup(ctx), 'the advisory notice must not block concurrent profile mounting')
    assert.deepEqual((ctx.get(TUI_DAEMON_STARTUP_SERVICE) as { sessionLaunch?: unknown }).sessionLaunch, { kind: 'lookup', query: 's1' })
    const joined = stderr.lines.join('')
    assert.ok(joined.includes(`running dsh 0.1.0-rc.8`), `stderr must name the installed version:\n${joined}`)
    assert.ok(joined.includes(EXPECTED_REQUIREMENT), `stderr must name the npm floor:\n${joined}`)
    assert.ok(joined.includes(EXPECTED_UPGRADE), `stderr must give the exact npm upgrade:\n${joined}`)
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8')) as { version: string }
    assert.ok(joined.includes(`dsh-pi-tui v${pkg.version}`))
    assert.ok(joined.includes('dsh plugin --profile tui-custom -- add @xmoon76/dsh-pi-tui@0.2'))
    assert.ok(joined.includes('--profile tui-custom'), `stderr must name the launched Profile, not the default:\n${joined}`)
    assert.doesNotMatch(joined, /--profile pi-tui/u, `stderr must not offer a pi-tui recovery for a custom Profile:\n${joined}`)
    assert.doesNotMatch(joined, /pinned master source|pinned DSH master source distribution/u, `stderr must not keep Source Mode wording:\n${joined}`)
  } finally {
    stderr.restore()
    launcher.restore()
  }
})

test('the published 0.4.0-rc.1 harness version starts normally and provides the service', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const launcher = fakeLauncher(life, '0.4.0-rc.1')
  const stderr = captureStderr()
  try {
    const ctx = mountStartup(t, ['--session', 's1'])
    assert.ok(ctx.get(TUI_DAEMON_STARTUP_SERVICE) !== undefined, 'the daemon startup service must be provided')
    assert.deepEqual((ctx.get(TUI_DAEMON_STARTUP_SERVICE) as { sessionLaunch?: unknown }).sessionLaunch, { kind: 'lookup', query: 's1' })
    assert.equal(stderr.lines.length, 0, 'no gate message on a supported harness')
  } finally {
    stderr.restore()
    launcher.restore()
  }
})

test('the previous 0.2.0-rc.2 family is below the floor and gets the fallback notice', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const launcher = fakeLauncher(life, '0.2.0-rc.2')
  const stderr = captureStderr()
  try {
    const ctx = mountStartup(t, ['--session', 's1'])
    assert.ok(ctx.get(TUI_DAEMON_STARTUP_SERVICE) !== undefined, 'the advisory notice must not block mounting')
    const joined = stderr.lines.join('')
    assert.ok(joined.includes(EXPECTED_REQUIREMENT), `stderr must name the new floor:\n${joined}`)
    assert.ok(joined.includes(EXPECTED_UPGRADE), `stderr must give the exact npm upgrade:\n${joined}`)
    assert.ok(joined.includes('@xmoon76/dsh-pi-tui@0.5.2-rc.1'),
      `stderr must name the recorded pairing for that family:\n${joined}`)
  } finally {
    stderr.restore()
    launcher.restore()
  }
})

test('the intermediate 0.2.1-rc.1 release is REFUSED at runtime with no TUI pairing', (t) => {
  // The runtime gate, not just the peer range / matrix: a real launcher on the
  // intermediate rc.1 release must be told to upgrade and must NOT be offered a
  // TUI line (the compatibility matrix records that version without a `tui`).
  const life = testLifecycle({ after: t.onTestFinished })
  const launcher = fakeLauncher(life, '0.2.1-rc.1')
  const stderr = captureStderr()
  try {
    const ctx = mountStartup(t, ['--session', 's1'])
    assert.ok(ctx.get(TUI_DAEMON_STARTUP_SERVICE) !== undefined, 'the advisory notice must not block mounting')
    const joined = stderr.lines.join('')
    assert.ok(joined.includes('running dsh 0.2.1-rc.1'), `stderr must name the installed version:\n${joined}`)
    assert.ok(joined.includes(EXPECTED_REQUIREMENT), `stderr must name the 0.2.2-rc.1 floor:\n${joined}`)
    assert.ok(joined.includes(EXPECTED_UPGRADE), `stderr must give the exact npm upgrade:\n${joined}`)
    assert.doesNotMatch(joined, /compatible TUI line/u,
      `0.2.1-rc.1 has no paired TUI: no fallback line may be advertised:\n${joined}`)
    assert.doesNotMatch(joined, /@xmoon76\/dsh-pi-tui@0\.5\.\d/u,
      `the unsupported rc.1 release must never be told to install a 0.5.x TUI:\n${joined}`)
  } finally {
    stderr.restore()
    launcher.restore()
  }
})

test('the published floor and the rest of its supported release family start normally', (t) => {
  for (const version of ['0.4.0-rc.1', '0.4.0']) {
    const life = testLifecycle({ after: t.onTestFinished })
    const launcher = fakeLauncher(life, version)
    try {
      const ctx = mountStartup(t, [])
      assert.ok(ctx.get(TUI_DAEMON_STARTUP_SERVICE) !== undefined, `${version} should be supported`)
    } finally {
      launcher.restore()
    }
  }
})

test('an unresolvable launcher version does not block startup', (t) => {
  // process.argv[1] points at a path with no @deepseek-ai/dsh manifest: the
  // gate cannot prove incompatibility, so it must not refuse to start.
  const previous = process.argv[1]
  process.argv[1] = join(tmpdir(), 'dsh-startup-gate-nonexistent-bin')
  try {
    const ctx = mountStartup(t, [])
    assert.ok(ctx.get(TUI_DAEMON_STARTUP_SERVICE) !== undefined, 'unknown harness version must not block startup')
  } finally {
    process.argv[1] = previous
  }
})

test('a malformed installed DSH manifest surfaces instead of silently skipping the compatibility gate', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const launcher = fakeLauncher(life, '0.4.0-rc.1')
  writeFileSync(launcher.manifestPath, '{not valid json\n')
  try {
    assert.throws(() => mountStartup(t, []), SyntaxError)
  } finally {
    launcher.restore()
  }
})

test('an unreadable installed DSH manifest surfaces its errno instead of being treated as absent', (t) => {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
    t.skip('requires POSIX permission enforcement')
    return
  }
  const life = testLifecycle({ after: t.onTestFinished })
  const launcher = fakeLauncher(life, '0.4.0-rc.1')
  chmodSync(launcher.manifestPath, 0o000)
  try {
    assert.throws(() => mountStartup(t, []), (error: NodeJS.ErrnoException) => error.code === 'EACCES')
  } finally {
    chmodSync(launcher.manifestPath, 0o600)
    launcher.restore()
  }
})

test('--help never runs the action, on any harness', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const launcher = fakeLauncher(life, '0.1.0-rc.8')
  const stderr = captureStderr()
  try {
    const ctx = mountStartup(t, ['--help'])
    assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined, '--help must not provide the startup service')
    assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined, '--help must not provide the daemon startup service')
    assert.equal(stderr.lines.length, 0, '--help must not print the compatibility notice')
  } finally {
    stderr.restore()
    launcher.restore()
  }
})

test('web help and web commands never mount the interactive TUI startup', (t) => {
  const helpCtx = mountStartup(t, ['web', '--help'])
  assert.equal(helpCtx.get(TUI_STARTUP_SERVICE), undefined, 'web --help must not provide the TUI startup service')
  assert.equal(helpCtx.get(TUI_DAEMON_STARTUP_SERVICE), undefined, 'web --help must not provide the daemon startup service')
  const commandCtx = mountStartup(t, ['web', 'status'])
  assert.equal(commandCtx.get(TUI_STARTUP_SERVICE), undefined, 'web status must not provide the TUI startup service')
  assert.equal((commandCtx.get(TUI_DAEMON_STARTUP_SERVICE) as { kind?: string } | undefined)?.kind, 'web-control')
})

test('the CLI Session launch grammar maps the launcher argv to ONE intent', (t) => {
  const cases: Array<{ args: string[]; launch: unknown; preset?: string }> = [
    { args: [], launch: undefined },
    { args: ['--session'], launch: { kind: 'browse', query: '' } },
    { args: ['--session='], launch: { kind: 'browse', query: '' } },
    { args: ['--session', ''], launch: { kind: 'browse', query: '' } },
    { args: ['--session', '   '], launch: { kind: 'browse', query: '' } },
    { args: ['--session', 'mysql'], launch: { kind: 'lookup', query: 'mysql' } },
    { args: ['--session=mysql'], launch: { kind: 'lookup', query: 'mysql' } },
    { args: ['--session', ' mysql '], launch: { kind: 'lookup', query: 'mysql' } },
    { args: ['-c'], launch: { kind: 'continue' } },
    { args: ['--continue'], launch: { kind: 'continue' } },
    { args: ['-c', '--preset', 'x'], launch: { kind: 'continue' }, preset: 'x' },
    { args: ['--session', '--preset', 'x'], launch: { kind: 'browse', query: '' }, preset: 'x' },
    { args: ['--session', 'mysql', '--preset', 'x'], launch: { kind: 'lookup', query: 'mysql' }, preset: 'x' },
  ]
  for (const { args, launch, preset } of cases) {
    const ctx = mountStartup(t, args)
    const values = ctx.get(TUI_DAEMON_STARTUP_SERVICE) as { kind?: string; sessionLaunch?: unknown; presetId?: string } | undefined
    assert.ok(values !== undefined, `${args.join(' ')} must publish the daemon startup service`)
    assert.equal(values.kind, 'client')
    assert.deepEqual(values.sessionLaunch, launch, `${args.join(' ')}: the launch intent`)
    assert.equal(values.presetId, preset, `${args.join(' ')}: the preset is never swallowed by an optional value`)
  }
})

test('a conflicting --session/--continue launch fails before any startup side effect', (t) => {
  for (const args of [['--session', '-c'], ['-c', '--session', 'abc']]) {
    const stderr = captureStderr()
    const consoleBefore = console.error
    try {
      const { ctx, exitCodes, readyListenerCount } = mountStartupWithReady(t, args)
      assert.deepEqual(exitCodes, [1], `${args.join(' ')} must exit nonzero`)
      assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined, 'the startup service is never published')
      assert.equal(readyListenerCount(), 0, 'the readiness handshake is never armed')
      assert.equal(console.error, consoleBefore, 'the model-listing interception is never installed')
      assert.match(stderr.lines.join(''), /--session and --continue are mutually exclusive/u)
    } finally {
      stderr.restore()
    }
  }
})

/** Mount the startup row with captured `appReady` listeners and `appExit` codes. */
function mountStartupWithReady(t: TestContext, args: string[] = []): {
  ctx: Context
  fireReady: () => void
  exitCodes: number[]
  readyListenerCount: () => number
} {
  const exitCodes: number[] = []
  const listeners: (() => void)[] = []
  const ctx = new Context()
  ctx.provide('cmdlineArgs', { get: () => args })
  ctx.provide('appExit', ((code: number) => { exitCodes.push(code) }) as never)
  ctx.provide('profileContext', ({ name: 'tui-custom' }) as never)
  ctx.provide('appReady', ({
    onReady: (listener: () => void) => { listeners.push(listener); return () => {} },
  }) as never)
  t.onTestFinished(async () => { await ctx.fiber.dispose() })
  applyStartup(ctx)
  return { ctx, fireReady: () => { for (const listener of [...listeners]) listener() }, exitCodes, readyListenerCount: () => listeners.length }
}

test('--help never arms the missing-surface handshake', (t) => {
  // `--help` runs no action, so the readiness handshake is never registered
  // (commander's own help path exits 0 through appExit, which is unrelated).
  const { ctx, fireReady, exitCodes, readyListenerCount } = mountStartupWithReady(t, ['--help'])
  assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined)
  assert.equal(readyListenerCount(), 0, '--help must not register a readiness listener')
  fireReady()
  assert.deepEqual(exitCodes, [0], 'only commander\'s own help exit is requested')
})

test('harnessCompatEntryFor follows the official DSH tag matrix below the published 0.4.0-rc.1 floor', () => {
  // These entries correspond to the published dsh-v* tags, not invented versions.
  const matrix: readonly [string, string | undefined][] = [
    ['0.1.0-rc.7', undefined],
    ['0.1.0-rc.8', '0.2'],
    ['0.1.1-rc.1', '0.3'],
    ['0.1.1-rc.2', '0.3'],
    ['0.1.2-alpha.1', undefined],
    ['0.1.2-alpha.2', '0.4.0-alpha.1'],
    ['0.1.2-alpha.3', '0.4.0-alpha.1'],
    ['0.1.2-alpha.4', '0.4.0-alpha.2'],
    ['0.1.2-alpha.5', '0.4.0-alpha.2'],
    ['0.1.2-rc.1', '0.4.1'],
    ['0.1.3-alpha.1', undefined],
    ['0.1.3-alpha.2', '0.4.3-alpha.2'],
    ['0.1.5-alpha.1', undefined],
    ['0.1.5-alpha.2', undefined],
    ['0.1.5-rc.1', '0.4.6'],
    ['0.1.5-rc.2', '0.4.6'],
    // Published, but below the current line's alpha.2 Client-contract floor.
    ['0.1.6-alpha.1', '0.4.7-alpha.1'],
    // Published and below the 0.1.7 profile-config/preset floor (PR A):
    // the released 0.4.7-alpha.2 line remains the compatible fallback.
    ['0.1.6-alpha.2', '0.4.7-alpha.2'],
    ['0.1.7-rc.2', '0.5.0'],
    ['0.2.0-rc.1', '0.5.0'],
    // Below the 0.2.1-rc.2 candidate floor. The 0.2.0-rc.2 row keeps its
    // published `next`-channel 0.5.2-rc.1 pairing; 0.2.1-rc.1 has no TUI.
    ['0.2.0-rc.2', '0.5.2-rc.1'],
    ['0.2.0', '0.5.2-rc.1'],
    ['0.2.1-rc.1', undefined],
    // Below the current floor: the 0.2.1-rc.2 row owns the
    // published 0.5.5 line, then the 0.2.2-rc.1 row owns the 0.5.6 line, and
    // the 0.2.2-rc.2 row is a compatibility gap with no published TUI pairing.
    ['0.2.1-rc.2', '0.5.5'],
    ['0.2.1-rc.5', '0.5.5'],
    ['0.2.1', '0.5.5'],
    ['0.2.2-rc.0', '0.5.5'],
    ['0.2.2-rc.1', '0.5.6'],
    ['0.2.2-rc.2', undefined],
    ['0.2.2-rc.3', '0.6.0'],
    ['0.2.2', '0.6.0'],
  ]
  for (const [version, fallback] of matrix) {
    const entry = harnessCompatEntryFor(version)
    assert.ok(entry !== undefined, `${version} must match an incompatible entry`)
    assert.equal(entry.upgradeDsh, FLOOR_ENTRY?.upgradeDsh)
    assert.equal(entry.fallbackTui, fallback, `${version} must use its historically compatible TUI line`)
    const message = incompatibleHarnessMessage(version, entry, 'tui-custom')
    if (fallback === undefined) {
      assert.doesNotMatch(message, /compatible TUI line/u, `${version} must not advertise an unknown fallback`)
    } else {
      assert.ok(message.includes(`@xmoon76/dsh-pi-tui@${fallback}`), `${version} must advertise ${fallback}`)
    }
  }
  assert.equal(harnessCompatEntryFor('0.1.6-alpha.1')?.upgradeDsh, FLOOR_ENTRY?.upgradeDsh, 'the previous alpha.1 is below the floor')
  assert.equal(harnessCompatEntryFor('0.1.6-alpha.2')?.fallbackTui, '0.4.7-alpha.2', 'the released 0.1.6-alpha.2 line falls back to its released TUI')
  const previousRc1 = harnessCompatEntryFor('0.1.7-rc.1')
  assert.equal(previousRc1?.upgradeDsh, FLOOR_ENTRY?.upgradeDsh, 'the previous rc.1 line upgrades to the current target')
  assert.equal(previousRc1?.fallbackTui, '0.4.8', 'rc.1 remains paired with the released 0.4.8 line')
  assert.equal(harnessCompatEntryFor('0.3.0-rc.2')?.fallbackTui, '0.7.1', 'the previous row keeps its published pairing')
  assert.equal(harnessCompatEntryFor('0.2.2-rc.2')?.fallbackTui, undefined,
    'the rc.2 row is below the published floor and claims no TUI')
  assert.equal(harnessCompatEntryFor('0.2.2-rc.1')?.fallbackTui, '0.5.6', 'the previous rc.1 line keeps its published pairing')
  assert.equal(harnessCompatEntryFor('0.3.0')?.fallbackTui, '0.7.1')
  assert.equal(harnessCompatEntryFor('0.4.0-rc.1'), undefined, 'the published npm floor is supported')
  assert.equal(harnessCompatEntryFor('0.4.0'), undefined, 'the stable line above the floor is supported')
  const unsupportedAlpha = harnessCompatEntryFor('0.4.0-alpha.3')
  assert.equal(unsupportedAlpha?.min, '0.3.1-0', 'the interim alpha gap starts at the previous exclusive upper bound')
  assert.equal(unsupportedAlpha?.max, '0.4.0-rc.1', 'the interim alpha gap ends at the current floor')
  assert.equal(unsupportedAlpha?.fallbackTui, undefined, 'the interim alpha gap claims no TUI pairing')
  for (const version of ['0.2.3-0', '0.2.3-alpha.1', '0.2.3-alpha.4', '0.2.3', '0.3.0-rc.1', '0.3.1-0', '0.4.0-alpha.1', '1.0.0']) {
    const entry = harnessCompatEntryFor(version)
    assert.ok(entry !== undefined, version)
    assert.equal(entry.fallbackTui, undefined)
    const message = incompatibleHarnessMessage(version, entry, 'tui-custom')
    assert.ok(message.includes(EXPECTED_REQUIREMENT), version)
    assert.ok(message.includes(EXPECTED_UPGRADE), version)
    assert.match(message, entry.max === undefined ? /Install the recommended DeepSeek Harness version:/u : /Upgrade DeepSeek Harness:/u)
  }
})
