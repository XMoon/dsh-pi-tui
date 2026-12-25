/**
 * Headless tests for the rc.1 authorization surface: the login-target merge
 * (reference vs authorization per route), the authorization interaction
 * bridge (notices, text/secret/select prompts, decline vs prompt-signal
 * withdrawal) —
 * including the no-accidental-auth-path-mismatch regression (an explicit
 * apiKeyEnv route must keep the reference path even with a flow present)
 * and record logout. The legacy reference behavior stays pinned in
 * test/app/login-credentials.vitest.ts.
 * @module @xmoon76/dsh-pi-tui/authorization-login.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import {
  authorizationFailureText,
  createAuthorizationFlow,
  flowForRoute,
  formatAuthorizationNotice,
  mergeLoginTargets,
  type AuthorizationSurface,
} from '../../src/app/command/authorization.ts'
import type { AuthorizationFlowTarget, CredentialProviderOption } from '../../src/runtime/config-port.ts'
import { getPath, providerOptionsFor, providerProfileProjectionOf, type ProviderOption, type ProviderCatalogEntry } from '../../src/domain/catalog/provider.ts'
import { QuestionFlow, type QuestionFlowQuestion } from '../../src/tui/interaction/question.ts'
import { stripTerminalSequences } from '@xmoon76/pi-tui'

function credentialOptionOf(option: ProviderOption): CredentialProviderOption {
  return {
    route: option.route,
    label: option.label,
    ref: option.ref,
    configured: option.configured,
    declared: option.declared,
    namesCredential: option.namesCredential,
    group: option.group,
    canProvisionProfile: option.settingsNs === 'llm-pi-ai',
  }
}

function authorizationTargets(
  raw: readonly { readonly key: string; readonly label: string; readonly methods: readonly { id: string; label: string }[]; readonly inFlight: boolean }[],
): AuthorizationFlowTarget[] {
  return raw.map(entry => ({
    kind: 'authorization',
    ...(entry.key.startsWith('llm-pi-ai/') ? { route: entry.key.slice('llm-pi-ai/'.length) } : {}),
    key: entry.key,
    label: entry.label,
    methods: entry.methods,
    inFlight: entry.inFlight,
  }))
}

/** The flow's response chain is promise-based; a check-phase barrier observes all queued continuations. */
async function flushAuthEvents(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve))
}

const LLM_PI_AI_SECTION = {
  providers: {
    openai: { apiKeyEnv: 'CUSTOM_OPENAI_KEY' },
    anthropic: { apiKeyEnv: undefined },
  },
}

const DIRECTORY: ProviderCatalogEntry[] = [
  { provider: 'openai', displayName: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'] },
  { provider: 'anthropic', displayName: 'Anthropic', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'anthropic'] },
  { provider: 'openrouter', displayName: 'openrouter', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openrouter'] },
]

const readProfileOf = (section: unknown) => (entry: ProviderCatalogEntry) =>
  providerProfileProjectionOf(getPath(section, entry.settingsPath))

// ── §17.5 target resolution (pure) ─────────────────────────────────────────

test('mergeLoginTargets: configured apiKeyEnv route wins over its flow', () => {
  const section = { providers: { openai: { apiKeyEnv: 'OPENAI_API_KEY' } } }
  const options = providerOptionsFor(DIRECTORY, readProfileOf(section)).map(option => credentialOptionOf(option))
  const targets = authorizationTargets([{
    key: credentialKey('llm-pi-ai', 'openai'),
    label: 'openai',
    methods: [{ id: 'oauth', label: 'OAuth' }],
    inFlight: false,
  }])
  const merged = mergeLoginTargets(options, targets)
  assert.equal(
    merged.find(target => target.kind === 'authorization' && target.route === 'openai'),
    undefined,
    'a flow must not be offered as a second default entry for a route that names its key',
  )
  const reference = merged.find(target => target.kind === 'reference' && target.route === 'openai')
  assert.ok(reference !== undefined && reference.kind === 'reference')
  assert.equal(reference.ref, 'OPENAI_API_KEY')
})

test('mergeLoginTargets: keyless route with a flow wins the authorization target', () => {
  const section = { providers: { anthropic: {} } }
  const options = providerOptionsFor(DIRECTORY, readProfileOf(section)).map(option => credentialOptionOf(option))
  const targets = authorizationTargets([{
    key: credentialKey('llm-pi-ai', 'anthropic'),
    label: 'Anthropic',
    methods: [{ id: 'oauth', label: 'OAuth' }],
    inFlight: false,
  }])
  const merged = mergeLoginTargets(options, targets)
  const anthropic = merged.find(target => target.route === 'anthropic')
  assert.ok(anthropic !== undefined && anthropic.kind === 'authorization')
  assert.equal(merged.find(target => target.kind === 'reference' && target.route === 'anthropic'), undefined,
    'a keyless route with a flow must not offer the derived reference as a default')
})

test('mergeLoginTargets: a route without a flow keeps the derived reference fallback', () => {
  const options = providerOptionsFor(DIRECTORY, readProfileOf(LLM_PI_AI_SECTION)).map(option => credentialOptionOf(option))
  const merged = mergeLoginTargets(options, [])
  const openrouter = merged.find(target => target.route === 'openrouter')
  assert.ok(openrouter !== undefined && openrouter.kind === 'reference')
  assert.equal(openrouter.ref, 'OPENROUTER_API_KEY')
})

test('mergeLoginTargets: foreign-scope flows are standalone targets', () => {
  const options = providerOptionsFor(DIRECTORY, readProfileOf(LLM_PI_AI_SECTION)).map(option => credentialOptionOf(option))
  const targets = authorizationTargets([{
    key: credentialKey('acme-vendor', 'chatgpt'),
    label: 'ChatGPT (vendor)',
    methods: [{ id: 'oauth', label: 'Sign in with ChatGPT' }],
    inFlight: false,
  }])
  const merged = mergeLoginTargets(options, targets)
  const standalone = merged.find(target => target.kind === 'authorization' && target.route === undefined)
  assert.ok(standalone !== undefined, 'a foreign-scope flow must still be offered')
  assert.equal(standalone.label, 'ChatGPT (vendor)')
})

test('flowForRoute maps llm-pi-ai flow keys to routes', () => {
  const targets = authorizationTargets([{
    key: credentialKey('llm-pi-ai', 'openai'),
    label: 'openai',
    methods: [{ id: 'oauth', label: 'OAuth' }],
    inFlight: false,
  }])
  assert.equal(flowForRoute(targets, 'openai')?.key, 'llm-pi-ai/openai')
  assert.equal(flowForRoute(targets, 'acme'), undefined)
})

// ── §17.7 notice rendering ─────────────────────────────────────────────────

test('formatAuthorizationNotice covers message-only, url and device code', () => {
  assert.equal(formatAuthorizationNotice({ message: 'Signing in…' }), 'Signing in…')
  const withUrl = formatAuthorizationNotice({ message: 'Continue in your browser', url: 'https://example.com/auth' })
  assert.ok(withUrl.includes('Open this page to continue:'))
  assert.ok(withUrl.includes('https://example.com/auth'))
  const withCode = formatAuthorizationNotice({ message: 'Enter this code', url: 'https://example.com/verify', code: 'ABCD-EFGH' })
  assert.ok(withCode.includes('Code: ABCD-EFGH'))
  assert.ok(withCode.indexOf('https://example.com/verify') < withCode.indexOf('ABCD-EFGH'))
})

test('notices reuse one durable panel and refresh its body; close hides it', () => {
  const opened: string[] = []
  let closed = 0
  const surface: AuthorizationSurface = {
    openOutputViewer: (options) => {
      opened.push(options.initial)
      return () => { closed += 1 }
    },
    askQuestions: async () => [{ id: 'answer', selected: [], custom: 'x' }],
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, { respond: async () => {}, cancel: async () => {} })
  flow.bind('a')
  flow.onEvent({ kind: 'notice', attemptId: 'a', notice: { message: 'first progress' } })
  flow.bind('a')
  flow.onEvent({ kind: 'notice', attemptId: 'a', notice: { message: 'Open this page', url: 'https://example.com' } })
  flow.bind('a')
  flow.onEvent({ kind: 'notice', attemptId: 'a', notice: { message: 'Code time', code: '12-34' } })
  assert.equal(opened.length, 1, 'one durable panel per attempt')
  assert.ok(opened[0]!.includes('first progress'))
  flow.close()
  assert.equal(closed, 1)
})

// ── §17.8 prompt interaction ───────────────────────────────────────────────

test('a text prompt answers the typed text through the port', async () => {
  const asked: unknown[] = []
  const answered: Array<{ promptId: string; answer: string | null }> = []
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async (questions) => {
      asked.push(questions)
      return [{ id: 'answer', selected: [], custom: 'the-code' }]
    },
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, promptId, answer) => { answered.push({ promptId, answer }) },
    cancel: async () => {},
  })
  flow.bind('a')
  flow.onEvent({ kind: 'prompt', attemptId: 'a', promptId: 'p1', prompt: { kind: 'text', message: 'Enter the code', placeholder: 'ABCD' } })
  await flushAuthEvents()
  assert.deepEqual(answered, [{ promptId: 'p1', answer: 'the-code' }])
  const question = (asked[0] as { masked?: boolean }[])[0]
  assert.equal(question?.masked, undefined, 'a text prompt is not masked')
})

test('a secret prompt is masked and answers the value', async () => {
  const asked: unknown[] = []
  const answered: Array<string | null> = []
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async (questions) => {
      asked.push(questions)
      return [{ id: 'answer', selected: [], custom: 'sk-test-secret' }]
    },
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  flow.bind('a')
  flow.onEvent({ kind: 'prompt', attemptId: 'a', promptId: 'p1', prompt: { kind: 'secret', message: 'Paste the API key' } })
  await flushAuthEvents()
  assert.deepEqual(answered, ['sk-test-secret'])
  const question = (asked[0] as { masked?: boolean }[])[0]
  assert.equal(question?.masked, true, 'the secret prompt must ask masked')
})

test('a select prompt answers the option id, not its label', async () => {
  const answered: Array<string | null> = []
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [],
    openPicker: (items, onSelect) => {
      onSelect('oauth')
      return { close: () => {} }
    },
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  flow.bind('a')
  flow.onEvent({
    kind: 'prompt',
    attemptId: 'a',
    promptId: 'p1',
    prompt: {
      kind: 'select',
      message: 'How do you want to sign in?',
      options: [
        { id: 'oauth', label: 'OAuth' },
        { id: 'api-key', label: 'API key' },
      ],
    },
  })
  await flushAuthEvents()
  assert.deepEqual(answered, ['oauth'])
})

test('the user cancelling a prompt is a decline (answered null)', async () => {
  const answered: Array<string | null> = []
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => { throw new Error('question flow cancelled') },
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  flow.bind('a')
  flow.onEvent({ kind: 'prompt', attemptId: 'a', promptId: 'p1', prompt: { kind: 'text', message: 'enter' } })
  await flushAuthEvents()
  assert.deepEqual(answered, [null], 'a user cancel must answer null (a decline)')
})

test('an empty typed answer is a decline, not an empty string', async () => {
  const answered: Array<string | null> = []
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [{ id: 'answer', selected: [], custom: '' }],
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  flow.bind('a')
  flow.onEvent({ kind: 'prompt', attemptId: 'a', promptId: 'p1', prompt: { kind: 'text', message: 'enter' } })
  await flushAuthEvents()
  assert.deepEqual(answered, [null], 'an empty typed answer is a decline')
})

// ── §17.9 prompt-level withdrawal ──────────────────────────────────────────

test('a prompt withdrawn by the flow is NOT answered (not a decline)', async () => {
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => {
      throw new Error('question flow cancelled')
    },
    openPicker: () => ({ close: () => {} }),
  }
  const answered: Array<string | null> = []
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  flow.bind('a')
  flow.onEvent({ kind: 'prompt', attemptId: 'a', promptId: 'p1', prompt: { kind: 'text', message: 'enter' } })
  // The flow withdraws the losing prompt BEFORE the question settles: the
  // open UI closes and the prompt is never answered (a refusal, not a
  // decline — the adapter already rejected its pending bridge).
  flow.bind('a')
  flow.onEvent({ kind: 'prompt-withdrawn', attemptId: 'a', promptId: 'p1' })
  await flushAuthEvents()
  assert.deepEqual(answered, [], 'a withdrawn prompt must not be answered')
})

test('a select prompt withdrawn by the flow closes the picker, non-decline', async () => {
  let closed = 0
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [],
    openPicker: () => {
      // The flow withdraws the losing prompt while the picker is open.
      return { close: () => { closed += 1 } }
    },
  }
  const answered: Array<string | null> = []
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  flow.bind('a')
  flow.onEvent({
    kind: 'prompt',
    attemptId: 'a',
    promptId: 'p1',
    prompt: { kind: 'select', message: 'How?', options: [{ id: 'oauth', label: 'OAuth' }] },
  })
  flow.bind('a')
  flow.onEvent({ kind: 'prompt-withdrawn', attemptId: 'a', promptId: 'p1' })
  await flushAuthEvents()
  assert.equal(closed, 1, 'the open picker must be closed on withdrawal')
  assert.deepEqual(answered, [], 'a withdrawn select prompt must not be answered')
})

test('the user cancelling a select prompt is a decline', async () => {
  const answered: Array<string | null> = []
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [],
    openPicker: (items, onSelect, onCancel) => {
      onCancel()
      return { close: () => {} }
    },
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  flow.bind('a')
  flow.onEvent({
    kind: 'prompt',
    attemptId: 'a',
    promptId: 'p1',
    prompt: { kind: 'select', message: 'How?', options: [{ id: 'oauth', label: 'OAuth' }] },
  })
  await flushAuthEvents()
  assert.deepEqual(answered, [null], 'a user closing the picker is a decline')
})

test('a DUPLICATE prompt event (same attempt + prompt id) is ignored — it can never overwrite the open UI', async () => {
  const answered: Array<string | null> = []
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [{ id: 'answer', selected: [], custom: 'first' }],
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  flow.bind('a')
  flow.onEvent({ kind: 'prompt', attemptId: 'a', promptId: 'p1', prompt: { kind: 'text', message: 'first' } })
  // A hostile/duplicate wire event for the SAME prompt while its UI is
  // open: presenting it again would overwrite the open handle, and a late
  // callback of the old UI could answer or withdraw the NEW prompt. It
  // must be ignored — the FIRST prompt's UI stays authoritative.
  flow.onEvent({ kind: 'prompt', attemptId: 'a', promptId: 'p1', prompt: { kind: 'select', message: 'duplicate', options: [{ id: 'x', label: 'X' }] } })
  flow.onEvent({ kind: 'prompt-withdrawn', attemptId: 'a', promptId: 'p1' })
  await flushAuthEvents()
  assert.deepEqual(answered, [], 'the duplicate never becomes answerable; the withdrawn original is never answered')
})

// ── §17.10 flow scoping (attempt + prompt identity) ────────────────────────

test('a bound flow IGNORES another attempt\'s events (concurrent logins cannot cross)', async () => {
  const answered: Array<string | null> = []
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [{ id: 'answer', selected: [], custom: 'mine' }],
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  flow.bind('attempt-a')
  // Another login's prompt and settlement must never reach this flow.
  flow.onEvent({ kind: 'prompt', attemptId: 'attempt-b', promptId: 'pb', prompt: { kind: 'text', message: 'other' } })
  flow.onEvent({ kind: 'settled', attemptId: 'attempt-b', status: 'authorized' })
  await flushAuthEvents()
  assert.deepEqual(answered, [], 'another attempt\'s prompt is never answered')
  // This attempt's own events still flow.
  flow.onEvent({ kind: 'prompt', attemptId: 'attempt-a', promptId: 'pa', prompt: { kind: 'text', message: 'mine' } })
  await flushAuthEvents()
  assert.deepEqual(answered, ['mine'], 'the bound attempt\'s prompt is answered')
})

test('events buffered BEFORE the bind replay only for the bound attempt', async () => {
  const answered: Array<string | null> = []
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [{ id: 'answer', selected: [], custom: 'early' }],
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  // The runner subscribes BEFORE begin: events can arrive before the
  // attempt id is known. They must be buffered and replayed for the
  // matching attempt only.
  flow.onEvent({ kind: 'prompt', attemptId: 'other-attempt', promptId: 'po', prompt: { kind: 'text', message: 'other' } })
  flow.onEvent({ kind: 'prompt', attemptId: 'attempt-x', promptId: 'px', prompt: { kind: 'text', message: 'early' } })
  flow.bind('attempt-x')
  await flushAuthEvents()
  assert.deepEqual(answered, ['early'], 'the pre-bind event of the bound attempt replays; the other attempt is dropped')
})

test('withdrawing ONE prompt closes only ITS UI (prompt-scoped handles)', async () => {
  let closedP1 = 0
  let closedP2 = 0
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [],
    openPicker: (items, onSelect, onCancel, options) => {
      // The picker records WHICH prompt it is by its header.
      const header = options?.header ?? ''
      return { close: () => { if (header === 'p1-header') closedP1 += 1; else closedP2 += 1 } }
    },
  }
  const flow = createAuthorizationFlow(surface, { respond: async () => {}, cancel: async () => {} })
  flow.bind('a')
  flow.onEvent({
    kind: 'prompt',
    attemptId: 'a',
    promptId: 'p1',
    prompt: { kind: 'select', message: 'p1-header', options: [{ id: 'x', label: 'X' }] },
  })
  flow.onEvent({
    kind: 'prompt',
    attemptId: 'a',
    promptId: 'p2',
    prompt: { kind: 'select', message: 'p2-header', options: [{ id: 'y', label: 'Y' }] },
  })
  // Withdraw p1: p2's UI must stay open.
  flow.onEvent({ kind: 'prompt-withdrawn', attemptId: 'a', promptId: 'p1' })
  await flushAuthEvents()
  assert.equal(closedP1, 1, 'the withdrawn prompt\'s UI closes')
  assert.equal(closedP2, 0, 'the other prompt\'s UI stays open')
})

test('the pre-bind buffer is BOUNDED and dropped on close (a wedged begin cannot grow it)', async () => {
  const answered: Array<string | null> = []
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [{ id: 'answer', selected: [], custom: 'x' }],
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  // A wedged begin: flood events before any bind. The buffer must cap
  // (fail-closed), and close() must clear it.
  for (let i = 0; i < 200; i += 1) {
    flow.onEvent({ kind: 'notice', attemptId: 'wedged', notice: { message: `n${i}` } })
  }
  flow.close()
  // After close, no event is accepted at all.
  flow.onEvent({ kind: 'prompt', attemptId: 'wedged', promptId: 'p', prompt: { kind: 'text', message: 'x' } })
  await flushAuthEvents()
  assert.deepEqual(answered, [], 'no event after close is ever presented or answered')
})

test('pre-bind OVERFLOW drops non-terminal events but NEVER drops the terminal settle (bounded + no hang)', async () => {
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [{ id: 'answer', selected: [], custom: 'x' }],
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, { respond: async () => {}, cancel: async () => {} })
  // Flood beyond the buffer limit with non-terminal events: the buffer
  // stays bounded (non-terminal overflow is dropped), and the attempt's
  // SETTLED event — landing after the limit — is preserved and applied
  // at bind (the outcome resolves, never hangs).
  for (let i = 0; i < 200; i += 1) {
    flow.onEvent({ kind: 'notice', attemptId: 'flooded', notice: { message: `n${i}` } })
  }
  flow.onEvent({ kind: 'settled', attemptId: 'flooded', status: 'authorized' })
  flow.bind('flooded')
  await flushAuthEvents()
  assert.equal((await flow.outcome).status, 'authorized', 'the terminal settled event is preserved past the buffer limit')
})

test('ANOTHER attempt\'s pre-bind SETTLED event never settles this flow (attempt isolation)', async () => {
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [{ id: 'answer', selected: [], custom: 'mine' }],
    openPicker: () => ({ close: () => {} }),
  }
  const answered: Array<string | null> = []
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  // A concurrent login's prompt AND terminal settle arrive BEFORE this
  // flow is bound: neither may settle this flow or answer its prompt.
  flow.onEvent({ kind: 'prompt', attemptId: 'other-attempt', promptId: 'po', prompt: { kind: 'text', message: 'other' } })
  flow.onEvent({ kind: 'settled', attemptId: 'other-attempt', status: 'authorized' })
  flow.bind('attempt-a')
  await flushAuthEvents()
  assert.deepEqual(answered, [], 'another attempt\'s pre-bind prompt is never answered')
  // This flow's own attempt still works after the bind.
  flow.onEvent({ kind: 'prompt', attemptId: 'attempt-a', promptId: 'pa', prompt: { kind: 'text', message: 'mine' } })
  await flushAuthEvents()
  assert.deepEqual(answered, ['mine'], 'the bound attempt\'s prompt is answered after the foreign settle')
})

test('repeated pre-bind SETTLED events keep at most one terminal event; replay stops at settlement', async () => {
  let opened = 0
  const surface: AuthorizationSurface = {
    openOutputViewer: () => { opened += 1; return () => {} },
    askQuestions: async () => [{ id: 'answer', selected: [], custom: 'x' }],
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, { respond: async () => {}, cancel: async () => {} })
  // Multiple terminal events + notices in the pre-bind window: the buffer
  // must keep at most ONE settled (a later one replaces the earlier), and
  // replay must STOP at settlement — notices buffered after it must never
  // reopen UI after the flow closed.
  flow.onEvent({ kind: 'notice', attemptId: 'a', notice: { message: 'n1' } })
  flow.onEvent({ kind: 'settled', attemptId: 'a', status: 'cancelled' })
  flow.onEvent({ kind: 'notice', attemptId: 'a', notice: { message: 'n2' } })
  flow.onEvent({ kind: 'settled', attemptId: 'a', status: 'authorized' })
  flow.bind('a')
  await flushAuthEvents()
  assert.equal((await flow.outcome).status, 'authorized', 'the LAST terminal event wins')
  assert.equal(opened, 1, 'the notice before the terminal event opened the panel once; post-settle notices never reopen it')
})

test('replay stops at an unconfirmed terminal event: buffered prompts and notices never reopen UI', async () => {
  let opened = 0
  let pickers = 0
  let closedPickers = 0
  const answered: Array<string | null> = []
  const surface: AuthorizationSurface = {
    openOutputViewer: () => { opened += 1; return () => {} },
    askQuestions: async () => [{ id: 'answer', selected: [], custom: 'late' }],
    openPicker: () => { pickers += 1; return { close: () => { closedPickers += 1 } } },
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async (_attemptId, _promptId, answer) => { answered.push(answer) },
    cancel: async () => {},
  })
  flow.onEvent({
    kind: 'prompt',
    attemptId: 'a',
    promptId: 'p1',
    prompt: { kind: 'select', message: 'late prompt', options: [{ id: 'x', label: 'X' }] },
  })
  flow.onEvent({ kind: 'unconfirmed', attemptId: 'a', reason: 'transport lost' })
  flow.onEvent({ kind: 'notice', attemptId: 'a', notice: { message: 'late notice' } })
  flow.onEvent({
    kind: 'prompt',
    attemptId: 'a',
    promptId: 'p2',
    prompt: { kind: 'select', message: 'after unconfirmed', options: [{ id: 'y', label: 'Y' }] },
  })
  flow.bind('a')
  await flushAuthEvents()
  assert.equal((await flow.outcome).status, 'unconfirmed')
  assert.equal(pickers, 1, 'the prompt buffered before the terminal event is replayed once; the later prompt never opens')
  assert.equal(closedPickers, 1, 'the terminal close withdraws that prompt')
  assert.equal(opened, 0, 'the notice buffered after unconfirmed never reopens the flow UI')
  assert.deepEqual(answered, [], 'the withdrawn prompt never reaches the dead attempt')
})

test('bind() is ONE-SHOT: rebinding to another attempt is refused', async () => {
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [{ id: 'answer', selected: [], custom: 'x' }],
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, { respond: async () => {}, cancel: async () => {} })
  flow.bind('attempt-a')
  flow.bind('attempt-a') // idempotent for the same id
  assert.throws(
    () => flow.bind('attempt-b'),
    /already bound/,
    'a second bind to a DIFFERENT attempt is a caller bug and must fail loudly',
  )
})

// ── §17.6 method selection ─────────────────────────────────────────────────

test('a masked question renders bullets, never the typed value', () => {
  const question: QuestionFlowQuestion = { id: 'secret', question: 'Paste the API key', masked: true }
  const flow = new QuestionFlow([question], () => {}, () => {})
  flow.setMaxRows(12)
  flow.focused = true
  // An optionless masked question starts in free-text mode (syncEditMode).
  for (const char of 'sk-test') flow.handleInput(char)
  const lines = flow.render(60).map(stripTerminalSequences)
  const joined = lines.join('\n')
  assert.ok(!joined.includes('sk-test'), 'the secret must never render in plaintext')
  assert.ok(joined.includes('•'), 'the masked row must render bullets')
  // The real value stays in the INPUT's memory (the answer returns it) —
  // only the display is masked.
  const input = (flow as unknown as { otherInput: { getValue(): string } }).otherInput
  assert.equal(input.getValue(), 'sk-test')
  // Commit → the review page must stay masked too (the answer is confirmed
  // as "typed", never re-shown in plaintext).
  flow.handleInput('\r')
  const review = flow.render(60).map(stripTerminalSequences).join('\n')
  assert.ok(!review.includes('sk-test'), 'the review page must not re-show the secret')
  assert.ok(review.includes('•'), 'the review page keeps the masked answer')
})

// ── §15 authorizationFailureText mapping ───────────────────────────────────

test('authorizationFailureText maps the stable taxonomy', () => {
  assert.equal(authorizationFailureText({ code: 'NO_FLOW' }, 'x'), 'login method is no longer available')
  assert.equal(authorizationFailureText({ code: 'UNKNOWN_METHOD' }, 'x'), 'selected login method is no longer available')
  assert.equal(authorizationFailureText({ code: 'ALREADY_IN_FLIGHT' }, 'x'), 'sign-in already in progress')
  assert.equal(authorizationFailureText({ code: 'NOT_COMMITTED' }, 'x'), 'sign-in finished without storing a credential')
  assert.equal(authorizationFailureText({ code: 'DECLINED' }, 'x'), 'login cancelled')
  assert.equal(authorizationFailureText(new Error('boom'), 'safe boom'), 'sign-in failed: safe boom')
})

// ── transport-lost outcome (unconfirmed) ──────────────────────────────────

test('a transport-lost attempt settles `unconfirmed`, never failed/cancelled/authorized', async () => {
  let opened = 0
  let closed = 0
  const surface: AuthorizationSurface = {
    openOutputViewer: () => {
      opened += 1
      return () => { closed += 1 }
    },
    askQuestions: async () => [],
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async () => {},
    cancel: async () => {},
  })
  flow.bind('attempt-lost')
  flow.onEvent({
    kind: 'notice',
    attemptId: 'attempt-lost',
    notice: { message: 'Open the page', url: 'https://example.test/device' },
  })
  assert.equal(opened, 1)
  flow.onEvent({ kind: 'unconfirmed', attemptId: 'attempt-lost', reason: 'the authorization stream was lost' })
  const outcome = await flow.outcome
  assert.deepEqual(outcome, { status: 'unconfirmed', message: 'the authorization stream was lost' })
  assert.equal(closed, 1, 'the notice panel is retired')
})

test('a pre-bind unconfirmed terminal is preserved and applied only to its own attempt', async () => {
  const surface: AuthorizationSurface = {
    openOutputViewer: () => () => {},
    askQuestions: async () => [],
    openPicker: () => ({ close: () => {} }),
  }
  const flow = createAuthorizationFlow(surface, {
    respond: async () => {},
    cancel: async () => {},
  })
  flow.onEvent({ kind: 'unconfirmed', attemptId: 'other', reason: 'other attempt lost' })
  flow.onEvent({ kind: 'unconfirmed', attemptId: 'mine', reason: 'my attempt lost' })
  flow.bind('mine')
  assert.deepEqual(await flow.outcome, { status: 'unconfirmed', message: 'my attempt lost' })
})

test('authorizationFailureText maps the dispatch-unknown taxonomy', () => {
  assert.equal(
    authorizationFailureText({ code: 'DISPATCH_UNKNOWN' }, 'x'),
    'sign-in outcome unknown — refresh credentials before retrying',
  )
})
