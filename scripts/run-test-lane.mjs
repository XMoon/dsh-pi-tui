#!/usr/bin/env node
/** Native ordinary test entry; the shared containment owner launches the CLI. */
import { realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runWithTempRoot } from './run-with-temp-root.mjs'

const ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'))

/**
 * Ambient terminal-identity variables describe the DEVELOPER's enclosing
 * terminal (a Tern pane inside Zellij on Kitty, a tmux session, ...), not the
 * test fixture. Product tests construct their own capability and progress
 * environment; inheriting the developer's changes which branch a test takes
 * and makes a local run disagree with clean CI. A test that needs one of these
 * facts sets it explicitly (and restores it), so the lane child never inherits
 * them.
 */
const AMBIENT_TERMINAL_ENV = Object.freeze([
  'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
  'KITTY_WINDOW_ID', 'KITTY_PID',
  'ZELLIJ', 'ZELLIJ_PANE_ID', 'ZELLIJ_SESSION_NAME', '_ZL_MATCH_MODE',
  'TMUX', 'TMUX_PANE', 'STY',
  // iTerm2 is an image-capable terminal to the vendored capability detector;
  // its session shell variables must not turn a SIXEL fixture's static
  // admission into iTerm2 inline images.
  'ITERM_SESSION_ID', 'ITERM_PROFILE', 'LC_TERMINAL', 'LC_TERMINAL_VERSION',
  'TERM_SESSION_ID', 'TERM_FEATURES',
  'TERN_ACP', 'TERN_BLOB_DIR', 'TERN_COMPLETE', 'TERN_IDENTITY', 'TERN_LENSES',
  'TERN_PANE', 'TERN_PANE_SOCKET', 'TERN_WINDOW_SOCKET',
  'GHOSTTY_RESOURCES_DIR', 'WT_SESSION', 'WEZTERM_PANE', 'WARP_SESSION_ID',
  'WARP_TERMINAL_SESSION_UUID', 'ORCA_IMAGE_PROTOCOL', 'TERMINAL_EMULATOR',
  'PI_IMAGE_PROTOCOL', 'PI_TUI_TMUX_KITTY_IMAGES', 'PI_TUI_TMUX_KITTY_PLACEHOLDERS',
  // An enclosing terminal's reported background colour must not decide the
  // dark/light default a test observes.
  'COLORFGBG',
])

/**
 * An ambient global module path (for example a mise-managed DSH store) must
 * not make fixture `createRequire`/`require.resolve` calls select a different
 * DSH family than this checkout's locked 0.3.0 graph. Tests that need
 * a module set it explicitly; the lane child never inherits a global path.
 */
const AMBIENT_MODULE_ENV = Object.freeze(['NODE_PATH'])

/**
 * Ambient Split-process surface mode describes the developer's enclosing DSH
 * Client, not the test fixture. `dshVersion()` treats `surface` mode as the
 * Split Client branch and ignores the launcher argv the Direct-path tests
 * fabricate. Tests that exercise the Split surface set this explicitly. The
 * DSH anchor stays: native-process identity resolves Koffi from it on macOS.
 */
const AMBIENT_DSH_SESSION_ENV = Object.freeze(['SPLIT_PROCESS_CLIENT_MODE'])

/** The lane child environment without the developer's terminal identity or global module paths. */
export function sanitizeTestEnvironment(env = process.env) {
  const sanitized = { ...env }
  for (const name of [...AMBIENT_TERMINAL_ENV, ...AMBIENT_MODULE_ENV, ...AMBIENT_DSH_SESSION_ENV]) delete sanitized[name]
  return sanitized
}

async function main() {
  const [lane, ...args] = process.argv.slice(2)
  if (!['product', 'tooling', 'tmux'].includes(lane)) {
    console.error('usage: node scripts/run-test-lane.mjs <product|tooling|tmux> [Vitest run options]')
    return 2
  }
  const env = sanitizeTestEnvironment()
  const bin = fileURLToPath(new URL('./vitest.mjs', import.meta.resolve('vitest/package.json')))
  const spawnArgs = [bin, 'run', '--config', 'vitest.config.ts', '--project', lane, ...args, '--passWithNoTests=false']
  if (lane === 'product' && env.DSH_ACCEPTED_SKIPS_FILE) {
    spawnArgs.push('--reporter=default', '--reporter=./scripts/product-skip-reporter.mjs')
  }
  // A tmux Unix socket needs the system short base.
  const tempBase = lane === 'tmux' && process.platform !== 'win32' ? '/tmp' : undefined
  return runWithTempRoot(
    { command: process.execPath, args: spawnArgs, shell: false },
    { cwd: ROOT, env, tempBase },
  )
}

/**
 * Whether THIS file was started as the process entry. Both spellings are
 * canonicalized first: on macOS `os.tmpdir()` is a `/var` alias of
 * `/private/var`, so a copied runner invoked through the alias would otherwise
 * compare unequal to its own real module path and silently do nothing.
 */
function isMainModule(scriptPath) {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(scriptPath)
  } catch {
    // An argv path that cannot be resolved is not this module.
    return false
  }
}

if (isMainModule(fileURLToPath(import.meta.url))) {
  process.exitCode = await main()
}
