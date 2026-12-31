/**
 * The `Host · Web UI` page contract (PR-A), driven directly on its own grant.
 *
 * The page owns NO authority: these cases prove the PRESENTATION state machine
 * around the two injected writers — the phase/Esc ladder, the first-focus
 * rules, the generation binding of the runtime actions and the honest outcome
 * words. The Settings lease itself (root mount, first-frame deeplink, pointer
 * route) is proven by `test/app/settings-workspace-visual.vitest.ts` and
 * `test/tui/settings-workspace-panel.vitest.ts`.
 *
 * @module @xmoon76/dsh-pi-tui/web-ui-settings-page.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { stripTerminalSequences } from '@xmoon76/pi-tui'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { mountEmbeddedPage, type EmbeddedPageMount } from '../support/embedded-page-harness.ts'
import { WebUiSettingsPage, type WebUiSettingsPageIntents } from '../../src/tui/panels/web-ui-settings-page.ts'
import type { WebAccessStatus } from '../../src/runtime/web-access-port.ts'
import type { RemoteAccessStatus } from '../../src/runtime/remote-access-port.ts'
import type { WebStartupPreferenceState } from '../../src/runtime/config-port.ts'

/** The preference value WITHOUT the Host authority: this harness owns the
 *  identity and projects it onto every read, so a case can replace it without
 *  restating the generation in every literal. */
type WebStartupPreferenceInput = Omit<WebStartupPreferenceState, 'generation'>

interface PageHarnessOptions {  readonly columns?: number
  readonly rows?: number
  readonly status?: WebAccessStatus
  /** The live RemoteAccessPort status the address word derives from. */
  readonly remoteStatus?: RemoteAccessStatus
  /** Older Host: the optional remote-access status read rejects. */
  readonly remoteFailure?: boolean
  /** The rejection message of a non-legacy remote-access read failure. */
  readonly remoteFailureMessage?: string
  /** The structured gateway error code attached to a remote-access rejection. */
  readonly remoteFailureCode?: string
  readonly readFailure?: string
  readonly toggleFailure?: string
  readonly preference?: WebStartupPreferenceInput | undefined
  readonly readiness?: 'ready' | 'stale' | 'unavailable'
  readonly commitFailure?: string
  readonly copy?: boolean
  readonly urlFailure?: string
  /** The Client opener throws (it may echo the URL). */
  readonly openerFailure?: string
  /** The Client clipboard rejects (it may echo the URL). */
  readonly clipboardFailure?: string
  /** Hold the official URL reply until `releaseUrl()`: the Host-replacement
   *  window between the RPC settling and the Client sink. */
  readonly holdUrl?: boolean
  /** Start DISCONNECTED (no Connection generation): the port rejects a status
   *  read, exactly like the real Remote adapter. */
  readonly disconnected?: boolean
  /** Hold every status read; the case resolves each one by index. */
  readonly holdRead?: boolean
  /** Replace the Config authority after a verified commit but before the page
   *  binds the receipt (the held-write replacement window). */
  readonly replacePreferenceOnCommit?: WebStartupPreferenceInput
}

interface PageHarness {
  readonly page: WebUiSettingsPage
  readonly vt: VirtualTerminal
  readonly mount: EmbeddedPageMount
  readonly frame: () => string
  readonly bar: () => string
  readonly reads: () => number
  readonly writes: () => readonly boolean[]
  readonly dispatched: () => readonly boolean[]
  readonly urlReads: () => number
  readonly opened: () => readonly string[]
  readonly copied: () => readonly string[]
  readonly commits: () => readonly string[]
  readonly commitRevisions: () => readonly number[]
  readonly commitGenerations: () => readonly object[]
  /** The live scalar Config authority identity (the read/grant generation). */
  readonly configAuthority: () => object
  readonly diagnoses: () => readonly { label: string; detail: Record<string, unknown> }[]
  /** Every error the page let escape into the owned-task logger. A
   *  credential-bearing failure must never appear here. */
  readonly ownedErrors: () => readonly string[]
  readonly doneCalls: () => number
  readonly generation: { value: object | undefined }
  readonly bumpGeneration: () => void
  /** The Split Host connects: a fresh generation is committed and observed. */
  readonly connect: () => void
  /** Resolve (or reject) the N-th held status read. */
  readonly resolveRead: (index: number, result: WebAccessStatus | { readonly error: string }) => void
  /** Replace the served Host state without a generation change. */
  readonly setStatus: (status: WebAccessStatus) => void
  /** Replace the LIVE Config authority (the Remote mirror's invalidation). The
   *  Config authority identity is retained unless a Host rollover is driven. */
  readonly setAuthority: (
    readiness: 'ready' | 'stale' | 'unavailable',
    preference: WebStartupPreferenceInput | undefined,
  ) => void
  /** Replace ONLY the Config authority identity (a silent same-revision/value
   *  Host replacement). */
  readonly replaceConfigAuthority: () => void
  readonly releaseToggle: () => void
  readonly releaseUrl: () => void
  readonly key: (data: string) => Promise<void>
  readonly flush: () => Promise<void>
  readonly settleOwned: () => Promise<void>
  readonly close: () => void
}

async function mount(options: PageHarnessOptions = {}): Promise<PageHarness> {
  const vt = new VirtualTerminal(options.columns ?? 100, options.rows ?? 30)
  const generation = { value: (options.disconnected === true ? undefined : {}) as object | undefined }
  /** The scalar Config authority identity (the decision fence's second half). */
  let preferenceGeneration: object = {}
  const listeners = new Set<() => void>()
  let status: WebAccessStatus = options.status ?? { state: 'enabled' }
  let preference: WebStartupPreferenceInput | undefined = 'preference' in options
    ? options.preference
    : { autoStart: false, revision: 1, userOverridden: false }
  let readiness = options.readiness ?? 'ready'
  let reads = 0
  const writes: boolean[] = []
  const dispatched: boolean[] = []
  const urlReads = { count: 0 }
  const opened: string[] = []
  const copied: string[] = []
  const commits: string[] = []
  const commitRevisions: number[] = []
  const commitGenerations: object[] = []
  const diagnoses: { label: string; detail: Record<string, unknown> }[] = []
  const ownedErrors: string[] = []
  let doneCalls = 0
  let pageRef: WebUiSettingsPage | undefined
  let heldToggle: (() => void) | undefined
  let heldUrl: (() => void) | undefined
  const heldReads: Array<(result: WebAccessStatus | Error) => void> = []
  const tasks: Promise<void>[] = []
  const intents: WebUiSettingsPageIntents = {
    backendKind: 'remote',
    readStatus: async () => {
      reads += 1
      // The real Remote adapter's single-call fence rejects a read while no
      // Host generation exists.
      if (generation.value === undefined) throw new Error('the Client is not connected to a Host')
      if (options.holdRead === true) {
        return await new Promise<WebAccessStatus>((resolve, reject) => {
          heldReads.push(result => { if (result instanceof Error) reject(result); else resolve(result) })
        })
      }
      if (options.readFailure !== undefined) throw new Error(options.readFailure)
      return status
    },
    ...(options.remoteStatus === undefined && options.remoteFailure !== true ? {} : {
      readRemoteStatus: async (): Promise<RemoteAccessStatus> => {
        if (options.remoteFailure === true) {
          const error = new Error(options.remoteFailureMessage ?? 'remote access: the piTuiRemoteAccess Remote namespace is not mounted')
          if (options.remoteFailureCode !== undefined) Object.assign(error, { code: options.remoteFailureCode })
          throw error
        }
        return options.remoteStatus!
      },
    }),
    setEnabled: async (enabled) => {
      dispatched.push(enabled)
      // A refused/lost-receipt case settles immediately; the adopting Host
      // answers only when the case releases the held request.
      if (options.toggleFailure === undefined) await new Promise<void>(resolve => { heldToggle = resolve })
      writes.push(enabled)
      if (options.toggleFailure !== undefined) throw new Error(options.toggleFailure)
      status = enabled ? { state: 'enabled' } : { state: 'disabled' }
      return status
    },
    getAuthenticatedUrl: async () => {
      urlReads.count += 1
      if (options.urlFailure !== undefined) throw new Error(options.urlFailure)
      if (options.holdUrl === true) await new Promise<void>(resolve => { heldUrl = resolve })
      return { url: 'http://127.0.0.1:4321/?token=SECRET-LAUNCH-TOKEN' }
    },
    openUrl: (url) => {
      if (options.openerFailure !== undefined) throw new Error(options.openerFailure)
      opened.push(url)
      return true
    },
    copyToClipboard: async (text) => {
      if (options.clipboardFailure !== undefined) throw new Error(options.clipboardFailure)
      copied.push(text)
      return options.copy ?? true
    },
    readPreference: () => preference === undefined ? undefined : { ...preference, generation: preferenceGeneration },
    configReadiness: () => readiness,
    commitAutostart: async (value, revision, commitGeneration) => {
      commits.push(value)
      commitRevisions.push(revision)
      commitGenerations.push(commitGeneration)
      if (options.commitFailure !== undefined) throw new Error(options.commitFailure)
      if (options.replacePreferenceOnCommit !== undefined) {
        preference = options.replacePreferenceOnCommit
        preferenceGeneration = {}
      } else if (preference !== undefined) {
        // The real writer updates the live Config mirror; the page must re-read
        // it, never optimistically assume the requested value.
        preference = {
          ...preference,
          autoStart: value === 'On',
          revision: preference.revision + 1,
          userOverridden: true,
        }
      }
      return { outcome: 'verified' }
    },
    currentGeneration: () => generation.value,
    subscribeGeneration: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    runOwned: (_label, task, onError) => {
      const promise = Promise.resolve().then(task).catch((error: unknown) => {
        ownedErrors.push(error instanceof Error ? error.message : String(error))
        onError(error)
      })
      tasks.push(promise)
    },
    diagnose: (label, detail) => { diagnoses.push({ label, detail }) },
    requestRender: () => { mountRef.requestRender() },
    // The Settings ROOT's `done` closes the specialist and disposes THIS page
    // instance (the same lifetime a real workspace teardown has).
    done: () => {
      doneCalls += 1
      pageRef?.dispose()
    },
  }
  const page = new WebUiSettingsPage(intents)
  pageRef = page
  const mountRef = mountEmbeddedPage(vt, page)
  await settleAll(vt)
  const key = async (data: string): Promise<void> => {
    vt.sendInput(data)
    await settleAll(vt)
  }
  return {
    page,
    vt,
    mount: mountRef,
    frame: () => vt.getViewport().map(stripTerminalSequences).join('\n'),
    bar: () => stripTerminalSequences(vt.getViewport().at(-1) ?? ''),
    reads: () => reads,
    writes: () => writes,
    dispatched: () => dispatched,
    urlReads: () => urlReads.count,
    opened: () => opened,
    copied: () => copied,
    commits: () => commits,
    commitRevisions: () => commitRevisions,
    commitGenerations: () => commitGenerations,
    configAuthority: () => preferenceGeneration,
    diagnoses: () => diagnoses,
    ownedErrors: () => ownedErrors,
    doneCalls: () => doneCalls,
    generation,
    bumpGeneration: () => {
      generation.value = {}
      // A Host rollover replaces the scalar Config authority too (the Remote
      // mirror invalidates on the SAME Connection generation).
      preferenceGeneration = {}
      for (const listener of [...listeners]) listener()
    },
    connect: () => {
      generation.value = {}
      preferenceGeneration = {}
      for (const listener of [...listeners]) listener()
    },
    setAuthority: (nextReadiness, nextPreference) => {
      readiness = nextReadiness
      preference = nextPreference
    },
    replaceConfigAuthority: () => { preferenceGeneration = {} },
    resolveRead: (index, result) => {
      const settle = heldReads[index]
      if (settle === undefined) throw new Error(`no held read at index ${index}`)
      settle(typeof result === 'object' && 'error' in result ? new Error(result.error) : result)
    },
    setStatus: (next) => { status = next },
    releaseToggle: () => { heldToggle?.(); heldToggle = undefined },
    releaseUrl: () => { heldUrl?.(); heldUrl = undefined },
    key,
    flush: () => settleAll(vt),
    settleOwned: async () => {
      for (const task of tasks) await task
      await vt.waitForRender()
    },
    close: () => mountRef.close(),
  }
}

async function settleAll(vt: VirtualTerminal): Promise<void> {
  // The page's owned tasks settle on their own owner; a HELD write stays
  // pending, so this only drains microtasks and paints — it never awaits a
  // dispatch the case intentionally keeps open.
  await vt.waitForRender()
}

test('the enabled first focus is Open in browser; the disabled one is Enable Web', async () => {
  const enabled = await mount({ status: { state: 'enabled' } })
  assert.match(enabled.frame(), /^> Open in browser/mu)
  enabled.close()
  const disabled = await mount({ status: { state: 'disabled' } })
  assert.match(disabled.frame(), /^> Enable Web/mu)
  assert.equal(disabled.reads(), 1, 'one Host read on mount, never a poll')
  disabled.close()
})

test('with no Host action the editable preference is the first focus, else Refresh', async () => {
  const unavailable = await mount({ status: { state: 'unavailable', reason: 'not available' } })
  assert.match(unavailable.frame(), /Serving\s+Unavailable/u)
  assert.match(unavailable.frame(), /^> Start automatically/mu, 'the editable preference owns the focus')
  unavailable.close()
  const noPreference = await mount({ status: { state: 'unavailable', reason: 'not available' }, preference: undefined, readiness: 'unavailable' })
  assert.match(noPreference.frame(), /^> Refresh/mu, 'with no editable preference, Refresh owns the focus')
  assert.match(noPreference.frame(), /Start automatically\s+Unavailable/u, 'the value is never defaulted')
  noPreference.close()
})

test('the Esc ladder cancels a confirmation before leaving, and leaves no write behind', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  await h.key('\x1b[B') // Open -> Copy
  await h.key('\x1b[B') // Copy -> Disable
  await h.key('\r') // in-page confirmation
  assert.match(h.frame(), /Stop serving the Web UI\? Existing browser credentials and sessions are not revoked\./u)
  assert.equal(h.doneCalls(), 0, 'the confirmation does not leave the page')
  await h.key('\x1b')
  assert.match(h.frame(), /Serving\s+Enabled/u, 'Esc cancels the confirmation only')
  assert.equal(h.writes().length, 0)
  assert.equal(h.doneCalls(), 0)
  await h.key('\x1b')
  assert.equal(h.doneCalls(), 1, 'the plain page Esc is the root leave')
  h.close()
})

test('the next-start candidate ladder stages zero writes and saves only on Confirm save', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r') // candidate choice
  assert.match(h.frame(), /Choose the value the next Host start applies:/u)
  assert.match(h.frame(), /Off\s+\[current\]/u, 'the current candidate carries the whole state chip')
  assert.equal(h.commits().length, 0)
  await h.key('\r') // stage the focused candidate (On)
  assert.match(h.frame(), /Save the next Host start preference as On\?/u)
  await h.key('\x1b') // back to the candidates
  assert.match(h.frame(), /Choose the value the next Host start applies:/u)
  await h.key('\x1b') // cancel the choice
  assert.match(h.frame(), /Serving\s+Enabled/u)
  assert.equal(h.commits().length, 0, 'the whole ladder staged zero writes')
  assert.equal(h.doneCalls(), 0)
  h.close()
})

test('a pending runtime write leaves on Esc while its owner keeps settling, diagnosed', async () => {
  const h = await mount({ status: { state: 'disabled' } })
  await h.key('\r') // Enable Web
  assert.match(h.frame(), /Waiting for the answer…/u)
  assert.match(h.bar(), /Back \[Esc\]/u, 'a pending write offers no second action')
  assert.deepEqual(h.dispatched(), [true], 'the request was dispatched once')
  assert.equal(h.writes().length, 0, 'the Host call is still running')
  await h.key('\x1b')
  assert.equal(h.doneCalls(), 1, 'Esc leaves the page; it never cancels the dispatched write')
  h.releaseToggle()
  await h.settleOwned()
  assert.equal(h.writes().length, 1, 'the request settled under its own owner')
  assert.equal(h.diagnoses().length, 1, 'the gone page diagnoses the real outcome')
  assert.equal(h.diagnoses()[0]?.label, 'web ui runtime write')
  assert.equal(h.diagnoses()[0]?.detail.dispatched, true)
  h.close()
})

test('a successful runtime enable is retired when the Host generation is replaced', async () => {
  const h = await mount({ status: { state: 'disabled' } })
  await h.key('\r')
  h.releaseToggle()
  await h.settleOwned()
  assert.match(h.frame(), /Status\s+Web enabled/u, 'the verified enable starts as a current success')

  const reads = h.reads()
  h.bumpGeneration()
  await h.settleOwned()
  assert.equal(h.reads(), reads + 1, 'the new Host is re-read exactly once')
  assert.match(h.frame(), /Serving\s+Enabled/u)
  assert.doesNotMatch(h.frame(), /Status\s+Web enabled/u, 'the replacement never inherits the old success word')
  h.close()
})

test('a successful runtime enable is retired by a different served state', async () => {
  const h = await mount({ status: { state: 'disabled' } })
  await h.key('\r')
  h.releaseToggle()
  await h.flush()
  assert.match(h.frame(), /Status\s+Web enabled/u)

  h.setStatus({ state: 'disabled' })
  await h.key('r')
  await h.flush()
  assert.doesNotMatch(h.frame(), /Status\s+Web enabled/u, 'a disabled observation retires the old enabled success')
  h.close()
})

test('a successful next-start save is retired when the preference observation changes', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r')
  await h.key('\r')
  await h.key('\r')
  await h.flush()
  assert.match(h.frame(), /Status\s+Saved/u, 'the verified preference starts as a current Saved')

  h.setAuthority('ready', { autoStart: true, revision: 3, userOverridden: true })
  await h.key('r')
  await h.flush()
  assert.doesNotMatch(h.frame(), /Status\s+Saved/u, 'a different preference observation retires the old Saved')
  h.close()
})

test('a generation change during a pending write reports Could not confirm change', async () => {
  const h = await mount({ status: { state: 'disabled' } })
  await h.key('\r') // Enable, held
  h.bumpGeneration()
  await h.flush()
  assert.match(h.frame(), /Status\s+Could not confirm change/u)
  assert.equal(h.writes().length, 0, 'the toggle had not even settled yet')
  assert.deepEqual(h.dispatched(), [true])
  h.releaseToggle()
  await h.settleOwned()
  assert.deepEqual(h.dispatched(), [true], 'a generation change never retries the dispatched request')
  assert.doesNotMatch(h.frame(), /Status\s+Web enabled/u, 'the successor does not inherit the old success')
  h.close()
})

test('a lost toggle receipt is Could not confirm change and is never retried', async () => {
  const h = await mount({ status: { state: 'disabled' }, toggleFailure: 'the connection dropped after dispatch' })
  await h.key('\r')
  await h.flush()
  assert.deepEqual(h.writes(), [true], 'exactly one dispatch')
  assert.match(h.frame(), /Status\s+Could not confirm change/u)
  assert.match(h.frame(), /the Host may have applied the request/u)
  assert.match(h.frame(), /The connection dropped after dispatch; the Host may have applied the request\. Refresh and check\./u)
  await h.flush()
  assert.deepEqual(h.writes(), [true], 'no automatic retry')
  h.close()
})

test('the launch URL is requested only by an explicit Open/Copy and never painted', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  await h.flush()
  assert.equal(h.urlReads(), 0)
  await h.key('r') // refresh
  assert.equal(h.urlReads(), 0)
  await h.key('\r') // Open in browser
  await h.flush()
  assert.equal(h.urlReads(), 1)
  assert.deepEqual(h.opened(), ['http://127.0.0.1:4321/?token=SECRET-LAUNCH-TOKEN'])
  assert.match(h.frame(), /Status\s+Browser open requested/u)
  assert.doesNotMatch(h.frame(), /SECRET-LAUNCH-TOKEN/u)
  await h.key('\x1b[B')
  await h.key('\r') // Copy access link
  await h.flush()
  assert.equal(h.urlReads(), 2, 'exactly one URL request per explicit action')
  assert.deepEqual(h.copied(), ['http://127.0.0.1:4321/?token=SECRET-LAUNCH-TOKEN'])
  assert.match(h.frame(), /Status\s+Link copied/u)
  assert.doesNotMatch(h.frame(), /SECRET-LAUNCH-TOKEN/u)
  assert.doesNotMatch(h.vt.writes.join(''), /SECRET-LAUNCH-TOKEN/u, 'no transient frame emits the credential')
  h.close()
})

test('an unavailable clipboard is an honest failure, not a copied link', async () => {
  const noClipboard = await mount({ status: { state: 'enabled' }, copy: false })
  await noClipboard.key('\x1b[B')
  await noClipboard.key('\r')
  await noClipboard.settleOwned()
  assert.match(noClipboard.frame(), /Status\s+Clipboard unavailable/u)
  noClipboard.close()
})

test('an unreadable Host state revokes every action and states the real failure', async () => {
  const h = await mount({ status: { state: 'enabled' }, readFailure: 'the Client is not connected to a Host' })
  assert.match(h.frame(), /Serving\s+Unavailable/u)
  assert.match(h.frame(), /the Client is not connected to a Host/u)
  assert.match(h.frame(), /^> Start automatically/mu, 'no Host action: the editable preference owns the focus')
  assert.doesNotMatch(h.frame(), /> (?:Open in browser|Copy access link|Disable Web…)/u)
  h.close()
})

test('a short grant keeps ONE scrollable column and the Esc affordance', async () => {
  const h = await mount({ status: { state: 'enabled' }, columns: 44, rows: 8 })
  assert.match(h.frame(), /Settings|Current Host/u)
  assert.match(h.bar(), /Back \[Esc\]/u, 'the physical last row keeps the Esc affordance')
  await h.key('\x1b[F') // End scrolls to the preference facts
  assert.match(h.frame(), /Start automatically/u, 'the preference survives the short grant')
  await h.key('\x1b[B') // moving the cursor returns to the selected row
  assert.match(h.frame(), /^> /mu)
  h.close()
})

test('a committed preference carries the captured revision and generation without toggling the Host', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r') // candidates
  await h.key('\r') // confirm step
  await h.key('\r') // Confirm save
  await h.flush()
  assert.deepEqual(h.commits(), ['On'], 'the EXISTING writer received the staged candidate')
  assert.deepEqual(h.commitRevisions(), [1])
  assert.equal(h.commitGenerations().length, 1)
  assert.ok(Object.is(h.commitGenerations()[0], h.configAuthority()),
    'the confirmation carried the SAME observation generation the choice was opened against')
  assert.match(h.frame(), /Status\s+Saved/u)
  assert.match(h.frame(), /Start automatically\s+On/u)
  assert.deepEqual(h.dispatched(), [], 'the preference write never toggles the running Host')
  h.close()
})

test('a URL reply from a REPLACED Host never reaches the opener', async () => {
  const h = await mount({ status: { state: 'enabled' }, holdUrl: true })
  await h.key('\r') // Open in browser: the URL RPC is held
  await h.flush()
  assert.equal(h.urlReads(), 1)
  h.bumpGeneration()
  await h.flush()
  h.releaseUrl()
  await h.flush()
  assert.deepEqual(h.opened(), [], 'the replaced Host\'s token never reached the Client opener')
  assert.match(h.frame(), /Status\s+Open failed/u, 'the cancelled hand-off is stated')
  assert.match(h.frame(), /the Host changed before the link was handed over/u)
  assert.doesNotMatch(h.frame(), /SECRET-LAUNCH-TOKEN/u)
  assert.equal(h.urlReads(), 1, 'the URL is never requested a second time')
  assert.equal(h.reads(), 2, 'exactly ONE generation re-read (the subscription), never a duplicate')
  h.close()
})

test('a URL reply from a REPLACED Host never reaches the clipboard', async () => {
  const h = await mount({ status: { state: 'enabled' }, holdUrl: true })
  await h.key('\x1b[B') // Open -> Copy
  await h.key('\r')
  await h.flush()
  assert.equal(h.urlReads(), 1)
  h.bumpGeneration()
  await h.flush()
  h.releaseUrl()
  await h.flush()
  assert.deepEqual(h.copied(), [], 'the replaced Host\'s token never reached the clipboard')
  assert.match(h.frame(), /Status\s+Clipboard unavailable/u)
  assert.match(h.frame(), /the Host changed before the link was handed over/u)
  h.close()
})

test('the page opened while DISCONNECTED settles Unreadable and recovers on connect', async () => {
  const h = await mount({ status: { state: 'enabled' }, disconnected: true })
  // The initial read really failed with the port's own disconnected error and
  // settled as a usable, truthful frame — not an endless Reading/Checking.
  assert.match(h.frame(), /Serving\s+Unavailable/u)
  assert.match(h.frame(), /the Client is not connected to a Host/u)
  assert.doesNotMatch(h.frame(), /Reading the Host Web state…/u)
  assert.match(h.frame(), /the Client is not connected to a Host\s+Refresh/u,
    'the settled page offers Refresh beside the runtime facts')
  assert.match(h.bar(), /Refresh \[R\] · Back \[Esc\]/u)
  assert.equal(h.reads(), 1)
  assert.equal(h.writes().length, 0, 'a disconnected page offers no Host action')
  // The real reconnection drives exactly ONE authoritative re-read.
  h.connect()
  await h.flush()
  assert.equal(h.reads(), 2)
  assert.match(h.frame(), /Serving\s+Enabled/u)
  assert.match(h.frame(), /Open in browser/u, 'the recovered Host really offers its actions')
  assert.match(h.frame(), /> Start automatically/u,
    'the established focus is kept across the reconnection, never yanked to another row')
  assert.equal(h.writes().length, 0)
  h.close()
})

test('a status reply from a superseded generation is never painted as current', async () => {
  const h = await mount({ status: { state: 'disabled' }, holdRead: true })
  // Read #1 is in flight for Host A; the Host is then replaced and read #2
  // starts. The OLD reply settles first and must not speak for Host B.
  h.bumpGeneration()
  await h.flush()
  h.resolveRead(0, { state: 'enabled' })
  await h.flush()
  assert.doesNotMatch(h.frame(), /Serving\s+Enabled/u, 'the replaced Host\'s reply is never painted')
  assert.match(h.frame(), /Serving\s+Checking…/u)
  h.resolveRead(1, { state: 'disabled' })
  await h.flush()
  assert.match(h.frame(), /Serving\s+Disabled/u, 'only the current Host\'s reply settles the fact')
  h.close()
})

test('a verified next-start receipt does not bind to a replacement during the write', async () => {
  const h = await mount({
    status: { state: 'enabled' },
    replacePreferenceOnCommit: { autoStart: true, revision: 2, userOverridden: true },
  })
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r')
  await h.key('\r')
  await h.key('\r')
  await h.flush()
  assert.doesNotMatch(h.frame(), /Status\s+Saved/u,
    'the successor observation never receives A\'s verified receipt')
  assert.match(h.frame(), /Start automatically\s+On/u, 'the successor value is painted as the current fact')
  h.close()
})

test('a Host rollover revokes the next-start edit grant taken from the old Config mirror', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  // Stage the confirmation through the page's own ladder (zero writes so far).
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r') // candidate choice
  await h.key('\r') // -> confirm-save
  assert.match(h.frame(), /Save the next Host start preference as On\?/u)
  assert.equal(h.commits().length, 0)
  // The Remote Config mirror invalidates on the Host rollover: readiness goes
  // unavailable and no committed preference remains.
  h.setAuthority('unavailable', undefined)
  h.bumpGeneration()
  await h.flush()
  assert.doesNotMatch(h.frame(), /Confirm save|Save the next Host start|Cancel/u,
    'the staged confirmation derived from the old authority is revoked')
  assert.match(h.frame(), /Start automatically\s+Unavailable/u, 'the stale value is never painted as current')
  assert.doesNotMatch(h.frame(), /Change…/u, 'no edit affordance under a non-current authority')
  assert.match(h.frame(), /The Host configuration is unavailable; the next-start preference is read-only\./u)
  // The preference row left the keyboard order entirely: no number of Down
  // presses can focus it, and no Enter can stage or dispatch it.
  for (let step = 0; step < 6; step += 1) {
    await h.key('\x1b[B')
    assert.doesNotMatch(h.frame(), /> Start automatically/u, 'the non-current preference is not focusable')
  }
  assert.equal(h.commits().length, 0, 'zero preference writes under a non-current authority')
  assert.equal(h.writes().length, 0)
  // Reconnection: the NEW Host's mirror commits a CHANGED value + revision.
  h.setAuthority('ready', { autoStart: true, revision: 7, userOverridden: true })
  h.bumpGeneration()
  await h.flush()
  assert.match(h.frame(), /Start automatically\s+On · Change…/u, 'the new value is adopted from the live authority')
  // The staged change must submit the NEW revision, never the old one: the
  // fixture writer refuses any other revision.
  for (let step = 0; step < 8 && !/^> Open in browser/mu.test(h.frame()); step += 1) await h.key('\x1b[B')
  assert.match(h.frame(), /^> Open in browser/mu, 'the focus is deterministic before the staged change')
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r') // candidates: the OPPOSITE of the persisted On is staged (Off)
  await h.key('\r') // -> confirm-save
  await h.key('\r') // Confirm save
  await h.flush()
  assert.deepEqual(h.commitRevisions(), [7], 'the adoption really refreshed the revision')
  assert.deepEqual(h.commits(), ['Off'])
  assert.match(h.frame(), /Status\s+Saved/u)
  h.close()
})

test('a same-generation Config update refuses the staged confirmation instead of rebasing its revision', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  // Stage the confirmation at revision 1.
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r') // candidates
  await h.key('\r') // -> confirm-save
  assert.match(h.frame(), /Save the next Host start preference as On\?/u)
  // Another Config owner writes the profile on the SAME Host generation.
  h.setAuthority('ready', { autoStart: true, revision: 2, userOverridden: true })
  await h.key('\r') // Confirm save
  await h.flush()
  assert.deepEqual(h.commits(), [], 'the stale confirmation dispatched no write')
  assert.deepEqual(h.commitRevisions(), [], 'no revision was ever submitted')
  assert.match(h.frame(), /Status\s+Could not save/u)
  assert.match(h.frame(), /the configuration changed since this choice was opened; review the new value and confirm again/u)
  assert.doesNotMatch(h.frame(), /Confirm save/u, 'the stale confirmation is retired')
  assert.match(h.frame(), /Start automatically\s+On · Change…/u, 'the CURRENT value is painted for review')
  // A NEW choice is opened at the CURRENT revision and succeeds.
  for (let step = 0; step < 8 && !/^> Open in browser/mu.test(h.frame()); step += 1) await h.key('\x1b[B')
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r') // candidates: the OPPOSITE of On is staged (Off)
  await h.key('\r') // -> confirm-save
  await h.key('\r') // Confirm save
  await h.flush()
  assert.deepEqual(h.commitRevisions(), [2], 'the fresh decision carries the CURRENT revision')
  assert.deepEqual(h.commits(), ['Off'])
  assert.match(h.frame(), /Status\s+Saved/u)
  h.close()
})

test('a throwing commit is an honest unconfirmed outcome', async () => {
  const h = await mount({ status: { state: 'enabled' }, commitFailure: 'the writer crashed' })
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r') // candidates
  await h.key('\r') // confirm step
  await h.key('\r') // Confirm save
  await h.flush()
  assert.match(h.frame(), /Status\s+Could not confirm save/u)
  assert.match(h.frame(), /the writer crashed/iu)
  h.close()
})

// ── SUX-04: complete-span pointer admission, risk completeness, safe failures ─

/** One painted body row of the page harness (0-based terminal row). */
function rowOfPlain(h: PageHarness, needle: string): number {
  const row = h.frame().split('\n').findIndex(line => line.includes(needle))
  assert.ok(row >= 0, `the painted frame must contain ${JSON.stringify(needle)}:\n${h.frame()}`)
  return row
}

/** The cell column of the first painted occurrence of `needle`. */
function colOfPlain(h: PageHarness, row: number, needle: string): number {
  const line = h.frame().split('\n')[row]
  assert.ok(line !== undefined, `row ${row} must be painted:\n${h.frame()}`)
  const index = line.indexOf(needle)
  assert.ok(index >= 0, `row ${row} must contain ${JSON.stringify(needle)}: ${JSON.stringify(line)}`)
  return index
}

const pressCell = (h: PageHarness, row: number, col: number): void => {
  h.vt.sendInput(`\x1b[<0;${col + 1};${row + 1}M`)
}
const releaseCell = (h: PageHarness, row: number, col: number): void => {
  h.vt.sendInput(`\x1b[<0;${col + 1};${row + 1}m`)
}
async function clickCell(h: PageHarness, row: number, col: number): Promise<void> {
  pressCell(h, row, col)
  await h.flush()
  releaseCell(h, row, col)
  await h.flush()
}

const flat = (text: string): string => text.replace(/\s+/gu, ' ')

/** Move the page cursor onto `label` using the real Down key, stopping on the
 *  semantic SELECTED row rather than a hardcoded count (Refresh is a real body
 *  action in every normal ready/settled projection). */
async function focusPaintedRow(h: PageHarness, label: string): Promise<void> {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  for (let step = 0; step < 16; step += 1) {
    if (new RegExp(`^> ${escaped}(?:\\s|$)`, 'mu').test(h.frame())) return
    await h.key('\x1b[B')
  }
  assert.fail(`the page row "${label}" never owned the selection:\n${h.frame()}`)
}

test('a complete verb is the only pointer action; the row padding only selects', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  const row = rowOfPlain(h, 'Copy access link')
  // The blank tail of the row is a SELECT surface: it moves the cursor and
  // never requests the link.
  await clickCell(h, row, 95)
  assert.match(h.frame(), /^> Copy access link/mu, 'the row click selects')
  assert.equal(h.urlReads(), 0, 'the padding click never requests the official URL')
  assert.deepEqual(h.copied(), [])
  // The COMPLETE verb is the explicit Copy action.
  await clickCell(h, row, colOfPlain(h, row, 'Copy access link'))
  await h.flush()
  assert.equal(h.urlReads(), 1, 'the complete verb requested the URL exactly once')
  assert.deepEqual(h.copied(), ['http://127.0.0.1:4321/?token=SECRET-LAUNCH-TOKEN'])
  assert.doesNotMatch(h.frame(), /SECRET-LAUNCH-TOKEN/u)
  h.close()
})

test('the next-start field row only selects; its complete Change… opens the choice', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  const fieldRow = rowOfPlain(h, 'Start automatically')
  await clickCell(h, fieldRow, colOfPlain(h, fieldRow, 'Off (default)'))
  assert.match(h.frame(), /^> Start automatically/mu, 'the field/value click selects')
  assert.doesNotMatch(h.frame(), /Choose the value the next Host start applies:/u)
  assert.equal(h.commits().length, 0)
  const changeRow = rowOfPlain(h, 'Change…')
  await clickCell(h, changeRow, colOfPlain(h, changeRow, 'Change…'))
  await h.flush()
  assert.match(h.frame(), /Choose the value the next Host start applies:/u,
    'only the complete Change… affordance starts the choice')
  assert.equal(h.commits().length, 0, 'opening the choice writes nothing')
  h.close()
})

test('a short grant never admits the disable confirmation until its complete risk is painted', async () => {
  const h = await mount({ status: { state: 'enabled' }, columns: 44, rows: 4 })
  await h.key('\x1b[B') // Open in browser -> Copy access link
  await h.key('\x1b[B') // -> Disable Web…
  await h.key('\r') // enter the confirmation
  // The grant shows only the risk tail/accept line; the necessary copy is NOT
  // complete in the same frame, so the accept row is blank and inert.
  assert.doesNotMatch(h.frame(), /Disable Web/u, 'the accept word is not painted')
  assert.doesNotMatch(h.bar(), /Confirm/u, 'no Enter confirm is advertised')
  assert.match(h.bar(), /Cancel \[Esc\]/u, 'the safe Cancel/Esc stays reachable')
  await h.key('\r')
  assert.deepEqual(h.dispatched(), [], 'Enter on the blank accept performs no write')
  // A taller grant plus a real scroll home makes the WHOLE risk copy share the
  // painted viewport with the explicit accept row.
  h.vt.resize(44, 8)
  await h.flush()
  await h.key('\x1b[H')
  assert.match(flat(h.frame()), /Stop serving the Web UI\? Existing browser credentials and sessions are not revoked\./u)
  assert.match(h.frame(), /^> Disable Web/mu)
  await h.key('\r')
  await h.flush()
  h.releaseToggle()
  await h.flush()
  assert.deepEqual(h.writes(), [false], 'the recovered complete-risk confirmation dispatches exactly once')
  h.close()
})

test('a press from one window never completes on a newer painted frame', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  const row = rowOfPlain(h, 'Disable Web…')
  const col = colOfPlain(h, row, 'Disable Web…')
  pressCell(h, row, col)
  await h.flush()
  // A keyboard gesture retires the armed press AND changes the painted frame.
  await h.key('\x1b[B')
  releaseCell(h, row, col)
  await h.flush()
  assert.doesNotMatch(h.frame(), /Stop serving the Web UI\?/u, 'the stale release never opens the confirmation')
  assert.deepEqual(h.dispatched(), [], 'the stale release dispatched nothing')
  h.close()
})

test('credential-bearing link failures never reach the owned task logger or a painted cell', async () => {
  const canary = 'CANARY-URL-LEAK-9f2c'
  const url = await mount({ status: { state: 'enabled' }, urlFailure: `refused ${canary}` })
  await url.key('\r')
  await url.flush()
  assert.equal(url.ownedErrors().length, 0, 'the raw credential error never reached the owned task logger')
  assert.equal(url.diagnoses().length, 0)
  assert.doesNotMatch(url.frame(), new RegExp(canary, 'u'))
  assert.doesNotMatch(url.vt.writes.join(''), new RegExp(canary, 'u'))
  assert.match(url.frame(), /Status\s+Open failed/u)
  assert.match(flat(url.frame()), /The access link could not be obtained or handed over\./u)
  assert.deepEqual(url.opened(), [], 'no URL reached the Client opener')
  url.close()

  const opener = await mount({ status: { state: 'enabled' }, openerFailure: `opener failed ${canary}` })
  await opener.key('\r')
  await opener.flush()
  assert.equal(opener.ownedErrors().length, 0, 'an opener throw is contained at the credential boundary')
  assert.doesNotMatch(opener.frame(), new RegExp(canary, 'u'))
  assert.doesNotMatch(opener.vt.writes.join(''), new RegExp(canary, 'u'))
  assert.match(opener.frame(), /Status\s+Open failed/u)
  opener.close()

  const clipboard = await mount({ status: { state: 'enabled' }, clipboardFailure: `clipboard failed ${canary}` })
  await clipboard.key('\x1b[B')
  await clipboard.key('\r')
  await clipboard.flush()
  assert.equal(clipboard.ownedErrors().length, 0, 'a clipboard rejection is contained at the credential boundary')
  assert.doesNotMatch(clipboard.frame(), new RegExp(canary, 'u'))
  assert.doesNotMatch(clipboard.vt.writes.join(''), new RegExp(canary, 'u'))
  assert.match(clipboard.frame(), /Status\s+Clipboard unavailable/u)
  assert.match(flat(clipboard.frame()), /The access link could not be obtained or handed over\./u)
  clipboard.close()
})


test('the save confirmation requires its complete copy in the same frame and recovers by resize', async () => {
  const h = await mount({ status: { state: 'enabled' }, columns: 44, rows: 30 })
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r') // candidate choice
  await h.key('\r') // stage On -> confirm-save
  assert.match(h.frame(), /Save the next Host start preference as On\?/u)
  // A grant that cannot paint a required copy line together with the accept
  // row must not expose the accept word or admit Enter.
  h.vt.resize(44, 4)
  await h.flush()
  assert.doesNotMatch(h.frame(), /Confirm save/u, 'the accept word is not painted without its complete copy')
  assert.doesNotMatch(h.bar(), /Confirm save/u)
  await h.key('\r')
  assert.equal(h.commits().length, 0, 'Enter on the gated accept writes nothing')
  // Clicking the blank accept-line cells where the row WOULD be also writes
  // nothing: the gated line publishes no target at all.
  await clickCell(h, 2, 0)
  assert.equal(h.commits().length, 0, 'a blank-cell click on the gated accept writes nothing')
  // A sufficient grant plus a real scroll home restores the SAME accept span;
  // a fresh POINTER accept then dispatches exactly once.
  h.vt.resize(44, 8)
  await h.flush()
  await h.key('\x1b[H')
  assert.match(h.frame(), /^> Confirm save/mu)
  const acceptRow = rowOfPlain(h, 'Confirm save')
  await clickCell(h, acceptRow, colOfPlain(h, acceptRow, 'Confirm save'))
  await h.flush()
  assert.deepEqual(h.commits(), ['On'], 'the recovered complete frame dispatches exactly once by pointer')
  h.close()
})

test('a Host rollover retires a staged choice even when the new mirror keeps the same revision', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r')
  await h.key('\r')
  assert.match(h.frame(), /Save the next Host start preference as On\?/u)
  // The replaced Host's live mirror happens to expose the SAME revision and the
  // same value: the staged decision is still bound to the OLD authority.
  h.setAuthority('ready', { autoStart: false, revision: 1, userOverridden: false })
  h.bumpGeneration()
  await h.flush()
  assert.doesNotMatch(h.frame(), /Save the next Host start preference|Confirm save/u,
    'the staged confirmation derived from the old Host is retired')
  assert.match(h.frame(), /Start automatically\s+Off \(default\) · Change…/u, 'the new authority is adopted for review')
  await h.key('\r') // Enter now belongs to the fresh page, not the retired intent
  await h.flush()
  assert.equal(h.commits().length, 0, 'the old intent never dispatches against the new Host')
  h.close()
})

test('a silent same-revision Config replacement retires a staged confirm with zero writes', async () => {
  const h = await mount({ status: { state: 'enabled' } })
  await focusPaintedRow(h, 'Start automatically')
  await h.key('\r') // candidates
  await h.key('\r') // -> confirm-save
  assert.match(h.frame(), /Save the next Host start preference as On\?/u)
  h.replaceConfigAuthority()
  await h.key('\r') // the old painted Confirm save
  await h.flush()
  assert.deepEqual(h.commits(), [], 'the stale confirmation dispatched no write')
  assert.doesNotMatch(h.frame(), /Confirm save/u, 'the old confirmation is retired')
  h.close()
})

function remoteStatus(over: Partial<RemoteAccessStatus> = {}): RemoteAccessStatus {
  return {
    bindHost: '192.168.1.5',
    port: 3081,
    listenOrigin: 'http://192.168.1.5:3081',
    publicUrl: '',
    trustedHosts: [],
    advertisedBaseUrl: 'http://192.168.1.5:3081/',
    reachability: 'lan-direct',
    webserverOverridden: false,
    ...over,
  }
}

test('the enabled access word derives the live bindHost/publicUrl facts from RemoteAccessPort.getStatus()', async () => {
  const lan = await mount({ status: { state: 'enabled' }, remoteStatus: remoteStatus() })
  assert.match(flat(lan.frame()), /Access LAN · 192\.168\.1\.5:3081/u)
  lan.close()

  const pub = await mount({
    status: { state: 'enabled' },
    remoteStatus: remoteStatus({
      reachability: 'public-url',
      publicUrl: 'https://proxy.example/ui/',
      trustedHosts: ['proxy.example'],
      advertisedBaseUrl: 'https://proxy.example/ui/',
    }),
  })
  assert.match(flat(pub.frame()), /Access Public · https:\/\/proxy\.example\/ui\//u)
  pub.close()

  const local = await mount({
    status: { state: 'enabled' },
    remoteStatus: remoteStatus({
      bindHost: '127.0.0.1',
      port: 4321,
      listenOrigin: 'http://127.0.0.1:4321',
      advertisedBaseUrl: 'http://127.0.0.1:4321/',
      reachability: 'local-only',
    }),
  })
  assert.match(flat(local.frame()), /Access This machine · 127\.0\.0\.1:4321/u)
  local.close()

  const ipv6 = await mount({
    status: { state: 'enabled' },
    remoteStatus: remoteStatus({
      bindHost: '::1',
      port: 4321,
      listenOrigin: 'http://[::1]:4321',
      advertisedBaseUrl: 'http://[::1]:4321/',
      reachability: 'local-only',
    }),
  })
  assert.match(flat(ipv6.frame()), /Access This machine · \[::1\]:4321/u, 'IPv6 keeps its URL brackets')
  ipv6.close()
})

test('an older Host without piTuiRemoteAccess keeps the historical loopback access word', async () => {
  const rejected = await mount({ status: { state: 'enabled' }, remoteFailure: true })
  assert.match(flat(rejected.frame()), /Access This machine · 127\.0\.0\.1(?![:\d])/u)
  assert.doesNotMatch(flat(rejected.frame()), /Access\s+Unavailable/u,
    'the failed optional address read never makes the enabled Web state unreadable')
  rejected.close()

  const absent = await mount({ status: { state: 'enabled' } })
  assert.match(flat(absent.frame()), /Access This machine · 127\.0\.0\.1(?![:\d])/u)
  absent.close()
})

test('a real remote-access read failure paints an unavailable address and is diagnosed', async () => {
  const failures = [
    'remote access status read timed out',
    'remote access: the Client is not connected to a Host',
    'piTuiRemoteAccess: invalid bindHost',
  ]
  for (const failure of failures) {
    const h = await mount({
      status: { state: 'enabled' },
      remoteFailure: true,
      remoteFailureMessage: failure,
    })
    const frame = flat(h.frame())
    assert.match(frame, /Access Address unavailable/u)
    assert.match(frame, new RegExp(`Remote access status could not be read: ${failure}`, 'u'))
    assert.doesNotMatch(frame, /127\.0\.0\.1/u, 'a failed read never claims the Host is loopback-only')
    assert.ok(h.diagnoses().some(entry =>
      entry.label === 'web ui remote access status' && entry.detail.failure === failure))
    h.close()
  }
})

test('structured gateway unsupported-method errors keep the older-Host loopback fallback', async () => {
  for (const code of ['gateway/method-unavailable', 'gateway/invocation-unavailable']) {
    const h = await mount({
      status: { state: 'enabled' },
      remoteFailure: true,
      remoteFailureCode: code,
      remoteFailureMessage: 'the requested gateway method is unavailable',
    })
    assert.match(flat(h.frame()), /Access This machine · 127\.0\.0\.1(?![:\d])/u)
    assert.equal(h.diagnoses().length, 0, 'an explicit unsupported route is the documented legacy fallback')
    h.close()
  }
})

test('a failed remote-access re-read after enabling Web stays unavailable and diagnosed', async () => {
  const failure = 'malformed RemoteAccessStatus payload'
  const h = await mount({
    status: { state: 'disabled' },
    remoteFailure: true,
    remoteFailureMessage: failure,
  })
  await h.key('\r') // Enable Web
  h.releaseToggle()
  await h.flush()
  assert.match(h.frame(), /Status\s+Web enabled/u)
  const frame = flat(h.frame())
  assert.match(frame, /Access Address unavailable/u)
  assert.match(frame, new RegExp(`Remote access status could not be read: ${failure}`, 'u'))
  assert.doesNotMatch(frame, /127\.0\.0\.1/u)
  assert.ok(h.diagnoses().some(entry =>
    entry.label === 'web ui remote access status' && entry.detail.failure === failure))
  h.close()
})
