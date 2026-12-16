import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import compatMatrix from '../../src/dsh-compat-matrix.json' with { type: 'json' }
import { TuiApp } from '../../src/tui-app.ts'
import { bundleVersion } from '../../src/client/launcher/version.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { copyKoffiPackage } from '../support/darwin-koffi-fixture.ts'
import { mountRemotePresentationHost, mountRemoteRunner, seedTurns } from '../support/runner-remote-presentation-fixture.ts'
import { waitFor } from '../support/remote-application-fixture.ts'

test('mounted /status (the /settings alias): lifetime totals and the RECENT figures come from the official projections', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr4-status-paged'
  const hostPreset = 'm3-4-pr2-preset'
  const host = await mountRemotePresentationHost(life, hostPreset)
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const session = host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  session.append('session/title', { title: 'the long session title' })
  session.append('goal/change', {
    kind: 'goal/change',
    version: (await import('@deepseek-ai/dsh-goal')).GOAL_CHANGE_VERSION,
    operation: 'create',
    goal: { id: 'g-1', revision: 1, objective: 'land the outside-window fact', phase: 'active', maxGoalRounds: 5 },
    roundsStarted: 0, createdAt: 1, updatedAt: 1,
  })
  // Sampled turns precede the retained history window. Host event timestamps,
  // not fabricated projection values, provide the performance evidence.
  for (let turn = 1; turn <= 5; turn += 1) {
    const anchor = Date.now()
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    session.append('user/message', {
      id: `u-paged-${turn}`, role: 'user', content: [{ type: 'text', text: `paged prompt ${turn}` }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    // Real sample time window: settlement must follow the timestamped chunks.
    await new Promise(resolve => setTimeout(resolve, 400))
    session.append('assistant/message', {
      turn, step: 1,
      message: { id: `a-paged-${turn}`, role: 'assistant', content: [{ type: 'text', text: `paged answer ${turn}` }], source: { kind: 'model', provider: 'smoke', model: 'smoke' } },
      usage: { inputTokens: 1_000, outputTokens: 200 },
      stream: [
        { type: 'chunk', time: anchor + 100, chunk: { type: 'text-delta', index: 0, text: 'a' } },
        { type: 'chunk', time: anchor + 300, chunk: { type: 'text-delta', index: 0, text: 'b' } },
      ],
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  // Newer empty-stream turns (their events sit inside the newest window).
  seedTurns(session, 6, 39, 'paged-newer')
  session.append('turn/start', { turn: 40 })
  session.append('step/start', { turn: 40, step: 1 })
  session.append('user/message', {
    id: 'u-paged-40', role: 'user', content: [{ type: 'text', text: 'paged prompt 40' }], source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 40, step: 1,
    message: { id: 'a-paged-40', role: 'assistant', content: [{ type: 'text', text: 'paged answer 40' }], source: { kind: 'model', provider: 'smoke', model: 'smoke' } },
    stream: [], usage: { inputTokens: 1, outputTokens: 1 },
  }, { surfaceOp: 'append' })
  session.append('todo/write', { todos: [{ content: 'standing todo', status: 'in_progress' }] })
  session.append('step/end', { turn: 40, step: 1 })
  session.append('turn/end', { turn: 40, reason: { kind: 'completed' } })

  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host, productionSerializer: true })
  const snapshot = await fixture.override.presentation.presentationReader.read(mainId)
  assert.ok(snapshot?.hasMore, 'the Client retains only a bounded history window')
  assert.equal(snapshot.durableEvents.some(event => event.type === 'assistant/message' && /paged answer [1-5]"/u.test(JSON.stringify(event))), false,
    'all sampled turns are outside the Client history window')
  assert.equal(snapshot.durableEvents.some(event => event.type === 'session/title' || event.type === 'goal/change'), false,
    'the title and goal sources are outside the bounded window')
  const app = fixture.runnerApp() as TuiApp
  const goalOf = () => (app as unknown as { statusStore: { snapshot(): { goal?: string } } }).statusStore.snapshot().goal
  await waitFor('current projected title, goal and standing todo reach the mounted surface', () =>
    app.getSessionTitle().includes('the long session title')
    && (goalOf()?.includes('land the outside') === true || fixture.vt.getViewport().join('\n').includes('land the outside'))
    && fixture.vt.getViewport().join('\n').includes('standing todo'), 20_000)
  const editor = app
  editor.setDraft('/status')
  editor.submitDraft()
  // `/status` is the `/settings` alias: the mounted Client registry executes
  // the ONE Settings handler and the real workspace paints About.
  await waitFor('the mounted /status alias opened Settings About', () =>
    fixture.vt.getViewport().join('\n').includes('About'), 30_000)
  // Wait for the About controller's scoped read to paint the Session facts
  // (the same barrier the C3 production lane uses) before driving the page.
  await waitFor('the About session facts painted', () => {
    const frame = fixture.vt.getViewport().join('\n')
    return frame.includes('Session ID') || frame.includes('Turns') || frame.includes('R5 tokens/sec')
  }, 30_000)
  // The About content is taller than this frame, so hand the keyboard to the
  // content and page through it — the same keys a user drives. The rows carry
  // the official lifetime stats and the Session's own `piTuiPerformance`
  // projection; the exact integer token totals prove a bounded-window read
  // could not be the source.
  fixture.vt.sendInput('\r')
  await waitFor('the About content took the keyboard', () =>
    fixture.vt.getViewport().join('\n').includes('c copy fact'), 15_000)
  let panelView = ''
  for (let page = 0; page < 6; page += 1) {
    panelView += `\n${fixture.vt.getViewport().join('\n')}`
    // Stop only once EVERY figure this case asserts is actually painted in the
    // collected pages: a long private root wraps the CWD fact over more rows,
    // so TTFB can be the last visible row of a page while R5 is the next one.
    if (/Input tokens\s+5035/u.test(panelView)
      && /TTFB \(recent\)\s+0\.[1-9]\d*s/u.test(panelView)
      && /R5 tokens\/sec\s+[1-9]\d*(?:\.\d)? tok\/s/u.test(panelView)) break
    fixture.vt.sendInput('\x1b[6~') // PageDown: scroll the painted About rows.
    await fixture.vt.waitForRender()
  }
  assert.match(panelView, /Input tokens\s+5035/u,
    `the About lifetime input total is the projection value:\n${panelView}`)
  assert.match(panelView, /Output tokens\s+1035/u,
    `the About lifetime output total is the projection value:\n${panelView}`)
  // RECENT evidence (TPS plan PR-2): the measured performance values come
  // from the SESSION's own Host `piTuiPerformance` projection, which folds
  // the SAME committed turns regardless of how much history the Client's
  // bounded window happens to hold — no `loadOlder()` and no window fold can
  // influence them. REQUIRED MATCHES: the seeded first chunk lands ~100ms
  // after `step/start` → a `0.1s`-class TTFB; the rate is 200 tokens over the
  // ~400ms request wall → a non-zero tok/s figure.
  assert.match(panelView, /TTFB \(recent\)\s+0\.[1-9]\d*s/u,
    `the About report must show the seeded non-zero TTFB:\n${panelView}`)
  assert.match(panelView, /R5 tokens\/sec\s+[1-9]\d*(?:\.\d)? tok\/s/u,
    `the About report must show the seeded non-zero R5 rate:\n${panelView}`)
  // FOOTER consistency: the footer reads the SAME status facts as About, so
  // it shows the same Host-projection figures — never the no-sample zeros.
  const footerRows = (fixture.runnerApp() as unknown as {
    footerRenderRowsForTest(): readonly string[]
  }).footerRenderRowsForTest()
  const footerText = footerRows.join(' ')
  assert.match(footerText, /TTFB 0\.[1-9]\d*s/u,
    `the footer's recent figures are the Host projection's:\n${footerText}`)
  // TPS plan PR-3: the DEFAULT footer layout shows the combined pair — the
  // real Host → Client → Footer chain must deliver BOTH scopes to the
  // rendered footer row, with the singular `tok/s` unit. Each scope keeps its
  // own decimal policy (see `displayRate`): the assertion must not encode an
  // integer-only assumption the load-dependent wall time can break.
  assert.match(footerText, /R5 [1-9]\d*(?:\.\d)? · All [1-9]\d*(?:\.\d)? tok\/s/u,
    `the footer must render the default R5 + All pair from the Host projection:\n${footerText}`)
})

test('Remote runner: the injected DSH install anchor is the version for Welcome/header/footer/About and stays stable after a Session opens', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('remote-runner-dsh-anchor-')
  const modules = join(root, 'node_modules')
  const dshDir = join(modules, '@deepseek-ai', 'dsh')
  mkdirSync(dshDir, { recursive: true })
  const anchor = join(dshDir, 'package.json')
  writeFileSync(anchor, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-anchor-b' }))
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const subprocessDir = join(modules, '@deepseek-ai', 'dsh-subprocess-local')
    mkdirSync(subprocessDir, { recursive: true })
    const koffi = copyKoffiPackage(modules)
    writeFileSync(join(subprocessDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-subprocess-local', version: compatMatrix.current.upgradeDsh,
      dependencies: { koffi },
    }))
  }
  const previousMode = process.env.SPLIT_PROCESS_CLIENT_MODE
  const previousAnchor = process.env.SPLIT_PROCESS_DSH_ANCHOR
  life.defer(() => {
    if (previousMode === undefined) delete process.env.SPLIT_PROCESS_CLIENT_MODE
    else process.env.SPLIT_PROCESS_CLIENT_MODE = previousMode
    if (previousAnchor === undefined) delete process.env.SPLIT_PROCESS_DSH_ANCHOR
    else process.env.SPLIT_PROCESS_DSH_ANCHOR = previousAnchor
  })
  process.env.SPLIT_PROCESS_CLIENT_MODE = 'surface'
  process.env.SPLIT_PROCESS_DSH_ANCHOR = anchor

  const fixture = await mountRemoteRunner(life, { presetId: 'm3-4-pr2-preset' })
  const expectedDsh = '0.3.0-anchor-b'
  const expectedTui = bundleVersion()
  assert.notEqual(expectedDsh, expectedTui, 'the test pins deliberately different DSH and TUI versions')
  const viewport = (): string => fixture.vt.getViewport().join('\n')
  const app = fixture.runnerApp() as unknown as {
    setFooterLayout(layout: unknown): void
    footerRenderRowsForTest(): readonly string[]
    headerRenderRowsForTest(): readonly string[]
    setDraft(text: string): void
    submitDraft(): void
  }
  await waitFor('the Remote Welcome paints the injected DSH and true TUI versions', () =>
    viewport().includes(`dsh-${expectedDsh} · tui-v${expectedTui}`), 20_000)
  assert.ok(app.headerRenderRowsForTest().join('\n').includes(`dsh-${expectedDsh} · tui-v${expectedTui}`),
    'the real header badge reads the same Client DSH identity')

  // The footer's three formats read StatusSnapshot.host.{dshVersion,tuiVersion}.
  app.setFooterLayout({
    schemaVersion: 1,
    rows: [{
      left: [
        { id: 'version', format: 'tui' },
        { id: 'version', format: 'dsh' },
        { id: 'version', format: 'both' },
      ],
      right: [],
    }],
  })
  await waitFor('the footer version formats read the same status facts', () => {
    const footer = app.footerRenderRowsForTest().join(' ')
    return footer.includes(`v${expectedTui}`)
      && footer.includes(`dsh-${expectedDsh}`)
      && footer.includes(`dsh-${expectedDsh}/tui-${expectedTui}`)
  }, 20_000)

  const execute = (line: string): void => {
    app.setDraft(line)
    app.submitDraft()
  }
  // Open a Session: the version is the Client process's install identity, so
  // it must not change with Session ownership.
  const before = (await fixture.aggregate.selected.backend.sessionReader.list(undefined)) ?? []
  const beforeIds = new Set(before.map(row => String(row.id)))
  execute('/new')
  const deadline = Date.now() + 20_000
  for (;;) {
    const rows = (await fixture.aggregate.selected.backend.sessionReader.list(undefined)) ?? []
    if (rows.some(row => !beforeIds.has(String(row.id))
      && fixture.override.presentation.sessionFacts.mainViewRetained(String(row.id)))) break
    if (Date.now() > deadline) throw new Error('timed out waiting for /new to bind the created Host Session: '+viewport())
    await new Promise<void>(resolve => setTimeout(resolve, 20))
  }
  await waitFor('the header still reports the same DSH identity after a Session opens', () =>
    app.headerRenderRowsForTest().join('\n').includes(`dsh-${expectedDsh} · tui-v${expectedTui}`), 20_000)

  // About reads the SAME Client version facts through the real Settings
  // command factory (`aboutVersionFacts`) and AboutStatusController.
  execute('/settings')
  await waitFor('the About runtime facts paint the injected DSH version', () => {
    const frame = viewport()
    return frame.includes('DSH') && frame.includes(expectedDsh)
  }, 20_000)
  assert.equal(viewport().includes('Unknown'), false,
    'a proven install anchor never paints Unknown/0.0.0 in the Remote version surfaces')
})

function aboutCwdPaintedValue(rows: readonly string[]): { readonly value: string; readonly complete: boolean } {
  const head = 'CWD  '
  const starts = rows.flatMap((row, index) => row.includes(head) ? [index] : [])
  assert.equal(starts.length, 1, `exactly one painted CWD fact row:\n${rows.join('\n')}`)
  const first = starts[0]!
  const valueStart = rows[first]!.indexOf(head) + head.length
  const contentX = valueStart - 7
  // The frame pads every physical row to the panel width; the declared CWD is
  // a padding-free absolute path, so only that trailing fill is removed.
  const parts = [rows[first]!.slice(valueStart).trimEnd()]
  let next = first + 1
  // A wrapped value continues the fact under marker + head (7 columns): the
  // continuation is exactly that indentation, with content after it.
  while (next < rows.length
    && rows[next]!.startsWith(' '.repeat(7), contentX)
    && rows[next]!.length > valueStart) {
    parts.push(rows[next]!.slice(valueStart).trimEnd())
    next += 1
  }
  const value = parts.join('')
  assert.ok(value !== '', `the painted CWD fact carries a value:\n${rows.join('\n')}`)
  // Everything before the pinned bar is the About content area. Only a
  // DIFFERENT semantic fact painted after the group proves the value ended: a
  // clipped group is followed by the bar (or the frame bottom), never by a
  // fact row.
  const nextRow = next < rows.length - 1 ? rows[next]! : undefined
  const marker = nextRow?.slice(contentX, contentX + 2)
  const complete = nextRow !== undefined
    && (marker === '  ' || marker === '> ')
    && /^[A-Za-z]/.test(nextRow.slice(contentX + 2))
  return { value, complete }
}

test('Remote production lane: /settings → real About panel → [Copy All] click → OSC 52 payload', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'c3-prod-remote'
  const hostPreset = 'c3-prod-preset'
  const seedHost = await mountRemotePresentationHost(life, hostPreset)
  await seedHost.harness.create(SessionId(mainId), undefined, { cwd: seedHost.anchorDir })
  {
    const session = seedHost.ctx.sessions.get(SessionId(mainId)) as unknown as {
      append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
    }
    // The turn's wall time is REAL (the assistant settlement lands after the
    // step start) and the streamed chunk carries its own timing, so the Host
    // `piTuiPerformance` projection folds a REAL sample: a non-zero TTFB and
    // non-zero rates — never a fabricated figure.
    const anchor = Date.now()
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', {
      id: 'u-p1', role: 'user', content: [{ type: 'text', text: 'prod probe' }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    // The Host performance fold needs a REAL positive wall-clock span between
    // step/start and the assistant settlement; this time window IS the
    // contract and no observable signal can stand in for it — Reason stated.
    await new Promise(resolve => setTimeout(resolve, 400))
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: 'a-p1', role: 'assistant',
        content: [{ type: 'text', text: 'prod answer' }],
        source: { kind: 'model', provider: 'smoke', model: 'smoke' },
      },
      usage: { inputTokens: 33, outputTokens: 7 },
      stream: [
        { type: 'chunk', time: anchor + 100, chunk: { type: 'text-delta', index: 0, text: 'a' } },
      ],
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  // Isolate clipboard transport before ClientActions captures the environment.
  const oscWrites: string[] = []
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  const originalWrite = Object.getOwnPropertyDescriptor(process.stdout, 'write')
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  const originalEnvTMUX = process.env.TMUX
  const originalEnvDISPLAY = process.env.DISPLAY
  const originalEnvWAYLAND = process.env.WAYLAND_DISPLAY
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true })
  Object.defineProperty(process.stdout, 'write', {
    configurable: true,
    value: (data: string | Uint8Array): boolean => {
      if (typeof data === 'string' && data.includes('\x1b]52;c;')) oscWrites.push(data)
      return true
    },
  })
  Object.defineProperty(process, 'platform', { configurable: true, value: 'browser' })
  delete process.env.TMUX
  delete process.env.DISPLAY
  delete process.env.WAYLAND_DISPLAY
  // THE PROTECTED WINDOW covers setup, mount AND test body: even a mount
  // failure cannot leak the stubbed globals past this test. The fixture slot
  // is declared OUTSIDE the try so the finally can dispose a mounted fixture
  // and skip cleanly when the mount itself failed.
  let fixture: Awaited<ReturnType<typeof mountRemoteRunner>> | undefined
  try {
    fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host: seedHost })
    assert.ok(fixture !== undefined, 'the runner mount must succeed for this lane')
    const mountedFixture = fixture
    await waitFor('official facts retained', () =>
      mountedFixture.override.presentation.sessionFacts.sessionStatus(mainId) !== undefined, 15_000)

    // ── THE REAL GESTURE: submit /settings through the mounted editor. ──
    const execute = (line: string): void => {
      const editorApp = mountedFixture.runnerApp() as unknown as { setDraft(text: string): void; submitDraft(): void }
      editorApp.setDraft(line)
      editorApp.submitDraft()
    }
    execute('/settings')
    await waitFor('the Settings workspace leased the screen', () =>
      mountedFixture.vt.getViewport().join('\n').includes('dsh-pi-tui'), 15_000)

    // The About home paints the semantic fact rows from the REAL command
    // runtime's reads (the official Remote projections). Only the labels that
    // are ALWAYS above the value wrap (Session ID and the CWD fact's own head)
    // are required here: a long private root wraps the CWD value over more
    // physical rows and pushes the lower groups below the frame, so those are
    // asserted on the SCROLLED frame below.
    await waitFor('the About facts paint from the official projections', () => {
      const frame = mountedFixture.vt.getViewport().join('\n')
      return frame.includes('Session ID') && frame.includes('CWD  ')
    }, 15_000)
    const frameText = mountedFixture.vt.getViewport().map((line: string) => line).join('\n')
    assert.ok(frameText.includes('c3-prod-remote'), 'the OFFICIAL session id paints')
    assert.ok(frameText.includes('Backend') && frameText.includes('Remote'), 'the Remote backend fact paints')
    // THE OFFICIAL CWD, from the PHYSICAL rows of its own fact: a long private
    // root wraps the value under the fact column, so the raw path can never be
    // required as one contiguous frame substring. When the frame ends inside
    // the group the visible value is the correct prefix; the untouched full
    // path stays proven by the raw facts and the Copy All payload.
    const cwdPainted = aboutCwdPaintedValue(mountedFixture.vt.getViewport())
    if (cwdPainted.complete) {
      assert.equal(cwdPainted.value, seedHost.anchorDir,
        `the official cwd paints every cell of its own fact:\n${frameText}`)
    } else {
      assert.ok(seedHost.anchorDir.startsWith(cwdPainted.value),
        `the visible cwd prefix is the official value: ${JSON.stringify(cwdPainted.value)}`)
    }

    // ── THE REAL COPY: SGR press/release on the painted [Copy All C]. ──
    // The action row paints BELOW the fold at 100×30: the About-local End
    // key jumps the offset to the bottom (the same keyboard a user drives).
    // Each step waits for the FRAME it causes (a state barrier, never a
    // fixed delay): Enter hands the keyboard to the content — the action
    // bar's hint text flips to the About verbs; PageDown scrolls the rows.
    mountedFixture.vt.sendInput('\r') // Enter: the rail hands the keyboard to the content.
    await waitFor('the content focus took the keyboard', () =>
      mountedFixture.vt.getViewport().join('\n').includes('c copy fact'), 15_000)

    mountedFixture.vt.sendInput('\x1b[6~') // PageDown: scroll the painted rows to the bottom.
    await waitFor('the scrolled frame settled', () => {
      const view = mountedFixture.vt.getViewport().join('\n')
      return view.includes('Copy All [') || view.includes('Refresh context [')
    }, 15_000)
    const rows = mountedFixture.vt.getViewport()
    const actionRowIndex = rows.findIndex((line: string) => line.includes('Copy All ['))
    if (actionRowIndex === -1) {
      throw new Error(`POST-END FRAME:\n${rows.map((line: string, at: number) => `${String(at).padStart(2)}|${line}`).join('\n')}`)
    }
    void rows
    const actionRow = rows[actionRowIndex]!
    // The lifetime fold and the Host piTuiPerformance figures sit BELOW the
    // initial fold once the CWD fact wraps over several physical rows for a
    // long private root: assert them on the SCROLLED frame where they really
    // are visible. The Copy All payload below independently proves the same
    // values byte-for-byte.
    const scrolledText = rows.join('\n')
    assert.ok(/Turns\s+1\b/.test(scrolledText), `the lifetime turns paint: ${scrolledText.match(/Turns.*/)?.[0]}`)
    assert.ok(/Steps\s+1\b/.test(scrolledText), 'the lifetime steps paint')
    assert.ok(/TTFB \(recent\)\s+0\.[1-3]/.test(scrolledText), `the seeded TTFB paints: ${scrolledText.match(/TTFB.*/)?.[0]}`)
    assert.ok(/R5 tokens\/sec\s+[1-9]/.test(scrolledText), 'the seeded R5 rate paints non-zero')
    assert.ok(/All tokens\/sec\s+[1-9]/.test(scrolledText), 'the seeded All rate paints non-zero')
    const copyAllCol = actionRow.indexOf('Copy All [')
    mountedFixture.vt.sendInput(`\x1b[<0;${copyAllCol + 3};${actionRowIndex + 1}M`)
    mountedFixture.vt.sendInput(`\x1b[<0;${copyAllCol + 3};${actionRowIndex + 1}m`)
    await waitFor('the OSC 52 copy payload landed in the captured stdout', () => oscWrites.length > 0, 15_000)
    // THE EXACT PAYLOAD: decode the production OSC 52 payload and compare it
    // with the report the plan freezes — serialized from the SAME view the
    // panel painted.
    assert.ok(oscWrites.length > 0, 'the production copy policy emitted the OSC 52 leg')
    const osc = oscWrites[0]!
    const payload = /(?:\x1b\]52;c;)([^\x07]+)\x07/.exec(osc)?.[1]
    assert.ok(payload !== undefined, `the OSC 52 payload is present: ${JSON.stringify(osc.slice(0, 80))}`)
    const decoded = Buffer.from(payload!, 'base64').toString('utf8')
    const lines = decoded.split('\n')
    assert.equal(lines[0], 'dsh-pi-tui Status')
    assert.ok(lines.includes(`Session ID: ${mainId}`), `the official session id rides the payload: ${lines.slice(0, 8)}`)
    // THE EXACT official cwd (not just any line).
    assert.ok(lines.includes(`CWD: ${seedHost.anchorDir}`), `the official cwd rides the payload: ${lines.filter(l => l.startsWith('CWD'))}`)
    assert.match(decoded, /Backend: Remote/u)
    assert.ok(lines.includes('Provider: smoke'), 'the effective provider rides the About payload')
    assert.ok(lines.includes('Model: smoke'), 'the effective model rides the About payload')
    // The official lifetime + token groups of the seeded turn.
    assert.ok(lines.includes('Turns: 1'), `the lifetime rides the payload: ${lines.filter(l => /^(Turns|Steps|LLM)/.test(l))}`)
    assert.ok(lines.includes('Steps: 1'))
    assert.ok(lines.some(line => /^LLM wall: \d+(\.\d+)?s \(\d+ ms\)$/.test(line)), 'the LLM wall pair rides the payload')
    assert.match(decoded, /Input tokens: 33/u, 'the official tokenUsage total rides the payload')
    assert.match(decoded, /Output tokens: 7/u)
    // The MEASURED performance group of the seeded real sample.
    assert.match(
      decoded,
      /TTFB \(recent\): 0\.[1-3]s \(\d+(?:\.\d+)? ms\)/u,
      `the seeded TTFB display AND exact ms ride the payload: ${lines.filter(l => l.startsWith('TTFB'))}`,
    )
    assert.match(decoded, /R5 tokens\/sec: [1-9]/u, 'the seeded R5 rate rides the payload')
    assert.match(decoded, /All tokens\/sec: [1-9]/u, 'the seeded All rate rides the payload')

    // ── THE STRICT PAYLOAD EQUALITY (the owner's Q2 ruling): the ACTUAL
    // clipboard output of a SECOND Copy All on the SAME captured view — this
    // time through the keyboard `C` verb, a different gesture over the
    // unchanged view — must be byte-for-byte the report the first (mouse)
    // copy emitted. No re-serialization shortcut: both sides are the real
    // clipboard payloads the policy wrote.
    const oscWritesBeforeSecond = oscWrites.length
    mountedFixture.vt.sendInput('C')
    await waitFor('the keyboard Copy All payload landed', () => oscWrites.length > oscWritesBeforeSecond, 15_000)
    const osc2 = oscWrites[oscWritesBeforeSecond]!
    const payload2 = /(?:\x1b\]52;c;)([^\x07]+)\x07/.exec(osc2)?.[1]
    assert.ok(payload2 !== undefined)
    const decoded2 = Buffer.from(payload2!, 'base64').toString('utf8')
    assert.equal(decoded2, decoded, 'the SAME view copies the byte-identical report through two gestures (mouse click + keyboard C)')
  } finally {
    // Restore the ORIGINAL descriptors/identity (never a bound copy).
    if (originalWrite === undefined) {
      delete (process.stdout as { write?: unknown }).write
    } else {
      Object.defineProperty(process.stdout, 'write', originalWrite)
    }
    if (originalIsTTY === undefined) {
      delete (process.stdout as { isTTY?: unknown }).isTTY
    } else {
      Object.defineProperty(process.stdout, 'isTTY', originalIsTTY)
    }
    if (originalPlatform === undefined) {
      delete (process as { platform?: unknown }).platform
    } else {
      Object.defineProperty(process, 'platform', originalPlatform)
    }
    if (originalEnvTMUX === undefined) delete process.env.TMUX
    else process.env.TMUX = originalEnvTMUX
    if (originalEnvDISPLAY === undefined) delete process.env.DISPLAY
    else process.env.DISPLAY = originalEnvDISPLAY
    if (originalEnvWAYLAND === undefined) delete process.env.WAYLAND_DISPLAY
    else process.env.WAYLAND_DISPLAY = originalEnvWAYLAND
    await fixture?.dispose()
  }
})

test('Remote negative: the sample-less performance/context groups word Unavailable through the production route (tokenUsage stays the authoritative zero)', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'c3-absent-remote'
  const hostPreset = 'c3-absent-preset'
  const seedHost = await mountRemotePresentationHost(life, hostPreset)
  await seedHost.harness.create(SessionId(mainId), undefined, { cwd: seedHost.anchorDir })
  {
    const session = seedHost.ctx.sessions.get(SessionId(mainId)) as unknown as {
      append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
    }
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', {
      id: 'u-absent', role: 'user', content: [{ type: 'text', text: 'absent probe' }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  // Isolate clipboard transport before ClientActions captures the environment.
  const oscWrites: string[] = []
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  const originalWrite = Object.getOwnPropertyDescriptor(process.stdout, 'write')
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  const originalEnvTMUX = process.env.TMUX
  const originalEnvDISPLAY = process.env.DISPLAY
  const originalEnvWAYLAND = process.env.WAYLAND_DISPLAY
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true })
  Object.defineProperty(process.stdout, 'write', {
    configurable: true,
    value: (data: string | Uint8Array): boolean => {
      if (typeof data === 'string' && data.includes('\x1b]52;c;')) oscWrites.push(data)
      return true
    },
  })
  Object.defineProperty(process, 'platform', { configurable: true, value: 'browser' })
  delete process.env.TMUX
  delete process.env.DISPLAY
  delete process.env.WAYLAND_DISPLAY
  // THE PROTECTED WINDOW covers setup, mount AND test body: even a mount
  // failure cannot leak the stubbed globals past this test. The fixture slot
  // is declared OUTSIDE the try so the finally can dispose a mounted fixture
  // and skip cleanly when the mount itself failed.
  let fixture: Awaited<ReturnType<typeof mountRemoteRunner>> | undefined
  try {
    fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host: seedHost })
    assert.ok(fixture !== undefined, 'the runner mount must succeed for this lane')
    const mountedFixture = fixture
    await waitFor('official facts retained', () =>
      mountedFixture.override.presentation.sessionFacts.sessionStatus(mainId) !== undefined, 15_000)
    const execute = (line: string): void => {
      const editorApp = mountedFixture.runnerApp() as unknown as { setDraft(text: string): void; submitDraft(): void }
      editorApp.setDraft(line)
      editorApp.submitDraft()
    }
    execute('/settings')
    await waitFor('the Settings workspace opened on the absent fixture', () =>
      mountedFixture.vt.getViewport().join('\n').includes('dsh-pi-tui'), 15_000)
    await waitFor('the authoritative lifetime group paints', () => {
      const frame = mountedFixture.vt.getViewport().join('\n')
      return frame.includes('Session ID') && frame.includes('CWD  ')
    }, 15_000)
    // The About content is taller than this frame once the CWD fact wraps over
    // several physical rows for a long private root: hand the keyboard to the
    // content and page to the pinned action row exactly like the positive lane
    // before clicking it. The lifetime values stay proven by the payload below.
    mountedFixture.vt.sendInput('\r')
    await waitFor('the About content took the keyboard', () =>
      mountedFixture.vt.getViewport().join('\n').includes('c copy fact'), 15_000)
    mountedFixture.vt.sendInput('\x1b[6~')
    await waitFor('the scrolled action row paints', () =>
      mountedFixture.vt.getViewport().join('\n').includes('Copy All ['), 15_000)
    const rows = mountedFixture.vt.getViewport()
    const actionRowIndex = rows.findIndex((line: string) => line.includes('Copy All ['))
    assert.ok(actionRowIndex !== -1, `the action row paints:\n${rows.join('\n')}`)
    const copyAllCol = rows[actionRowIndex]!.indexOf('Copy All [')
    // The clipboard-isolation window opened BEFORE this fixture mounted (see
    // the window above): the platform/env stubs are already in force and the
    // OUTER stdout capture is live — this click needs no further patching
    // (an inner re-patch would shadow the outer original descriptors and
    // leak the stub past the test).
    mountedFixture.vt.sendInput(`\x1b[<0;${copyAllCol + 3};${actionRowIndex + 1}M`)
    mountedFixture.vt.sendInput(`\x1b[<0;${copyAllCol + 3};${actionRowIndex + 1}m`)
    await waitFor('the absent-fixture OSC 52 payload landed', () => oscWrites.length > 0, 15_000)
    const osc = oscWrites[0]!
    const payload = /(?:\x1b]52;c;)([^\x07]+)\x07/.exec(osc)?.[1]
    assert.ok(payload !== undefined)
    const decoded = Buffer.from(payload!, 'base64').toString('utf8')
    // THE AUTHORITATIVE LIFETIME fold survives (one completed turn → its
    // own values), plus the identity/backend facts.
    assert.ok(decoded.includes(`Session ID: ${mainId}`))
    assert.ok(decoded.includes(`CWD: ${seedHost.anchorDir}`))
    assert.match(decoded, /Backend: Remote/u)
    assert.match(decoded, /Turns: 1/u, 'the authoritative lifetime fold rides the payload')
    assert.match(decoded, /Steps: 1/u)
    // THE ABSENT AUTHORITIES word the gap — never a fabricated figure.
    // The tokenUsage projection PUBLISHED its all-zero total (the official
    // face answers a usage-free durable log with the AUTHORITATIVE ZERO —
    // an honest 0, explicitly NOT an absence and never a window fold); the
    // measured performance group has NO eligible sample (no streamed
    // settlement), so its three lines word Unavailable — never a
    // fabricated rate.
    assert.match(decoded, /Input tokens: 0/u, 'the tokenUsage face publishes the authoritative zero for the usage-free log')
    assert.match(decoded, /Output tokens: 0/u)
    assert.match(decoded, /TTFB \(recent\): Unavailable/u, 'the sample-less performance group words Unavailable')
    assert.match(decoded, /R5 tokens\/sec: Unavailable/u)
    assert.match(decoded, /All tokens\/sec: Unavailable/u)
    assert.match(decoded, /Used tokens: Unavailable/u, 'the absent context pressure words Unavailable')
  } finally {
    // THE RESTORE covers the whole window — setup, mount AND test body — so
    // even a mount failure cannot leak the stubbed globals past this test.
    if (originalWrite === undefined) {
      delete (process.stdout as { write?: unknown }).write
    } else {
      Object.defineProperty(process.stdout, 'write', originalWrite)
    }
    if (originalIsTTY === undefined) {
      delete (process.stdout as { isTTY?: unknown }).isTTY
    } else {
      Object.defineProperty(process.stdout, 'isTTY', originalIsTTY)
    }
    if (originalPlatform === undefined) {
      delete (process as { platform?: unknown }).platform
    } else {
      Object.defineProperty(process, 'platform', originalPlatform)
    }
    if (originalEnvTMUX === undefined) delete process.env.TMUX
    else process.env.TMUX = originalEnvTMUX
    if (originalEnvDISPLAY === undefined) delete process.env.DISPLAY
    else process.env.DISPLAY = originalEnvDISPLAY
    if (originalEnvWAYLAND === undefined) delete process.env.WAYLAND_DISPLAY
    else process.env.WAYLAND_DISPLAY = originalEnvWAYLAND
    await fixture?.dispose()
  }
})

test('a Remote resume and live change follow the effective Host working directory while the creation cwd and Workspace membership stay put', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm6-remote-effective-cwd'
  const hostPreset = 'm6-remote-effective-cwd-preset'
  const host = await mountRemotePresentationHost(life, hostPreset)
  // Three distinct absolute directories inside the ONE fixture private root:
  // A = the Session's immutable creation directory, B = the effective cwd the
  // Runner must first resume into, C = the same Session's later live cwd.
  const creationCwd = join(host.anchorDir, 'cwd-alpha')
  const firstEffectiveCwd = join(host.anchorDir, 'cwd-beta')
  const liveEffectiveCwd = join(host.anchorDir, 'cwd-gamma')
  for (const directory of [creationCwd, firstEffectiveCwd, liveEffectiveCwd]) mkdirSync(directory, { recursive: true })
  const agent = await host.harness.create(SessionId(mainId), undefined, { cwd: creationCwd })
  // The official Workspace MEMBERSHIP is seeded at the creation path A — the
  // effective directory B/C must never replace it.
  const registry = host.ctx.get('workspaceRegistry') as {
    create(path: string): Promise<{
      attachSession(id: unknown): Promise<void>
      readonly sessionIds: readonly unknown[]
    }>
  }
  const workspace = await registry.create(creationCwd)
  await workspace.attachSession(SessionId(mainId))
  // Commit B through the REAL Host working-directory service BEFORE the
  // Remote runner first resumes: the first status/footer/OSC 0 read is the
  // official projection, not a list-row/header re-read at mount time.
  await host.ctx.workingDirectory.set(agent, firstEffectiveCwd)
  assert.equal(agent.session.header.cwd, creationCwd, 'the durable Session header keeps the creation directory A')
  assert.equal(host.ctx.workingDirectory.get(agent.session), firstEffectiveCwd)

  const osc0Frames: string[] = []
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  const originalWrite = Object.getOwnPropertyDescriptor(process.stdout, 'write')
  // `setTerminalTitle` writes OSC 0 to process.stdout and is a no-op off a
  // TTY: the capture exists only for this protected window and restores the
  // original descriptors below.
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true })
  Object.defineProperty(process.stdout, 'write', {
    configurable: true,
    value: (data: string | Uint8Array): boolean => {
      if (typeof data === 'string' && data.includes('\x1b]0;')) osc0Frames.push(data)
      return true
    },
  })
  let fixture: Awaited<ReturnType<typeof mountRemoteRunner>> | undefined
  try {
    fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host })
    const mounted = fixture
    const footer = (): string => (mounted.runnerApp() as { footerRenderRowsForTest(): readonly string[] })
      .footerRenderRowsForTest().join('\n')
    const lastOsc0Title = (): string | undefined => {
      const frame = osc0Frames.at(-1)
      if (frame === undefined) return undefined
      return /\x1b\]0;([^\x07]*)\x07/u.exec(frame)?.[1]
    }

    // FIRST REMOTE RESUME: the official `workingDirectory` projection B is the
    // status/footer fact and the session-title-less OSC 0 identity fallback.
    await waitFor('first resume status reports the effective cwd B', () =>
      mounted.override.presentation.sessionFacts.sessionStatus(mainId)?.cwd === firstEffectiveCwd, 20_000)
    await waitFor('first resume footer reports B', () => footer().includes('anchor/cwd-beta'), 20_000)
    await waitFor('first resume OSC 0 fallback is B', () =>
      lastOsc0Title() === 'dsh · anchor/cwd-beta', 20_000)

    // The creation fact and Workspace membership are NOT overwritten at any
    // stage: the official list row still reports A.
    const firstRows = await mounted.aggregate.selected.backend.sessionReader.list(undefined)
    assert.equal(firstRows?.find(row => row.id === mainId)?.cwd, creationCwd,
      'SessionReader.list keeps the creation directory A')
    assert.ok(workspace.sessionIds.map(String).includes(mainId),
      'official Workspace membership still contains the Session at the creation path')

    // An UNRELATED projection (token usage) refreshes the status but must not
    // rewrite OSC 0: only the `workingDirectory` key owns that refresh. The
    // check runs on the settled initial batch (no cwd change is in flight).
    await new Promise<void>(resolve => setImmediate(resolve))
    const osc0BeforeTokenChange = osc0Frames.length
    {
      const session = host.ctx.sessions.get(SessionId(mainId)) as unknown as {
        append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
      }
      session.append('turn/start', { turn: 1 })
      session.append('step/start', { turn: 1, step: 1 })
      session.append('assistant/message', {
        turn: 1, step: 1,
        message: {
          id: 'a-token-only', role: 'assistant',
          content: [{ type: 'text', text: 'token projection only' }],
          source: { kind: 'model', provider: 'smoke', model: 'smoke' },
        },
        stream: [], usage: { inputTokens: 10, outputTokens: 5 },
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
    await waitFor('the unrelated tokenUsage projection landed', () =>
      mounted.override.presentation.sessionFacts.sessionStatus(mainId)?.usage?.outputTokens === 5, 20_000)
    // One event-loop turn flushes the coalesced projection microtask (a
    // microtask is guaranteed to run before a macrotask).
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(osc0Frames.length, osc0BeforeTokenChange,
      'an unrelated tokenUsage/context projection notification never rewrites OSC 0')

    // LIVE CHANGE in the SAME resumed Session: commit C through the real Host
    // service; the official Client projection drives status/footer/OSC 0.
    await host.ctx.workingDirectory.set(agent, liveEffectiveCwd)
    await waitFor('live status reports the effective cwd C', () =>
      mounted.override.presentation.sessionFacts.sessionStatus(mainId)?.cwd === liveEffectiveCwd, 20_000)
    await waitFor('live footer reports C', () => footer().includes('anchor/cwd-gamma'), 20_000)
    await waitFor('live OSC 0 fallback is C', () =>
      lastOsc0Title() === 'dsh · anchor/cwd-gamma', 20_000)
    assert.equal(agent.session.header.cwd, creationCwd, 'the header stays A after the live change')
    assert.equal(host.ctx.workingDirectory.get(agent.session), liveEffectiveCwd)
    const liveRows = await mounted.aggregate.selected.backend.sessionReader.list(undefined)
    assert.equal(liveRows?.find(row => row.id === mainId)?.cwd, creationCwd,
      'the list row stays the creation directory A after the live change')
    assert.ok(workspace.sessionIds.map(String).includes(mainId),
      'Workspace membership is unchanged by the live effective-directory change')
  } finally {
    if (originalWrite === undefined) delete (process.stdout as { write?: unknown }).write
    else Object.defineProperty(process.stdout, 'write', originalWrite)
    if (originalIsTTY === undefined) delete (process.stdout as { isTTY?: unknown }).isTTY
    else Object.defineProperty(process.stdout, 'isTTY', originalIsTTY)
    await fixture?.dispose()
  }
})

test('the Remote branch derives sandbox/approval from the EXACT Session policy and still omits a projection-less preset (M6-1 F8)', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2-access'
  const hostPreset = 'm3-4-pr2-preset'
  const seedHost = await mountRemotePresentationHost(life, hostPreset)
  // The AGENTLESS sandbox default (the retired §6.6 hole) answers a different
  // mode: an F8 read passes the exact live Session, so this default must never
  // reach the footer. The fixture mounts the official `sandboxPolicy` service,
  // so the discrimination is a patched resolve that special-cases a missing
  // request — never a second service.
  const sandbox = seedHost.ctx.get('sandboxPolicy') as unknown as {
    resolve(request?: { readonly session?: unknown }): { readonly mode: string }
  }
  const restoreResolve = sandbox.resolve
  life.defer(() => { sandbox.resolve = restoreResolve })
  const originalResolve = sandbox.resolve.bind(sandbox)
  sandbox.resolve = request => (request?.session === undefined ? { mode: 'danger-full-access' } : originalResolve(request))
  await seedHost.harness.create(SessionId(mainId), undefined, { cwd: seedHost.anchorDir })
  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host: seedHost })
  await waitFor('mounted TuiApp', () => fixture.runnerApp() instanceof TuiApp, 15_000)
  const app = fixture.runnerApp() as TuiApp
  // The committed STATUS projection is what every access-rendering item reads
  // (permission-preset / sandbox-mode / approval-policy).
  const accessOf = (): unknown => (app as unknown as {
    statusStore: { snapshot(): { access?: { sandbox?: { mode?: string }; permissionPreset?: unknown; approval?: unknown } } }
  }).statusStore.snapshot().access
  // The policy read is an async authoritative read: wait for its commit.
  await waitFor('the observed sandbox fact rendered on Remote', () => accessOf() !== undefined
    && (accessOf() as { sandbox?: unknown }).sandbox !== undefined, 20_000)
  const access = accessOf() as { sandbox?: { mode?: string }; permissionPreset?: unknown; approval?: unknown } | undefined
  const session = seedHost.ctx.sessions.get(SessionId(mainId))
  assert.equal(access?.sandbox?.mode, originalResolve({ session }).mode,
    'the Remote sandbox fact is the SESSION-scoped policy')
  assert.notEqual(access?.sandbox?.mode, 'danger-full-access',
    'the agentless sandbox default never stands in for the exact Session policy')
  // The permission PRESET still needs the official projection: with none, the
  // preset row stays omitted (a projection-less window is not "no permission").
  assert.equal(access?.permissionPreset, undefined)
  // This fixture mounts no approval service: that side is a definite
  // unavailable fact and stays absent, never a guessed `ask`.
  assert.equal(access?.approval, undefined)
})

test('a projection-owned value changed by ANOTHER writer reaches the surface through the official projection channel', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2-projection-live'
  const hostPreset = 'm3-4-pr2-preset'
  const seedHost = await mountRemotePresentationHost(life, hostPreset)
  await seedHost.harness.create(
    SessionId(mainId),
    { provider: 'smoke', model: 'smoke-model' } as never,
    { cwd: seedHost.anchorDir },
  )
  const session = seedHost.ctx.sessions.get(SessionId(mainId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  seedTurns(session, 1, 2, 'live')
  // The initial model is the OFFICIAL modelSelection projection's value.
  session.append('model/selection', { provider: 'smoke', model: 'first-model' })
  const fixture = await mountRemoteRunner(life, { presetId: hostPreset, resumeSessionId: mainId, host: seedHost })
  await waitFor('mounted TuiApp', () => fixture.runnerApp() instanceof TuiApp, 15_000)
  const app = fixture.runnerApp() as TuiApp
  const modelOf = (): string | undefined => (app as unknown as {
    statusStore: { snapshot(): { composition?: { model?: { id?: string } } } }
  }).statusStore.snapshot().composition?.model?.id
  await waitFor('the projection model painted', () => modelOf() === 'first-model' && app.footerRenderRowsForTest().join(' ').includes('first-model'), 20_000)

  // ANOTHER writer changes it (a Host-side durable selection; the same shape a
  // second Client's selection lands in). The Session snapshot never carries
  // projection values, and the Remote event routing for `model/selection` is a
  // no-op (no live Direct agent), so ONLY the official projection channel can
  // refresh this surface — no unrelated event is emitted here.
  session.append('model/selection', { provider: 'smoke', model: 'second-model' })
  await waitFor('the new model reached the surface', () => modelOf() === 'second-model' && app.footerRenderRowsForTest().join(' ').includes('second-model'), 20_000)
  assert.equal(modelOf(), 'second-model',
    'the live projection channel refreshed the current-value fact (a stale footer would still say first-model)')
})
