/**
 * Headless tests for the TuiEditor host subclass (kimi CustomEditor
 * parity): Tab-accepting an `@dir/` mention reopens the dropdown at its
 * children, Esc closes it WITHOUT re-triggering, and ordinary text is
 * unaffected (no reopen for non-mention slashes).
 * @module @xmoon76/dsh-pi-tui/tui-editor.test
 */

import { workspaceFileFixture } from '../support/app-harness.ts'
import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, onTestFinished, test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileReferenceService from '@deepseek-ai/dsh-file-reference-local'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TuiApp } from '../../src/tui-app.ts'
import { suggestPathArgument } from '../../src/tui/file-completion/path-argument.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { RemoteHostFilePort } from '../../src/runtime/remote/host-file-remote.ts'
import { createPiTuiHostFileReferenceRuntime } from '../../src/runtime/remote/pi-tui-file-reference-host-bridge.ts'
import type { HostFilePort, HostFileScope } from '../../src/runtime/host-file-port.ts'

/** A live Session completion port over one fixture root. */
function workspacePort(cwd: string): HostFilePort {
  const files = workspaceFileFixture()
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  ctx.provide('agents', { list: () => [], get: () => undefined } as never)
  ctx.provide('workingDirectory', { ensure: async () => cwd } as never)
  const search = new LocalFileReferenceService(ctx)
  const agent = { session: { header: { cwd } } }
  const official = {
    list: (_agent: unknown, query: string, signal: AbortSignal) => search.list(agent as never, query, signal) as Promise<readonly { path: string; kind: 'file' | 'directory' }[]>,
  }
  const runtime = createPiTuiHostFileReferenceRuntime({
    workspaceFiles: () => files,
    agentFor: (sessionId) => sessionId === 'session-live' ? agent : undefined,
    official: () => official,
    fdPath: null,
    workspaces: () => undefined,
  })
  const generation = { id: 1 }
  return new RemoteHostFilePort(
    {
      list: async (sessionId, query, signal) => ({ ok: true, value: await runtime.list(sessionId, query, signal ?? new AbortController().signal) }),
    },
    { getSnapshot: () => generation, subscribe: () => () => {} },
  )
}

function workspaceScope(): HostFileScope {
  return { kind: 'session', sessionId: 'session-live' }
}
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

/** A throwaway workspace with one directory + a file inside it. */
function fixtureWorkspace(life: TestLifecycle): string {
  const root = life.tempDir('dsh-tui-editor-')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'deep-nested.ts'), 'deep')
  return root
}

/** A workspace with image-named fixtures for the /image argument tests. */
function imageWorkspace(life: TestLifecycle): string {
  const root = life.tempDir('dsh-tui-editor-img-')
  writeFileSync(join(root, 'shot.png'), 'x')
  writeFileSync(join(root, 'notes.txt'), 'x')
  mkdirSync(join(root, 'subdir'))
  writeFileSync(join(root, 'subdir', 'deep.png'), 'x')
  return root
}

/** A quoted-path fixture: accepting the spaced directory must keep the quote
 * open at the cursor so the shared directory-reopen path can continue. */
function spacedImageWorkspace(life: TestLifecycle): string {
  const root = life.tempDir('dsh-tui-editor-spaced-')
  mkdirSync(join(root, 'sub dir'))
  writeFileSync(join(root, 'sub dir', 'deep.png'), 'x')
  return root
}

function startApp(cwd: string): { vt: VirtualTerminal; app: TuiApp; cancels: number } {
  const vt = new VirtualTerminal(100, 24)
  let cancels = 0
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onCancel: () => { cancels += 1 },
  })
  app.setCommandCompletions([], cwd, workspacePort(cwd), undefined, workspaceScope())
  app.start()
  startedApps.add(app)
  return { vt, app, get cancels() { return cancels } }
}

/** Start the app with the /image command carrying its path-argument
 * completion (the same shape commands.ts installs). */
function startImageApp(cwd: string): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, {
    onSubmit: () => {},
    onExit: () => {},
    onCancel: () => {},
  })
  app.setCommandCompletions(
    [{ name: 'image', description: 'Attach an image file', getArgumentCompletions: (arg) => suggestPathArgument(arg, cwd) }],
    cwd,
    workspacePort(cwd),
    undefined,
    workspaceScope(),
  )
  app.start()
  startedApps.add(app)
  return { vt, app }
}

/** Simulate a normal terminal's one-printable-key input events. */
function sendKeyByKey(vt: VirtualTerminal, text: string): void {
  for (const character of text) vt.sendInput(character)
}

/** Poll the viewport until the dropdown row appears (asserts on failure). */
async function waitForDropdownRow(vt: VirtualTerminal, needle: string, label: string): Promise<string> {
  const deadline = Date.now() + 2000
  for (;;) {
    const view = vt.getViewport().join('\n')
    if (view.includes(needle)) return view
    if (Date.now() > deadline) {
      assert.fail(`${label}: dropdown row ${JSON.stringify(needle)} never appeared:\n${view}`)
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Poll until the viewport has NO dropdown rows (asserts on failure). */
async function waitForNoDropdownRow(vt: VirtualTerminal, needle: string, label: string): Promise<void> {
  const deadline = Date.now() + 2000
  for (;;) {
    const view = vt.getViewport().join('\n')
    if (!view.includes(needle)) return
    if (Date.now() > deadline) {
      assert.fail(`${label}: dropdown row ${JSON.stringify(needle)} never disappeared:\n${view}`)
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('Esc while the dropdown is open closes it WITHOUT re-triggering', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const started = startApp(root)
  const { vt, app } = started
  life.defer(() => app.stop())
  await vt.waitForRender()
  vt.sendInput('@src/')
  await waitForDropdownRow(vt, 'deep-nested.ts', 'dropdown after typing @src/')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    vt.sendInput('\x1b')
    await vi.advanceTimersByTimeAsync(80)
    assert.equal(app.isShowingAutocompleteForTest(), false)
  } finally { vi.useRealTimers() }
  await vt.waitForRender()
  await waitForNoDropdownRow(vt, 'deep-nested.ts', 'dropdown after Esc')
  const view = vt.getViewport().join('\n')
  assert.ok(!view.includes('deep-nested.ts'), `Esc must not re-trigger the dropdown:\n${view}`)
  assert.equal(app.seatTextForTest(), '@src/', 'Esc must not alter the draft')
  assert.equal(started.cancels, 0, 'closing the dropdown must not fire the app cancel')
  vt.sendInput('\t')
  await waitForDropdownRow(vt, 'deep-nested.ts', 'explicit Tab can reopen the still-live scope')
})

test('non-whitespace mention boundaries trigger natural completion', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const { vt, app } = startApp(root)
  await vt.waitForRender()
  sendKeyByKey(vt, '看看@src')
  await waitForDropdownRow(vt, 'src/', 'CJK-glued mention completion')
  app.dispose()

  const second = startApp(root)
  life.defer(() => second.app.stop())
  await second.vt.waitForRender()
  sendKeyByKey(second.vt, 'key=@src')
  await waitForDropdownRow(second.vt, 'src/', 'equals-delimited mention completion')
})

test('ordinary prose and path Tab leave the draft unchanged and no file dropdown', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const { vt, app } = startApp(root)
  life.defer(() => app.stop())
  await vt.waitForRender()
  for (const draft of ['src', 'hello ./src', 'see ./src/']) {
    app.setEditorText(draft)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      vt.sendInput('\t')
      await vi.advanceTimersByTimeAsync(80)
      assert.equal(app.isShowingAutocompleteForTest(), false)
      assert.equal(app.seatTextForTest(), draft)
    } finally { vi.useRealTimers() }
  }
  app.setEditorText('@src/')
  vt.sendInput('\t')
  await waitForDropdownRow(vt, 'deep-nested.ts', 'mention positive control')
})

// ── /image path-argument completion (tab + natural typing) ────────────────

test('Tab-accepting a /image directory reopens the dropdown at its children', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = imageWorkspace(life)
  const { vt, app } = startImageApp(root)
  life.defer(() => app.stop())
  await vt.waitForRender()
  vt.sendInput('/image sub')
  await waitForDropdownRow(vt, 'subdir/', 'dropdown after typing /image sub')
  // Tab accepts the directory item: the text becomes `/image subdir/` and
  // the dropdown reopens at the children (slash-argument reopen parity
  // with the @dir/ mention).
  vt.sendInput('\t')
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), '/image subdir/', 'Tab must accept the directory argument')
  await waitForDropdownRow(vt, 'deep.png', 'children after Tab accept')
})

test('quoted @ directory acceptance keeps the quote open for child completion', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = spacedImageWorkspace(life)
  const { vt, app } = startApp(root)
  life.defer(() => app.stop())
  await vt.waitForRender()
  sendKeyByKey(vt, '@"sub dir')
  await waitForDropdownRow(vt, 'sub dir/', 'quoted mention directory')
  vt.sendInput('\t')
  await vt.waitForRender()
  // The OFFICIAL mention grammar (formatFileMention): a quoted DIRECTORY
  // keeps the quote OPEN after its trailing slash so completion can
  // descend another level — never a balanced closed quote.
  assert.equal(app.seatTextForTest(), '@"sub dir/', 'the official grammar keeps the quote open')
  assert.equal(app.seatEditorForTest().getCursor(), '@"sub dir/'.length, 'the cursor remains inside the open quote')
  await waitForDropdownRow(vt, 'deep.png', 'quoted mention children after Tab')
})

test('quoted /image directory acceptance keeps the quote open for child completion', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = spacedImageWorkspace(life)
  const { vt, app } = startImageApp(root)
  life.defer(() => app.stop())
  await vt.waitForRender()
  sendKeyByKey(vt, '/image "sub dir')
  await waitForDropdownRow(vt, 'sub dir/', 'quoted image directory')
  vt.sendInput('\t')
  await vt.waitForRender()
  // The token stays OPEN so the next completion continues inside it: a closed
  // quote would end the argument and make the children unreachable.
  assert.equal(app.seatTextForTest(), '/image "sub dir/', 'a directory keeps its quote open')
  assert.equal(app.seatEditorForTest().getCursor(), '/image "sub dir/'.length, 'the cursor remains inside the open quote')
  await waitForDropdownRow(vt, 'deep.png', 'quoted image children after Tab')
})

test('a Windows-style backslash directory continuation reopens /image children', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = imageWorkspace(life)
  const { vt, app } = startImageApp(root)
  life.defer(() => app.stop())
  await vt.waitForRender()
  app.setEditorText('/image subdir\\')
  // A handled cursor key runs the same post-input reopen hook. The provider
  // resolves the POSIX fixture path while preserving the typed backslash in
  // the presentation dialect.
  vt.sendInput('\x1b[C')
  await waitForDropdownRow(vt, 'deep.png', 'backslash directory continuation')
})

test('a multi-space (tab-expanded) /image directory also reopens the dropdown at its children', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = imageWorkspace(life)
  const { vt, app } = startImageApp(root)
  life.defer(() => app.stop())
  await vt.waitForRender()
  // Tabs never reach the editor document (the fork normalizes them to four
  // spaces), so the REAL separator-whitespace case is multi-space — a
  // pasted-tab draft reads exactly like '/image    subdir/'. The argument
  // branch passes everything after the FIRST space, so the argument
  // carries leading whitespace; the reopen gate and the path completion
  // must both tolerate it.
  app.setEditorText('/image    subdir/')
  // Any handled key triggers reopenAutocompleteAfterInput; the right arrow
  // moves nothing but is itself handled.
  vt.sendInput('\x1b[C')
  await waitForDropdownRow(vt, 'deep.png', 'children after a multi-space directory accept')
})

test('a catalog-driven provider replacement re-asks the CURRENT @ draft', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const port = workspacePort(root)
  let queries = 0
  const counting = {
    listReferences: (scope: HostFileScope, query: string, options?: { signal?: AbortSignal }) => {
      queries += 1
      return port.listReferences(scope, query, options)
    },
    resolveReference: (scope: HostFileScope, path: string, options?: { signal?: AbortSignal }) => port.resolveReference(scope, path, options),
    canonicalizeMentions: (scope: HostFileScope, text: string) => port.canonicalizeMentions(scope, text),
  }
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onCancel: () => {} })
  app.setCommandCompletions([], root, counting, undefined, workspaceScope())
  app.start()
  startedApps.add(app)
  life.defer(() => app.stop())
  await vt.waitForRender()
  vt.sendInput('@src')
  await waitForDropdownRow(vt, 'src/', 'dropdown before the catalog replacement')
  const before = queries
  assert.ok(before >= 1, 'the first install must have asked the Host file port')
  // The Host command catalog commits asynchronously and installs a NEW
  // provider while the user's `@src` draft is still live. The fork's setter
  // cancels the open dropdown and never re-asks, so without the host override
  // the pending query would be dropped until the user typed again.
  const replacement = { ...counting, listReferences: async (...args: Parameters<typeof counting.listReferences>) => {
    queries += 1
    return { kind: 'ok' as const, items: [{ path: 'src-new.ts', kind: 'file' as const }] }
  } }
  app.setCommandCompletions([], root, replacement, undefined, workspaceScope())
  await vi.waitFor(() => assert.ok(queries > before), { timeout: 2000 })
  assert.equal(app.seatTextForTest(), '@src', 'the replacement must not alter the draft')
  await waitForDropdownRow(vt, 'src-new.ts', 'dropdown after the catalog replacement')
  vt.sendInput('\t')
  assert.equal(app.seatTextForTest(), '@src-new.ts ')
})

test('a provider replacement does not reopen completion for plain prose', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const { vt, app } = startApp(root)
  life.defer(() => app.stop())
  await vt.waitForRender()
  vt.sendInput('ordinary words')
  await vt.waitForRender()
  const port = workspacePort(root)
  const listReferences = vi.spyOn(port, 'listReferences')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    app.setCommandCompletions([], root, port, undefined, workspaceScope())
    await vi.advanceTimersByTimeAsync(80)
    assert.equal(app.isShowingAutocompleteForTest(), false)
    assert.equal(app.seatTextForTest(), 'ordinary words')
    assert.equal(listReferences.mock.calls.length, 0)
  } finally { vi.useRealTimers() }
  app.setEditorText('@src/')
  vt.sendInput('\t')
  await waitForDropdownRow(vt, 'deep-nested.ts', 'replacement is active for a real mention')
  assert.ok(listReferences.mock.calls.length > 0)
})
