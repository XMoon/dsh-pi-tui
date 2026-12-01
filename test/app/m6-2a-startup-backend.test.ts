/**
 * M6-2A startup backend selection: the ONE public backend decision
 * (`DSH_PI_TUI_BACKEND` > Profile `tui-startup.backend` > `direct`) and the
 * mutually exclusive `tuiStartup` / `tuiDaemonStartup` publication, plus the
 * fail-closed paths.
 *
 * Evidence level: structural. These mount the startup row on a real Cordis
 * `Context` with a structural `cmdlineArgs`/`appExit`/`appReady` provider — the
 * same harness the existing startup tests use. They prove the ROW's decision
 * and handshake semantics, not a real `dsh` process (that is the packed smoke).
 * @module @xmoon76/dsh-pi-tui/m6-2a-startup-backend.test
 */

import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  apply as applyStartup,
  TUI_STARTUP_SERVICE,
  TUI_DAEMON_STARTUP_SERVICE,
  type Config,
} from '../../src/startup.ts'

const BACKEND_ENV = 'DSH_PI_TUI_BACKEND'

/** A structural Config carrying one backend value (the Loader would supply a
 *  schemastery volatile reference; the row only reads `.get()`). */
function configOf(backend: string): Config {
  return { backend: { get: () => backend } }
}

interface Mounted {
  ctx: Context
  exitCodes: number[]
  fireReady: () => void
  readyListenerCount: () => number
}

function mount(t: TestContext, args: string[], config?: Config): Mounted {
  const exitCodes: number[] = []
  const listeners: (() => void)[] = []
  const ctx = new Context()
  ctx.provide('cmdlineArgs', { get: () => args })
  ctx.provide('appExit', ((code: number) => { exitCodes.push(code) }) as never)
  // The official Profile Loader identity; startup recovery text must use it.
  ctx.provide('profileContext', ({ name: 'tui-custom' }) as never)
  ctx.provide('appReady', ({
    onReady: (listener: () => void) => { listeners.push(listener); return () => {} },
  }) as never)
  t.after(async () => { await ctx.fiber.dispose() })
  applyStartup(ctx, config)
  return {
    ctx,
    exitCodes,
    fireReady: () => { for (const listener of [...listeners]) listener() },
    readyListenerCount: () => listeners.length,
  }
}

/** Run `fn` with a temporary process.env backend value (undefined = unset). */
function withEnv<T>(value: string | undefined, fn: () => T): T {
  const had = BACKEND_ENV in process.env
  const previous = process.env[BACKEND_ENV]
  if (value === undefined) delete process.env[BACKEND_ENV]
  else process.env[BACKEND_ENV] = value
  try {
    return fn()
  } finally {
    if (had) process.env[BACKEND_ENV] = previous
    else delete process.env[BACKEND_ENV]
  }
}

/** Force `process.platform` and BOTH stdin/stdout `isTTY` for the duration of `fn`. */
function withDaemonPlatform<T>(platform: NodeJS.Platform, tty: boolean, fn: () => T): T {
  return withTty(platform, tty, tty, fn)
}

/** Force `process.platform` and independent stdin/stdout TTY capabilities. */
function withTty<T>(platform: NodeJS.Platform, stdinTty: boolean, stdoutTty: boolean, fn: () => T): T {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
  const stdoutDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  Object.defineProperty(process.stdin, 'isTTY', { value: stdinTty, configurable: true })
  Object.defineProperty(process.stdout, 'isTTY', { value: stdoutTty, configurable: true })
  try {
    return fn()
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor)
    if (stdinDescriptor !== undefined) Object.defineProperty(process.stdin, 'isTTY', stdinDescriptor)
    else delete (process.stdin as { isTTY?: boolean }).isTTY
    if (stdoutDescriptor !== undefined) Object.defineProperty(process.stdout, 'isTTY', stdoutDescriptor)
    else delete (process.stdout as { isTTY?: boolean }).isTTY
  }
}

/** Silence and capture stderr writes for the duration of `fn`. */
function captureStderr<T>(fn: () => T): { value: T; text: string } {
  const lines: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string) => { lines.push(chunk); return true }) as typeof process.stderr.write
  try {
    const value = fn()
    return { value, text: lines.join('') }
  } finally {
    process.stderr.write = original
  }
}

// ── precedence (plan §5) ───────────────────────────────────────────────────

test('no ENV and no Profile value defaults to Direct', (t) => {
  withEnv(undefined, () => {
    const { ctx } = mount(t, [])
    assert.ok(ctx.get(TUI_STARTUP_SERVICE) !== undefined, 'Direct provides tuiStartup')
    assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined, 'Direct never provides the daemon service')
  })
})

test('Profile direct with no ENV resolves to Direct', (t) => {
  withEnv(undefined, () => {
    const { ctx } = mount(t, [], configOf('direct'))
    assert.ok(ctx.get(TUI_STARTUP_SERVICE) !== undefined)
    assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined)
  })
})

test('Profile daemon on Linux with a TTY resolves to Daemon', (t) => {
  withEnv(undefined, () => {
    withDaemonPlatform('linux', true, () => {
      const { ctx } = mount(t, [], configOf('daemon'))
      assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined, 'Daemon never provides the Direct service')
      assert.ok(ctx.get(TUI_DAEMON_STARTUP_SERVICE) !== undefined, 'Daemon provides tuiDaemonStartup')
    })
  })
})

test('ENV=direct overrides a persisted Profile daemon', (t) => {
  withEnv('direct', () => {
    const { ctx } = mount(t, [], configOf('daemon'))
    assert.ok(ctx.get(TUI_STARTUP_SERVICE) !== undefined)
    assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined)
  })
})

test('ENV=daemon overrides a persisted Profile direct', (t) => {
  withEnv('daemon', () => {
    withDaemonPlatform('linux', true, () => {
      const { ctx } = mount(t, [], configOf('direct'))
      assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined)
      assert.ok(ctx.get(TUI_DAEMON_STARTUP_SERVICE) !== undefined)
    })
  })
})

// ── illegal input fails closed ────────────────────────────────────────────

for (const bad of ['', 'wire-local', 'remote', 'DAEMON', ' daemon', 'true']) {
  test(`ENV ${JSON.stringify(bad)} is an illegal input, never Direct fallback`, (t) => {
    withEnv(bad, () => {
      const { value: mounted, text } = captureStderr(() => mount(t, []))
      assert.equal(mounted.ctx.get(TUI_STARTUP_SERVICE), undefined, 'no Direct fallback on an illegal ENV')
      assert.equal(mounted.ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined, 'no Daemon fallback on an illegal ENV')
      assert.deepEqual(mounted.exitCodes, [1], 'an illegal ENV exits nonzero')
      assert.match(text, /invalid-backend|DSH_PI_TUI_BACKEND/u)
    })
  })
}

test('an illegal Profile value with no ENV fails closed (never Direct)', (t) => {
  withEnv(undefined, () => {
    const { ctx, exitCodes } = mount(t, [], configOf('wire-local'))
    assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined)
    assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined)
    assert.deepEqual(exitCodes, [1])
  })
})

test('an illegal Profile value is still overridden by a valid ENV', (t) => {
  withEnv('direct', () => {
    const { ctx, exitCodes } = mount(t, [], configOf('wire-local'))
    assert.ok(ctx.get(TUI_STARTUP_SERVICE) !== undefined, 'the explicit ENV launch is honored')
    assert.deepEqual(exitCodes, [], 'a valid ENV override does not fail')
  })
})

test('Profile daemon on macOS with a TTY resolves to Daemon', (t) => {
  withEnv(undefined, () => {
    withDaemonPlatform('darwin', true, () => {
      const { ctx } = mount(t, [], configOf('daemon'))
      assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined, 'Daemon never provides the Direct service')
      assert.ok(ctx.get(TUI_DAEMON_STARTUP_SERVICE) !== undefined, 'macOS daemon provides tuiDaemonStartup')
    })
  })
})

test('Profile daemon on Windows with a TTY resolves to Daemon', (t) => {
  withEnv(undefined, () => {
    withDaemonPlatform('win32', true, () => {
      const { ctx } = mount(t, [], configOf('daemon'))
      assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined, 'Daemon never provides the Direct service')
      assert.ok(ctx.get(TUI_DAEMON_STARTUP_SERVICE) !== undefined, 'Windows daemon provides tuiDaemonStartup')
    })
  })
})

test('daemon on an unsupported platform fails closed with the platform reason', (t) => {
  withEnv('daemon', () => {
    withDaemonPlatform('freebsd', true, () => {
      const { ctx, exitCodes } = mount(t, [])
      assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined)
      assert.deepEqual(exitCodes, [1])
    })
  })
})

test('daemon without an interactive TTY fails closed', (t) => {
  withEnv('daemon', () => {
    withDaemonPlatform('linux', false, () => {
      const { ctx, exitCodes } = mount(t, [])
      assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined)
      assert.deepEqual(exitCodes, [1])
    })
  })
})

test('daemon with a TTY stdin but a redirected stdout fails closed (output capability checked)', (t) => {
  withEnv('daemon', () => {
    withTty('linux', true, false, () => {
      const { ctx, exitCodes } = mount(t, [])
      assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined)
      assert.deepEqual(exitCodes, [1])
    })
  })
})

test('daemon with a redirected stdin but a TTY stdout fails closed (input capability checked)', (t) => {
  withEnv('daemon', () => {
    withTty('linux', false, true, () => {
      const { ctx, exitCodes } = mount(t, [])
      assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined)
      assert.deepEqual(exitCodes, [1])
    })
  })
})

// ── --help mounts neither ─────────────────────────────────────────────────

test('--help provides neither startup service', (t) => {
  withEnv('daemon', () => {
    withDaemonPlatform('linux', true, () => {
      const { ctx, exitCodes } = mount(t, ['--help'])
      assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined)
      assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined)
      // commander's own help exit is requested; no backend verdict.
      assert.deepEqual(exitCodes, [0])
    })
  })
})

// ── the daemon cold-ready handshake ───────────────────────────────────────

test('daemon readiness without a mounted Coordinator exits nonzero with an actionable error', (t) => {
  withEnv('daemon', () => {
    withDaemonPlatform('linux', true, () => {
      const { ctx, fireReady, exitCodes } = mount(t, [])
      assert.ok(ctx.get(TUI_DAEMON_STARTUP_SERVICE) !== undefined)
      const { text } = captureStderr(() => { fireReady() })
      assert.deepEqual(exitCodes, [1], 'a missing launcher row must exit nonzero')
      assert.match(text, /daemon launcher row did not mount/u)
      assert.match(text, /tuiDaemonStartup/u)
      assert.match(text, /DSH_PI_TUI_BACKEND=daemon dsh --profile tui-custom/u)
      assert.doesNotMatch(text, /--profile pi-tui/u, 'the recovery command must not fall back to the default Profile')
    })
  })
})

test('Windows readiness failure prints the PowerShell-equivalent re-run command', (t) => {
  withEnv('daemon', () => {
    withDaemonPlatform('win32', true, () => {
      const { ctx, fireReady, exitCodes } = mount(t, [])
      assert.ok(ctx.get(TUI_DAEMON_STARTUP_SERVICE) !== undefined)
      const { text } = captureStderr(() => { fireReady() })
      assert.deepEqual(exitCodes, [1])
      assert.match(text, /\$env:DSH_PI_TUI_BACKEND='daemon'; dsh --profile tui-custom/u)
      assert.doesNotMatch(text, /DSH_PI_TUI_BACKEND=daemon dsh --profile/u, 'Windows must never print the POSIX assignment form')
    })
  })
})

test('daemon readiness with a mounted Coordinator does not exit', (t) => {
  withEnv('daemon', () => {
    withDaemonPlatform('linux', true, () => {
      const { ctx, fireReady, exitCodes } = mount(t, [])
      const startup = ctx.get(TUI_DAEMON_STARTUP_SERVICE) as { markCoordinatorMounted?: () => void }
      startup.markCoordinatorMounted?.()
      const { text } = captureStderr(() => { fireReady() })
      assert.deepEqual(exitCodes, [], 'a mounted launcher must not exit')
      assert.equal(text, '')
    })
  })
})

test('an HMR re-apply after readiness committed delivers no daemon verdict', (t) => {
  withEnv('daemon', () => {
    withDaemonPlatform('linux', true, () => {
      const listeners: (() => void)[] = []
      const exitCodes: number[] = []
      const ctx = new Context()
      ctx.provide('cmdlineArgs', { get: () => [] as string[] })
      ctx.provide('appExit', ((code: number) => { exitCodes.push(code) }) as never)
      // A listener set that ALREADY COMMITTED: an onReady registered after the
      // commit runs synchronously inside onReady itself.
      ctx.provide('appReady', ({
        onReady: (listener: () => void) => { listener(); return () => {} },
      }) as never)
      t.after(async () => { await ctx.fiber.dispose() })
      const { text } = captureStderr(() => { applyStartup(ctx, configOf('daemon')) })
      assert.deepEqual(exitCodes, [], 'a re-applied row that witnessed no startup delivers no verdict')
      assert.equal(text, '')
      void listeners
    })
  })
})

// ── the fail-closed path has zero side effects ────────────────────────────

test('a fail-closed backend decision installs no interception and arms no handshake', (t) => {
  withEnv('wire-local', () => {
    const consoleErrorBefore = console.error
    const { value: mounted, text } = captureStderr(() => mount(t, []))
    assert.equal(console.error, consoleErrorBefore, 'the model-listing interception was never installed')
    assert.equal(mounted.readyListenerCount(), 0, 'no readiness handshake was armed')
    assert.equal(mounted.ctx.get(TUI_STARTUP_SERVICE), undefined)
    assert.deepEqual(mounted.exitCodes, [1])
    assert.match(text, /invalid-backend|wire-local/u)
  })
})

// ── daemon management grammar (M6-2C) ─────────────────────────────────────

function daemonControl(ctx: Context): { kind: string; control?: { verb: string; lines?: number; autostart?: boolean }; markCoordinatorMounted?: () => void } | undefined {
  return ctx.get(TUI_DAEMON_STARTUP_SERVICE) as { kind: string; control?: { verb: string; lines?: number; autostart?: boolean }; markCoordinatorMounted?: () => void } | undefined
}

test('daemon status publishes one control intent and opens no TUI', (t) => {
  withEnv('direct', () => {
    const { ctx } = mount(t, ['daemon', 'status'])
    const startup = daemonControl(ctx)
    assert.equal(startup?.kind, 'control')
    assert.equal(startup?.control?.verb, 'status')
    assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined, 'a management command never publishes the Direct TUI')
  })
})

for (const verb of ['enable', 'disable'] as const) {
  test(`daemon ${verb} publishes one control intent and opens no TUI`, (t) => {
    withEnv('direct', () => {
      const { ctx } = mount(t, ['daemon', verb])
      assert.equal(daemonControl(ctx)?.kind, 'control')
      assert.equal(daemonControl(ctx)?.control?.verb, verb)
      assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined, 'a management command never publishes the Direct TUI')
    })
  })

  test(`daemon ${verb} with an extra positional or session flag exits 2 and publishes no service`, (t) => {
    for (const args of [['daemon', verb, 'extra'], ['--session', 'mysql', 'daemon', verb], ['daemon', verb, '--lines', '20']]) {
      const { ctx, exitCodes } = mount(t, args)
      assert.equal(daemonControl(ctx), undefined, `${args.join(' ')} must not publish a service`)
      assert.deepEqual(exitCodes, [2])
    }
  })
}

for (const backend of ['daemon', 'wire-local', '']) {
  test(`daemon status ignores ENV ${JSON.stringify(backend)} and keeps the same control intent`, (t) => {
    withEnv(backend, () => {
      const { ctx, exitCodes } = mount(t, ['daemon', 'status'])
      assert.equal(daemonControl(ctx)?.control?.verb, 'status')
      assert.deepEqual(exitCodes, [], 'an invalid backend value must not block a management command')
    })
  })
}

test('daemon logs --lines carries the validated line budget', (t) => {
  const { ctx } = mount(t, ['daemon', 'logs', '--lines', '250'])
  assert.equal(daemonControl(ctx)?.control?.verb, 'logs')
  assert.equal(daemonControl(ctx)?.control?.lines, 250)
})

test('daemon logs without --lines uses the default line budget', (t) => {
  const { ctx } = mount(t, ['daemon', 'logs'])
  assert.equal(daemonControl(ctx)?.control?.verb, 'logs')
  assert.equal(daemonControl(ctx)?.control?.lines, undefined)
})

test('daemon install --autostart publishes the install-only autostart intent and opens no TUI', (t) => {
  withEnv('direct', () => {
    const { ctx, exitCodes } = mount(t, ['daemon', 'install', '--autostart'])
    assert.equal(daemonControl(ctx)?.kind, 'control')
    assert.equal(daemonControl(ctx)?.control?.verb, 'install')
    assert.equal(daemonControl(ctx)?.control?.autostart, true)
    assert.deepEqual(exitCodes, [])
    assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined, 'a management command never publishes the Direct TUI')
  })
})

test('daemon install without --autostart carries no autostart intent', (t) => {
  const { ctx } = mount(t, ['daemon', 'install'])
  assert.equal(daemonControl(ctx)?.control?.verb, 'install')
  assert.equal(daemonControl(ctx)?.control?.autostart, undefined)
})

test('daemon status with --autostart exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['daemon', 'status', '--autostart'])
  assert.equal(daemonControl(ctx), undefined, 'only install accepts the login-startup opt-in')
  assert.deepEqual(exitCodes, [2])
})

for (const bad of ['0', '1001', '-1', '1.5', 'abc', '']) {
  test(`daemon logs --lines ${JSON.stringify(bad)} is a usage error with no service`, (t) => {
    const { ctx, exitCodes } = mount(t, ['daemon', 'logs', '--lines', bad])
    assert.equal(daemonControl(ctx), undefined)
    assert.deepEqual(exitCodes, [2])
  })
}

test('daemon without a verb exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['daemon'])
  assert.equal(daemonControl(ctx), undefined)
  assert.deepEqual(exitCodes, [2])
})

test('an unknown daemon verb exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['daemon', 'destroy'])
  assert.equal(daemonControl(ctx), undefined)
  assert.deepEqual(exitCodes, [2])
})

test('an extra positional on a daemon verb exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['daemon', 'status', 'extra'])
  assert.equal(daemonControl(ctx), undefined)
  assert.deepEqual(exitCodes, [2])
})

test('a public session flag mixed with a daemon verb exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['--session', 'mysql', 'daemon', 'status'])
  assert.equal(daemonControl(ctx), undefined)
  assert.deepEqual(exitCodes, [2])
})

test('daemon help and daemon status help exit 0 and publish no service', (t) => {
  for (const args of [['daemon', '--help'], ['daemon', 'status', '--help']]) {
    const { ctx, exitCodes } = mount(t, args)
    assert.equal(daemonControl(ctx), undefined, `${args.join(' ')} must not publish a control intent`)
    assert.deepEqual(exitCodes, [0])
  }
})

test('a Host-only process rejects the management route without publishing a service', (t) => {
  const hostEntry = join(testLifecycle(t).tempDir('m62c-host-only-'), 'local-host.mjs')
  writeFileSync(hostEntry, '')
  const previousArgv = process.argv[1]
  const previousRole = process.env.DSH_PI_TUI_ROLE
  const previousEntry = process.env.DSH_PI_TUI_HOST_ENTRY
  process.argv[1] = hostEntry
  process.env.DSH_PI_TUI_ROLE = 'host'
  process.env.DSH_PI_TUI_HOST_ENTRY = hostEntry
  try {
    const { ctx, exitCodes } = mount(t, ['daemon', 'status'])
    assert.equal(daemonControl(ctx), undefined, 'a Host-only process must not acquire a management intent')
    assert.deepEqual(exitCodes, [2])
  } finally {
    process.argv[1] = previousArgv
    if (previousRole === undefined) delete process.env.DSH_PI_TUI_ROLE
    else process.env.DSH_PI_TUI_ROLE = previousRole
    if (previousEntry === undefined) delete process.env.DSH_PI_TUI_HOST_ENTRY
    else process.env.DSH_PI_TUI_HOST_ENTRY = previousEntry
  }
})

test('a management command works without an interactive TTY', (t) => {
  // The test process itself is not a TTY: the daemon backend would fail closed,
  // but a management command must still publish its control intent.
  const { ctx, exitCodes } = mount(t, ['daemon', 'start'])
  assert.equal(daemonControl(ctx)?.control?.verb, 'start')
  assert.deepEqual(exitCodes, [])
})

test('a management cold-ready commit without the launcher row exits nonzero', (t) => {
  const { ctx, fireReady, exitCodes } = mount(t, ['daemon', 'status'])
  assert.ok(daemonControl(ctx) !== undefined)
  const { text } = captureStderr(() => { fireReady() })
  assert.deepEqual(exitCodes, [1])
  assert.match(text, /daemon launcher row did not mount/u)
})

test('a mounted management launcher suppresses the cold-ready error', (t) => {
  const { ctx, fireReady, exitCodes } = mount(t, ['daemon', 'status'])
  daemonControl(ctx)?.markCoordinatorMounted?.()
  const { text } = captureStderr(() => { fireReady() })
  assert.deepEqual(exitCodes, [])
  assert.equal(text, '')
})

// ── headless Web CLI grammar (M6 Web CLI) ─────────────────────────────────

function webControl(ctx: Context): { kind: string; control?: { verb: string }; markCoordinatorMounted?: () => void } | undefined {
  return ctx.get(TUI_DAEMON_STARTUP_SERVICE) as { kind: string; control?: { verb: string }; markCoordinatorMounted?: () => void } | undefined
}

for (const verb of ['status', 'enable', 'disable', 'url', 'open']) {
  test(`web ${verb} publishes one web-control intent and opens no TUI`, (t) => {
    withEnv('direct', () => {
      const { ctx } = mount(t, ['web', verb])
      const startup = webControl(ctx)
      assert.equal(startup?.kind, 'web-control')
      assert.equal(startup?.control?.verb, verb)
      assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined, 'a web command never publishes the Direct TUI')
    })
  })
}

for (const backend of ['daemon', 'wire-local', '']) {
  test(`web status ignores ENV ${JSON.stringify(backend)} and keeps the same web-control intent`, (t) => {
    withEnv(backend, () => {
      const { ctx, exitCodes } = mount(t, ['web', 'status'])
      assert.equal(webControl(ctx)?.control?.verb, 'status')
      assert.deepEqual(exitCodes, [], 'an invalid backend value must not block a web command')
    })
  })
}

test('web without a verb exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['web'])
  assert.equal(webControl(ctx), undefined)
  assert.deepEqual(exitCodes, [2])
})

test('an unknown web verb exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['web', 'destroy'])
  assert.equal(webControl(ctx), undefined)
  assert.deepEqual(exitCodes, [2])
})

test('an extra positional on a web verb exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['web', 'status', 'extra'])
  assert.equal(webControl(ctx), undefined)
  assert.deepEqual(exitCodes, [2])
})

test('a session flag before a web verb exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['--session', 'mysql', 'web', 'status'])
  assert.equal(webControl(ctx), undefined)
  assert.deepEqual(exitCodes, [2])
})

test('a session flag after a web verb exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['web', 'status', '--session', 'mysql'])
  assert.equal(webControl(ctx), undefined)
  assert.deepEqual(exitCodes, [2])
})

test('web help and web status help exit 0 and publish no service', (t) => {
  for (const args of [['web', '--help'], ['web', 'status', '--help'], ['web', 'url', '--help']]) {
    const { ctx, exitCodes } = mount(t, args)
    assert.equal(webControl(ctx), undefined, `${args.join(' ')} must not publish a web-control intent`)
    assert.deepEqual(exitCodes, [0])
  }
})

test('acp stdio publishes only the ACP stdio intent and no TUI surface', (t) => {
  const { ctx, exitCodes } = mount(t, ['acp', 'stdio'])
  const startup = ctx.get(TUI_DAEMON_STARTUP_SERVICE) as { kind?: string } | undefined
  assert.equal(startup?.kind, 'acp-stdio')
  assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined)
  assert.deepEqual(exitCodes, [])
})

test('acp grammar rejects no verb, an extra positional and a session flag; help stays successful', (t) => {
  for (const args of [['acp'], ['acp', 'stdio', 'extra'], ['acp', 'stdio', '--session', 'x']]) {
    const captured = captureStderr(() => mount(t, args))
    assert.equal((captured.value.ctx.get(TUI_DAEMON_STARTUP_SERVICE) as { kind?: string } | undefined), undefined,
      `${args.join(' ')} must not publish the ACP stdio intent`)
    assert.deepEqual(captured.value.exitCodes, [2], `${args.join(' ')} must fail usage`)
    assert.match(captured.text, /error:/u)
  }
  for (const args of [['acp', '--help'], ['acp', 'stdio', '--help']]) {
    const { ctx, exitCodes } = mount(t, args)
    assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined, `${args.join(' ')} must not publish a service`)
    assert.deepEqual(exitCodes, [0], `${args.join(' ')} must be help-only`)
  }
})

test('a Host-only process rejects the ACP stdio route without publishing a service', (t) => {
  const hostEntry = join(testLifecycle(t).tempDir('m6acp-host-only-'), 'local-host.mjs')
  writeFileSync(hostEntry, '')
  const previousArgv = process.argv[1]
  const previousRole = process.env.DSH_PI_TUI_ROLE
  const previousEntry = process.env.DSH_PI_TUI_HOST_ENTRY
  process.argv[1] = hostEntry
  process.env.DSH_PI_TUI_ROLE = 'host'
  process.env.DSH_PI_TUI_HOST_ENTRY = hostEntry
  try {
    const { ctx, exitCodes } = mount(t, ['acp', 'stdio'])
    assert.equal(ctx.get(TUI_DAEMON_STARTUP_SERVICE), undefined,
      'a Host-only process must not acquire the ACP stdio intent')
    assert.deepEqual(exitCodes, [2])
  } finally {
    process.argv[1] = previousArgv
    if (previousRole === undefined) delete process.env.DSH_PI_TUI_ROLE
    else process.env.DSH_PI_TUI_ROLE = previousRole
    if (previousEntry === undefined) delete process.env.DSH_PI_TUI_HOST_ENTRY
    else process.env.DSH_PI_TUI_HOST_ENTRY = previousEntry
  }
})

test('a Host-only process rejects the web route without publishing a service', (t) => {
  const hostEntry = join(testLifecycle(t).tempDir('m6web-host-only-'), 'local-host.mjs')
  writeFileSync(hostEntry, '')
  const previousArgv = process.argv[1]
  const previousRole = process.env.DSH_PI_TUI_ROLE
  const previousEntry = process.env.DSH_PI_TUI_HOST_ENTRY
  process.argv[1] = hostEntry
  process.env.DSH_PI_TUI_ROLE = 'host'
  process.env.DSH_PI_TUI_HOST_ENTRY = hostEntry
  try {
    const { ctx, exitCodes } = mount(t, ['web', 'status'])
    assert.equal(webControl(ctx), undefined, 'a Host-only process must not acquire a web-control intent')
    assert.deepEqual(exitCodes, [2])
  } finally {
    process.argv[1] = previousArgv
    if (previousRole === undefined) delete process.env.DSH_PI_TUI_ROLE
    else process.env.DSH_PI_TUI_ROLE = previousRole
    if (previousEntry === undefined) delete process.env.DSH_PI_TUI_HOST_ENTRY
    else process.env.DSH_PI_TUI_HOST_ENTRY = previousEntry
  }
})

test('a web command works without an interactive TTY', (t) => {
  const { ctx, exitCodes } = mount(t, ['web', 'url'])
  assert.equal(webControl(ctx)?.control?.verb, 'url')
  assert.deepEqual(exitCodes, [])
})

test('a web cold-ready commit without the launcher row exits nonzero with the web CLI message', (t) => {
  const { ctx, fireReady, exitCodes } = mount(t, ['web', 'status'])
  assert.ok(webControl(ctx) !== undefined)
  const { text } = captureStderr(() => { fireReady() })
  assert.deepEqual(exitCodes, [1])
  assert.match(text, /web CLI command/u)
  assert.match(text, /daemon launcher row did not mount/u)
  assert.doesNotMatch(text, /daemon TUI/u)
})

test('a mounted web launcher suppresses the cold-ready error', (t) => {
  const { ctx, fireReady, exitCodes } = mount(t, ['web', 'status'])
  webControl(ctx)?.markCoordinatorMounted?.()
  const { text } = captureStderr(() => { fireReady() })
  assert.deepEqual(exitCodes, [])
  assert.equal(text, '')
})

// ── headless ACP CLI grammar (PR-C ACP headless CLI) ──────────────────────

function acpController(ctx: Context): { kind: string; control?: { verb: string }; markCoordinatorMounted?: () => void } | undefined {
  return ctx.get(TUI_DAEMON_STARTUP_SERVICE) as { kind: string; control?: { verb: string }; markCoordinatorMounted?: () => void } | undefined
}

/** Silence and capture stdout writes for the duration of `fn`. */
function captureStdout<T>(fn: () => T): { value: T; text: string } {
  const lines: string[] = []
  const original = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string) => { lines.push(chunk); return true }) as typeof process.stdout.write
  try {
    const value = fn()
    return { value, text: lines.join('') }
  } finally {
    process.stdout.write = original
  }
}

for (const verb of ['status', 'enable', 'disable']) {
  test(`acp ${verb} publishes one acp-control intent and opens no TUI`, (t) => {
    withEnv('direct', () => {
      const { ctx, exitCodes } = mount(t, ['acp', verb])
      const startup = acpController(ctx)
      assert.equal(startup?.kind, 'acp-control')
      assert.equal(startup?.control?.verb, verb)
      assert.equal(ctx.get(TUI_STARTUP_SERVICE), undefined, 'an acp management command never publishes the Direct TUI')
      assert.deepEqual(exitCodes, [])
    })
  })
}

for (const backend of ['daemon', 'wire-local', '']) {
  test(`acp status ignores ENV ${JSON.stringify(backend)} and keeps the same acp-control intent`, (t) => {
    withEnv(backend, () => {
      const { ctx, exitCodes } = mount(t, ['acp', 'status'])
      assert.equal(acpController(ctx)?.control?.verb, 'status')
      assert.deepEqual(exitCodes, [], 'an invalid backend value must not block an acp management command')
    })
  })
}

test('acp without a verb exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['acp'])
  assert.equal(acpController(ctx), undefined)
  assert.deepEqual(exitCodes, [2])
})

test('an unknown acp verb exits 2 and publishes no service', (t) => {
  const { ctx, exitCodes } = mount(t, ['acp', 'destroy'])
  assert.equal(acpController(ctx), undefined)
  assert.deepEqual(exitCodes, [2])
})

test('an extra positional on an acp management verb exits 2 and publishes no service', (t) => {
  for (const verb of ['status', 'enable', 'disable']) {
    const { ctx, exitCodes } = mount(t, ['acp', verb, 'extra'])
    assert.equal(acpController(ctx), undefined, `acp ${verb} extra must not publish a service`)
    assert.deepEqual(exitCodes, [2])
  }
})

test('a session flag around an acp management verb exits 2 and publishes no service', (t) => {
  for (const args of [
    ['--session', 'mysql', 'acp', 'status'],
    ['acp', 'status', '--session', 'mysql'],
    ['--continue', 'acp', 'enable'],
    ['acp', 'disable', '--preset', 'minimal'],
  ]) {
    const { ctx, exitCodes } = mount(t, args)
    assert.equal(acpController(ctx), undefined, `${args.join(' ')} must not publish a service`)
    assert.deepEqual(exitCodes, [2])
  }
})

test('acp help lists every public verb, exits 0 and publishes no service', (t) => {
  for (const args of [['acp', '--help'], ['acp', 'status', '--help'], ['acp', 'enable', '--help'], ['acp', 'disable', '--help']]) {
    const captured = captureStdout(() => mount(t, args))
    assert.equal(acpController(captured.value.ctx), undefined, `${args.join(' ')} must not publish a service`)
    assert.deepEqual(captured.value.exitCodes, [0], `${args.join(' ')} must be help-only`)
    if (args.length === 1) {
      for (const verb of ['stdio', 'status', 'enable', 'disable']) {
        assert.match(captured.text, new RegExp(`\\b${verb}\\b`, 'u'), `acp --help must list ${verb}`)
      }
    }
  }
})

test('an acp management command works without an interactive TTY', (t) => {
  const { ctx, exitCodes } = mount(t, ['acp', 'disable'])
  assert.equal(acpController(ctx)?.control?.verb, 'disable')
  assert.deepEqual(exitCodes, [])
})

test('a Host-only process rejects the acp management route without publishing a service', (t) => {
  const hostEntry = join(testLifecycle(t).tempDir('acp-cli-host-only-'), 'local-host.mjs')
  writeFileSync(hostEntry, '')
  const previousArgv = process.argv[1]
  const previousRole = process.env.DSH_PI_TUI_ROLE
  const previousEntry = process.env.DSH_PI_TUI_HOST_ENTRY
  process.argv[1] = hostEntry
  process.env.DSH_PI_TUI_ROLE = 'host'
  process.env.DSH_PI_TUI_HOST_ENTRY = hostEntry
  try {
    for (const verb of ['status', 'enable', 'disable']) {
      const { ctx, exitCodes } = mount(t, ['acp', verb])
      assert.equal(acpController(ctx), undefined, 'a Host-only process must not acquire an acp-control intent')
      assert.deepEqual(exitCodes, [2])
    }
  } finally {
    process.argv[1] = previousArgv
    if (previousRole === undefined) delete process.env.DSH_PI_TUI_ROLE
    else process.env.DSH_PI_TUI_ROLE = previousRole
    if (previousEntry === undefined) delete process.env.DSH_PI_TUI_HOST_ENTRY
    else process.env.DSH_PI_TUI_HOST_ENTRY = previousEntry
  }
})

test('an acp cold-ready commit without the launcher row exits nonzero with the ACP CLI message', (t) => {
  const { ctx, fireReady, exitCodes } = mount(t, ['acp', 'status'])
  assert.ok(acpController(ctx) !== undefined)
  const { text } = captureStderr(() => { fireReady() })
  assert.deepEqual(exitCodes, [1])
  assert.match(text, /acp CLI command/u)
  assert.match(text, /daemon launcher row did not mount/u)
  assert.doesNotMatch(text, /ACP_STDIO_LAUNCHER_UNAVAILABLE/u)
  assert.doesNotMatch(text, /daemon TUI/u)
})

test('a mounted acp launcher suppresses the cold-ready error', (t) => {
  const { ctx, fireReady, exitCodes } = mount(t, ['acp', 'enable'])
  acpController(ctx)?.markCoordinatorMounted?.()
  const { text } = captureStderr(() => { fireReady() })
  assert.deepEqual(exitCodes, [])
  assert.equal(text, '')
})
