/**
 * Real tmux 3.8 private-server proof for the companion pane controller:
 * probe -> right split (45%, `#` cwd, trailing `;` argv) -> idempotent focus
 * -> down-split stacking -> readonly-inspector replacement -> tiny-window
 * fullscreen fallback -> dispose leaves companion panes alive (D1).
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { createCompanionPaneController } from '../../src/app/companion/pane-controller.ts'
import { createTmuxPaneHostAdapter } from '../../src/client/companion-pane/adapters/tmux.ts'
import { createPaneExecFile } from '../../src/client/companion-pane/exec.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { isCancellation } from '../../src/runtime/process/tasks.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const POSIX = process.platform !== 'win32'

async function waitFor(what, predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 50)) // reason: external tmux/pane observation
  }
}

async function waitForClose(closed) {
  let timer
  try {
    return await Promise.race([
      closed,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('tmux server did not settle')), 15_000) // reason: bounded tmux server observation
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test.skipIf(!POSIX)('real tmux private server proves companion pane split, focus, readonly replacement, tiny fallback and D1 dispose', { timeout: 90_000 }, async t => {
  assert.equal(spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status, 0, 'real tmux required')
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('tmux-')
  const cwdWithHash = join(root, 'cwd#hash')
  mkdirSync(cwdWithHash)
  const reporter = join(root, 'reporter.mjs')
  writeFileSync(reporter, [
    "import { writeFileSync } from 'node:fs'",
    'const out = process.argv[2]',
    'writeFileSync(out, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(3) }))',
    'setInterval(() => {}, 60_000)',
    '',
  ].join('\n'))

  const socket = 'cp' + process.pid.toString(36) + Math.random().toString(36).slice(2, 8)
  const env = { ...process.env, TMUX_TMPDIR: root }
  delete env.TMUX
  delete env.TMUX_PANE
  delete env.ZELLIJ
  delete env.STY
  delete env.TERM_PROGRAM
  const tmux = (args, override = env) =>
    spawnSync('tmux', ['-N', '-L', socket, ...args], { encoding: 'utf8', env: override })
  const checked = (args, override = env) => {
    const run = tmux(args, override)
    assert.equal(run.status, 0, args.join(' ') + ': ' + run.stderr)
    return run.stdout
  }
  const server = spawn('tmux', ['-D', '-f', '/dev/null', '-L', socket], { stdio: 'ignore', env })
  const serverClosed = new Promise(resolve => server.once('close', resolve))
  let socketPath
  life.defer(async () => {
    server.kill('SIGTERM')
    assert.equal(await waitForClose(serverClosed), 0, 'private tmux server exits')
    if (socketPath) rmSync(socketPath, { force: true })
  })
  await waitFor('private tmux server accepts commands', () => tmux(['show-options', '-g']).status === 0)
  socketPath = checked(['display', '-p', '#{socket_path}']).trim()
  assert.notEqual(socketPath, '')

  const companionOut = join(root, 'anchor.json')
  checked([
    'new-session', '-d', '-s', 'companion', '-x', '160', '-y', '48', '-c', root,
    '--', process.execPath, reporter, companionOut, 'anchor',
  ])
  const anchorId = checked(['display', '-p', '-t', 'companion', '#{pane_id}']).trim()
  const tinyOut = join(root, 'tiny-anchor.json')
  checked([
    'new-session', '-d', '-s', 'tiny', '-x', '2', '-y', '2', '-c', root,
    '--', process.execPath, reporter, tinyOut, 'tiny',
  ])
  const tinyAnchorId = checked(['display', '-p', '-t', 'tiny', '#{pane_id}']).trim()

  const paneList = session => checked(['list-panes', '-t', session, '-F',
    '#{pane_id}\t#{pane_left}\t#{pane_top}\t#{pane_width}\t#{pane_height}\t#{pane_active}'])
    .trim().split('\n').filter(Boolean).map(line => {
      const [id, left, top, width, height, active] = line.split('\t')
      return {
        id,
        left: Number(left),
        top: Number(top),
        width: Number(width),
        height: Number(height),
        active: active === '1',
      }
    })
  const outputFile = targetKey => join(root, targetKey.replace(/[^a-zA-Z0-9_-]/g, '_') + '.json')
  const readOutput = file => {
    if (!existsSync(file)) return undefined
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return undefined
    }
  }
  const buildArgv = spec => [process.execPath, reporter, outputFile(spec.targetKey), 'tail;', 'hash#literal']
  const adapterEnv = { ...env, TMUX: `${socketPath},${server.pid},0`, TMUX_PANE: anchorId }
  const diag = createDiag({ filePath: null, stderrLevel: 'off' })
  let doc = {
    companionOpenMode: 'split',
    companionHost: 'tmux',
    companionMinColumns: '120',
    companionSplitPercent: '45',
    companionDisabledPanels: '',
  }
  const tuiSettings = { get: () => doc, replace: next => { doc = next } }
  const notifications = []
  const controller = createCompanionPaneController({
    adapters: [createTmuxPaneHostAdapter({ env: adapterEnv, exec: createPaneExecFile() })],
    env: adapterEnv,
    columns: () => 160,
    tuiSettings,
    buildArgv,
    diag,
    notify: (message, level) => { notifications.push({ message, level }) },
  })
  life.defer(() => controller.dispose())
  const spec = (targetKey, slotClass = 'interactive') => ({
    targetKey,
    panelId: 'job',
    slotClass,
    title: targetKey,
    cwd: cwdWithHash,
    payload: { kind: 'job', sessionId: 's1', jobId: targetKey },
    openFullscreen: async () => { notifications.push({ message: 'fullscreen', level: 'forced' }) },
  })

  const first = await controller.open(spec('job:a'))
  assert.equal(first.kind, 'opened-pane')
  assert.equal(first.host, 'tmux')
  const firstPaneId = first.paneId
  await waitFor('first companion pane output', () => readOutput(outputFile('job:a')) !== undefined)
  const firstOutput = readOutput(outputFile('job:a'))
  assert.equal(firstOutput.cwd, cwdWithHash, 'tmux -c preserves literal # chars')
  assert.deepEqual(firstOutput.argv, ['tail;', 'hash#literal'], 'trailing semicolon argv survives tmux')
  let panes = paneList('companion')
  assert.equal(panes.length, 2)
  const anchorPane = panes.find(pane => pane.id === anchorId)
  const firstPane = panes.find(pane => pane.id === firstPaneId)
  assert.ok(anchorPane && firstPane)
  assert.ok(firstPane.left > anchorPane.left, 'first companion pane splits to the right')
  assert.ok(firstPane.width < anchorPane.width, '45% split gives the new pane the smaller right column')
  assert.equal(firstPane.active, true)

  checked(['select-pane', '-t', anchorId])
  assert.equal(paneList('companion').find(pane => pane.id === anchorId)?.active, true)
  const focused = await controller.open(spec('job:a'))
  assert.deepEqual(focused, { kind: 'focused-existing', host: 'tmux', paneId: firstPaneId })
  assert.equal(paneList('companion').find(pane => pane.id === firstPaneId)?.active, true,
    'idempotent open focuses the existing companion pane')
  assert.equal(paneList('companion').length, 2)

  const second = await controller.open(spec('job:b'))
  assert.equal(second.kind, 'opened-pane')
  const secondPaneId = second.paneId
  await waitFor('second companion pane output', () => readOutput(outputFile('job:b')) !== undefined)
  panes = paneList('companion')
  assert.equal(panes.length, 3)
  const firstAfterSecond = panes.find(pane => pane.id === firstPaneId)
  const secondPane = panes.find(pane => pane.id === secondPaneId)
  assert.ok(firstAfterSecond && secondPane)
  assert.ok(secondPane.top > firstAfterSecond.top, 'second interactive pane stacks below the first')
  assert.equal(secondPane.left, firstAfterSecond.left)

  const readonlyOne = await controller.open(spec('job:r1', 'readonly-inspector'))
  assert.equal(readonlyOne.kind, 'opened-pane')
  const readonlyOneId = readonlyOne.paneId
  assert.equal(paneList('companion').length, 4)
  const readonlyTwo = await controller.open(spec('job:r2', 'readonly-inspector'))
  assert.equal(readonlyTwo.kind, 'opened-pane')
  assert.notEqual(readonlyTwo.paneId, readonlyOneId)
  panes = paneList('companion')
  assert.equal(panes.length, 4)
  assert.equal(panes.some(pane => pane.id === readonlyOneId), false, 'old readonly pane is closed')
  assert.equal(panes.some(pane => pane.id === readonlyTwo.paneId), true)

  const tinyEnv = { ...env, TMUX: `${socketPath},${server.pid},0`, TMUX_PANE: tinyAnchorId }
  const tinyNotifications = []
  const tinyController = createCompanionPaneController({
    adapters: [createTmuxPaneHostAdapter({ env: tinyEnv, exec: createPaneExecFile() })],
    env: tinyEnv,
    columns: () => 160,
    tuiSettings: { get: () => doc, replace: next => { doc = next } },
    buildArgv,
    diag,
    notify: (message, level) => { tinyNotifications.push({ message, level }) },
  })
  life.defer(() => tinyController.dispose())
  let fullscreenCalls = 0
  const tinySpec = {
    ...spec('job:tiny'),
    openFullscreen: async () => { fullscreenCalls += 1 },
  }
  const tiny = await tinyController.open(tinySpec)
  assert.deepEqual(tiny, { kind: 'opened-fullscreen', reason: 'split-failed' })
  assert.equal(fullscreenCalls, 1)
  assert.equal(tinyNotifications.length, 1)
  assert.equal(tinyNotifications[0].level, 'warning')
  assert.equal(paneList('tiny').length, 1, 'tiny 2x2 window leaves no half-created pane')

  const beforeDispose = paneList('companion').map(pane => pane.id)
  controller.dispose()
  const afterDispose = paneList('companion').map(pane => pane.id)
  assert.deepEqual(afterDispose, beforeDispose, 'dispose leaves every companion pane alive (D1)')
  await assert.rejects(controller.open(spec('job:late')), error => isCancellation(error))
  tinyController.dispose()
})
