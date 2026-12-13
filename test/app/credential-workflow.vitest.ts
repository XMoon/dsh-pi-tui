import assert from 'node:assert/strict'
import { test } from 'vitest'
import { CredentialWorkflow, resolveLoginDestination, resolveLogoutDestination, genericAuthorizationTargets, ACCOUNT_AUTHORIZATION_KEY } from '../../src/app/command/credential-workflow.ts'
import type { CredentialProviderOption, AuthorizationFlowTarget } from '../../src/runtime/config-port.ts'

const PROVIDERS: readonly CredentialProviderOption[] = [
  { route: 'deepseek-official', label: 'deepseek official', ref: 'DEEPSEEK_API_KEY', configured: true, declared: false, namesCredential: true, group: 'configured', canProvisionProfile: false },
  { route: 'acme', label: 'Acme Gateway', ref: 'ACME_API_KEY', configured: true, declared: false, namesCredential: true, group: 'configured', canProvisionProfile: true },
  { route: 'anthropic', label: 'Anthropic', ref: 'ANTHROPIC_API_KEY', configured: true, declared: false, namesCredential: false, group: 'configured', canProvisionProfile: true },
]

const FLOWS: readonly AuthorizationFlowTarget[] = [
  { kind: 'authorization', key: ACCOUNT_AUTHORIZATION_KEY, label: 'DeepSeek', methods: [{ id: 'browser', label: 'DeepSeek' }], inFlight: false },
  { kind: 'authorization', route: 'anthropic', key: 'llm-pi-ai/anthropic', label: 'Anthropic', methods: [{ id: 'oauth', label: 'OAuth' }], inFlight: false },
]

test('login destination: bare, route, ref, novel ref, new route, account and invalid', () => {
  assert.deepEqual(resolveLoginDestination('', PROVIDERS, FLOWS), { kind: 'models', view: 'list' })
  assert.deepEqual(resolveLoginDestination('acme', PROVIDERS, FLOWS), { kind: 'models', view: 'provider', route: 'acme' })
  assert.deepEqual(resolveLoginDestination('ACME_API_KEY', PROVIDERS, FLOWS), { kind: 'models', view: 'reference', ref: 'ACME_API_KEY' })
  assert.deepEqual(resolveLoginDestination('novel_key', PROVIDERS, FLOWS), { kind: 'models', view: 'reference', ref: 'NOVEL_KEY' })
  assert.deepEqual(resolveLoginDestination('new-route', PROVIDERS, FLOWS), { kind: 'models', view: 'add-provider', route: 'new-route' })
  assert.deepEqual(resolveLoginDestination('newroute', PROVIDERS, FLOWS), { kind: 'models', view: 'add-provider', route: 'newroute' })
  assert.deepEqual(resolveLoginDestination('mykey', PROVIDERS, FLOWS), { kind: 'models', view: 'add-provider', route: 'mykey' })
  assert.deepEqual(resolveLoginDestination('my_key', PROVIDERS, FLOWS), { kind: 'models', view: 'reference', ref: 'MY_KEY' })
  assert.deepEqual(resolveLoginDestination('NOVEL_KEY', PROVIDERS, FLOWS), { kind: 'models', view: 'reference', ref: 'NOVEL_KEY' })
  const flowOnly: readonly AuthorizationFlowTarget[] = [
    { kind: 'authorization', route: 'mykey', key: 'plugin/mykey', label: 'My Key', methods: [{ id: 'oauth', label: 'OAuth' }], inFlight: false },
  ]
  assert.deepEqual(resolveLoginDestination('mykey', [], flowOnly), { kind: 'models', view: 'provider', route: 'mykey' })
  // A collision with an exact (case-insensitive) reference still resolves the
  // KNOWN lowercase route first; the uppercase form stays the ref escape hatch.
  const collisionOptions: readonly CredentialProviderOption[] = [
    { route: 'other-provider', label: 'Other', ref: 'MYKEY', configured: true, declared: false, namesCredential: true, group: 'configured', canProvisionProfile: true },
  ]
  assert.deepEqual(resolveLoginDestination('mykey', collisionOptions, flowOnly), { kind: 'models', view: 'provider', route: 'mykey' })
  assert.deepEqual(resolveLoginDestination('MYKEY', collisionOptions, flowOnly), { kind: 'models', view: 'reference', ref: 'MYKEY' })
  // A generic flow that shares the builtin route never overrides the builtin's
  // dedicated reference page (mergeLoginTargets also suppresses that flow).
  const builtinFlow: readonly AuthorizationFlowTarget[] = [
    { kind: 'authorization', route: 'deepseek-official', key: 'llm-pi-ai/deepseek-official', label: 'Official OAuth', methods: [{ id: 'oauth', label: 'OAuth' }], inFlight: false },
  ]
  assert.deepEqual(
    resolveLoginDestination('deepseek-official', PROVIDERS, builtinFlow),
    { kind: 'models', view: 'reference', ref: 'DEEPSEEK_API_KEY', label: 'deepseek official' },
  )
  assert.deepEqual(resolveLoginDestination('deepseek-account', PROVIDERS, FLOWS), { kind: 'account', view: 'page' })
  const invalid = resolveLoginDestination('not valid!', PROVIDERS, FLOWS)
  assert.equal(invalid.kind, 'error')
})

test('logout destination: known ref, keyless flow record and account', () => {
  assert.deepEqual(resolveLogoutDestination('ACME_API_KEY', PROVIDERS, FLOWS), {
    kind: 'models',
    view: 'logout',
    target: { kind: 'reference', ref: 'ACME_API_KEY', label: 'Acme Gateway', route: 'acme' },
  })
  assert.deepEqual(resolveLogoutDestination('anthropic', PROVIDERS, FLOWS), {
    kind: 'models',
    view: 'logout',
    target: { kind: 'record', key: 'llm-pi-ai/anthropic', label: 'Anthropic', route: 'anthropic' },
  })
  assert.deepEqual(resolveLogoutDestination('deepseek-account', PROVIDERS, FLOWS), { kind: 'account', view: 'signout' })
  assert.deepEqual(resolveLogoutDestination('', PROVIDERS, FLOWS), { kind: 'models', view: 'logout-list' })
  const flowOnly: readonly AuthorizationFlowTarget[] = [
    { kind: 'authorization', route: 'mykey', key: 'plugin/mykey', label: 'My Key', methods: [{ id: 'oauth', label: 'OAuth' }], inFlight: false },
  ]
  assert.deepEqual(resolveLogoutDestination('mykey', [], flowOnly), {
    kind: 'models',
    view: 'logout',
    target: { kind: 'record', key: 'plugin/mykey', label: 'My Key', route: 'mykey' },
  })
  assert.deepEqual(resolveLogoutDestination('MYKEY', [], flowOnly), {
    kind: 'models',
    view: 'logout',
    target: { kind: 'reference', ref: 'MYKEY', label: 'MYKEY' },
  })
  const collisionOptions: readonly CredentialProviderOption[] = [
    { route: 'other-provider', label: 'Other', ref: 'MYKEY', configured: true, declared: false, namesCredential: true, group: 'configured', canProvisionProfile: true },
  ]
  assert.deepEqual(resolveLogoutDestination('mykey', collisionOptions, flowOnly), {
    kind: 'models',
    view: 'logout',
    target: { kind: 'record', key: 'plugin/mykey', label: 'My Key', route: 'mykey' },
  })
  assert.deepEqual(resolveLogoutDestination('MYKEY', collisionOptions, flowOnly), {
    kind: 'models',
    view: 'logout',
    target: { kind: 'reference', ref: 'MYKEY', label: 'Other', route: 'other-provider' },
  })
  const builtinFlow: readonly AuthorizationFlowTarget[] = [
    { kind: 'authorization', route: 'deepseek-official', key: 'llm-pi-ai/deepseek-official', label: 'Official OAuth', methods: [{ id: 'oauth', label: 'OAuth' }], inFlight: false },
  ]
  assert.deepEqual(resolveLogoutDestination('deepseek-official', PROVIDERS, builtinFlow), {
    kind: 'models',
    view: 'logout',
    target: { kind: 'reference', ref: 'DEEPSEEK_API_KEY', label: 'deepseek official', route: 'deepseek-official' },
  })
})

test('the DeepSeek Account authorization flow is excluded from generic targets (MA14)', () => {
  assert.equal(genericAuthorizationTargets(FLOWS).some(target => target.key === ACCOUNT_AUTHORIZATION_KEY), false)
  assert.equal(genericAuthorizationTargets(FLOWS).length, 1)
})

test('CredentialWorkflow.createProvider reports a profile write and a separate key failure', async () => {
  const mutations: { ns: string; ops: unknown[] }[] = []
  const keyWrites: string[] = []
  const workflow = new CredentialWorkflow({
    providers: {
      available: () => true,
      listCredentialOptions: () => [],
      readCatalog: () => ({ options: [], profiles: [] }),
      readProfile: route => ({ route, configured: false, models: [] }),
      configGuide: () => ({}),
      writeProfile: async (route, profile) => {
        mutations.push({ ns: route, ops: [profile] })

      },
      writeKeylessProfile: async () => ({ kind: 'written' }),
    },
    credentials: {
      available: () => true,
      setReference: async ref => { keyWrites.push(ref); throw new Error('shadowed read-only') },
      unsetReference: async () => {},
      recordsSupported: () => true,
      deleteRecord: async () => {},
      describeReference: async () => ({ configured: false }),
      listRecords: async () => [],
      onChanged: () => () => {},
    },
    authorization: { available: () => false, listTargets: () => [], refreshTargets: async () => {}, targetsState: () => 'unavailable' as const, begin: async () => ({ kind: 'unavailable' }), onEvent: () => () => {}, respond: async () => {}, cancel: async () => {} },
    account: { available: () => false, isObservationCurrent: () => false, getState: async () => { throw new Error('x') }, getProfile: async () => null, getBalance: async () => null, watch: async function* () {}, getCallbackOrigin: () => undefined, startSignIn: async () => { throw new Error('x') }, cancelSignIn: async () => { throw new Error('x') }, signOut: async () => { throw new Error('x') }, hasRunningAccountTasks: async () => false },
    catalog: { models: { available: () => true, discoverModels: async () => [] } },
    signal: new AbortController().signal,
    diag: { error: () => {}, warn: () => {} },
  })
  const outcome = await workflow.createProvider({
    route: 'acme',
    api: 'openai-completions',
    baseURL: 'https://acme.example/v1',
    displayName: '',
    models: ['m1'],
    apiKey: 'sk',
  })
  assert.equal(outcome.kind, 'profile-written-key-failed')
  assert.equal(mutations.length, 1)
  assert.equal(mutations[0]?.ns, 'acme')
  assert.deepEqual(keyWrites, ['ACME_API_KEY'])
  assert.match(outcome.text, /shadowed read-only/u)
})

test('canonical route identities win over display labels, including the builtin and named-ref routes (RFL-001)', () => {
  const options: readonly CredentialProviderOption[] = [
    { route: 'deepseek-official', label: 'deepseek official', ref: 'DEEPSEEK_API_KEY', configured: true, declared: false, namesCredential: true, group: 'configured', canProvisionProfile: false },
    { route: 'acme-canonical', label: 'Acme Gateway', ref: 'ACME_GATEWAY_API_KEY', configured: true, declared: false, namesCredential: true, group: 'configured', canProvisionProfile: true },
  ]
  const flows: readonly AuthorizationFlowTarget[] = [
    { kind: 'authorization', route: 'acme-canonical', key: 'llm-pi-ai/acme-canonical', label: 'Acme OAuth', methods: [{ id: 'oauth', label: 'OAuth' }], inFlight: false },
  ]
  assert.deepEqual(resolveLoginDestination('deepseek-official', options, flows), { kind: 'models', view: 'reference', ref: 'DEEPSEEK_API_KEY', label: 'deepseek official' })
  assert.deepEqual(resolveLoginDestination('acme-canonical', options, flows), { kind: 'models', view: 'provider', route: 'acme-canonical' })
  assert.deepEqual(resolveLoginDestination('acme', options, flows), { kind: 'models', view: 'provider', route: 'acme-canonical' }, 'the label alias still works')
  // A profile that explicitly names apiKeyEnv keeps the reference plane even
  // when a flow exists for the same canonical route.
  assert.deepEqual(resolveLogoutDestination('acme-canonical', options, flows), {
    kind: 'models',
    view: 'logout',
    target: { kind: 'reference', ref: 'ACME_GATEWAY_API_KEY', label: 'Acme Gateway', route: 'acme-canonical' },
  })
})
