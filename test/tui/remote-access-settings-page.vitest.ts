/**
 * The `General · Remote access` page contract (PR-3A).
 *
 * The page owns NO authority: these cases prove the PRESENTATION state machine
 * around the injected writers — the live runtime status and its warnings, the
 * client-side network validation, the revision+generation checked save with
 * its four honest outcome states, `webserverOverridden` listen read-only, the
 * explicit `Copy login link` with its fixed credential-free failure text, and
 * the pointer/keyboard shared admission.
 *
 * @module @xmoon76/dsh-pi-tui/remote-access-settings-page.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { stripTerminalSequences, visibleWidth } from '@xmoon76/pi-tui'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { mountEmbeddedPage, type EmbeddedPageMount } from '../support/embedded-page-harness.ts'
import {
  RemoteAccessSettingsPage,
  type RemoteAccessSettingsPageIntents,
} from '../../src/tui/panels/remote-access-settings-page.ts'
import type { RemoteAccessStatus } from '../../src/runtime/remote-access-port.ts'
import type {
  RemoteNetworkPreferenceState,
  RemoteNetworkPreferenceUpdate,
  WebStartupPreferenceState,
} from '../../src/runtime/config-port.ts'
import type { SettingsWorkspaceCommitOutcome } from '../../src/tui/panels/settings-workspace-panel.ts'

const DEFAULT_STATUS: RemoteAccessStatus = {
  bindHost: '192.168.1.5',
  port: 3081,
  listenOrigin: 'http://192.168.1.5:3081',
  publicUrl: '',
  trustedHosts: [],
  advertisedBaseUrl: 'http://192.168.1.5:3081/',
  reachability: 'lan-direct',
  webserverOverridden: false,
}

const DEFAULT_NETWORK: RemoteNetworkPreferenceState = {
  bindHost: '192.168.1.5',
  port: 'auto',
  publicUrl: '',
  trustedHosts: [],
  userOverridden: { bindHost: true, port: true, publicUrl: false, trustedHosts: false },
}

const LAUNCH_URL = 'http://192.168.1.5:3081/?token=SECRET-LAUNCH-TOKEN'

interface MountOptions {
  readonly columns?: number
  readonly rows?: number
  readonly status?: RemoteAccessStatus
  /** The status read rejects (an older Host without piTuiRemoteAccess). */
  readonly readFailure?: boolean
  /** No RemoteAccessPort in this composition: no status read is offered. */
  readonly noRemoteAccess?: boolean
  /** No live Connection generation (the read rejects like the real port). */
  readonly disconnected?: boolean
  readonly readiness?: 'ready' | 'stale' | 'unavailable'
  /** `'absent'` = readPreference().network is undefined (older Host). */
  readonly network?: RemoteNetworkPreferenceState | 'absent'
  readonly preference?: Omit<WebStartupPreferenceState, 'generation'> | undefined
  readonly commitOutcome?: SettingsWorkspaceCommitOutcome
  readonly commitThrows?: string
  readonly holdCommit?: boolean
  readonly copy?: boolean
  readonly clipboardFailure?: string
  readonly url?: string
  readonly urlFailure?: string
  readonly holdUrl?: boolean
  readonly profileName?: string | undefined
}

interface CommitCall {
  readonly value: RemoteNetworkPreferenceUpdate
  readonly revision: number
  readonly generation: object
}

interface Harness {
  readonly page: RemoteAccessSettingsPage
  readonly vt: VirtualTerminal
  readonly mount: EmbeddedPageMount
  readonly frame: () => string
  readonly bar: () => string
  readonly reads: () => number
  readonly doneCalls: () => number
  readonly commits: () => readonly CommitCall[]
  readonly getLoginCalls: () => readonly unknown[]
  readonly copied: () => readonly string[]
  readonly diagnoses: () => readonly { label: string; detail: Record<string, unknown> }[]
  readonly ownedErrors: () => readonly string[]
  readonly generation: { value: object | undefined }
  readonly prefAuthority: () => object
  readonly bumpGeneration: () => void
  readonly setStatus: (status: RemoteAccessStatus) => void
  readonly setPreference: (preference: Omit<WebStartupPreferenceState, 'generation'> | undefined) => void
  readonly releaseCommit: () => void
  readonly releaseUrl: () => void
  readonly key: (data: string) => Promise<void>
  readonly flush: () => Promise<void>
  readonly settleOwned: () => Promise<void>
  readonly close: () => void
}

function cloneNetwork(value: RemoteNetworkPreferenceUpdate): RemoteNetworkPreferenceUpdate {
  return {
    bindHost: value.bindHost,
    port: value.port,
    publicUrl: value.publicUrl,
    trustedHosts: [...value.trustedHosts],
  }
}

async function mount(options: MountOptions = {}): Promise<Harness> {
  const vt = new VirtualTerminal(options.columns ?? 100, options.rows ?? 34)
  const generation = { value: (options.disconnected === true ? undefined : {}) as object | undefined }
  let preferenceAuthority: object = {}
  const listeners = new Set<() => void>()
  let status: RemoteAccessStatus = options.status ?? DEFAULT_STATUS
  let preference: Omit<WebStartupPreferenceState, 'generation'> | undefined
  if ('preference' in options) preference = options.preference
  else {
    const network = options.network === 'absent' ? undefined : (options.network ?? DEFAULT_NETWORK)
    preference = {
      autoStart: false,
      revision: 7,
      userOverridden: false,
      ...(network === undefined ? {} : { network }),
    }
  }
  let readiness = options.readiness ?? 'ready'
  let reads = 0
  let doneCalls = 0
  const commits: CommitCall[] = []
  const getLoginCalls: unknown[] = []
  const copied: string[] = []
  const diagnoses: { label: string; detail: Record<string, unknown> }[] = []
  const ownedErrors: string[] = []
  let heldCommit: (() => void) | undefined
  let heldUrl: (() => void) | undefined
  const tasks: Promise<void>[] = []
  let pageRef: RemoteAccessSettingsPage | undefined
  let mountRef: EmbeddedPageMount
  const intents: RemoteAccessSettingsPageIntents = {
    ...(options.noRemoteAccess === true ? {} : {
      readStatus: async () => {
        reads += 1
        if (generation.value === undefined) throw new Error('the Client is not connected to a Host')
        if (options.readFailure === true) throw new Error('piTuiRemoteAccess is not available')
        return status
      },
    }),
    getLoginUrl: async (expectedGeneration) => {
      getLoginCalls.push(expectedGeneration)
      if (options.urlFailure !== undefined) throw new Error(options.urlFailure)
      if (options.holdUrl === true) await new Promise<void>((resolve) => { heldUrl = resolve })
      return { url: options.url ?? LAUNCH_URL }
    },
    copyToClipboard: async (text) => {
      if (options.clipboardFailure !== undefined) throw new Error(options.clipboardFailure)
      if (options.copy === false) return false
      copied.push(text)
      return true
    },
    currentGeneration: () => generation.value,
    subscribeGeneration: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    readPreference: () => preference === undefined ? undefined : { ...preference, generation: preferenceAuthority },
    configReadiness: () => readiness,
    commitNetwork: async (value, revision, commitGeneration) => {
      commits.push({ value: cloneNetwork(value), revision, generation: commitGeneration })
      if (options.commitThrows !== undefined) throw new Error(options.commitThrows)
      if (options.holdCommit === true) await new Promise<void>((resolve) => { heldCommit = resolve })
      if (options.commitOutcome !== undefined) return options.commitOutcome
      if (preference === undefined || !Object.is(commitGeneration, preferenceAuthority)
        || preference.revision !== revision) {
        return { outcome: 'not-saved', reason: 'the Host settings authority changed since this edit was read; nothing was changed' }
      }
      preference = {
        ...preference,
        revision: revision + 1,
        network: {
          ...cloneNetwork(value),
          userOverridden: { bindHost: true, port: true, publicUrl: true, trustedHosts: true },
        },
      }
      return { outcome: 'verified' }
    },
    profileName: 'profileName' in options ? options.profileName : 'pi-tui',
    runOwned: (_label, task, onError) => {
      const promise = Promise.resolve().then(task).catch((error: unknown) => {
        ownedErrors.push(error instanceof Error ? error.message : String(error))
        onError(error)
      })
      tasks.push(promise)
    },
    diagnose: (label, detail) => { diagnoses.push({ label, detail }) },
    requestRender: () => { mountRef.requestRender() },
    done: () => {
      doneCalls += 1
      pageRef?.dispose()
    },
  }
  const page = new RemoteAccessSettingsPage(intents)
  pageRef = page
  mountRef = mountEmbeddedPage(vt, page)
  await settleAll(vt)
  const key = async (data: string): Promise<void> => {
    vt.sendInput(data)
    await settleAll(vt)
  }
  const settleOwned = async (): Promise<void> => {
    await Promise.all(tasks)
    await settleAll(vt)
  }
  return {
    page,
    vt,
    mount: mountRef,
    frame: () => vt.getViewport().map(stripTerminalSequences).join('\n'),
    bar: () => stripTerminalSequences(vt.getViewport().at(-1) ?? ''),
    reads: () => reads,
    doneCalls: () => doneCalls,
    commits: () => commits,
    getLoginCalls: () => getLoginCalls,
    copied: () => copied,
    diagnoses: () => diagnoses,
    ownedErrors: () => ownedErrors,
    generation,
    prefAuthority: () => preferenceAuthority,
    bumpGeneration: () => {
      generation.value = {}
      preferenceAuthority = {}
      for (const listener of [...listeners]) listener()
    },
    setStatus: (next) => { status = next },
    setPreference: (next) => { preference = next },
    releaseCommit: () => { heldCommit?.(); heldCommit = undefined },
    releaseUrl: () => { heldUrl?.(); heldUrl = undefined },
    key,
    flush: () => settleAll(vt),
    settleOwned,
    close: () => mountRef.close(),
  }
}

async function settleAll(vt: VirtualTerminal): Promise<void> {
  await vt.waitForRender()
}

/** Move the page cursor onto `label` with the real Down key. */
async function focusPaintedRow(h: Harness, label: string): Promise<void> {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  for (let step = 0; step < 24; step += 1) {
    if (new RegExp(`^> ${escaped}(?:\\s|$)`, 'mu').test(h.frame())) return
    await h.key('\x1b[B')
  }
  assert.fail(`the page row "${label}" never owned the selection:\n${h.frame()}`)
}

function rowOf(h: Harness, needle: string): number {
  const row = h.frame().split('\n').findIndex(line => line.includes(needle))
  assert.ok(row >= 0, `the painted frame must contain ${JSON.stringify(needle)}:\n${h.frame()}`)
  return row
}

function colOf(h: Harness, row: number, needle: string): number {
  const line = h.frame().split('\n')[row]
  assert.ok(line !== undefined, `row ${row} must be painted:\n${h.frame()}`)
  const index = line.indexOf(needle)
  assert.ok(index >= 0, `row ${row} must contain ${JSON.stringify(needle)}: ${JSON.stringify(line)}`)
  return index
}

const pressCell = (h: Harness, row: number, col: number): void => {
  h.vt.sendInput(`\x1b[<0;${col + 1};${row + 1}M`)
}
const releaseCell = (h: Harness, row: number, col: number): void => {
  h.vt.sendInput(`\x1b[<0;${col + 1};${row + 1}m`)
}
async function clickCell(h: Harness, row: number, col: number): Promise<void> {
  pressCell(h, row, col)
  await h.flush()
  releaseCell(h, row, col)
  await h.flush()
  await h.settleOwned()
}

const flat = (text: string): string => text.replace(/\s+/gu, ' ')

/** Replace the whole current editor value through the real key stream. */
async function replaceEditorText(h: Harness, text: string): Promise<void> {
  for (let index = 0; index < 96; index += 1) h.vt.sendInput('\x7f')
  await h.flush()
  h.vt.sendInput(text)
  await h.flush()
}

async function beginFieldEdit(h: Harness, label: string): Promise<void> {
  await focusPaintedRow(h, label)
  await h.key('\r')
  assert.match(h.frame(), new RegExp(`Edit ${label}`, 'u'), 'the field Enter opens the text editor')
}

async function editField(h: Harness, label: string, text: string): Promise<void> {
  await beginFieldEdit(h, label)
  await replaceEditorText(h, text)
  await h.key('\r')
}

// ── live status & warnings ────────────────────────────────────────────────

test('the live runtime status, reachability, override diagnostic and command hint are painted', async () => {
  const h = await mount()
  const view = flat(h.frame())
  assert.match(view, /Current Host/u)
  assert.match(view, /Reachability lan-direct/u)
  assert.match(view, /Bind host 192\.168\.1\.5/u)
  assert.match(view, /Port 3081/u)
  assert.match(view, /Public URL \(none\)/u)
  assert.match(view, /Trusted hosts \(none\)/u)
  assert.match(view, /Advertised base http:\/\/192\.168\.1\.5:3081\//u)
  assert.match(view, /Webserver override Not active/u)
  assert.match(view, /dsh --profile pi-tui remote http:\/\/192\.168\.1\.5:3081\//u)
  assert.equal(h.reads(), 1, 'one Host status read on mount, never a poll')
  h.close()
})

test('plaintext HTTP on a non-loopback base shows the credential warning and loopback stays quiet', async () => {
  const h = await mount()
  assert.match(flat(h.frame()), /Plain HTTP on a non-loopback address.*unencrypted/u)
  h.close()

  const loopback = await mount({
    status: {
      ...DEFAULT_STATUS,
      bindHost: '127.0.0.1',
      port: 4321,
      listenOrigin: 'http://127.0.0.1:4321',
      advertisedBaseUrl: 'http://127.0.0.1:4321/',
      reachability: 'local-only',
    },
  })
  assert.doesNotMatch(loopback.frame(), /Plain HTTP on a non-loopback address/u)
  loopback.close()

  const https = await mount({
    status: {
      ...DEFAULT_STATUS,
      publicUrl: 'https://proxy.example/ui/',
      trustedHosts: ['proxy.example'],
      advertisedBaseUrl: 'https://proxy.example/ui/',
      reachability: 'public-url',
    },
  })
  assert.doesNotMatch(https.frame(), /Plain HTTP on a non-loopback address/u)
  https.close()
})

test('Q1 warns when publicUrl is not trusted and clears only through explicit trustedHosts', async () => {
  const untrusted = await mount({
    status: { ...DEFAULT_STATUS, publicUrl: 'https://proxy.example/ui/', reachability: 'public-url' },
  })
  assert.match(
    flat(untrusted.frame()),
    /publicUrl host proxy\.example is not trusted by loopback, bindHost or trustedHosts; add it to trustedHosts explicitly \(publicUrl is never added automatically\)/u,
  )
  untrusted.close()

  const trusted = await mount({
    status: {
      ...DEFAULT_STATUS,
      publicUrl: 'https://proxy.example/ui/',
      trustedHosts: ['proxy.example'],
      reachability: 'public-url',
    },
  })
  assert.doesNotMatch(trusted.frame(), /is not trusted by loopback/u)
  trusted.close()
})

test('Q2 advises a fixed port for LAN auto and disappears for a fixed port', async () => {
  const auto = await mount()
  assert.match(flat(auto.frame()), /LAN direct connections with port "auto" may change the Host port after a restart; set a fixed port to keep 30-day browser login cookies valid/u)
  auto.close()

  const fixed = await mount({
    network: { ...DEFAULT_NETWORK, port: 3081 },
  })
  assert.doesNotMatch(fixed.frame(), /set a fixed port/u)
  fixed.close()

  const loopbackAuto = await mount({
    status: { ...DEFAULT_STATUS, bindHost: '127.0.0.1', port: 4321, listenOrigin: 'http://127.0.0.1:4321', advertisedBaseUrl: 'http://127.0.0.1:4321/', reachability: 'local-only' },
    network: { ...DEFAULT_NETWORK, bindHost: '127.0.0.1', port: 'auto' },
  })
  assert.doesNotMatch(loopbackAuto.frame(), /set a fixed port/u)
  loopbackAuto.close()
})

test('an absent or older-Host remote-access status is honest and offers no login link', async () => {
  const absent = await mount({ noRemoteAccess: true })
  assert.match(flat(absent.frame()), /Remote access status is unavailable/u)
  assert.doesNotMatch(absent.frame(), /Copy login link/u)
  assert.doesNotMatch(absent.frame(), /Remote connection/u)
  assert.equal(absent.reads(), 0, 'no status read is attempted without a remote-access port')
  assert.match(absent.frame(), /^> Refresh/mu, 'Refresh remains the one honest action')
  absent.close()

  const older = await mount({ readFailure: true })
  assert.match(flat(older.frame()), /Remote access status is unavailable/u)
  assert.doesNotMatch(older.frame(), /Copy login link/u)
  assert.doesNotMatch(older.frame(), /Change…/u, 'without a current Host status the network editor is not offered')
  assert.ok(older.reads() >= 1)
  older.close()
})

// ── validation ────────────────────────────────────────────────────────────

test('invalid bindHost candidates are refused inline with zero dispatch', async () => {
  for (const [value, pattern] of [
    ['0.0.0.0', /wildcard/u],
    ['not-an-ip', /concrete non-wildcard IPv4 or IPv6 address literal/u],
    ['fe80::1%en0', /concrete non-wildcard IPv4 or IPv6 address literal/u],
    ['::', /concrete non-wildcard IPv4 or IPv6 address literal/u],
  ] as const) {
    const h = await mount()
    await beginFieldEdit(h, 'Bind host')
    await replaceEditorText(h, value)
    await h.key('\r')
    assert.match(h.frame(), /Edit Bind host/u, 'the editor stays open after an invalid value')
    assert.match(flat(h.frame()), pattern, `the refusal for ${JSON.stringify(value)} must be inline`)
    assert.equal(h.commits().length, 0, 'an invalid value never dispatches a write')
    await h.key('\x1b')
    assert.match(h.frame(), /^> Bind host/mu)
    h.close()
  }
})

test('invalid port, publicUrl and trustedHosts candidates are refused inline with zero dispatch', async () => {
  {
    const h = await mount()
    await beginFieldEdit(h, 'Port')
    await replaceEditorText(h, '70000')
    await h.key('\r')
    assert.match(flat(h.frame()), /Port must be "auto", 0, or an integer from 1 to 65535\./u)
    assert.equal(h.commits().length, 0)
    h.close()
  }
  {
    const h = await mount()
    await beginFieldEdit(h, 'Public URL')
    await replaceEditorText(h, 'ftp://proxy.example/ui/')
    await h.key('\r')
    assert.match(flat(h.frame()), /publicUrl must be an absolute http or https URL/u)
    assert.equal(h.commits().length, 0)
    h.close()
  }
  {
    const h = await mount()
    await beginFieldEdit(h, 'Trusted hosts')
    await replaceEditorText(h, 'https://proxy.example')
    await h.key('\r')
    assert.match(flat(h.frame()), /not a bare host\[:port\] authority/u)
    assert.equal(h.commits().length, 0)
    h.close()
  }
})

// ── save & outcome states ─────────────────────────────────────────────────

test('a newline-separated trusted hosts paste becomes separate host authorities', async () => {
  const h = await mount()
  await beginFieldEdit(h, 'Trusted hosts')
  // The real bracketed-paste route: the vendored editor would otherwise strip
  // the newline and merge the two hosts into one bogus authority.
  h.vt.sendInput('\x1b[200~proxy.example\nother.example\x1b[201~')
  await h.flush()
  assert.match(flat(h.frame()), /proxy\.example,other\.example/u)
  await h.key('\r')
  assert.match(flat(h.frame()), /Save changes/u)
  await focusPaintedRow(h, 'Save changes')
  await h.key('\r')
  await h.settleOwned()
  assert.equal(h.commits().length, 1)
  assert.deepEqual(h.commits()[0]!.value.trustedHosts, ['proxy.example', 'other.example'])
  h.close()
})

test('a valid edit stages a draft and Save commits it once with the read revision and generation', async () => {
  const h = await mount()
  await editField(h, 'Port', '3081')
  assert.match(h.frame(), /^> Port/mu, 'the applied field keeps the cursor')
  assert.match(flat(h.frame()), /Save changes/u)
  assert.equal(h.commits().length, 0, 'editing never dispatches')

  await focusPaintedRow(h, 'Save changes')
  await h.key('\r')
  await h.settleOwned()
  const calls = h.commits()
  assert.equal(calls.length, 1, 'Save dispatches exactly ONE setNetwork write')
  assert.deepEqual(calls[0]!.value, {
    bindHost: '192.168.1.5',
    port: 3081,
    publicUrl: '',
    trustedHosts: [],
  })
  assert.equal(calls[0]!.revision, 7, 'the read revision is submitted')
  assert.equal(calls[0]!.generation, h.prefAuthority(), 'the captured Host authority generation is submitted')
  assert.match(flat(h.frame()), /Status Saved/u)
  assert.match(flat(h.frame()), /Run `daemon restart` when the Host is idle to apply/u)
  assert.match(flat(h.frame()), /Applies on the next Host start only/u)
  assert.equal(h.doneCalls(), 0, 'Save stays on the page')
  h.close()
})

test('a conflict settlement is not-saved and never claims Saved', async () => {
  const h = await mount({
    commitOutcome: { outcome: 'not-saved', reason: 'the Host settings section changed since it was read' },
  })
  await editField(h, 'Port', '3081')
  await focusPaintedRow(h, 'Save changes')
  await h.key('\r')
  await h.settleOwned()
  assert.equal(h.commits().length, 1)
  assert.match(flat(h.frame()), /Status Could not save/u)
  assert.match(flat(h.frame()), /the Host settings section changed since it was read/u)
  assert.doesNotMatch(flat(h.frame()), /Status Saved/u)
  h.close()
})

test('unverified and indeterminate settlements never claim Saved', async () => {
  for (const outcome of [
    { outcome: 'unverified', reason: 'Could not check the original Host after saving.' },
    { outcome: 'indeterminate', reason: 'the acknowledgement was lost' },
  ] as const) {
    const h = await mount({ commitOutcome: outcome })
    await editField(h, 'Port', '3081')
    await focusPaintedRow(h, 'Save changes')
    await h.key('\r')
    await h.settleOwned()
    assert.match(flat(h.frame()), /Status Could not confirm save/u)
    assert.doesNotMatch(flat(h.frame()), /Status Saved/u)
    assert.match(flat(h.frame()), /The change may have been saved\. Refresh and check\./u)
    h.close()
  }

  const thrown = await mount({ commitThrows: 'the write acknowledgement was lost' })
  await editField(thrown, 'Port', '3081')
  await focusPaintedRow(thrown, 'Save changes')
  await thrown.key('\r')
  await thrown.settleOwned()
  assert.equal(thrown.commits().length, 1)
  assert.match(flat(thrown.frame()), /Status Could not confirm save/u)
  assert.doesNotMatch(flat(thrown.frame()), /Status Saved/u)
  thrown.close()
})

test('an overridden webserver keeps listen fields read-only while publicUrl and trustedHosts save', async () => {
  const h = await mount({
    status: { ...DEFAULT_STATUS, webserverOverridden: true },
    network: {
      ...DEFAULT_NETWORK,
      bindHost: '127.0.0.1',
      port: 3081,
      publicUrl: '',
      trustedHosts: ['old.example'],
    },
  })
  const view = flat(h.frame())
  assert.match(view, /Webserver override Active · the advanced webserver override owns the listen address/u)
  assert.match(view, /The advanced webserver config override sets bindHost and port for this Host; they are read-only here and are never overwritten/u)
  assert.match(view, /Bind host 127\.0\.0\.1 · read-only/u)
  assert.match(view, /Port 3081 · read-only/u)
  // Only publicUrl/trustedHosts are focusable field rows.
  const fieldRows = h.frame().split('\n').filter(line => /^[ >]{2}(Public URL|Trusted hosts|Bind host|Port)\s/u.test(line) && line.includes('Change…'))
  assert.equal(fieldRows.length, 2, `only the ad/trust-axis fields are rows:\n${h.frame()}`)

  await editField(h, 'Public URL', 'https://proxy.example/ui/')
  await focusPaintedRow(h, 'Save changes')
  await h.key('\r')
  await h.settleOwned()
  assert.equal(h.commits().length, 1)
  assert.deepEqual(h.commits()[0]!.value, {
    bindHost: '127.0.0.1',
    port: 3081,
    publicUrl: 'https://proxy.example/ui/',
    trustedHosts: ['old.example'],
  }, 'the listen axis is sent back unchanged, never overwritten')
  assert.match(flat(h.frame()), /Status Saved/u)
  h.close()
})

test('an older Host without network preferences explains the unavailable state and offers no editor', async () => {
  const h = await mount({ network: 'absent' })
  assert.match(flat(h.frame()), /Network preferences are unavailable on this Host \(older Host\)/u)
  assert.match(flat(h.frame()), /The existing Web UI controls are unaffected/u)
  assert.doesNotMatch(h.frame(), /Save changes|Change…|Discard changes/u)
  assert.doesNotMatch(h.frame(), /^> (Public URL|Trusted hosts|Bind host|Port)/mu)
  assert.match(h.frame(), /^> Copy login link/mu, 'the live login link stays available')
  h.close()
})

// ── Copy login link ───────────────────────────────────────────────────────

test('Copy login link uses the observed generation, copies the URL and never paints it', async () => {
  const h = await mount()
  await h.key('\r') // the first focus is Copy login link
  await h.settleOwned()
  assert.equal(h.getLoginCalls().length, 1)
  assert.equal(h.getLoginCalls()[0], h.generation.value, 'the observed generation travels with the request')
  assert.deepEqual(h.copied(), [LAUNCH_URL])
  assert.match(flat(h.frame()), /Status Login link copied/u)
  assert.match(flat(h.frame()), /The clipboard now contains a sign-in credential/u)
  assert.doesNotMatch(h.frame(), /SECRET-LAUNCH-TOKEN/u, 'the token is never painted')
  assert.doesNotMatch(h.frame(), /http:\/\/192\.168\.1\.5:3081\/\?token/u, 'the URL is never painted')
  assert.doesNotMatch(h.vt.writes.join(''), /SECRET-LAUNCH-TOKEN/u, 'the token never reaches the terminal stream')
  h.close()
})

test('a credential-bearing link failure stays a fixed sanitized sentence', async () => {
  const canary = 'CANARY-LINK-LEAK-9f2c'
  const urlFailure = await mount({ urlFailure: `refused http://192.168.1.5:3081/?token=${canary}` })
  await urlFailure.key('\r')
  await urlFailure.settleOwned()
  assert.match(flat(urlFailure.frame()), /Status Could not copy login link/u)
  assert.match(flat(urlFailure.frame()), /The login link could not be obtained or copied\./u)
  assert.equal(urlFailure.ownedErrors().length, 0)
  assert.equal(urlFailure.diagnoses().length, 0)
  assert.doesNotMatch(urlFailure.frame(), new RegExp(canary, 'u'))
  assert.doesNotMatch(urlFailure.vt.writes.join(''), new RegExp(canary, 'u'))
  assert.deepEqual(urlFailure.copied(), [])
  urlFailure.close()

  const clipboardFailure = await mount({ clipboardFailure: `clipboard failed ${canary}` })
  await clipboardFailure.key('\r')
  await clipboardFailure.settleOwned()
  assert.match(flat(clipboardFailure.frame()), /Status Could not copy login link/u)
  assert.match(flat(clipboardFailure.frame()), /The login link could not be obtained or copied\./u)
  assert.equal(clipboardFailure.ownedErrors().length, 0)
  assert.doesNotMatch(clipboardFailure.frame(), new RegExp(canary, 'u'))
  assert.doesNotMatch(clipboardFailure.vt.writes.join(''), new RegExp(canary, 'u'))
  clipboardFailure.close()

  const unavailable = await mount({ copy: false })
  await unavailable.key('\r')
  await unavailable.settleOwned()
  assert.match(flat(unavailable.frame()), /Status Clipboard unavailable/u)
  assert.match(flat(unavailable.frame()), /The login link could not be obtained or copied\./u)
  assert.doesNotMatch(unavailable.frame(), /SECRET-LAUNCH-TOKEN/u)
  unavailable.close()
})

test('a stale generation refuses the login URL request with zero dispatch', async () => {
  const h = await mount()
  // The Host authority changed without a notification yet: the painted frame
  // is the previous generation's.
  h.generation.value = {}
  await h.key('\r')
  await h.settleOwned()
  assert.equal(h.getLoginCalls().length, 0, 'no URL request is dispatched against a replaced Host')
  assert.match(flat(h.frame()), /Could not copy login link/u)
  h.close()
})

test('a link reply from a replaced Host never reaches the clipboard', async () => {
  const h = await mount({ holdUrl: true })
  await h.key('\r')
  await h.flush()
  assert.equal(h.getLoginCalls().length, 1)
  h.bumpGeneration()
  await h.flush()
  h.releaseUrl()
  await h.settleOwned()
  assert.deepEqual(h.copied(), [], 'the stale link never reaches the clipboard')
  assert.doesNotMatch(h.frame(), /SECRET-LAUNCH-TOKEN/u)
  assert.doesNotMatch(h.vt.writes.join(''), /SECRET-LAUNCH-TOKEN/u)
  h.close()
})

test('a generation change during the pending save reports Could not confirm save and never Saved', async () => {
  const h = await mount({ holdCommit: true })
  await editField(h, 'Port', '3081')
  await focusPaintedRow(h, 'Save changes')
  await h.key('\r')
  await h.flush()
  assert.equal(h.commits().length, 1, 'the setNetwork write is in flight')
  h.bumpGeneration()
  await h.flush()
  assert.match(flat(h.frame()), /Status Could not confirm save/u)
  assert.doesNotMatch(flat(h.frame()), /Status Saved/u)
  h.releaseCommit()
  await h.settleOwned()
  await h.flush()
  assert.match(flat(h.frame()), /Status Could not confirm save/u)
  assert.doesNotMatch(flat(h.frame()), /Status Saved/u, 'the stale settlement never repaints a Saved receipt')
  h.close()
})

test('a generation change revokes the status, the draft and re-reads the new Host', async () => {
  const h = await mount()
  await editField(h, 'Port', '3081')
  assert.match(flat(h.frame()), /Save changes/u)
  h.bumpGeneration()
  await h.flush()
  await h.settleOwned()
  assert.ok(h.reads() >= 2, 'the new generation triggers a fresh status read')
  assert.doesNotMatch(flat(h.frame()), /Save changes/u, 'the old draft is retired')
  h.close()
})

// ── pointer / keyboard shared admission ───────────────────────────────────

test('a complete verb is the only pointer action; the row padding only selects', async () => {
  const h = await mount()
  const row = rowOf(h, 'Copy login link')
  await clickCell(h, row, 98)
  assert.match(h.frame(), /^> Copy login link/mu, 'the padding click selects the row')
  assert.equal(h.getLoginCalls().length, 0, 'the padding click never requests the login URL')
  await clickCell(h, row, colOf(h, row, 'Copy login link'))
  await h.settleOwned()
  assert.equal(h.getLoginCalls().length, 1, 'the complete verb requests the URL exactly once')
  assert.deepEqual(h.copied(), [LAUNCH_URL])
  h.close()
})

test('the pointer journey edits, saves, copies and leaves through the painted controls', async () => {
  const h = await mount()
  // 1. The Change… affordance of the Port field opens the editor.
  let row = rowOf(h, 'Change…')
  // Find the Port row (first Change… belongs to Bind host).
  for (let index = 0; index < h.frame().split('\n').length; index += 1) {
    if (h.frame().split('\n')[index]!.includes('Port') && h.frame().split('\n')[index]!.includes('Change…')) { row = index; break }
  }
  await clickCell(h, row, colOf(h, row, 'Change…'))
  assert.match(h.frame(), /Edit Port/u)

  // 2. Type a new value and click the painted Apply row (no Enter key).
  await replaceEditorText(h, '3081')
  const applyRow = rowOf(h, 'Apply')
  await clickCell(h, applyRow, colOf(h, applyRow, 'Apply'))
  assert.match(flat(h.frame()), /Save changes/u)
  assert.equal(h.commits().length, 0)

  // 3. Click Save changes → the ONE setNetwork write.
  const saveRow = rowOf(h, 'Save changes')
  await clickCell(h, saveRow, colOf(h, saveRow, 'Save changes'))
  await h.settleOwned()
  assert.equal(h.commits().length, 1)
  assert.match(flat(h.frame()), /Status Saved/u)

  // 4. Click Copy login link.
  const linkRow = rowOf(h, 'Copy login link')
  await clickCell(h, linkRow, colOf(h, linkRow, 'Copy login link'))
  await h.settleOwned()
  assert.equal(h.getLoginCalls().length, 1)
  assert.match(flat(h.frame()), /Status Login link copied/u)

  // 5. The painted Esc span (the same one the Settings root registers) returns.
  const escape = h.page.paintedEscapeSpan()
  assert.ok(escape !== undefined, 'the bar publishes its Esc span')
  const barRow = rowOf(h, 'Back [Esc]')
  assert.equal(barRow, h.vt.rows - 1, 'Esc is the last painted row')
  h.vt.sendInput('\x1b') // the root's Esc-span activation replays handleInput('\x1b')
  await h.flush()
  assert.equal(h.doneCalls(), 1, 'Esc leaves the clean page')
  h.close()
})

test('44 columns renders cleanly with no border or width corruption and keeps the Esc action', async () => {
  const h = await mount({ columns: 44, rows: 30 })
  const lines = h.frame().split('\n')
  for (const line of lines) {
    assert.ok(visibleWidth(line) <= 44, `a 44-column line overflowed: ${JSON.stringify(line)} (${visibleWidth(line)})`)
  }
  assert.match(flat(h.frame()), /Reachability lan-direct/u)
  assert.match(flat(h.frame()), /Copy login link/u)
  assert.match(h.bar(), /\[Esc\]/u)
  assert.ok(h.bar().includes('Back [Esc]'), 'the Esc verb is the last segment')
  h.close()
})

test('resize invalidates a press armed on the old frame', async () => {
  const h = await mount()
  const row = rowOf(h, 'Copy login link')
  pressCell(h, row, colOf(h, row, 'Copy login link'))
  await h.flush()
  h.vt.resize(80, 24)
  await h.flush()
  releaseCell(h, row, colOf(h, row, 'Copy login link'))
  await h.flush()
  await h.settleOwned()
  assert.equal(h.getLoginCalls().length, 0, 'the stale release never requests the login URL')
  h.close()
})

test('an open editor blocks background pointer rows and disabled actions', async () => {
  const h = await mount()
  await beginFieldEdit(h, 'Bind host')
  const before = h.frame()
  // The browse rows are not painted now; a click where Refresh lived is inert.
  await clickCell(h, 0, 0)
  assert.match(h.frame(), /Edit Bind host/u, 'the editor stays the only surface')
  assert.equal(h.reads(), 1, 'the background Refresh was not reachable')
  assert.notEqual(before, '')
  h.close()
})

test('during a save the page offers only Esc and background clicks do nothing', async () => {
  const h = await mount({ holdCommit: true })
  await editField(h, 'Port', '3081')
  await focusPaintedRow(h, 'Save changes')
  await h.key('\r')
  await h.flush()
  assert.ok(h.commits().length === 1, 'the write is in flight')
  assert.match(flat(h.frame()), /Saving the next Host start network settings/u)
  assert.match(h.bar(), /Back \[Esc\]/u)
  // clickCell would await the held write; this gesture only needs the flush.
  pressCell(h, 2, 2)
  await h.flush()
  releaseCell(h, 2, 2)
  await h.flush()
  assert.equal(h.commits().length, 1, 'a background click starts no second write')
  h.releaseCommit()
  await h.settleOwned()
  assert.match(flat(h.frame()), /Status Saved/u)
  h.close()
})

test('the Esc ladder: cancel the editor, confirm discard, and leave only a clean page', async () => {
  const h = await mount()
  // 1. Esc cancels the editor without staging a draft.
  await beginFieldEdit(h, 'Port')
  await h.key('\x1b')
  assert.doesNotMatch(h.frame(), /Edit Port/u)
  assert.doesNotMatch(flat(h.frame()), /Save changes/u)

  // 2. A staged draft makes Esc ask; the default answer keeps editing.
  await editField(h, 'Port', '3081')
  await h.key('\x1b')
  assert.match(flat(h.frame()), /Discard the unsaved network changes\?/u)
  assert.match(h.frame(), /^> Keep editing/mu, 'the safe answer is the default focus')
  await h.key('\r')
  assert.match(flat(h.frame()), /Save changes/u, 'the draft survived Keep editing')

  // 3. Confirm discard with the explicit row; then Esc leaves the clean page.
  await h.key('\x1b')
  await h.key('\x1b[B') // up: Keep editing -> Discard changes
  assert.match(h.frame(), /^> Discard changes/mu)
  await h.key('\r')
  assert.doesNotMatch(flat(h.frame()), /Save changes/u)
  await h.key('\x1b')
  assert.equal(h.doneCalls(), 1, 'Esc leaves a clean page')
  h.close()
})
