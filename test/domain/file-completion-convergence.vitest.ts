/**
 * The file-completion convergence regression suite (the 2026-08-27 plan):
 * P1.1–P1.5, the §23 matrix, and the §24 headless A–E integration flows.
 * These tests pin the CONVERGED contract — file completion ONLY on `@...`
 * and attachment arguments (`/attach ...` + `/image ...`), scoped `@` paths,
 * shared fuzzy ranking, directory continuation, fd/fdfind detection, stale-apply fencing, and the sessionless
 * scope walk. The engine modules are pure; the provider/port/app layers are
 * exercised through the real chain (TuiApp + VirtualTerminal + MentionProvider
 * + DirectHostFilePort).
 * @module @xmoon76/dsh-pi-tui/file-completion-convergence.test
 */

import { workspaceFileFixture } from '../support/app-harness.ts'
import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, onTestFinished, test } from 'vitest'
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { classifyFileCompletionContext, extractAtPrefix } from '../../src/tui/file-completion/context.ts'
import { resolvePathQuery } from '../../src/domain/file-completion/query.ts'
import { discoverForQuery } from '../../src/domain/file-completion/discovery-policy.ts'
import { presentPathCandidate } from '../../src/tui/file-completion/presentation.ts'
import { MentionProvider } from '../../src/tui/interaction/autocomplete/provider.ts'
import type { HostFilePort, HostFileScope } from '../../src/runtime/host-file-port.ts'
import { RemoteHostFilePort } from '../../src/runtime/remote/host-file-remote.ts'
import { createPiTuiHostFileReferenceRuntime, type PiTuiHostFileReferenceBridgeDeps } from '../../src/runtime/remote/pi-tui-file-reference-host-bridge.ts'
import { HostDiscoveryDriver, resolveFdPath } from '../../src/runtime/remote/file-completion/host-discovery.ts'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { Context } from '@deepseek-ai/cordis'
import LocalFileReferenceService from '@deepseek-ai/dsh-file-reference-local'

function hostFilePort(deps: PiTuiHostFileReferenceBridgeDeps): HostFilePort {
  const files = workspaceFileFixture()
  const runtime = createPiTuiHostFileReferenceRuntime({ ...deps, workspaceFiles: () => files })
  const generation = { id: 1 }
  return new RemoteHostFilePort(
    {
      list: async (sessionId, query, signal) => ({ ok: true, value: await runtime.list(sessionId, query, signal ?? new AbortController().signal) }),
    },
    { getSnapshot: () => generation, subscribe: () => () => {} },
  )
}

function unavailableHostFilePort(): HostFilePort {
  return hostFilePort({
    agentFor: () => undefined,
    official: () => undefined,
    fdPath: null,
    workspaces: () => undefined,
  })
}

/** The official Host file-reference service over one fixture root. */
function officialSession(root: string): { readonly agent: { readonly session: { readonly header: { readonly cwd: string } } }; readonly official: { list(agent: unknown, query: string, signal: AbortSignal): Promise<readonly { path: string; kind: 'file' | 'directory' }[]> } } {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  ctx.provide('agents', { list: () => [], get: () => undefined } as never)
  ctx.provide('workingDirectory', { ensure: async () => root } as never)
  const search = new LocalFileReferenceService(ctx)
  const agent = { session: { header: { cwd: root } } }
  return {
    agent,
    official: {
      list: (_agent, query, signal) => search.list(agent as never, query, signal) as Promise<readonly { path: string; kind: 'file' | 'directory' }[]>,
    },
  }
}

/** A live Session fixture whose id names its fixture root. */
function workspacePort(root: string): HostFilePort {
  const { agent, official } = officialSession(root)
  return hostFilePort({
    agentFor: (sessionId) => sessionId === root ? agent : undefined,
    official: () => official,
    fdPath: null,
    workspaces: () => undefined,
  })
}

function workspaceScope(root: string, _revision = 1): HostFileScope {
  return { kind: 'session', sessionId: root }
}

/** A live Session port resolving SEVERAL fixture roots by their own ids. */
function workspacePortFor(roots: readonly string[]): HostFilePort {
  const fixtures = new Map(roots.map(root => [root, officialSession(root)] as const))
  return hostFilePort({
    agentFor: (sessionId) => fixtures.get(sessionId)?.agent,
    official: () => ({
      list: (agent, query, signal) => {
        for (const fixture of fixtures.values()) {
          if (fixture.agent === agent) return fixture.official.list(agent, query, signal)
        }
        throw new Error('unexpected official agent')
      },
    }),
    fdPath: null,
    workspaces: () => undefined,
  })
}

/** A live SESSION scope over one Host agent cwd: the explicit path route
 *  (`@../`, `@../../`, `@~/`) keeps the Host scanner semantics. */
function sessionPort(cwd: string): HostFilePort {
  const { agent, official } = officialSession(cwd)
  return hostFilePort({
    agentFor: (sessionId) => sessionId === 'session-live' ? agent : undefined,
    official: () => official,
    fdPath: null,
    workspaces: () => undefined,
  })
}

const SESSION_SCOPE: HostFileScope = { kind: 'session', sessionId: 'session-live' }

/** Re-vendor lifecycle follow-up P3: every TuiApp started in this file is
 * disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
interface DisposableApp { isDisposed(): boolean; dispose(): void }
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<DisposableApp>()
afterEach(() => {
  disposeStartedApps()
})


const abort = new AbortController().signal

/** Poll until the predicate is true (asserts after a 3s deadline). */
async function pollUntil(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) assert.fail(`${label}: condition never became true`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** The LIVE autocomplete state of the app's host editor (the seat's
 * capability seam — the stable assertion, never a viewport needle). */
function isAutocompleteActive(app: import('../../src/tui-app.ts').TuiApp): boolean {
  return (app.seatEditorForTest() as { isShowingAutocomplete?: () => boolean }).isShowingAutocomplete?.() === true
}

/** A root with workspace + sibling for outside-cwd probes. */
function outsideCwdFixture(life: TestLifecycle): { root: string; workspace: string; sibling: string } {
  const root = life.tempDir('dsh-conv-out-')
  const workspace = join(root, 'workspace')
  const sibling = join(root, 'sibling')
  mkdirSync(workspace)
  mkdirSync(sibling)
  writeFileSync(join(workspace, 'local.txt'), 'x')
  writeFileSync(join(sibling, 'sibling-file.ts'), 'x')
  return { root, workspace, sibling }
}

/** A workspace whose subtree holds MORE than the fallback scan bound, so a
 * root-level `src/` with a wanted file must still complete after accept. */
function largeWorkspaceFixture(life: TestLifecycle): { root: string } {
  const root = life.tempDir('dsh-conv-large-')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'wanted.ts'), 'x')
  const filler = join(root, 'filler')
  mkdirSync(filler)
  for (let index = 0; index < 2200; index += 1) {
    writeFileSync(join(filler, `f-${index}.txt`), 'x')
  }
  return { root }
}

test('ordinary prompt positions never open the HOST file dropdown', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-conv-prose-')
  writeFileSync(join(root, 'foo'), 'x')
  const provider = new MentionProvider([], root, workspacePort(root), undefined, workspaceScope(root))
  for (const [line, col] of [
    ['foo', 3],
    ['./foo', 5],
    ['../foo', 6],
    ['/tmp/foo', 8],
    ['hello foo', 9],
    ['hello ./foo', 11],
  ] as const) {
    const natural = await provider.getSuggestions([line], 0, col, { signal: abort, force: false })
    assert.equal(natural, null, `natural ${JSON.stringify(line)} must be null`)
    const forced = await provider.getSuggestions([line], 0, col, { signal: abort, force: true })
    assert.equal(forced, null, `forced Tab ${JSON.stringify(line)} must be null`)
  }
})

test('scoped @ paths search their OWN directory (outside the cwd)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { workspace } = outsideCwdFixture(life)
  const provider = new MentionProvider([], workspace, sessionPort(workspace), undefined, SESSION_SCOPE)
  const result = await provider.getSuggestions(['@../sibling/sib'], 0, '@../sibling/sib'.length, { signal: abort })
  assert.ok(result !== null, `@../sibling/sib must suggest:\n${JSON.stringify(result)}`)
  assert.ok(
    result.items.some(item => item.value === '@../sibling/sibling-file.ts'),
    `scoped value missing:\n${JSON.stringify(result.items)}`,
  )
})

test('@../../scope resolves outside the cwd by the typed amount', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  // A REAL ../../ fixture: workspace = /root/alpha/beta/workspace; `../..`
  // resolves to /root/alpha, so `../../alpha` targets /root/alpha/alpha.
  // The file two levels up lives under alpha/alpha/deep.ts.
  const root = life.tempDir('dsh-conv-upup-')
  const alpha = join(root, 'alpha')
  const beta = join(alpha, 'beta')
  const workspace = join(beta, 'workspace')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(join(alpha, 'alpha'), { recursive: true })
  writeFileSync(join(alpha, 'alpha', 'deep.ts'), 'x')
  mkdirSync(join(alpha, 'alpha', 'deep'), { recursive: true })
  writeFileSync(join(alpha, 'alpha', 'deep', 'nested.txt'), 'x')
  const provider = new MentionProvider([], workspace, sessionPort(workspace), undefined, SESSION_SCOPE)
  // /root/alpha/beta/workspace + ../../alpha = /root/alpha/alpha.
  const result = await provider.getSuggestions(['@../../alpha/de'], 0, '@../../alpha/de'.length, { signal: abort })
  assert.ok(result !== null, `@../../alpha/de must suggest:\n${JSON.stringify(result)}`)
  assert.ok(
    result.items.some(item => item.value === '@../../alpha/deep.ts'),
    `../../ scope value missing:\n${JSON.stringify(result.items)}`,
  )
  const nested = await provider.getSuggestions(['@../../alpha/deep/nes'], 0, '@../../alpha/deep/nes'.length, { signal: abort })
  assert.ok(nested !== null && nested.items.some(item => item.value === '@../../alpha/deep/nested.txt'),
    `nested ../../ value missing:\n${JSON.stringify(nested)}`)
})

test('@~/ resolves through the homedir', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('dsh-conv-home-')
  mkdirSync(join(home, 'pics'))
  writeFileSync(join(home, 'pics', 'a.png'), 'x')
  const saved = process.env.HOME
  try {
    process.env.HOME = home
    const provider = new MentionProvider([], tmpdir(), sessionPort(tmpdir()), undefined, SESSION_SCOPE)
    const result = await provider.getSuggestions(['@~/pics/a'], 0, '@~/pics/a'.length, { signal: abort })
    assert.ok(result !== null, `@~/pics/a must suggest:\n${JSON.stringify(result)}`)
    // The Session scoped route answers ABSOLUTE Host paths (the official
    // FILE_REFERENCE_PROMPT accepts an absolute mention; `~` is not expanded
    // by DSH itself).
    assert.ok(result.items.some(item => item.value === `@${join(home, 'pics', 'a.png')}`),
      `absolute host value missing:\n${JSON.stringify(result.items)}`)
  } finally {
    if (saved === undefined) delete process.env.HOME
    else process.env.HOME = saved
  }
})

test('a SESSION-scoped absolute @ path keeps the Host explicit route', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).root
  const provider = new MentionProvider([], root, sessionPort(root), undefined, SESSION_SCOPE)
  const target = life.tempDir('dsh-conv-abs-')
  writeFileSync(join(target, 'deep-abs.txt'), 'x')
  const query = `@${target}/abs`
  const result = await provider.getSuggestions([query], 0, query.length, { signal: abort })
  assert.ok(result !== null, `absolute must suggest:\n${JSON.stringify(result)}`)
  assert.ok(result.items.some(item => item.value === `@${target}/deep-abs.txt`))
})

test('an EXPLICIT workspace absolute @ path enumerates OUTSIDE its root; a bare query does not', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).root
  const target = life.tempDir('dsh-conv-abs-out-')
  writeFileSync(join(target, 'deep-abs.txt'), 'x')
  const provider = new MentionProvider([], root, workspacePort(root), undefined, workspaceScope(root))
  // An EXPLICIT absolute Host path is the scope the user typed: it enumerates
  // the outside directory through the shared Host scoped scanner.
  const query = `@${target}/abs`
  const result = await provider.getSuggestions([query], 0, query.length, { signal: abort })
  assert.ok(result !== null, `an explicit absolute workspace scope must suggest:\n${JSON.stringify(result)}`)
  assert.ok(result.items.some(item => item.value === `@${target}/deep-abs.txt`),
    `explicit absolute host value missing:\n${JSON.stringify(result.items)}`)
  // A BARE fuzzy query stays inside the official WorkspaceFileSearch index and
  // never reaches the outside file.
  const bare = await provider.getSuggestions(['@deep-abs'], 0, '@deep-abs'.length, { signal: abort })
  assert.equal(bare, null, 'a bare workspace query must not enumerate outside the registered root')
})

test('matrix: attachment commands share the scoped forms (../, ~/, absolute, directory continuation)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  // ../../ fixture for /image: workspace = /root/alpha/beta/workspace;
  // ../../alpha targets /root/alpha/alpha/pics.
  const root = life.tempDir('dsh-conv-imgscope-')
  const alpha = join(root, 'alpha')
  const beta = join(alpha, 'beta')
  const workspace = join(beta, 'workspace')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(join(alpha, 'alpha', 'pics'), { recursive: true })
  writeFileSync(join(alpha, 'alpha', 'pics', 'a.png'), 'x')
  writeFileSync(join(alpha, 'alpha', 'pics', 'note.txt'), 'x')
  mkdirSync(join(workspace, 'subdir'))
  writeFileSync(join(workspace, 'subdir', 'deep.png'), 'x')
  const provider = new MentionProvider(
    [{ name: 'image', description: 'Attach', getArgumentCompletions: () => null }],
    workspace,
    unavailableHostFilePort(),
  )
  // ../.. scope.
  const up = await provider.getSuggestions(['/image ../../alpha/pics/a'], 0, '/image ../../alpha/pics/a'.length, { signal: abort })
  assert.ok(up !== null, `/image ../../ must suggest:\n${JSON.stringify(up)}`)
  assert.ok(up.items.some(item => item.value === '../../alpha/pics/a.png'), `../../ image missing:\n${JSON.stringify(up.items)}`)
  // Directory continuation.
  const cont = await provider.getSuggestions(['/image subdir/'], 0, '/image subdir/'.length, { signal: abort })
  assert.ok(cont !== null && cont.items.some(item => item.value === 'subdir/deep.png'),
    `image dir continuation missing:\n${JSON.stringify(cont)}`)
  // ~/ scope (homedir has a stable entry).
  const saved = process.env.HOME
  try {
    const home = life.tempDir('dsh-conv-imghome-')
    mkdirSync(join(home, 'pix'))
    writeFileSync(join(home, 'pix', 'h.png'), 'x')
    process.env.HOME = home
    const tilde = await provider.getSuggestions(['/image ~/pix/h'], 0, '/image ~/pix/h'.length, { signal: abort })
    assert.ok(tilde !== null && tilde.items.some(item => item.value === '~/pix/h.png'),
      `~/ image missing:\n${JSON.stringify(tilde)}`)
  } finally {
    if (saved === undefined) delete process.env.HOME
    else process.env.HOME = saved
  }
})

test('Host @ and Client /image completion keep separate cwd ownership', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const hostRoot = life.tempDir('dsh-conv-host-cwd-')
  const localRoot = life.tempDir('dsh-conv-local-cwd-')
  writeFileSync(join(hostRoot, 'common-host.txt'), 'x')
  writeFileSync(join(localRoot, 'common-local.png'), 'x')
  const provider = new MentionProvider(
    [],
    hostRoot,
    sessionPort(hostRoot),
    undefined,
    SESSION_SCOPE,
    null,
    localRoot,
  )
  const hostQuery = '@./common'
  const mention = await provider.getSuggestions([hostQuery], 0, hostQuery.length, { signal: abort })
  assert.deepEqual(mention?.items.map(item => item.value), ['@./common-host.txt'])
  const imageQuery = '/image common'
  const image = await provider.getSuggestions([imageQuery], 0, imageQuery.length, { signal: abort })
  assert.deepEqual(image?.items.map(item => item.value), ['common-local.png'])
})

test('substring ranking is shared between @ and /image', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).workspace
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'deep-nested.ts'), 'x')
  const provider = new MentionProvider([], root, workspacePort(root), undefined, workspaceScope(root))
  const at = await provider.getSuggestions(['@nested'], 0, '@nested'.length, { signal: abort })
  assert.ok(at !== null, `@nested must suggest:\n${JSON.stringify(at)}`)
  assert.ok(at.items.some(item => item.value === '@src/deep-nested.ts'), `nested missing:\n${JSON.stringify(at.items)}`)
  const imageProvider = new MentionProvider(
    [],
    root,
    unavailableHostFilePort(),
    undefined,
    undefined,
    null,
  )
  const image = await imageProvider.getSuggestions(['/image nested'], 0, '/image nested'.length, { signal: abort })
  assert.ok(image !== null && image.items.some(item => item.value === 'src/deep-nested.ts'),
    `/image nested must share subtree fuzzy discovery:\n${JSON.stringify(image)}`)
})

test('a stale file or path-argument accept never rewrites a shorter edited prefix', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).workspace
  writeFileSync(join(root, 'abcdef-gh'), 'x')
  mkdirSync(join(root, 'subdir'))
  writeFileSync(join(root, 'subdir', 'child.txt'), 'x')
  const provider = new MentionProvider([], root, workspacePort(root), undefined, workspaceScope(root), null)
  for (const [before, after] of [['@abcdef', 'hello @ab'], ['/image subdir/', '/image sub']] as const) {
    const offered = await provider.getSuggestions([before], 0, before.length, { signal: abort })
    assert.ok(offered !== null && offered.items.length > 0)
    const applied = provider.applyCompletion([after], 0, after.length, offered.items[0]!, offered.prefix)
    assert.deepEqual(applied, { lines: [after], cursorLine: 0, cursorCol: after.length })
  }
})

test('a quick Backspace over a mention leaves the draft intact', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { startApp } = await import('../support/app-harness.ts')
  const root = outsideCwdFixture(life).workspace
  const { vt, app } = startApp(root)
  startedApps.add(app)
  life.defer(() => app.stop())
  await vt.waitForRender()
  // Type a mention, then Backspace quickly — no crash, draft keeps the text.
  vt.sendInput('@abcdef')
  await vt.waitForRender()
  vt.sendInput('\x7f')
  await vt.waitForRender()
  vt.sendInput('\x7f')
  await vt.waitForRender()
  vt.sendInput('\x7f')
  await vt.waitForRender()
  vt.sendInput('\x7f')
  await vt.waitForRender()
  assert.equal(app.seatTextForTest(), '@ab', 'backspace edits the draft')
})

test('matrix: the classifier gates @ and attachment commands only', () => {
  const set = new Set(['attach', 'image'])
  assert.equal(classifyFileCompletionContext('@foo', set).kind, 'mention')
  assert.equal(classifyFileCompletionContext('text @foo', set).kind, 'mention')
  assert.equal(classifyFileCompletionContext('看看@foo', set).kind, 'mention')
  assert.equal(classifyFileCompletionContext('email@foo', set).kind, 'none')
  assert.equal(classifyFileCompletionContext('pkg@1.0', set).kind, 'none')
  assert.equal(classifyFileCompletionContext('/image foo', set).kind, 'path-argument')
  assert.equal(classifyFileCompletionContext('/image    foo', set).kind, 'path-argument')
  assert.equal(classifyFileCompletionContext('/attach foo', set).kind, 'path-argument')
  assert.equal(classifyFileCompletionContext('/attach    foo', set).kind, 'path-argument')
  assert.equal(classifyFileCompletionContext('/im foo', set).kind, 'none')
  assert.equal(classifyFileCompletionContext('/other foo', set).kind, 'none')
  assert.equal(classifyFileCompletionContext('ordinary text', set).kind, 'none')
  assert.equal(classifyFileCompletionContext('ordinary ./path', set).kind, 'none')
})

test('matrix: quoted @ completes and stays quoted', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { workspace } = outsideCwdFixture(life)
  const root = workspace
  const provider = new MentionProvider([], root, workspacePort(root), undefined, workspaceScope(root))
  const result = await provider.getSuggestions(['@"loc'], 0, '@"loc'.length, { signal: abort })
  assert.ok(result !== null)
  assert.equal(result.prefix, '@"loc')
  assert.ok(result.items.some(item => item.value === '@"local.txt"'))
})

test('matrix: an explicit session scope follows a named symlink directory', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { workspace } = outsideCwdFixture(life)
  const root = workspace
  const link = join(root, 'linkdir')
  const target = join(root, 'real')
  mkdirSync(target)
  writeFileSync(join(target, 'inside.ts'), 'x')
  symlinkSync('real', link)
  // The Session explicit scope follows the link the user names.
  const sessionProvider = new MentionProvider([], root, sessionPort(root), undefined, SESSION_SCOPE)
  const listed = await sessionProvider.getSuggestions(['@linkdir/'], 0, '@linkdir/'.length, { signal: abort })
  assert.ok(listed !== null && listed.items.some(item => item.value === '@linkdir/inside.ts'),
    `the explicit session scope follows the named link:\n${JSON.stringify(listed)}`)
})

test('fd/fdfind detection prefers fd then fdfind', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const saved = process.env.PATH
  try {
    const dir = life.tempDir('dsh-conv-fd-')
    const fd = join(dir, 'fd')
    const fdfind = join(dir, 'fdfind')
    writeFileSync(fd, '#!/bin/sh\nexit 0\n')
    writeFileSync(fdfind, '#!/bin/sh\nexit 0\n')
    chmodSync(fd, 0o755)
    chmodSync(fdfind, 0o755)
    process.env.PATH = dir
    assert.equal(resolveFdPath(), fd, 'fd wins over fdfind')
    // Only fdfind present:
    const only = life.tempDir('dsh-conv-fdfind-')
    const justFdfind = join(only, 'fdfind')
    writeFileSync(justFdfind, '#!/bin/sh\nexit 0\n')
    chmodSync(justFdfind, 0o755)
    process.env.PATH = only
    assert.equal(resolveFdPath(), justFdfind, 'fdfind is the Debian fallback')
    // Neither:
    process.env.PATH = '/nonexistent-dir'
    assert.equal(resolveFdPath(), null)
  } finally {
    if (saved === undefined) delete process.env.PATH
    else process.env.PATH = saved
  }
})

test('fd discovery uses full-path matching, NUL records and preserves filename whitespace', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-conv-fd-output-')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'deep-nested.png'), 'x')
  writeFileSync(join(root, ' leading nested file.txt'), 'x')
  const argsFile = join(root, 'fd-args.txt')
  const fakeFd = join(root, 'fd')
  writeFileSync(fakeFd, `#!/bin/sh
printf '%s\\n' "$@" > ${JSON.stringify(argsFile)}
printf '%s\\0' './src/deep-nested.png' './ leading nested file.txt'
`)
  chmodSync(fakeFd, 0o755)
  // The Direct Host finder remains the SESSION explicit route's engine; cover
  // it at its owning seam (a bare query now belongs to the official provider).
  const driver = new HostDiscoveryDriver(fakeFd)
  const nested = await driver.find(root, 'nested', abort)
  assert.ok(nested !== null, 'full-path fd matching must find nested files')
  assert.ok(nested.some(item => item.path === 'src/deep-nested.png'))
  assert.ok(nested.some(item => item.path === ' leading nested file.txt'),
    'NUL output with spaces must survive')
  const args = readFileSync(argsFile, 'utf8').split(/\r?\n/)
  assert.ok(args.includes('--full-path'), 'fd must match the full relative path')
  assert.ok(args.includes('--print0'), 'fd must emit NUL-delimited records')
})

test('fd discovery ignores noisy stderr and settles without a pipe deadlock', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-conv-fd-stderr-')
  writeFileSync(join(root, 'visible.txt'), 'x')
  const fakeFd = join(root, 'fd')
  writeFileSync(fakeFd, `#!/bin/sh
dd if=/dev/zero bs=1024 count=128 >&2 2>/dev/null
printf '%s\\0' './visible.txt'
`)
  chmodSync(fakeFd, 0o755)
  const driver = new HostDiscoveryDriver(fakeFd)
  const result = await driver.find(root, 'visible', abort)
  assert.ok(result !== null, 'noisy fd stderr must not block completion')
  assert.ok(result.some(item => item.path === 'visible.txt'))
})

test('candidates present one full display path independently of host path dialect', () => {
  const rootFile = presentPathCandidate({ path: 'package.json', kind: 'file' }, { at: false, quoted: false })
  assert.ok(rootFile !== undefined)
  assert.equal(rootFile.label, 'package.json')
  assert.equal(rootFile.description, undefined)
  const nestedFile = presentPathCandidate(
    { path: 'src/tui/file-completion/presentation.ts', kind: 'file' },
    { at: false, quoted: false },
  )
  assert.ok(nestedFile !== undefined)
  assert.equal(nestedFile.label, 'src/tui/file-completion/presentation.ts')
  assert.equal(nestedFile.description, undefined)
  const directory = presentPathCandidate(
    { path: 'C:\\Users\\Pictures', kind: 'directory' },
    { at: false, quoted: false, sep: '\\' },
  )
  assert.ok(directory !== undefined)
  assert.equal(directory.value, 'C:\\Users\\Pictures\\')
  assert.equal(directory.label, 'C:\\Users\\Pictures/')
  assert.ok(directory.label.endsWith('/'))
  assert.equal(directory.description, undefined)
  const mixed = presentPathCandidate(
    { path: 'C:/Users\\Pictures', kind: 'directory' },
    { at: true, quoted: false, sep: '\\' },
  )
  assert.ok(mixed !== undefined)
  // The OFFICIAL mention grammar (formatFileMention): the value uses the
  // grammar's own separator and quoting, not the local dialect note.
  assert.equal(mixed.value, '@C:/Users\\Pictures/')
  assert.equal(mixed.label, 'C:/Users\\Pictures/')
  assert.equal(mixed.description, undefined)
})

test('the @ mention value is the OFFICIAL grammar: non-space whitespace quotes, unsafe paths refuse', () => {
  // The official `formatFileMention` quoting rule is /\s/ (any regex
  // whitespace) — e.g. a NON-BREAKING space quotes, wider than the old
  // local `includes(' ')` check.
  const nbsp = presentPathCandidate({ path: 'a\u00a0b.ts', kind: 'file' }, { at: true, quoted: false })
  assert.ok(nbsp !== undefined)
  assert.equal(nbsp.value, '@"a\u00a0b.ts"', 'the official grammar quotes non-space whitespace')
  // A path the grammar cannot represent safely returns `undefined` — the
  // candidate is refused, never presented with a broken token. TAB is a
  // control character to the official grammar (refused), and `"` and C0
  // controls are refused outright.
  const tabbed = presentPathCandidate({ path: 'foo\tbar.ts', kind: 'file' }, { at: true, quoted: false })
  assert.equal(tabbed, undefined, 'the official grammar refuses a tab (control character)')
  const quotedPath = presentPathCandidate({ path: 'foo"bar.ts', kind: 'file' }, { at: true, quoted: false })
  assert.equal(quotedPath, undefined, 'a `"` in the path is refused by the official grammar')
  const control = presentPathCandidate({ path: 'foo\u0001bar.ts', kind: 'file' }, { at: true, quoted: false })
  assert.equal(control, undefined, 'a control character is refused by the official grammar')
  // A quoted DIRECTORY keeps the quote open for continuation (official).
  const dir = presentPathCandidate({ path: 'my dir', kind: 'directory' }, { at: true, quoted: true })
  assert.ok(dir !== undefined)
  assert.equal(dir.value, '@"my dir/', 'the official grammar keeps a quoted directory open')
})

test('the NON-@ forms preserve an explicitly opened quote (and quote spaces) — local policy', () => {
  // An explicitly opened quote stays quoted even without spaces.
  const quotedNoSpace = presentPathCandidate({ path: 'file.ts', kind: 'file' }, { at: false, quoted: true })
  assert.ok(quotedNoSpace !== undefined)
  assert.equal(quotedNoSpace.value, '"file.ts"', 'an explicitly opened quote is preserved')
  // A space-bearing path quotes (the local rule is a literal space —
  // narrower than the official grammar's /\s/; the official @ form owns
  // the wider whitespace rule).
  const spaced = presentPathCandidate({ path: 'my file.txt', kind: 'file' }, { at: false, quoted: false })
  assert.ok(spaced !== undefined)
  assert.equal(spaced.value, '"my file.txt"')
  // Unquoted, space-free stays bare.
  const bare = presentPathCandidate({ path: 'file.ts', kind: 'file' }, { at: false, quoted: false })
  assert.ok(bare !== undefined)
  assert.equal(bare.value, 'file.ts')
})

test('review finding 1: a quoted /image argument completes inside the quotes', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { workspace } = outsideCwdFixture(life)
  const root = workspace
  writeFileSync(join(root, 'my file.txt'), 'x')
  const provider = new MentionProvider(
    [{ name: 'image', description: 'Attach', getArgumentCompletions: () => null }],
    root,
    unavailableHostFilePort(),
  )
  const result = await provider.getSuggestions(['/image "my'], 0, '/image "my'.length, { signal: abort })
  assert.ok(result !== null, `/image "my must suggest:\n${JSON.stringify(result)}`)
  assert.ok(
    result.items.some(item => item.value === '"my file.txt"'),
    `the quoted value must keep its quotes:\n${JSON.stringify(result.items)}`,
  )
  // Round-2: spaces INSIDE the quotes are part of the token.
  const spaced = await provider.getSuggestions(['/image "my f'], 0, '/image "my f'.length, { signal: abort })
  assert.ok(spaced !== null, `/image "my f must suggest:\n${JSON.stringify(spaced)}`)
  assert.ok(spaced.items.some(item => item.value === '"my file.txt"'), `spaced quoted value missing:\n${JSON.stringify(spaced.items)}`)
})

test('review finding 3: an indented /image command still classifies its argument', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { workspace } = outsideCwdFixture(life)
  const root = workspace
  writeFileSync(join(root, 'file-one.txt'), 'x')
  const provider = new MentionProvider(
    [{ name: 'image', description: 'Attach', getArgumentCompletions: () => null }],
    root,
    unavailableHostFilePort(),
  )
  const result = await provider.getSuggestions(['  /image file'], 0, '  /image file'.length, { signal: abort })
  assert.ok(result !== null, `an indented /image must complete its argument:\n${JSON.stringify(result)}`)
  assert.ok(result.items.some(item => item.value === 'file-one.txt'), `indented value missing:\n${JSON.stringify(result.items)}`)
})

/** A scripted fake CLIENT finder: records its argv and honours fd's own
 * `--max-results` bound, so an early-output cutoff in the production argument
 * list is observable as BEHAVIOUR rather than only as text. */
function scriptedClientFinder(
  life: TestLifecycle,
  records: readonly string[],
): { path: string; argsFile: string } {
  const dir = life.tempDir('dsh-conv-fd-scripted-')
  const recordFile = join(dir, 'records.bin')
  writeFileSync(recordFile, records.map(record => `${record}\0`).join(''))
  const path = join(dir, 'fd')
  const argsFile = join(dir, 'args.txt')
  writeFileSync(path, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.writeFileSync(${JSON.stringify(argsFile)}, args.join('\\n'))
const maxIndex = args.indexOf('--max-results')
const max = maxIndex === -1 ? Infinity : Number(args[maxIndex + 1])
const records = fs.readFileSync(${JSON.stringify(recordFile)}, 'utf8').split('\\u0000')
if (records.at(-1) === '') records.pop()
process.stdout.write(records.slice(0, max).map(record => record + '\\u0000').join(''))
`)
  chmodSync(path, 0o755)
  return { path, argsFile }
}

test('a /image argument surfaces a high-score directory emitted after 100 finder records', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).workspace
  mkdirSync(join(root, 'nested', 'dsh-target'), { recursive: true })
  // 120 weaker file matches stream out first (basename prefix, score 80); the
  // high-score directory (80 + 10) is emitted LAST, beyond the retired
  // 100-record finder cap. It is NESTED so the neutral root direct-child merge
  // cannot re-add it independently of the finder record.
  const records = Array.from({ length: 120 }, (_value, index) =>
    `dsh-filler-${String(index).padStart(3, '0')}.txt`)
  records.push('nested/dsh-target/')
  const finder = scriptedClientFinder(life, records)
  const provider = new MentionProvider(
    [{ name: 'image', description: 'Attach', getArgumentCompletions: () => null }],
    root,
    unavailableHostFilePort(),
    undefined,
    undefined,
    finder.path,
  )
  const result = await provider.getSuggestions(['/image dsh'], 0, '/image dsh'.length, { signal: abort })
  assert.ok(result !== null, `/image dsh must suggest:\n${JSON.stringify(result)}`)
  const args = readFileSync(finder.argsFile, 'utf8').split(/\r?\n/)
  assert.ok(!args.includes('--max-results'), `the Client finder must not be capped: ${JSON.stringify(args)}`)
  assert.ok(result.items.some(item => item.value === 'nested/dsh-target/'),
    `the late high-score directory must complete: ${JSON.stringify(result.items)}`)
})

test('review finding (round 4): a regex-special filename still completes (fd literal match)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).workspace
  writeFileSync(join(root, 'file[1].ts'), 'x')
  writeFileSync(join(root, 'a+b.ts'), 'x')
  const provider = new MentionProvider([], root, workspacePort(root), undefined, workspaceScope(root))
  const bracketed = await provider.getSuggestions(['@file[1'], 0, '@file[1'.length, { signal: abort })
  assert.ok(bracketed !== null, `@file[1 must suggest:\n${JSON.stringify(bracketed)}`)
  assert.ok(bracketed.items.some(item => item.value.includes('file[1].ts')), `bracketed missing:\n${JSON.stringify(bracketed.items)}`)
  const plus = await provider.getSuggestions(['@a+b'], 0, '@a+b'.length, { signal: abort })
  assert.ok(plus !== null && plus.items.some(item => item.value.includes('a+b.ts')), `plus missing:\n${JSON.stringify(plus)}`)
})

test('review finding (round 5): fd matches case-insensitively (aligned with the ranking contract)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).workspace
  writeFileSync(join(root, 'Foo.txt'), 'x')
  writeFileSync(join(root, 'foo.txt'), 'x')
  // This real-fd half needs TWO distinct directory entries whose only difference
  // is case. A case-insensitive fixture filesystem (the default APFS install)
  // aliases them into one inode, so the premise itself cannot be built there.
  if (statSync(join(root, 'Foo.txt')).ino === statSync(join(root, 'foo.txt')).ino) {
    t.skip('the fixture filesystem is case-insensitive: distinct case variants cannot coexist')
    return
  }
  // REAL fd-backed path: the default DirectHostFilePort probes PATH (fd
  // then fdfind — this machine has /usr/bin/fdfind), so the -i flag is
  // what produces both matches. A fallback-only null would pass even
  // without -i. SKIP when no finder is installed (CI without fd/fdfind
  // must not fail the suite — the fallback path is tested separately).
  // Do NOT pin `null` here: that would force the fallback and make the
  // availability check below skip this case unconditionally.
  const fd = resolveFdPath()
  if (fd === null) {
    t.skip('no fd/fdfind on PATH: the real-fd case test cannot run')
    return
  }
  // fd's smart-case default (case-SENSITIVE for an uppercase query) would
  // return only Foo.txt; the -i flag returns both. The explicit SESSION route
  // owns the Host finder.
  const driver = new HostDiscoveryDriver(fd)
  const upper = await driver.find(root, 'FOO', abort)
  assert.ok(upper !== null, '@FOO must find files')
  assert.ok(
    upper.some(item => item.path === 'Foo.txt') && upper.some(item => item.path === 'foo.txt'),
    `both case forms must match (real fd -i): ${JSON.stringify(upper)}`,
  )
})

test('review finding (round 4): failed fd falls back to the bounded scan', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { workspace, sibling } = outsideCwdFixture(life)
  const root = workspace
  // The scoped query must have NO matching direct child (the amended D2
  // contract answers direct matches before any finder work), so the fixture
  // nests the wanted file and the term only matches it in the subtree.
  mkdirSync(join(sibling, 'sub'))
  writeFileSync(join(sibling, 'sub', 'fallback-scan.ts'), 'x')
  // A fake fd that always FAILS (non-zero exit): discovery must fall back
  // to the bounded recursive scan, never report a false "no match".
  const fakeFd = join(life.tempDir('dsh-conv-fdcrash-'), 'fd')
  writeFileSync(fakeFd, '#!/bin/sh\nexit 1\n')
  chmodSync(fakeFd, 0o755)
  // The explicit `../sibling` session route through the failing finder: the
  // neutral discovery policy runs the bounded scan when the finder fails.
  const driver = new HostDiscoveryDriver(fakeFd)
  const resolved = resolvePathQuery('../sibling/fal', root, { homeDir: homedir(), windowsHost: false })
  const found = await discoverForQuery(resolved, driver, abort)
  assert.ok(found.some(item => item.path.includes('fallback-scan.ts')), `fallback missing: ${JSON.stringify(found)}`)
})

test('review finding (round 4): scoped listings never present .git', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).workspace
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, '.git', 'config'), 'x')
  writeFileSync(join(root, 'visible.txt'), 'x')
  const provider = new MentionProvider([], root, workspacePort(root), undefined, workspaceScope(root))
  const result = await provider.getSuggestions(['@'], 0, '@'.length, { signal: abort })
  assert.ok(result !== null)
  assert.ok(!result.items.some(item => item.value.includes('.git')), `.git must not be listed:\n${JSON.stringify(result.items)}`)
  assert.ok(result.items.some(item => item.value === '@visible.txt'))
})

test('review finding (verified): multi-space /image separator applies without duplication', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { workspace } = outsideCwdFixture(life)
  const root = workspace
  writeFileSync(join(root, 'file-one.txt'), 'x')
  const provider = new MentionProvider(
    [{ name: 'image', description: 'Attach', getArgumentCompletions: () => null }],
    root,
    unavailableHostFilePort(),
  )
  // pathArgumentOf slices AFTER the first separator; completePathArgument
  // re-prefixes the value with the REMAINING separator whitespace. The
  // fork's apply consumes the first separator in beforePrefix, so the
  // total separator count is preserved — never duplicated.
  const line = '/image    file'
  const result = await provider.getSuggestions([line], 0, line.length, { signal: abort })
  assert.ok(result !== null)
  assert.equal(result.prefix, '   file', 'the classifier slice matches the fork slice (after the first space)')
  const applied = provider.applyCompletion([line], 0, line.length, result.items[0]!, result.prefix)
  assert.equal(applied.lines[0], '/image    file-one.txt', 'the separator count is preserved')
})

test('review finding: a CLOSED quoted /image token never completes further (no trailing-text deletion)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { workspace } = outsideCwdFixture(life)
  const root = workspace
  writeFileSync(join(root, 'my file.txt'), 'x')
  const provider = new MentionProvider(
    [{ name: 'image', description: 'Attach', getArgumentCompletions: () => null }],
    root,
    unavailableHostFilePort(),
  )
  // A closed quote with trailing text: completing would replace the whole
  // argument range and DELETE the trailing text — stay quiet.
  const closed = await provider.getSuggestions(['/image "my"foo'], 0, '/image "my"foo'.length, { signal: abort })
  assert.equal(closed, null, 'a closed quoted token with trailing text must stay quiet')
  // A closed quote alone (no trailing text): also quiet — the token is done.
  const bare = await provider.getSuggestions(['/image "my"'], 0, '/image "my"'.length, { signal: abort })
  assert.equal(bare, null, 'a closed quoted token must stay quiet')
})

test('review finding 2: a stale accept never applies after an unrelated edit', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).workspace
  const provider = new MentionProvider([], root, workspacePort(root), undefined, workspaceScope(root))
  // The request produced a dropdown for `hello @foo` (snapshot captured);
  // the user then edited the LINE START (`hello` → `world`) — the prefix
  // @foo is intact but the document differs. The full-snapshot fence must
  // reject the accept: the editor passes the CURRENT document to apply.
  const bound = await provider.getSuggestions(['see @local'], 0, 'see @local'.length, { signal: abort })
  assert.ok(bound !== null)
  const item = bound.items.find(item => item.value === '@local.txt')
  assert.ok(item)
  const applied = provider.applyCompletion(['try @local'], 0, 'try @local'.length, item, bound.prefix)
  assert.deepEqual(applied.lines, ['try @local'], 'an unrelated edit must also fence the accept')
})

test('extension suggestion snapshots fence unrelated edits even with the same prefix', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).workspace
  const provider = new MentionProvider([], root, workspacePort(root), undefined, workspaceScope(root))
  const generation = provider.mintRequestGeneration()
  const suggestion = { items: [{ value: 'world', label: 'world' }], prefix: 'world' }
  provider.captureRequestSnapshot(generation, workspaceScope(root), ['hello world'], 0, 11, suggestion)
  const applied = provider.applyCompletion(
    ['other world'],
    0,
    11,
    suggestion.items[0]!,
    suggestion.prefix,
  )
  assert.deepEqual(applied.lines, ['other world'], 'an extension result must not apply after an unrelated edit')
})

test('an EXTENSION row can never masquerade as an attachment candidate', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).workspace
  writeFileSync(join(root, 'secret.png'), 'x')
  const provider = new MentionProvider([], root, workspacePort(root), undefined, workspaceScope(root))
  const accepted: unknown[] = []
  provider.setInlineAttachmentAcceptSink(acceptance => { accepted.push(acceptance) })
  const generation = provider.mintRequestGeneration()
  // A plugin's own row, structurally shaped EXACTLY like an official path row.
  const forged = {
    value: 'secret.png',
    label: 'secret.png',
    inlineAttachment: 'path' as const,
    command: 'image',
    directory: false,
  }
  const suggestion = { items: [forged], prefix: '' }
  provider.captureRequestSnapshot(
    generation,
    workspaceScope(root),
    ['look /image sec'],
    0,
    'look /image sec'.length,
    suggestion,
  )
  // Object identity inside the dropdown is NOT authorization: the row did not
  // come from the Client-local attachment pipeline, so the accept must fall
  // through to the ordinary completion path and start NO intake.
  const applied = provider.applyCompletion(['look /image sec'], 0, 'look /image sec'.length, forged, '')
  assert.deepEqual(accepted, [], 'an extension row must never start an attachment intake')
  // And it is NOT silently promoted to the attachment apply either: with no
  // attachment authority the row falls through to the fork's generic
  // completion, which simply concatenates at the prefix (the official
  // attachment apply would have replaced the argument span instead).
  assert.notDeepEqual(applied.lines, ['look /image secret.png'],
    'the extension row must not receive the attachment in-place replacement')
  assert.deepEqual(applied.lines, ['look /image secsecret.png'],
    'the row is handled by the generic completion path only')
})

test('review finding (round 6/8): overlapping delegated requests keep their own snapshots', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = outsideCwdFixture(life).workspace
  writeFileSync(join(root, 'item-a.txt'), 'x')
  writeFileSync(join(root, 'item-b.txt'), 'x')
  const provider = new MentionProvider([], root, workspacePort(root), undefined, workspaceScope(root))
  // Two requests mint distinct generations; the OLDER result is dropped by
  // the generation check (it cannot bind a snapshot), so the NEWER
  // request's snapshot stays the only one the apply fence honors.
  const g1 = provider.mintRequestGeneration()
  const fresh = await provider.getSuggestions(['@item-b'], 0, '@item-b'.length, { signal: abort })
  assert.ok(fresh !== null)
  const late = { items: [{ value: '@item-a.txt', label: 'item-a.txt' }], prefix: '@item-a' }
  provider.captureRequestSnapshot(g1, workspaceScope(root), ['@item-a'], 0, 7, late)
  assert.deepEqual(provider.applyCompletion(['@item-a'], 0, 7, late.items[0]!, late.prefix).lines, ['@item-a'])
  const actual = fresh.items.find(item => item.value === '@item-b.txt')
  assert.ok(actual)
  assert.equal(provider.applyCompletion(['@item-b'], 0, 7, actual, fresh.prefix).lines[0], '@item-b.txt ',
    'the late older answer cannot replace the fresh snapshot')

})

test('review finding (round 6): a scope switch mid-flight fences the old session accept', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const rootA = outsideCwdFixture(life).workspace
  const rootB = outsideCwdFixture(life).workspace
  writeFileSync(join(rootA, 'session-a.txt'), 'x')
  writeFileSync(join(rootB, 'session-b.txt'), 'x')
  let scope: HostFileScope = workspaceScope(rootA)
  const provider = new MentionProvider(
    [],
    rootA,
    workspacePortFor([rootA, rootB]),
    undefined,
    () => scope,
  )
  const bound = await provider.getSuggestions(['@session-a'], 0, '@session-a'.length, { signal: abort })
  assert.ok(bound !== null && bound.items.length > 0, 'session A must produce candidates')
  // The session/workspace switches while the draft is UNCHANGED: the old
  // snapshot's scope no longer matches, so accepting the OLD dropdown item
  // must leave the draft untouched (never insert a Host candidate from the
  // previous session under the new one).
  scope = workspaceScope(rootB)
  const applied = provider.applyCompletion(
    ['@session-a'],
    0,
    '@session-a'.length,
    bound.items[0]!,
    bound.prefix,
  )
  assert.deepEqual(applied.lines, ['@session-a'], 'a scope switch must fence the stale accept')
  const fresh = await provider.getSuggestions(['@session-b'], 0, '@session-b'.length, { signal: abort })
  assert.ok(fresh !== null)
  assert.deepEqual(provider.applyCompletion(['@session-b'], 0, '@session-b'.length, fresh.items[0]!, fresh.prefix).lines, ['@session-b.txt '])
})

test('trigger grammar: quote and = boundaries are TUI extensions over the official baseline', () => {
  const set = new Set(['attach', 'image'])
  // The OFFICIAL activeAtToken accepts @ only at start-of-line/whitespace;
  // a mention after an UNCLOSED quote (the editor keeps the quote open
  // while typing) and after `=` are INTENTIONAL TUI trigger extensions.
  assert.equal(classifyFileCompletionContext('x"@foo', set).kind, 'mention',
    'a mention after an opening double quote triggers (TUI extension)')
  assert.equal(classifyFileCompletionContext("x'@foo", set).kind, 'mention',
    'a mention after an opening single quote triggers (TUI extension)')
  assert.equal(classifyFileCompletionContext('key=@foo', set).kind, 'mention',
    'a mention after = triggers (TUI extension)')
})

test('extractAtPrefix keeps the CJK-glue rule and rejects emails', () => {
  assert.equal(extractAtPrefix('看看@foo'), '@foo')
  assert.equal(extractAtPrefix('a@b.c'), null)
  assert.equal(extractAtPrefix('plain'), null)
})

// ── §24 headless integration: TuiApp + TuiEditor + MentionProvider ─────────

test('@src → dropdown → Tab → @src/ → children dropdown', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { startApp } = await import('../support/app-harness.ts')
  const root = largeWorkspaceFixture(life).root
  const { vt, app } = startApp(root)
  startedApps.add(app)
  life.defer(() => app.stop())
  await vt.waitForRender()
  vt.sendInput('@src')
  await pollUntil(() => vt.getViewport().join('\n').includes('src/'), 'the src directory item must appear')
  assert.equal(isAutocompleteActive(app), true, '@src must open the dropdown')
  vt.sendInput('\t')
  await pollUntil(() => app.seatTextForTest() === '@src/', 'Tab accepts the directory')
  assert.equal(app.seatTextForTest(), '@src/', 'Tab accepts the directory')
  await pollUntil(() => vt.getViewport().join('\n').includes('wanted.ts'), 'children must appear after accept')
})
