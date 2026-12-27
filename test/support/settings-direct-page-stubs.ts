/**
 * The minimal Host seams the Settings Models/Account DIRECT pages need while
 * they are MOUNTED.
 *
 * Phase 3C / C2-A mounts the selected direct page as soon as the category
 * rail selects it (the right column shows the real page at once), so a
 * harness that walks the rail needs these answers even when the case never
 * opens the page itself. The stubs report an empty, unavailable Host: no
 * provider, no stored record, no account, no authorization target.
 *
 * They answer ONLY the calls a page makes while it is on screen; a case that
 * exercises a Host behavior supplies its own seam.
 * @module @xmoon76/dsh-pi-tui/test/support/settings-direct-page-stubs
 */

/** The provider/credential/authorization/account seams, as separate groups so
 *  a harness can keep its own answer for one of them. */
const ACP_STARTUP_PREFERENCE_GENERATION: object = {}
/** The one stable Host authority these shipped-default stubs project onto every
 *  scalar read, so a mounted harness can address the row's writer. */
const SETTINGS_CONFIG_GENERATION: object = {}

export const SETTINGS_DIRECT_PAGE_STUBS = {
  providers: {
    available: () => false,
    listCredentialOptions: () => [] as readonly unknown[],
    readCatalog: () => ({ options: [] as readonly unknown[], profiles: [] as readonly unknown[] }),
    readProfile: (route: string) => ({ route, configured: false, displayName: route, models: [] as readonly string[] }),
    configGuide: () => ({ profilePatchPath: '/home/u/.dsh/profiles/pi-tui/cordis.patch.yml' }),
    writeProfile: async () => {},
    writeKeylessProfile: async () => ({ kind: 'written' as const }),
  },
  authorization: {
    available: () => false,
    listTargets: () => [] as readonly unknown[],
    refreshTargets: async () => {},
    targetsState: () => 'unavailable' as const,
    begin: async () => ({ kind: 'unavailable' as const }),
    onEvent: () => () => {},
    respond: async () => {},
    cancel: async () => {},
  },
  credentials: {
    available: () => false,
    recordsSupported: () => false,
  },
  account: {
    available: () => false,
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
  /** The shipped profile-wide visual-tools default: both tools registered and
   *  no USER override. The `/settings` snapshot reads it on every open. */
  computerUse: {
    readFresh: async () => undefined,
    setEnabled: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
  },
  visualTools: {
    read: () => ({ enabled: true, revision: 1, generation: SETTINGS_CONFIG_GENERATION, userOverridden: false, applied: true }),
    setEnabled: async (_enabled: boolean, _revision: number, _generation: object) => ({ kind: 'accepted' as const }),
  },
  /** The profile-owned Web startup preference: the schema default (OFF, no user
   *  override) at revision 1. The `/settings` snapshot reads it on every open. */
  webStartupPreference: {
    read: () => ({ autoStart: false, revision: 1, generation: SETTINGS_CONFIG_GENERATION, userOverridden: false }),
    setAutoStart: async (_value: boolean, _revision: number, _generation: object) => ({ kind: 'accepted' as const }),
  },
  /** The profile-owned startup backend: the schema default (`direct`, no user
   *  override) at revision 1. Read on every `/settings` snapshot. */
  backendStartupPreference: {
    read: () => ({ backend: 'direct' as const, revision: 1, generation: SETTINGS_CONFIG_GENERATION, userOverridden: false }),
    readFresh: async () => ({ backend: 'direct' as const, revision: 1, generation: SETTINGS_CONFIG_GENERATION, userOverridden: false }),
    setBackend: async (_value: 'direct' | 'daemon', _revision: number, _generation: object) => ({ kind: 'accepted' as const }),
  },
  /** The profile-owned ACP startup preference: the schema default (OFF, no user
   *  override) at revision 1. The `/settings` snapshot reads it on every open. */
  acpStartupPreference: {
    read: () => ({ autoStart: false, revision: 1, userOverridden: false, generation: ACP_STARTUP_PREFERENCE_GENERATION }),
    setAutoStart: async (_value: boolean, _revision: number, _generation: object) => ({ kind: 'accepted' as const }),
  },
  /** FR5-B: the official Agent-loop section is absent in a harness that composes
   *  no Host settings plane; the row reports Unavailable and invites no write. */
  agentLoopSettings: {
    read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
    refresh: async () => {},
    mutate: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
  },
  /** FR5-B: the official shell executor row is absent in the same harness. */
  shellExecutionSettings: {
    read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
    refresh: async () => {},
    mutate: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
  },
  /** FR5-B: no official session-log contributor => the General row is absent. */
  sessionLogUpload: {
    read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
    refresh: async () => {},
    mutate: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
  },
  actionCards: {
    read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
    setEnabled: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
  },
  teamDefault: {
    read: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
    setDefaultEnabled: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
  },
  auxiliaryModels: {
    readDefault: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
    readTask: () => ({ kind: 'unavailable' as const, reason: 'not mounted' }),
    refresh: async () => {},
    mutateDefault: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
    mutateTask: async () => ({ kind: 'rejected' as const, reason: 'not mounted' }),
  },
} as const

/**
 * Complete a harness's own `config` with the direct-page seams. The harness
 * keeps its own answer for every group it already provides; only the missing
 * ones come from the stubs.
 */
export function settingsDirectPageConfig(config: Record<string, unknown>): Record<string, unknown> {
  const own = config as Partial<typeof SETTINGS_DIRECT_PAGE_STUBS>
  return {
    ...config,
    providers: { ...SETTINGS_DIRECT_PAGE_STUBS.providers, ...(own.providers ?? {}) },
    authorization: { ...SETTINGS_DIRECT_PAGE_STUBS.authorization, ...(own.authorization ?? {}) },
    credentials: { ...SETTINGS_DIRECT_PAGE_STUBS.credentials, ...(own.credentials ?? {}) },
    account: { ...SETTINGS_DIRECT_PAGE_STUBS.account, ...(own.account ?? {}) },
    computerUse: { ...SETTINGS_DIRECT_PAGE_STUBS.computerUse, ...(own.computerUse ?? {}) },
    visualTools: { ...SETTINGS_DIRECT_PAGE_STUBS.visualTools, ...(own.visualTools ?? {}) },
    webStartupPreference: { ...SETTINGS_DIRECT_PAGE_STUBS.webStartupPreference, ...(own.webStartupPreference ?? {}) },
    backendStartupPreference: { ...SETTINGS_DIRECT_PAGE_STUBS.backendStartupPreference, ...(own.backendStartupPreference ?? {}) },
    acpStartupPreference: { ...SETTINGS_DIRECT_PAGE_STUBS.acpStartupPreference, ...(own.acpStartupPreference ?? {}) },
    agentLoopSettings: { ...SETTINGS_DIRECT_PAGE_STUBS.agentLoopSettings, ...(own.agentLoopSettings ?? {}) },
    shellExecutionSettings: { ...SETTINGS_DIRECT_PAGE_STUBS.shellExecutionSettings, ...(own.shellExecutionSettings ?? {}) },
    sessionLogUpload: { ...SETTINGS_DIRECT_PAGE_STUBS.sessionLogUpload, ...(own.sessionLogUpload ?? {}) },
    actionCards: { ...SETTINGS_DIRECT_PAGE_STUBS.actionCards, ...(own.actionCards ?? {}) },
    teamDefault: { ...SETTINGS_DIRECT_PAGE_STUBS.teamDefault, ...(own.teamDefault ?? {}) },
    auxiliaryModels: { ...SETTINGS_DIRECT_PAGE_STUBS.auxiliaryModels, ...(own.auxiliaryModels ?? {}) },
  }
}
