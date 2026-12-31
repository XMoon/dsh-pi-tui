/**
 * /export + /transcript convergence tests (Pre-Stage-D export convergence):
 * the no-argument grammar with acknowledgement-only handlers, the fixed
 * full-Session-id filenames, the Client-local stream/text sink (temp +
 * atomic commit, never a partial final artifact), and the BLOCKING
 * post-command-success lifecycle: the save workflow starts only after
 * `commands.execute()` settled successfully, error results never open Save
 * Location, and the workflow targets the CAPTURED originating Session even
 * when the live Session changes at delayed settle time.
 * @module @xmoon76/dsh-pi-tui/export-command.vitest
 */

import assert from 'node:assert/strict'
import { unavailableAcpAccess, unavailableWebAccess, unavailableMcpServers } from '../support/web-access-fake.ts'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { createClientCommandRegistry } from '../../src/app/command/client-command-registry.ts'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import { afterEach, test, vi } from 'vitest'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { registerTuiCommands, type TuiCommandRunner } from '../../src/commands.ts'
import { createDiag } from '../../src/runtime/process/diagnostics.ts'
import { createArtifactSaveOwner, sessionArtifactFilename } from '../../src/app/command/artifacts.ts'
import { resolveClientDirectory, streamToFile, writeTextAtomically } from '../../src/client/artifact/save.ts'
import { sessionLogZipFilename } from '@deepseek-ai/dsh-session-log-export'
import { TuiApp } from '../../src/tui-app.ts'
import { DraftImageStore } from '../../src/client/media/image/draft-store.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { sessionScopeFacts } from '../support/session-scope-facts.ts'
import type { SessionMarkdownPort } from '../../src/runtime/session-markdown-port.ts'
import { unconfiguredPolicyObservation, unconfiguredSessionPolicyPort } from '../support/session-policy-fake.ts'

process.env.NO_COLOR = ''
process.env.FORCE_COLOR = ''
process.env.CI = ''

const linkState = vi.hoisted(() => ({
  failure: undefined as NodeJS.ErrnoException | undefined,
  onSourceRead: undefined as (() => void) | undefined,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    link: async (existingPath: string, newPath: string) => {
      if (linkState.failure !== undefined) throw linkState.failure
      return await actual.link(existingPath, newPath)
    },
    open: (async (...args: unknown[]) => {
      const handle = await (actual.open as unknown as (...openArgs: unknown[]) => Promise<import('node:fs/promises').FileHandle>)(...args)
      if (args[1] === 'r' && linkState.onSourceRead !== undefined) {
        const hook = linkState.onSourceRead
        const originalRead = handle.read.bind(handle)
        handle.read = (async (buffer: Uint8Array, offset: number, length: number, position: number | null) => {
          const result = await originalRead(buffer, offset, length, position)
          linkState.onSourceRead = undefined
          hook()
          return result
        }) as typeof handle.read
      }
      return handle
    }) as typeof actual.open,
  }
})

/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test. */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  linkState.failure = undefined
  linkState.onSourceRead = undefined
  disposeStartedApps()
})

/** A stub runner (the command-catalog pattern) for the grammar tests. */
function stubRunner(ctx: Context, app: TuiApp): TuiCommandRunner {
  const state: { agent: Agent | undefined } = { agent: undefined }
  return {
    beginClientWrite: () => () => {},
    ctx,
    app,
    deliveredFilesSnapshot: () => undefined,
    webAccess: unavailableWebAccess(),
    acpAccess: unavailableAcpAccess(),
    mcpServers: unavailableMcpServers(),
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
        ...sessionScopeFacts(() => state.agent, () => 1),
    backendKind: 'remote',
        get currentSessionId() { return state.agent?.session.id },
    sessionPolicy: unconfiguredSessionPolicyPort(),
    sessionMarkdown: { read: async () => ({ kind: 'unavailable' }) },
    ensureSession: async () => {},
    get selected() { return { current: undefined, assembled: undefined, saveSelection: async () => {} } },
    tuiSettings: undefined,
    applyFooterSettings: () => {},
    agents: {} as never,
    sessionReader: {
      list: async () => [],
      searchStream: async function* () { yield { type: 'done', available: true, hasMore: false, complete: true } },
      projectionBatch: async () => new Map(), blank: () => undefined, measureContext: () => undefined,
      turnOutline: () => undefined,
      sessionStatus: () => undefined,
    },
    sessionWriter: {
      prompt: async () => ({ kind: 'committed' as const, value: undefined }),
      updateQueue: async () => ({ kind: 'committed' as const, value: undefined }),
      cancel: async () => ({ kind: 'committed' as const, value: undefined }),
      rename: async (_sessionId: string, title: string) => ({ kind: 'committed' as const, value: { title } }),
      refreshTitle: async () => ({ kind: 'ok' as const, title: undefined }),
    },
    interaction: {
      questions: {
        onRequest: () => true,
        subscribe: () => undefined,
        snapshot: () => undefined,
        claimTimedWait: async () => undefined,
        answerContinued: async () => 'not-continued' as const,
      },
      onApprovalRequest: () => {},
      },
    catalog: {
      models: {
        available: () => true,
        loadDirectory: async () => ({ default: { provider: '', model: '' }, routableProviders: [], groups: [], failures: [] }),
        defaultSelection: () => undefined,
        sessionSelection: () => undefined,
        childSessionSelection: () => undefined,
        selectSessionModel: async () => ({ ownership: 'current' as const, outcome: { kind: 'committed' as const, value: { provider: '', model: '' } } }),
        discoverModels: async () => [],
        listConfigurableProviders: () => [],
      },
      presets: {
        available: () => false,
        roster: async () => ({ presets: [] }),
        resolve: async () => ({}),
        defaultId: () => undefined,
        selectSessionPreset: async () => ({ ownership: 'current' as const, outcome: { kind: 'committed' as const, value: { preset: '' } } }),
      },
      skills: {
        listHumanSkills: async () => undefined,
        onSkillsChange: () => () => {},
      },
    },
    config: {
      configReadiness: () => 'ready' as const,
      hasUnsettledWrites: () => false,
      tuiSettings: undefined,
      footerCommandTrust: {
        userFooterMode: undefined,
        command: undefined,
        userCommandItemActivationIds: new Set<string>(),
        userCommandItemFallbackActivationIds: new Set<string>(),
      },
      footerCustomItems: {
        get: () => ({ items: [], invalidCount: 0 }),
        rawForPersistence: () => ({ kind: 'available' as const, value: undefined }),
      },
      providers: {
        available: () => true,
        listCredentialOptions: () => [],
        readCatalog: () => ({ options: [], profiles: [] }),
        readProfile: (route: string) => ({ route, configured: false, models: [] }),
        configGuide: () => ({}),
        writeProfile: async () => {},
        writeKeylessProfile: async () => ({ kind: 'written' as const }),
      },
      account: {
        available: () => false,
        isObservationCurrent: () => false,
        getState: async () => { throw new Error('account unavailable') },
        getProfile: async () => null,
        getBalance: async () => null,
        watch: async function* () {},
        getCallbackOrigin: () => undefined,
        startSignIn: async () => { throw new Error('account unavailable') },
        cancelSignIn: async () => { throw new Error('account unavailable') },
        signOut: async () => { throw new Error('account unavailable') },
        hasRunningAccountTasks: async () => false,
      },
      credentials: {
        recordsSupported: () => true,
        available: () => true,
        setReference: async () => {},
        unsetReference: async () => {},
        deleteRecord: async () => {},
        describeReference: async () => ({ configured: false }),
        listRecords: async () => [],
        onChanged: () => () => {},
      },
      authorization: {
        available: () => false,
        listTargets: () => [],
        refreshTargets: async () => {},
        targetsState: () => 'unavailable' as const,
        begin: async () => ({ kind: 'unavailable' as const }),
        onEvent: () => () => {},
        respond: async () => {},
        cancel: async () => {},
      },
      permissions: {
        presetNames: () => [],
        catalogFailure: () => undefined,
        defaultPreset: () => undefined,
        setDefaultPreset: async () => {},
        applyPermissionPreset: async () => ({ kind: 'applied' as const }),
      },
      subagentLimits: {
        read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
        refresh: async () => {},
        mutate: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
      },
      subagentModelSelection: {
        read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
        refresh: async () => {},
        mutate: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
      },
      agentLoopSettings: {
        read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
        refresh: async () => {},
        mutate: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
      },
      shellExecutionSettings: {
        read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
        refresh: async () => {},
        mutate: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
      },
      sessionLogUpload: {
        read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
        refresh: async () => {},
        mutate: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
      },
      actionCards: {
        read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
        setEnabled: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
      },
      presetDefault: {
        available: () => true,
        get: () => undefined,
        set: async () => {},
      },
      web: {
        available: () => false,
        read: async () => undefined,
        readFresh: async () => undefined,
        isObservationCurrent: () => false,
        setSearchProvider: async () => ({ kind: 'rejected' as const, reason: 'the Web settings are unavailable in this fixture' }),
        setFetchProvider: async () => ({ kind: 'rejected' as const, reason: 'the Web settings are unavailable in this fixture' }),
        restoreSearchProvider: async () => ({ kind: 'rejected' as const, reason: 'the Web settings are unavailable in this fixture' }),
        restoreFetchProvider: async () => ({ kind: 'rejected' as const, reason: 'the Web settings are unavailable in this fixture' }),
        setSearchApiCount: async () => ({ kind: 'rejected' as const, reason: 'the Web settings are unavailable in this fixture' }),
        setSendOriginalQuestion: async () => ({ kind: 'rejected' as const, reason: 'the Web settings are unavailable in this fixture' }),
        setSearchBilling: async () => ({ kind: 'rejected' as const, reason: 'the Web settings are unavailable in this fixture' }),
        setFetchBilling: async () => ({ kind: 'rejected' as const, reason: 'the Web settings are unavailable in this fixture' }),
      },
      computerUse: { readFresh: async () => undefined, setEnabled: async () => ({ kind: 'rejected', reason: 'not mounted' }) },
      visualTools: {
        read: () => undefined,
        setEnabled: async (_enabled: boolean, _revision: number, _generation: object) => ({ kind: 'accepted' as const }),
      },
      webStartupPreference: {
        read: () => undefined,
        setAutoStart: async (_value: boolean, _revision: number, _generation: object) => ({ kind: 'accepted' as const }),
      },
      acpStartupPreference: {
        read: () => undefined,
        setAutoStart: async (_value: boolean, _revision: number, _generation: object) => ({ kind: 'accepted' as const }),
      },
      extensionConfigs: {
        read: () => ({ kind: 'unavailable' as const, reason: 'no Host settings in this fixture' }),
        refresh: async () => {},
        mutate: async () => ({ kind: 'rejected' as const, reason: 'no Host settings in this fixture' }),
      },
      mcpServerSources: {
        read: () => ({ kind: 'unavailable' as const, reason: 'no Host settings in this fixture' }),
        refresh: async () => {},
      },
      mcpServerConfiguration: {
        read: () => ({ kind: 'unavailable' as const, reason: 'no Host settings in this fixture' }),
        refresh: async () => {},
        mutate: async () => ({ kind: 'failed' as const, failure: { kind: 'rejected' as const, reason: 'no Host settings in this fixture' } }),
      },
    },
    hostFile: { listReferences: async () => ({ kind: 'unavailable' as const, reason: 'no workspace' }), canonicalizeMentions: async (_scope: unknown, text: string) => text },
    hostShellCompletion: { pathLiteralDialect: 'bash', complete: async () => ({ kind: 'ok', candidates: [] }) },
    clientCommands: createClientCommandRegistry(parseCommand),
    requestExit: () => {},
    cwd: '/ws',
    sessionCwd: () => '/ws',
    imageStore: new DraftImageStore(),
    copyToClipboard: async () => true,
    imageLimits: () => undefined,
    insertIntoEditor: () => {},
    prepareTransportMessage: async (text: string) => ({ role: 'user', id: `u:${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } }),
    signal: new AbortController().signal,
    switchSession: async () => undefined,
    transitionTo: async <T>(steps: { target?: { id: string; header?: { cwd?: string } }; prepare?: () => Promise<void> | void; create: () => Promise<T> }) => {
      await steps.prepare?.()
      return { ok: true, next: await steps.create() }
    },
    currentPreset: () => undefined,
    effectivePresetId: undefined,
    setModelSelectionPending: () => {},
    sessionBlank: () => undefined,
    refreshStatus: () => {},
    displayPreset: () => 'full' as const, setDisplayPreset: () => ({ kind: 'unchanged' as const, preset: 'full' as const }),
    setNotificationMode: () => {}, currentNotificationMode: () => 'unfocused', currentNotificationMethod: () => 'auto',
    setTerminalProgressMode: () => {}, setNotificationMethod: () => {},
    updateWelcomeCard: () => {},
    openJobView: () => {},
    openTasksBrowser: () => {}, openScheduleWorkspace: () => ({ kind: 'success' } as const), createPluginManagerPage: () => undefined,
    openRewindPicker: () => {},
    sessionTransitionPending: () => false,
    withSessionTransition: async <T>(task: () => T | Promise<T>) => task(),
    withWriter: async <T>(_scope: unknown, task: () => T | Promise<T>) => task(),
    withPromptAdmission: async <T>(_agent: unknown, _line: string, task: () => T | Promise<T>) => task(),
    enterView: async () => {},
    extensions: undefined,
    exit: () => {},
  }
}

// ── 23.1 command grammar ──────────────────────────────────────────────────

test('/export accepts no arguments: bare and whitespace-only succeed, any argument errors', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onCancel: () => {} })
  startedApps.add(app)
  const runner = stubRunner(ctx, app)
  registerTuiCommands(runner)

  const bare = awaitHandler(runner.clientCommands, 'export', '')
  assert.equal(bare.kind, 'success')
  assert.equal(bare.text, 'Session log download requested.')

  const whitespace = awaitHandler(runner.clientCommands, 'export', '   ')
  assert.equal(whitespace.kind, 'success')

  const md = awaitHandler(runner.clientCommands, 'export', 'md')
  assert.equal(md.kind, 'error')

  const path = awaitHandler(runner.clientCommands, 'export', './foo.zip')
  assert.equal(path.kind, 'error')
})

test('/transcript accepts no arguments: bare and whitespace-only succeed, any argument errors', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onCancel: () => {} })
  startedApps.add(app)
  const runner = stubRunner(ctx, app)
  registerTuiCommands(runner)

  // A mounted PiTui app is the real save-dialog capability; the refused
  // app-less renderer branch is locked separately below, and the mounted
  // Remote success path by the L6 Remote suite.
  const bare = awaitHandler(runner.clientCommands, 'transcript', '')
  assert.equal(bare.kind, 'success')
  assert.equal(bare.text, 'Transcript export requested.')

  const whitespace = awaitHandler(runner.clientCommands, 'transcript', '   ')
  assert.equal(whitespace.kind, 'success')

  const path = awaitHandler(runner.clientCommands, 'transcript', 'foo.md')
  assert.equal(path.kind, 'error')
})

test('/transcript refuses explicitly on a renderer without a mounted TuiApp (no post-success save can start)', () => {
  const ctx = new Context()
  const vt = new VirtualTerminal(100, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {}, onCancel: () => {} })
  startedApps.add(app)
  // The non-PiTui/TSP renderer mounts no `TuiApp`: the save-location dialog is
  // a real Client capability that does not exist there. The command must refuse
  // BEFORE a success result (and therefore before the post-success artifact
  // workflow) instead of reporting a save that can never run.
  const runner: import('../../src/commands.ts').TuiCommandRunner = {
    ...stubRunner(ctx, app),
    app: undefined,
  }
  registerTuiCommands(runner)
  const refused = awaitHandler(runner.clientCommands, 'transcript', '')
  assert.equal(refused.kind, 'error')
  assert.equal(refused.text, 'transcript file save is unavailable on this renderer')
})

// The grammar handlers are synchronous acknowledgements; the helper keeps
// the async shape for parity with the other handler invocations.
function awaitHandler(
  clientCommands: ReturnType<typeof createClientCommandRegistry>,
  name: string,
  rawInput: string,
): { kind: string; text?: string } {
  const def = clientCommands.get(name)
  assert.ok(def?.handler !== undefined, `command /${name} must be registered`)
  const result = (def.handler as unknown as (invocation: { rawInput: string }) => { kind: string; text?: string })({ rawInput })
  return result
}

// ── 23.8 fixed filenames ──────────────────────────────────────────────────

test('fixed archive and Markdown names use the complete safe Session identity', () => {
  for (const id of ['session-12345678-abcdef', 'session-abc/../def:ghi']) {
    const archive = sessionLogZipFilename(id)
    assert.equal(sessionArtifactFilename(id, 'archive'), archive)
    assert.equal(sessionArtifactFilename(id, 'transcript'), archive.replace(/\.zip$/u, '.md'))
  }
})

// ── 23.10 Client stream sink ──────────────────────────────────────────────

test('streamToFile writes multiple chunks in order and commits the exact bytes', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-')
  const target = join(dir, 'out.zip')
  const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5]), new Uint8Array([6, 7, 8, 9])]
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  const path = await streamToFile(target, stream, new AbortController().signal, false)
  assert.equal(path, target)
  assert.deepEqual([...readFileSync(target)], [1, 2, 3, 4, 5, 6, 7, 8, 9], 'chunks preserved in order')
  // The temp file is gone; only the final artifact remains.
  assert.deepEqual(readdirSync(dir), ['out.zip'])
  assert.equal(stream.locked, false, 'the completed stream releases its reader')
})

test('streamToFile never exposes a partial final file on mid-stream failure', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-')
  const target = join(dir, 'out.zip')
  writeFileSync(target, 'original')
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]))
      controller.error(new Error('mid-stream failure'))
    },
  })
  await assert.rejects(streamToFile(target, stream, new AbortController().signal, false), /mid-stream failure/)
  assert.equal(readFileSync(target, 'utf8'), 'original', 'the final file is not replaced by partial data')
  assert.deepEqual(readdirSync(dir), ['out.zip'], 'the temp file is cleaned')
})

test('writeTextAtomically commits the text and cleans the temp on failure', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-')
  const target = join(dir, 'out.md')
  await writeTextAtomically(target, '# Session\n\nhello', new AbortController().signal, false)
  assert.equal(readFileSync(target, 'utf8'), '# Session\n\nhello')
  assert.deepEqual(readdirSync(dir), ['out.md'])
})

test('writeTextAtomically with overwrite consent replaces an existing target', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-')
  const target = join(dir, 'out.md')
  writeFileSync(target, 'old markdown')
  await writeTextAtomically(target, '# Session\n\nnew', new AbortController().signal, true)
  assert.equal(readFileSync(target, 'utf8'), '# Session\n\nnew', 'the consented replace commits the new text')
  assert.deepEqual(readdirSync(dir), ['out.md'], 'the temp file is cleaned')
})

test('streamToFile cancels a genuinely pending read and releases its reader', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-')
  const target = join(dir, 'out.zip')
  let requested!: () => void
  const readEntered = new Promise<void>(resolve => { requested = resolve })
  let cancelled = false
  // Zero HWM: pull occurs only in response to the sink's read, not prefetch.
  const stream = new ReadableStream<Uint8Array>({
    pull() { requested() },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })
  const controller = new AbortController()
  const promise = streamToFile(target, stream, controller.signal, false)
  try {
    await readEntered
    controller.abort()
    await assert.rejects(promise, error => error instanceof Error && error.name === 'AbortError')
    assert.equal(cancelled, true)
    assert.equal(stream.locked, false)
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    controller.abort()
    await promise.catch(() => undefined)
  }
})

test('streamToFile abort after the last chunk still prevents the commit', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-')
  const target = join(dir, 'out.zip')
  const controller = new AbortController()
  const stream = new ReadableStream<Uint8Array>({
    pull(streamController) {
      streamController.enqueue(new Uint8Array([1, 2, 3]))
      streamController.close()
      // The abort lands after the final chunk is delivered, while the async
      // write/close are still in flight — before the commit. A microtask is
      // deterministic: it drains before the next fs macrotask completes.
      queueMicrotask(() => controller.abort())
    },
  })
  const promise = streamToFile(target, stream, controller.signal, false)
  await assert.rejects(promise, error => error instanceof Error && error.name === 'AbortError')
  assert.ok(!existsSync(target), 'a cancelled save never commits the final artifact')
  assert.deepEqual(readdirSync(dir), [], 'the temp file is cleaned')
})

test('resolveClientDirectory normalizes the POSIX backslash dialect like the completion engine', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-save-loc-')
  const cwd = join(root, 'cwd')
  const out = join(cwd, 'out')
  mkdirSync(cwd)
  mkdirSync(out)
  // The completion engine suggests `out\` (Windows dialect on POSIX);
  // resolving it must land on the SAME directory as the forward-slash form.
  assert.equal(resolveClientDirectory('out\\', cwd), resolveClientDirectory('out/', cwd))
  assert.equal(resolveClientDirectory('out\\sub', cwd), resolveClientDirectory('out/sub', cwd))
  assert.equal(resolveClientDirectory('out', cwd), out)
  // A POSIX-ABSOLUTE path with the backslash dialect round-trips too (the
  // query engine treats `\` as a separator there; the resolver must match).
  assert.equal(resolveClientDirectory(`${out}\\sub`, cwd), resolveClientDirectory(`${out}/sub`, cwd))
  assert.equal(resolveClientDirectory(`${out}\\sub`, cwd), join(out, 'sub'))
})

test('streamToFile releases the reader lock when the temp open fails', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('dsh-sink-')
  // The parent directory does not exist: the temp open rejects.
  const target = join(root, 'missing-dir', 'out.zip')
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]))
      controller.close()
    },
  })
  await assert.rejects(streamToFile(target, stream, new AbortController().signal, false), /ENOENT/)
  // The reader lock must be released even when the temp open fails.
  const reader = stream.getReader()
  const { done } = await reader.read()
  assert.equal(done, true, 'the stream is reusable after the open failure')
  reader.releaseLock()
})

test('streamToFile without overwrite consent refuses an existing target', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-')
  const target = join(dir, 'out.zip')
  // The target exists when the sink commits: link() reports EEXIST and the
  // no-overwrite guard must refuse it without replacing it.
  writeFileSync(target, 'another process wrote this')
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]))
      controller.close()
    },
  })
  await assert.rejects(streamToFile(target, stream, new AbortController().signal, false), /appeared after the collision check/)
  assert.equal(readFileSync(target, 'utf8'), 'another process wrote this', 'the foreign target is never overwritten')
  assert.deepEqual(readdirSync(dir), ['out.zip'], 'the temp file is cleaned')
})

test('streamToFile with overwrite consent replaces an existing target', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-')
  const target = join(dir, 'out.zip')
  writeFileSync(target, 'old bytes')
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]))
      controller.close()
    },
  })
  const path = await streamToFile(target, stream, new AbortController().signal, true)
  assert.equal(path, target)
  assert.deepEqual([...readFileSync(target)], [1, 2, 3], 'the consented replace commits the new bytes')
})

test('streamToFile without overwrite consent refuses a dangling symlink target', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-')
  const target = join(dir, 'out.zip')
  // A dangling symlink is a real directory entry; link() reports EEXIST even
  // though statSync would follow it into ENOENT, so it is never replaced.
  symlinkSync(join(dir, 'missing-target'), target)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]))
      controller.close()
    },
  })
  await assert.rejects(streamToFile(target, stream, new AbortController().signal, false), /appeared after the collision check/)
  assert.ok(lstatSync(target).isSymbolicLink(), 'the dangling symlink is never replaced')
  assert.deepEqual(readdirSync(dir), ['out.zip'], 'the temp file is cleaned')
})

test('a failed no-overwrite commit preserves the real errno and leaves no final file', async (t) => {
  // The directory is made read-only mid-save (after the temp file is open)
  // so link()/exclusive open fail with EACCES/EPERM. Root and Windows bypass
  // POSIX permission enforcement.
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
    t.skip('requires POSIX permission enforcement')
    return
  }
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-')
  const target = join(dir, 'out.zip')
  let pulls = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1
      if (pulls === 1) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
      } else {
        // The second (eager) pull runs only after the first read consumed
        // the chunk — the temp file is already open by then. Make the
        // directory read-only so the commit's link() fails with
        // EACCES/EPERM (never before the open, which would fail the test
        // for the wrong reason).
        chmodSync(dir, 0o555)
        controller.close()
      }
    },
  })
  try {
    await assert.rejects(
      streamToFile(target, stream, new AbortController().signal, false),
      (error: NodeJS.ErrnoException) => {
        assert.ok(error.code === 'EACCES' || error.code === 'EPERM', `expected EACCES/EPERM, got ${error.code}`)
        return true
      },
    )
    assert.ok(!existsSync(target), 'no final file on the failed-commit path')
  } finally {
    // Restore write permission so the temp cleanup and the fixture teardown
    // can remove the directory.
    chmodSync(dir, 0o755)
  }
})

test('hardlink-less volumes commit through exclusive create without overwriting', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-fallback-')
  for (const [index, code] of (['ENOTSUP', 'EPERM', 'EXDEV'] as const).entries()) {
    linkState.failure = Object.assign(new Error('hard links unavailable'), { code })
    try {
      const target = join(dir, `out-${code}.zip`)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]))
          controller.enqueue(new Uint8Array([4, 5]))
          controller.close()
        },
      })
      await streamToFile(target, stream, new AbortController().signal, false)
      assert.deepEqual([...readFileSync(target)], [1, 2, 3, 4, 5], code)
      if (index === 0) {
        const textTarget = join(dir, 'out-fallback.md')
        await writeTextAtomically(textTarget, '# fallback\n', new AbortController().signal, false)
        assert.equal(readFileSync(textTarget, 'utf8'), '# fallback\n')
      }
      const existing = join(dir, `existing-${code}.zip`)
      writeFileSync(existing, 'original')
      await assert.rejects(
        writeTextAtomically(existing, 'new', new AbortController().signal, false),
        /appeared after the collision check/,
      )
      assert.equal(readFileSync(existing, 'utf8'), 'original', `${code}: existing target is never overwritten`)
      assert.equal(readdirSync(dir).some(name => name.includes('.tmp')), false, `${code}: temp files are cleaned`)
    } finally {
      linkState.failure = undefined
    }
  }
})

test('hardlink-less fallback copy observes cancellation during the copy and removes the target', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-sink-fallback-abort-')
  const target = join(dir, 'out.zip')
  const controller = new AbortController()
  linkState.failure = Object.assign(new Error('hard links unavailable'), { code: 'EXDEV' })
  linkState.onSourceRead = () => { controller.abort() }
  try {
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new Uint8Array([1, 2, 3]))
        streamController.close()
      },
    })
    await assert.rejects(
      streamToFile(target, stream, controller.signal, false),
      error => error instanceof Error && error.name === 'AbortError',
    )
    assert.equal(existsSync(target), false, 'an aborted fallback copy never commits the final target')
    assert.deepEqual(readdirSync(dir), [], 'the partial target and temp file are cleaned')
  } finally {
    linkState.failure = undefined
    linkState.onSourceRead = undefined
  }
})

// ── 23.4 ArtifactSaveOwner Markdown source classification ────────────────
/** A focused ArtifactSaveOwner harness: the REAL owner/sink over a fake
 *  official Markdown port. Used ONLY for the sink/error classification the
 *  real end-to-end runner test above cannot drive (a Host that answers
 *  none/unavailable/generic failure), never as a substitute for the real
 *  Host→route→Client chain. */
function markdownOwnerHarness(options: {
  directory: string
  read: SessionMarkdownPort['read']
  saveResult?: { kind: 'selected'; directory: string; overwrite: boolean } | { kind: 'cancelled' }
}) {
  const notices: { text: string; kind?: 'info' | 'error' }[] = []
  const reads: string[] = []
  const app = {
    askSaveLocation: async () => options.saveResult
      ?? { kind: 'selected' as const, directory: options.directory, overwrite: false },
    notify: (text: string, kind?: 'info' | 'error') => { notices.push({ text, kind }) },
  } as unknown as TuiApp
  const owner = createArtifactSaveOwner<{ session: { id: string } }>({
    app: () => app,
    isCleanedUp: () => false,
    signal: new AbortController().signal,
    diag: createDiag({ filePath: undefined, stderrLevel: 'off' }),
    sessionArchive: { open: async () => ({ kind: 'unavailable' as const }) },
    sessionMarkdown: {
      read: async (sessionId, signal) => {
        reads.push(sessionId)
        return options.read(sessionId, signal)
      },
    },
    clientCwd: options.directory,
  })
  return { owner, notices, reads }
}

test('a cancelled transcript save never reads the Host and writes no file', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-transcript-cancel-')
  const harness = markdownOwnerHarness({
    directory: dir,
    saveResult: { kind: 'cancelled' },
    read: async () => ({ kind: 'ready', markdown: 'never read\n' }),
  })
  const outcome = await harness.owner.save('transcript', { session: { id: 'session-a' } })
  assert.deepEqual(outcome, { kind: 'cancelled' })
  assert.deepEqual(harness.reads, [], 'a cancelled Save Location dispatches no Host request')
  assert.deepEqual(readdirSync(dir), [], 'no artifact is created')
})

test('none / unavailable / generic failure never write a file or claim success', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  for (const [label, read, message] of [
    ['none', async () => ({ kind: 'none' as const }), 'Session was not found.'],
    ['unavailable', async () => ({ kind: 'unavailable' as const }), 'Session Markdown export is unavailable.'],
    ['generic', async () => { throw new Error('host path /secret/session.jsonl exploded') }, 'host path /secret/session.jsonl exploded'],
  ] as const) {
    const dir = life.tempDir(`dsh-transcript-${label}-`)
    const harness = markdownOwnerHarness({ directory: dir, read })
    await assert.rejects(
      () => harness.owner.save('transcript', { session: { id: 'session-a' } }),
      error => error instanceof Error && error.message === message,
      `${label} must reject with its own stable classification`,
    )
    assert.deepEqual(readdirSync(dir), [], `${label} must leave no final artifact`)
  }
})

test('the user notice maps an unexpected Markdown failure to the stable artifact error', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('dsh-transcript-error-')
  const harness = markdownOwnerHarness({
    directory: dir,
    read: async () => { throw new Error('transport reset') },
  })
  harness.owner.start('transcript', { session: { id: 'session-a' } })
  const deadline = Date.now() + 2000
  while (harness.notices.length === 0 && Date.now() < deadline) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.deepEqual(harness.notices, [{ text: 'transcript export failed', kind: 'error' }],
    'the Host error detail stays in diagnostics; the user sees the stable artifact-level failure')
  assert.deepEqual(readdirSync(dir), [], 'a failed read leaves no artifact')
})
