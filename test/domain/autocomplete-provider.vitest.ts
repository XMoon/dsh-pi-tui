/**
 * Unit tests for the editor autocomplete provider: `@`-mention prefix
 * extraction, the Host-file port presentation (official order, quoting,
 * directory continuation, scope/currentness fences), slash-command and
 * `/image` path-argument completion, and inline skill reference routing.
 * @module @xmoon76/dsh-pi-tui/autocomplete-provider.vitest
 */

import { workspaceFileFixture } from '../support/app-harness.ts'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MentionProvider } from '../../src/tui/interaction/autocomplete/provider.ts'
import { suggestPathArgument } from '../../src/tui/file-completion/path-argument.ts'
import { extractAtPrefix } from '../../src/tui/file-completion/context.ts'
import { MAX_LOCAL_COMPLETION_SUGGESTIONS } from '../../src/domain/file-completion/ranking.ts'
import { RemoteHostFilePort } from '../../src/runtime/remote/host-file-remote.ts'
import { createPiTuiHostFileReferenceRuntime, type PiTuiHostFileReferenceBridgeDeps } from '../../src/runtime/remote/pi-tui-file-reference-host-bridge.ts'
import type { HostFilePort } from '../../src/runtime/host-file-port.ts'
import { EMPTY_HOST_SHELL_COMPLETION } from '../support/host-shell-completion.ts'
import LocalFileReferenceService from '@deepseek-ai/dsh-file-reference-local'
import { Context } from '@deepseek-ai/cordis'
import { onTestFinished } from 'vitest'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'

/** A throwaway workspace with known files. */
function fixtureWorkspace(life: TestLifecycle): string {
  const root = life.tempDir('dsh-mentions-')
  writeFileSync(join(root, 'file-one.txt'), 'one')
  writeFileSync(join(root, 'file-two.ts'), 'two')
  writeFileSync(join(root, 'my file.txt'), 'spaced')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'deep-nested.ts'), 'deep')
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, '.git', 'config'), 'ignored')
  return root
}

const abort = new AbortController().signal

/** A Direct adapter whose SESSION scope runs the OFFICIAL search over the
 * fixture tree (`WorkspaceFileSearch`: path text after `@`, deterministic
 * ranked path-only candidates — the Host authority's own order). `queries`
 * records the official-form query each service call received. */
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

function officialSeam(root: string, queries?: string[]): HostFilePort {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.provide('agents', { list: () => [], get: () => undefined } as never)
  ctx.provide('workingDirectory', { ensure: async () => root } as never)
  const search = new LocalFileReferenceService(ctx)
  const agent = { session: { header: { cwd: root } } }
  return hostFilePort({
    agentFor: () => agent,
    official: () => ({
      list: (_agent: unknown, query: string, signal: AbortSignal) => {
        queries?.push(query)
        return search.list(agent as never, query, signal)
      },
    }),
    fdPath: null,
    workspaces: () => undefined,
  })
}

/** A live SESSION seam over one fixture root, backed by the official search. */
function fallbackSeam(root: string): { readonly port: HostFilePort; readonly scope: import('../../src/runtime/host-file-port.ts').HostFileScope } {
  return {
    port: officialSeam(root),
    scope: { kind: 'session', sessionId: 'session-live' },
  }
}

test('extractAtPrefix finds @ tokens at token boundaries only', () => {
  assert.equal(extractAtPrefix('@'), '@')
  assert.equal(extractAtPrefix('see @fi'), '@fi')
  assert.equal(extractAtPrefix('see @fi more'), null, 'the cursor is past the @ token')
  assert.equal(extractAtPrefix('email@x'), null, 'a bare @ inside a word is not a mention')
  assert.equal(extractAtPrefix('plain text'), null)
  // `=` splits tokens, so `key=@x` starts a fresh mention (kimi semantics).
  assert.equal(extractAtPrefix('a=@x'), '@x')
  // Quoted mentions (`@"my file`) complete through the Host-file port
  // with the fork's quoted-prefix grammar (migration M1.10 parity).
  assert.equal(extractAtPrefix('see @"my file'), '@"my file')
  assert.equal(extractAtPrefix('@"closed" then @next'), '@next', 'a CLOSED quote is not an open quoted prefix')
  // CJK-glued mentions complete too (the CJK-glued trigger grammar: a CJK
  // sentence glues the mention to the previous character).
  assert.equal(extractAtPrefix('看看@src/foo'), '@src/foo')
  assert.equal(extractAtPrefix('看@'), '@')
  assert.equal(extractAtPrefix('a@b.c'), null, 'an ASCII word never starts a mention (email parity)')

})

test('the session scope completes @ mentions through the OFFICIAL Host service order', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  // SESSION scope through the OFFICIAL service: the provider's scope
  // source pins a live session so the port routes to ctx.fileReferences
  // (the WorkspaceFileSearch stand-in), and the recorded queries prove the
  // grammar-stripped official form — including the quoted case.
  const queries: string[] = []
  const official = officialSeam(root, queries)
  const provider = new MentionProvider([], root, official, undefined, () => ({ kind: 'session', sessionId: 'session-live' }), undefined, undefined, [], EMPTY_HOST_SHELL_COMPLETION)
  // Prefix match on the basename (cursor at the end of '@file').
  const file = await provider.getSuggestions(['look at @file'], 0, 13, { signal: abort })
  assert.ok(file !== null, `@file must suggest:\n${JSON.stringify(file)}`)
  assert.equal(file.prefix, '@file')
  assert.ok(file.items.some(item => item.value === '@file-one.txt'), `file-one missing:\n${JSON.stringify(file.items)}`)
  assert.ok(file.items.some(item => item.value === '@file-two.ts'), `file-two missing:\n${JSON.stringify(file.items)}`)
  // Substring match reaches nested files too (the recursive scan).
  const nested = await provider.getSuggestions(['@nested'], 0, 7, { signal: abort })
  assert.ok(nested !== null, `@nested must suggest:\n${JSON.stringify(nested)}`)
  assert.ok(nested.items.some(item => item.value === '@src/deep-nested.ts'), `nested file missing:\n${JSON.stringify(nested.items)}`)
  // Directories rank with a trailing slash so @dir/ continues completion.
  const dirs = await provider.getSuggestions(['@src'], 0, 5, { signal: abort })
  assert.ok(dirs !== null, `@src must suggest:\n${JSON.stringify(dirs)}`)
  assert.ok(dirs.items.some(item => item.value === '@src/' && item.label === 'src/'), `directory item missing:\n${JSON.stringify(dirs.items)}`)
  // No matches: null.
  const none = await provider.getSuggestions(['@zzz-nope'], 0, 9, { signal: abort })
  assert.equal(none, null, 'no match must return null')
  // The port received the OFFICIAL query form on every call — the path
  // text after `@` — never the at-prefixed editor grammar, including the
  // QUOTED editor form (the quotes are grammar, not query).
  const quoted = await provider.getSuggestions(['@"my file'], 0, 9, { signal: abort })
  assert.ok(quoted !== null, 'the quoted form completes through the official path')
  assert.ok(queries.includes('my file'), `the quoted form strips to the official query: ${JSON.stringify(queries)}`)
  assert.ok(queries.every(entry => !entry.startsWith('@')), `no at-prefixed query crosses: ${JSON.stringify(queries)}`)
})

/** A Session-scoped Direct adapter whose EXPLICIT route runs the Host scanner
 * (fd pinned OFF for determinism). No official provider is mounted, so a BARE
 * query is unavailable — every assertion below therefore proves the scoped
 * route. */
function scopedSeam(root: string): HostFilePort {
  return hostFilePort({
    agentFor: () => ({ session: { header: { cwd: root } } }),
    official: () => undefined,
    fdPath: null,
    workspaces: () => undefined,
  })
}

test('the session scope completes an EXPLICIT scoped query through the Host scanner (TS8-HF1)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const provider = new MentionProvider([], root, scopedSeam(root), undefined,
    () => ({ kind: 'session', sessionId: 'session-live' }), null)
  // `@src/deep` has a separator: the Host scanner searches ONLY `<ws>/src`,
  // recursively, and the accepted value keeps the typed prefix.
  const scoped = await provider.getSuggestions(['@src/deep'], 0, 9, { signal: abort })
  assert.ok(scoped !== null, `@src/deep must suggest:\n${JSON.stringify(scoped)}`)
  assert.equal(scoped.prefix, '@src/deep')
  assert.deepEqual(scoped.items.map(item => item.value), ['@src/deep-nested.ts'])
  // The same term WITHOUT the separator is a bare query — unavailable here, so
  // the witness above cannot come from the official path.
  assert.equal(await provider.getSuggestions(['@deep'], 0, 5, { signal: abort }), null,
    'the scoped witness is not vacuous: the same term is not served on the bare route')
})

/** An official-service stand-in that returns FIXED candidates in a FIXED
 * order (the Host authority's answer for a query), for order/subsequence
 * preservation proofs. */
function fixedOfficialSeam(candidates: readonly { path: string; kind: 'file' | 'directory' }[], calls?: string[]): HostFilePort {
  return hostFilePort({
    agentFor: () => ({ session: { header: { cwd: '/ws' } } }),
    official: () => ({
      list: async (_agent: unknown, query: string, _signal: AbortSignal) => {
        calls?.push(query)
        return candidates
      },
    }),
    fdPath: null,
    workspaces: () => undefined,
  })
}

test('Host candidates retain the authoritative order without local filtering or cap', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const hostAnswer = [
    { path: 'src/deep-nested.ts', kind: 'file' as const },
    ...Array.from({ length: MAX_LOCAL_COMPLETION_SUGGESTIONS + 1 }, (_, index) => ({
      path: 'unrelated-' + String(MAX_LOCAL_COMPLETION_SUGGESTIONS - index) + '.ts',
      kind: 'file' as const,
    })),
  ]
  const queries: string[] = []
  const provider = new MentionProvider([], root, fixedOfficialSeam(hostAnswer, queries), undefined,
    () => ({ kind: 'session', sessionId: 'session-live' }))
  const result = await provider.getSuggestions(['@sdt'], 0, 4, { signal: abort })
  assert.deepEqual(result?.items.map(item => item.value), hostAnswer.map(candidate => '@' + candidate.path))
  assert.deepEqual(queries, ['sdt'])
})

test('the provider completes the QUOTED @ form through the port (quoted values)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const seam = fallbackSeam(root)
  const provider = new MentionProvider([], root, seam.port, undefined, seam.scope, undefined, undefined, [], EMPTY_HOST_SHELL_COMPLETION)
  const result = await provider.getSuggestions(['@"my'], 0, 4, { signal: abort })
  assert.ok(result !== null, `@"my must suggest:\n${JSON.stringify(result)}`)
  assert.equal(result.prefix, '@"my')
  assert.ok(result.items.some(item => item.value === '@"my file.txt"'), `quoted value must stay quoted:\n${JSON.stringify(result.items)}`)
})

test('the provider completes a CJK-glued @ mention (the CJK-glued trigger grammar)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const seam = fallbackSeam(root)
  const provider = new MentionProvider([], root, seam.port, undefined, seam.scope, undefined, undefined, [], EMPTY_HOST_SHELL_COMPLETION)
  const result = await provider.getSuggestions(['看看@file'], 0, 7, { signal: abort })
  assert.ok(result !== null, `看看@file must suggest:\n${JSON.stringify(result)}`)
  assert.equal(result.prefix, '@file')
  assert.ok(result.items.some(item => item.value === '@file-one.txt'), `CJK-glued completion missing:\n${JSON.stringify(result.items)}`)
})

test('the fallback quotes mention values that contain spaces', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const seam = fallbackSeam(root)
  const provider = new MentionProvider([], root, seam.port, undefined, seam.scope, undefined, undefined, [], EMPTY_HOST_SHELL_COMPLETION)
  // A space-free query matching a file whose NAME has a space must produce a
  // quoted value (`@"my file.txt"`) so the submitted mention stays one token.
  const result = await provider.getSuggestions(['@my'], 0, 3, { signal: abort })
  assert.ok(result !== null, `@my must suggest:\n${JSON.stringify(result)}`)
  assert.ok(result.items.some(item => item.value === '@"my file.txt"'), `spaced value must be quoted:\n${JSON.stringify(result.items)}`)
})

test('the provider delegates indented slash-command completion without losing indentation', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const provider = new MentionProvider(
    [{ name: 'exit', description: 'Quit' }, { name: 'settings', description: 'Panel' }],
    root,
    fallbackSeam(root).port,
  )
  const result = await provider.getSuggestions(['  /ex'], 0, 5, { signal: abort })
  assert.ok(result !== null, `indented /ex must suggest:\n${JSON.stringify(result)}`)
  assert.ok(result.items.some(item => item.value === 'exit'), `the exit command missing:\n${JSON.stringify(result.items)}`)
  const applied = provider.applyCompletion(['  /ex'], 0, 5, result.items[0]!, result.prefix)
  assert.equal(applied.lines[0], '  /exit ', 'the command apply must preserve indentation')
})

test('slash command completion uses official name keys, never descriptions, and keeps bare skill names ahead', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const provider = new MentionProvider([
    { name: 'compact', description: 'Compress context', argumentHint: '<summary>' },
    { name: 'settings', description: 'Open context settings panel' },
    { name: 'skill:deploy', description: 'Deploy service' },
    { name: 'skills', description: 'List skills' },
  ], root, fallbackSeam(root).port)
  const cpt = await provider.getSuggestions(['/cpt'], 0, 4, { signal: abort })
  assert.ok(cpt !== null, `/cpt must suggest:\n${JSON.stringify(cpt)}`)
  assert.deepEqual(cpt.items.map(item => item.value), ['compact'])
  assert.equal(cpt.items[0]?.description, '<summary> — Compress context',
    'the command hint keeps the pi-tui description format')
  assert.equal(cpt.prefix, '/cpt')
  assert.equal(await provider.getSuggestions(['/context'], 0, 8, { signal: abort }), null,
    'a word present only in command descriptions never returns a command')
  const skill = await provider.getSuggestions(['/skill'], 0, 6, { signal: abort })
  assert.ok(skill !== null)
  assert.deepEqual(skill.items.map(item => item.value), ['skills', 'skill:deploy'],
    'bare-name matches come before full-only skill matches')
  const deploy = await provider.getSuggestions(['/deploy'], 0, 7, { signal: abort })
  assert.ok(deploy !== null)
  assert.deepEqual(deploy.items.map(item => item.value), ['skill:deploy'],
    'a bare skill name is matched once and not duplicated by the full-name supplement')
})

test('inline skill completion uses official name keys and does not match descriptions', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const provider = new MentionProvider([], root, fallbackSeam(root).port, undefined, undefined, undefined, undefined, SKILLS, EMPTY_HOST_SHELL_COMPLETION)
  const fuzzyLine = '看 /dsg'
  const fuzzy = await provider.getSuggestions([fuzzyLine], 0, fuzzyLine.length, { signal: abort })
  assert.ok(fuzzy !== null, `/dsg must suggest:\n${JSON.stringify(fuzzy)}`)
  assert.deepEqual(fuzzy.items.map(item => item.value), ['diagnosing-skills'],
    'the skill name supports a word-start fuzzy subsequence')
  const descriptionLine = '看 /five'
  assert.equal(await provider.getSuggestions([descriptionLine], 0, descriptionLine.length, { signal: abort }), null,
    'a skill description word never returns the skill')
})

// ── slash-command path-argument completion (`/image <path>`) ──────────────

test('a late port result is dropped when the request was aborted; a port rejection degrades to null', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const controller = new AbortController()
  let calls = 0
  const seam: import('../../src/runtime/host-file-port.ts').HostFilePort = {
    listReferences: async () => {
      calls += 1
      await gate
      return { kind: 'ok', items: [{ path: 'file-one.txt', kind: 'file' }] }
    },
    resolveReference: async () => ({ kind: 'missing' }),
    canonicalizeMentions: async (_scope, text) => text,
  }
  const provider = new MentionProvider([], root, seam, undefined, undefined, undefined, undefined, [], EMPTY_HOST_SHELL_COMPLETION)
  const pending = provider.getSuggestions(['@file'], 0, 5, { signal: controller.signal })
  assert.equal(calls, 1, 'the actual Host request entered')
  controller.abort() // the port deliberately ignores the abort
  release!()
  assert.equal(await pending, null, 'an aborted request must never commit a late result')
  const fresh = await provider.getSuggestions(['@file'], 0, 5, { signal: abort })
  assert.deepEqual(fresh?.items.map(item => item.value), ['@file-one.txt'])
  const throwing: import('../../src/runtime/host-file-port.ts').HostFilePort = {
    listReferences: async () => { throw new Error('discovery exploded') },
    resolveReference: async () => ({ kind: 'missing' }),
    canonicalizeMentions: async (_scope, text) => text,
  }
  const resilient = new MentionProvider([], root, throwing, undefined, undefined, undefined, undefined, [], EMPTY_HOST_SHELL_COMPLETION)
  assert.equal(
    await resilient.getSuggestions(['@file'], 0, 5, { signal: abort }),
    null,
    'a discovery rejection degrades to no suggestions, never a crash',
  )
})

test('suggestPathArgument completes a bare prefix in the cwd', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const items = await suggestPathArgument('fi', root)
  assert.ok(items !== null, `'fi' must suggest:\n${JSON.stringify(items)}`)
  assert.ok(items.some(item => item.value === 'file-one.txt'), `file-one missing:\n${JSON.stringify(items)}`)
  assert.ok(items.some(item => item.value === 'file-two.ts'), `file-two missing:\n${JSON.stringify(items)}`)
  // Directories sort FIRST and keep the trailing slash so Tab continues.
  const dirs = await suggestPathArgument('s', root)
  assert.ok(dirs !== null, `'s' must suggest:\n${JSON.stringify(dirs)}`)
  assert.equal(dirs[0]!.value, 'src/', 'directories lead the list')
  assert.equal(dirs[0]!.label, 'src/')
})

test('suggestPathArgument completes directory continuations', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const contents = await suggestPathArgument('src/', root)
  assert.ok(contents !== null, `'src/' must suggest:\n${JSON.stringify(contents)}`)
  assert.ok(contents.some(item => item.value === 'src/deep-nested.ts'), `nested file missing:\n${JSON.stringify(contents)}`)
  // A partial basename inside a directory keeps the directory prefix.
  const partial = await suggestPathArgument('src/deep', root)
  assert.ok(partial !== null, `'src/deep' must suggest:\n${JSON.stringify(partial)}`)
  assert.ok(partial.some(item => item.value === 'src/deep-nested.ts'), `prefixed value missing:\n${JSON.stringify(partial)}`)
})

test('suggestPathArgument handles absolute and ~ forms', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const absolute = await suggestPathArgument(`${root}/file`, root)
  assert.ok(absolute !== null, `absolute must suggest:\n${JSON.stringify(absolute)}`)
  assert.ok(absolute.some(item => item.value === `${root}/file-one.txt`), `absolute value missing:\n${JSON.stringify(absolute)}`)
  const home = life.tempDir('dsh-mentions-home-')
  const savedHome = process.env.HOME
  try {
    process.env.HOME = home
    mkdirSync(join(home, 'pics'))
    writeFileSync(join(home, 'pics', 'a.png'), 'x')
    const tilde = await suggestPathArgument('~/p', root)
    assert.ok(tilde !== null, `'~/p' must suggest:\n${JSON.stringify(tilde)}`)
    assert.ok(tilde.some(item => item.value === '~/pics/'), `tilde value missing:\n${JSON.stringify(tilde)}`)
  } finally {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
  }
})

test('suggestPathArgument tolerates leading separator whitespace (multi-space / tab-expanded)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  // The fork's argument branch passes everything after the FIRST space, so
  // a multi-space separator yields leading whitespace in the argument; the
  // completed VALUE keeps it so the fork's apply never glues the path to
  // the command.
  const multi = await suggestPathArgument('  fi', root)
  assert.ok(multi !== null, `'  fi' must suggest:\n${JSON.stringify(multi)}`)
  assert.ok(multi.some(item => item.value === '  file-one.txt'), `leading whitespace must survive in the value:\n${JSON.stringify(multi)}`)
  // A tab-expanded directory continuation (tabs normalize to four spaces).
  const dir = await suggestPathArgument('    src/', root)
  assert.ok(dir !== null, `'    src/' must suggest:\n${JSON.stringify(dir)}`)
  assert.ok(dir.some(item => item.value === '    src/deep-nested.ts'), `padded continuation missing:\n${JSON.stringify(dir)}`)
  // Pure separator (no token) stays quiet.
  assert.equal(await suggestPathArgument('   ', root), null, 'separator-only arguments complete nothing')
})

test('a POSIX root partial completes from `/` (fs level, when /tmp exists)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  if (!existsSync('/tmp')) return // the machine has no /tmp to complete
  const root = fixtureWorkspace(life)
  const items = await suggestPathArgument('/tm', root)
  assert.ok(items !== null && items.length > 0, `'/tm' must list root entries:\n${JSON.stringify(items)}`)
  assert.ok(items.some(item => item.value.startsWith('/tmp')), `the root completion stays absolute:\n${JSON.stringify(items)}`)
})

test('suggestPathArgument quotes values with spaces and stays quiet otherwise', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const spaced = await suggestPathArgument('my', root)
  assert.ok(spaced !== null, `'my' must suggest:\n${JSON.stringify(spaced)}`)
  assert.ok(spaced.some(item => item.value === '"my file.txt"'), `spaced value must be quoted:\n${JSON.stringify(spaced)}`)
  assert.equal(await suggestPathArgument('', root), null, 'an empty argument completes nothing')
  assert.equal(await suggestPathArgument('a b', root), null, 'embedded spaces cannot complete (single-token only)')
  assert.equal(await suggestPathArgument('no/such/dir', root), null, 'an unreadable directory stays quiet')
})

test('Tab admits command arguments and ordinary positions to the extension chain, not bare command names', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const provider = new MentionProvider(
    [
      { name: 'image', description: 'Attach', getArgumentCompletions: () => null },
      { name: 'help', description: 'Help' },
    ],
    root,
    fallbackSeam(root).port,
  )
  assert.equal(provider.shouldTriggerFileCompletion(['/image'], 0, 6), false, 'a bare command name stays command completion')
  assert.equal(provider.shouldTriggerFileCompletion(['/image '], 0, 7), true, 'a trailing-space PATH argument is a file-completion site')
  assert.equal(provider.shouldTriggerFileCompletion(['/image\t'], 0, 7), true, 'a trailing-TAB PATH argument is a file-completion site too')
  assert.equal(provider.shouldTriggerFileCompletion(['/image\tfo'], 0, 9), true, 'a TAB-separated PATH argument completes files')
  assert.equal(provider.shouldTriggerFileCompletion(['/help '], 0, 6), true, 'a non-file command still runs the request (the extension chain is consulted — only the HOST file branch is closed)')
  assert.equal(provider.shouldTriggerFileCompletion(['/help\t'], 0, 6), true, 'a NON-file command keeps the request for a trailing TAB too')
  assert.equal(provider.shouldTriggerFileCompletion(['/help foo'], 0, 9), true, 'a NON-file command argument still runs the request')
  assert.equal(provider.shouldTriggerFileCompletion(['see /tmp/'], 0, 9), true, 'a plain path line still runs the request')
  assert.equal(provider.shouldTriggerFileCompletion(['foo'], 0, 3), true, 'an ordinary word still runs the request')
  assert.equal(provider.shouldTriggerFileCompletion(['./foo'], 0, 5), true, 'a `./` path still runs the request')

})

test('the completion scope is resolved at SUGGESTION time, so a session switch needs no reinstall', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  // The reviewer repro (rebase review round 1): the provider is installed
  // while session A is live, then the runner switches to session B. A
  // scope captured at INSTALL time would keep resolving A (stale session,
  // fail-closed empty discovery after the switch); a LIVE scope source
  // resolves the CURRENT session on the very next suggestion.
  const root = fixtureWorkspace(life)
  const scopes: import('../../src/runtime/host-file-port.ts').HostFileScope[] = []
  const seam: import('../../src/runtime/host-file-port.ts').HostFilePort = {
    listReferences: async (scope) => {
      scopes.push(scope)
      return { kind: 'ok', items: [{ path: 'file-one.txt', kind: 'file' }] }
    },
    resolveReference: async () => ({ kind: 'missing' }),
    canonicalizeMentions: async (_scope, text) => text,
  }
  // The runner's live agent — the scope source reads it at suggestion time.
  let liveAgent: { session: { id: string } } | undefined = { session: { id: 'session-a' } }
  const provider = new MentionProvider([], root, seam, undefined, () =>
    liveAgent === undefined
      ? { kind: 'workspace', workspaceId: 'workspace-a', selectionRevision: 7 }
      : { kind: 'session', sessionId: liveAgent.session.id }, undefined, undefined, [], EMPTY_HOST_SHELL_COMPLETION)
  await provider.getSuggestions(['@file'], 0, 5, { signal: abort })
  assert.deepEqual(scopes[0], { kind: 'session', sessionId: 'session-a' }, 'the first suggestion resolves session A')
  // The session switch: the SAME provider instance is queried again (no
  // reinstall — the editor keeps the installed provider across the switch).
  liveAgent = { session: { id: 'session-b' } }
  await provider.getSuggestions(['@file'], 0, 5, { signal: abort })
  assert.deepEqual(scopes[1], { kind: 'session', sessionId: 'session-b' }, 'the switch is picked up without a reinstall')
  // And a sessionless install (deferred start) resolves the workspace.
  liveAgent = undefined
  await provider.getSuggestions(['@file'], 0, 5, { signal: abort })
  assert.deepEqual(scopes[2], { kind: 'workspace', workspaceId: 'workspace-a', selectionRevision: 7 },
    'the sessionless scope is the confirmed Workspace selection snapshot (id + revision), never a cwd')
})

test('a scope switch MID-FLIGHT drops the in-flight candidate list (no cross-session commit)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  // The reviewer repro (rebase review round 3): a discovery started under
  // session A settles AFTER the live agent moved to B. The request is NOT
  // aborted (a session switch does not cancel editor completion), so the
  // port's own abort check cannot help — the provider must re-verify the
  // scope identity after the await and drop A's candidates.
  const root = fixtureWorkspace(life)
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const seam: import('../../src/runtime/host-file-port.ts').HostFilePort = {
    listReferences: async () => {
      await gate
      return { kind: 'ok', items: [{ path: 'file-one.txt', kind: 'file' }] }
    },
    resolveReference: async () => ({ kind: 'missing' }),
    canonicalizeMentions: async (_scope, text) => text,
  }
  let liveAgent: { session: { id: string } } | undefined = { session: { id: 'session-a' } }
  const provider = new MentionProvider([], root, seam, undefined, () =>
    liveAgent === undefined
      ? { kind: 'workspace', workspaceId: 'workspace-a', selectionRevision: 1 }
      : { kind: 'session', sessionId: liveAgent.session.id }, undefined, undefined, [], EMPTY_HOST_SHELL_COMPLETION)
  const pending = provider.getSuggestions(['@file'], 0, 5, { signal: abort })
  // The switch lands while the discovery is in flight (no abort).
  liveAgent = { session: { id: 'session-b' } }
  release!()
  assert.equal(await pending, null, 'a result resolved for the OLD session must never commit')
})

// ── inline skill reference completion (the 2026-09-07 next plan) ──────────

/** The detached human skill catalog used by the inline tests. */
const SKILLS = [
  { name: 'eli5', description: 'Explain like I am five' },
  { name: 'html-maker', description: 'Make HTML' },
  { name: 'diagnosing-skills', description: 'Diagnose skills' },
]

test('inline skill completion returns ONLY skill candidates at ordinary positions', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const provider = new MentionProvider(
    [{ name: 'exit', description: 'Quit' }, { name: 'settings', description: 'Panel' }],
    root,
    fallbackSeam(root).port,
    undefined,
    undefined,
    undefined,
    undefined,
    SKILLS,
  )
  const result = await provider.getSuggestions(['请用 /el'], 0, 6, { signal: abort })
  assert.ok(result !== null, `请用 /el must suggest:\n${JSON.stringify(result)}`)
  assert.equal(result.prefix, 'el', 'the inline prefix is the QUERY part, never /-prefixed')
  assert.deepEqual(result.items.map(item => item.value), ['eli5'], 'only skill names, never commands')
  assert.equal(result.items[0]!.description, 'Explain like I am five', 'the skill description rides along')
  // A later line's leading `/` is an inline seat too.
  const second = await provider.getSuggestions(['foo', '/ht'], 1, 3, { signal: abort })
  assert.ok(second !== null, `line-2 /ht must suggest:\n${JSON.stringify(second)}`)
  assert.deepEqual(second.items.map(item => item.value), ['html-maker'])
  // An empty query lists the whole catalog (typing a bare `/`). Image UX PR5
  // adds the two FIXED Client-local attachment actions to this same inline
  // seat as their own rows; they are not skills and carry the structural
  // action marker instead of a catalog name.
  const all = await provider.getSuggestions(['请用 /'], 0, 4, { signal: abort })
  assert.ok(all !== null, `请用 / must suggest:\n${JSON.stringify(all)}`)
  assert.equal(all.prefix, '')
  assert.deepEqual(
    all.items.map(item => item.value),
    ['image', 'attach', 'eli5', 'html-maker', 'diagnosing-skills'],
    'the two attachment actions lead, then the skill catalog',
  )
  const actions = all.items.filter(item => (item as { inlineAttachment?: string }).inlineAttachment === 'action')
  assert.deepEqual(actions.map(item => item.value), ['image', 'attach'],
    'the attachment actions are structural rows, not catalog entries')
  assert.deepEqual(actions.map(item => item.description), ['Insert local image', 'Attach local file or image'],
    'each action states what it does')
  const skills = all.items.filter(item => (item as { inlineAttachment?: string }).inlineAttachment === undefined)
  assert.deepEqual(skills.map(item => item.value), ['eli5', 'html-maker', 'diagnosing-skills'],
    'the skill rows keep their own shape (a same-name skill stays a DISTINCT row)')
})

test('inline skill completion never leaks commands and never claims the command seat', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const provider = new MentionProvider(
    [{ name: 'exit', description: 'Quit' }, { name: 'settings', description: 'Panel' }],
    root,
    fallbackSeam(root).port,
    undefined,
    undefined,
    undefined,
    undefined,
    SKILLS,
  )
  // The inline namespace is the skill catalog ONLY: `/set` in prose must
  // not surface the `/settings` command — with no matching skill the
  // dropdown stays closed (a command-leaking implementation would list
  // `settings` here).
  const inline = await provider.getSuggestions(['请执行 /set'], 0, 8, { signal: abort })
  assert.equal(inline, null, `请执行 /set must not leak commands:\n${JSON.stringify(inline)}`)
  // The FIRST logical line's leading command seat stays command completion.
  const leading = await provider.getSuggestions(['/se'], 0, 3, { signal: abort })
  assert.ok(leading !== null, `/se must suggest:\n${JSON.stringify(leading)}`)
  assert.ok(leading.items.some(item => item.value === 'settings'), `the command must answer the command seat:\n${JSON.stringify(leading.items)}`)
  assert.ok(leading.items.every(item => item.value !== 'eli5'), `skills must not claim the command seat:\n${JSON.stringify(leading.items)}`)
  // A path-like token is never a skill seat.
  assert.equal(await provider.getSuggestions(['foo /usr/lo'], 0, 10, { signal: abort }), null)
  assert.equal(await provider.getSuggestions(['foo 5/8'], 0, 7, { signal: abort }), null)
})

test('inline skill completion stays closed in shell mode (shell/path logic unchanged)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const provider = new MentionProvider(
    [],
    root,
    fallbackSeam(root).port,
    () => 'shell-context',
    undefined,
    undefined,
    undefined,
    SKILLS,
  )
  const result = await provider.getSuggestions(['请用 /el'], 0, 6, { signal: abort })
  assert.ok(result === null || result.items.every(item => item.value !== 'eli5'),
    `shell mode must never answer inline skills:\n${JSON.stringify(result)}`)
})

test('inline skill accept applies the reference and never submits', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const provider = new MentionProvider([], root, fallbackSeam(root).port, undefined, undefined, undefined, undefined, SKILLS, EMPTY_HOST_SHELL_COMPLETION)
  const result = await provider.getSuggestions(['请用 /el'], 0, 6, { signal: abort })
  assert.ok(result !== null)
  const applied = provider.applyCompletion(['请用 /el'], 0, 6, result.items[0]!, result.prefix)
  assert.deepEqual(applied, { lines: ['请用 /eli5 '], cursorLine: 0, cursorCol: 9 },
    'the accept must insert the reference with a separator and keep the draft')
  // A non-skill item value is never applied as an inline reference: the
  // inline branch requires catalog membership, so a foreign value falls
  // through to the fork's argument-apply (the pre-existing fallback).
  const foreign = provider.applyCompletion(['请用 /el'], 0, 6, { value: 'not-a-skill', label: 'not-a-skill' }, 'el')
  assert.deepEqual(foreign, { lines: ['请用 /not-a-skill'], cursorLine: 0, cursorCol: 15 },
    'a value outside the skill catalog must not take the inline path')
  // A suffix already separated by whitespace keeps exactly one space.
  const spaced = await provider.getSuggestions(['请用 /el 看看'], 0, 6, { signal: abort })
  assert.ok(spaced !== null)
  const appliedSpaced = provider.applyCompletion(['请用 /el 看看'], 0, 6, spaced.items[0]!, spaced.prefix)
  assert.deepEqual(appliedSpaced, { lines: ['请用 /eli5 看看'], cursorLine: 0, cursorCol: 9 })
})

test('a CLIENT-local inline dropdown survives a Host workspace selection change (the Client cwd is its authority)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  let scope: import('../../src/runtime/host-file-port.ts').HostFileScope = { kind: 'workspace', selectionRevision: 0 }
  const provider = new MentionProvider([], root, fallbackSeam(root).port, undefined, () => scope, undefined, undefined, SKILLS, EMPTY_HOST_SHELL_COMPLETION)
  const result = await provider.getSuggestions(['请用 /el'], 0, 6, { signal: abort })
  assert.ok(result !== null)
  // The sessionless workspace preflight confirms the launch directory while
  // the dropdown is open: the Host scope gains its identity and a new
  // revision. The inline lexicon (and the fixed attachment actions beside it)
  // never read the Host filesystem, so its rows are still the exact ones THIS
  // Client wrote and the accept must land — the seat keeps them PAINTED (it
  // holds no Host scope of its own), so refusing here is an Enter that
  // silently completes nothing.
  scope = { kind: 'workspace', workspaceId: 'workspace-a', selectionRevision: 1 }
  const applied = provider.applyCompletion(['请用 /el'], 0, 6, result.items[0]!, result.prefix)
  assert.deepEqual(applied, { lines: ['请用 /eli5 '], cursorLine: 0, cursorCol: 9 },
    'a Host scope change must not fence a Client-local inline dropdown')
  // The Client cwd IS that answer's scope: a change there still fences it.
  const cwd = { value: root }
  const localCwdScoped = new MentionProvider(
    [], root, fallbackSeam(root).port, undefined, () => scope, undefined, () => cwd.value, SKILLS, EMPTY_HOST_SHELL_COMPLETION,
  )
  const painted = await localCwdScoped.getSuggestions(['请用 /el'], 0, 6, { signal: abort })
  assert.ok(painted !== null)
  cwd.value = '/somewhere-else'
  assert.deepEqual(
    localCwdScoped.applyCompletion(['请用 /el'], 0, 6, painted.items[0]!, painted.prefix),
    { lines: ['请用 /el'], cursorLine: 0, cursorCol: 6 },
    'the Client-local cwd is the answer authority and still fences the dropdown',
  )
})

test('a changed draft fences the open inline dropdown (no stale accept)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const provider = new MentionProvider([], root, fallbackSeam(root).port, undefined, undefined, undefined, undefined, SKILLS, EMPTY_HOST_SHELL_COMPLETION)
  const result = await provider.getSuggestions(['请用 /el'], 0, 6, { signal: abort })
  assert.ok(result !== null)
  // The user typed more after the dropdown opened: the strict snapshot
  // fence must reject the accept.
  const applied = provider.applyCompletion(['请用 /eli'], 0, 7, result.items[0]!, result.prefix)
  assert.deepEqual(applied, { lines: ['请用 /eli'], cursorLine: 0, cursorCol: 7 },
    'a changed draft must fence the old dropdown')
})

test('an inline no-match clears the previous snapshot (no stale accept after null)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  const provider = new MentionProvider([], root, fallbackSeam(root).port, undefined, undefined, undefined, undefined, SKILLS, EMPTY_HOST_SHELL_COMPLETION)
  const result = await provider.getSuggestions(['请用 /el'], 0, 6, { signal: abort })
  assert.ok(result !== null, `请用 /el must suggest:\n${JSON.stringify(result)}`)
  // A later request at an inline seat with NO matching candidates returns
  // null and must clear the snapshot (the null-clears contract).
  assert.equal(await provider.getSuggestions(['请用 /zz'], 0, 6, { signal: abort }), null)
  // The old dropdown must no longer apply — even to the exact document
  // state that produced it.
  const applied = provider.applyCompletion(['请用 /el'], 0, 6, result.items[0]!, result.prefix)
  assert.deepEqual(applied, { lines: ['请用 /el'], cursorLine: 0, cursorCol: 6 },
    'a null result must clear the previous inline snapshot')
})

test('a NON-STRICT legacy snapshot never feeds the inline apply (shell/command leak)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  // The command `git` and the skill `git` share a name: a stale non-strict
  // command snapshot must not be consumable at an inline seat.
  const provider = new MentionProvider(
    [{ name: 'git', description: 'VCS' }],
    root,
    fallbackSeam(root).port,
    undefined,
    undefined,
    undefined,
    undefined,
    [{ name: 'git', description: 'Git skill' }],
  )
  // The command seat produces a NON-STRICT snapshot (strict=false).
  const command = await provider.getSuggestions(['/gi'], 0, 3, { signal: abort })
  assert.ok(command !== null, `/gi must suggest:\n${JSON.stringify(command)}`)
  assert.ok(command.items.some(item => item.value === 'git'))
  // A later inline accept at a DIFFERENT document position must be
  // rejected: the snapshot is not the strict inline one.
  const applied = provider.applyCompletion(['foo /g'], 0, 6, { value: 'git', label: 'git' }, 'g')
  assert.deepEqual(applied, { lines: ['foo /g'], cursorLine: 0, cursorCol: 6 },
    'a non-strict legacy snapshot must never feed the inline apply')
})

test('an A→B→A Workspace selection drops the first A late answer (same id, newer revision)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureWorkspace(life)
  let releaseFirst: (() => void) | undefined
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
  let calls = 0
  const seam: import('../../src/runtime/host-file-port.ts').HostFilePort = {
    listReferences: async () => {
      calls += 1
      if (calls === 1) {
        // The FIRST A request is held until after the surface moved A→B→A.
        await firstGate
        return { kind: 'ok', items: [{ path: 'stale-a.txt', kind: 'file' }] }
      }
      return { kind: 'ok', items: [{ path: 'current-a.txt', kind: 'file' }] }
    },
    resolveReference: async () => ({ kind: 'missing' }),
    canonicalizeMentions: async (_scope, text) => text,
  }
  let scope: import('../../src/runtime/host-file-port.ts').HostFileScope = { kind: 'workspace', workspaceId: 'workspace-a', selectionRevision: 1 }
  const provider = new MentionProvider([], root, seam, undefined, () => scope, undefined, undefined, [], EMPTY_HOST_SHELL_COMPLETION)
  const stale = provider.getSuggestions(['@stale'], 0, 6, { signal: abort })
  // A→B→A: the SAME WorkspaceId returns under a newer selection revision.
  scope = { kind: 'workspace', workspaceId: 'workspace-b', selectionRevision: 2 }
  scope = { kind: 'workspace', workspaceId: 'workspace-a', selectionRevision: 3 }
  releaseFirst!()
  assert.equal(await stale, null, 'the first A answer is fenced by the newer revision')
  const fresh = await provider.getSuggestions(['@current'], 0, 8, { signal: abort })
  assert.ok(fresh !== null)
  assert.deepEqual(fresh.items.map(item => item.value), ['@current-a.txt'])
})
