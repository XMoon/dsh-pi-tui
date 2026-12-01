/**
 * The installed headless Web CLI is the SECOND short-lived transport adapter
 * over the ONE Host Web authority. This case drives the real public CLI against
 * one Supervisor-owned Host and proves: no Host is started by a failed read,
 * the fixed disabled/enabled state vocabulary, the Owner-only control route
 * refusals, the one deliberate `url` credential-output exception, the isolated
 * local opener, and the unchanged Host identity across enable/disable.
 *
 * Evidence level: the real installed CLI plus the real split Host composition.
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'

function instanceRecords(scene: SplitProcessScene): string[] {
  const root = join(scene.installation.dshHome, 'run', 'dsh-pi-tui')
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, 'instance.json')))
    .map(entry => entry.name)
}

function expectFailure(
  facts: { exit: { code: number | null }; stdout: string; stderrCode: string | null },
  code: string,
  exitCode: number,
): void {
  expect(facts.exit.code, `the ${code} refusal exit code`).toBe(exitCode)
  expect(facts.stdout, `the ${code} refusal must not write stdout`).toBe('')
  expect(facts.stderrCode, `the ${code} refusal code`).toBe(code)
}

test('the installed web cli controls only the authenticated current host and exposes secrets only for url', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  try {
    // ── Absent Host: one clean fixed refusal and no Host/scope artifact ────
    expect(instanceRecords(scene), 'the isolated Profile began with a live Host record').toEqual([])
    const absent = await scene.webCli('status')
    expectFailure(absent, 'HOST_NOT_RUNNING', 3)
    expect(absent.facts.recoveryHint, 'the absent refusal must name the documented recovery').toBe(true)
    expect(instanceRecords(scene), 'web status started or published a Host').toEqual([])
    expect((await scene.webCli('status')).exit.code, 'a repeated absent status changed its verdict').toBe(3)

    // ── The real Supervisor Host: default off ─────────────────────────────
    host = await scene.startHost()
    const ready = host.ready
    const hostPid = ready.localHost?.hostPid
    const instanceId = ready.localHost?.instanceId
    expect(typeof hostPid, 'the Host has no real PID').toBe('number')
    expect(typeof instanceId, 'the Host has no published instance id').toBe('string')
    expect(instanceRecords(scene), 'the real Host published no scope record').toHaveLength(1)

    const disabled = await scene.webCli('status')
    expect(disabled.exit, 'the default-off status exit').toEqual({ code: 0, signal: null })
    expect(disabled.stdout, 'the default-off status output').toBe('web=disabled\n')
    expect(disabled.stderrEmpty, `a successful status wrote stderr (${JSON.stringify(disabled.stderr)})`).toBe(true)

    const idempotent = await scene.webCli('disable')
    expect(idempotent.exit.code, 'the idempotent disable exit').toBe(0)
    expect(idempotent.stdout, 'the idempotent disable output').toBe('web=disabled\n')

    expectFailure(await scene.webCli('url'), 'WEB_DISABLED', 4)
    const disabledOpen = await scene.webCli('open')
    expectFailure(disabledOpen, 'WEB_DISABLED', 4)
    expect(disabledOpen.facts.openerInvocations, 'a disabled open invoked the local opener').toBe(0)

    // ── The Owner-only control route fences before the handler ────────────
    const negatives = await scene.webControlNegatives(host)
    expect([401, 403], 'the anonymous control GET was not refused').toContain(negatives.anonymousGet)
    expect([401, 403], 'the anonymous enable POST was not refused').toContain(negatives.anonymousPost)
    expect(negatives.ownerGet, 'the real owner cookie was not admitted').toBe(200)
    expect(negatives.ownerState, 'the owner control GET did not read the disabled state').toBe('disabled')
    expect([401, 403], 'the forged cookie GET was not refused').toContain(negatives.forgedGet)
    expect([401, 403], 'the forged cookie enable POST was not refused').toContain(negatives.forgedEnable)
    expect([401, 403], 'the authenticated wrong-Host GET was not refused').toContain(negatives.wrongHostAuthenticated)
    expect([401, 403], 'the authenticated wrong-Origin POST was not refused').toContain(negatives.wrongOriginAuthenticated)
    expect([401, 403], 'the authenticated cross-site POST was not refused').toContain(negatives.crossSiteAuthenticated)
    expect(negatives.wrongInstance, 'a real authenticated request for a foreign Host instance was admitted').toBe(409)
    expect(negatives.unknownOp, 'an unknown control op was not a shape refusal').toBe(400)
    expect(negatives.extraField, 'an extra control field was not a shape refusal').toBe(400)
    expect((await scene.webCli('status')).stdout, 'a refused probe changed the Web state').toBe('web=disabled\n')

    // ── Enable through the real CLI on the SAME Host identity ─────────────
    const enabled = await scene.webCli('enable')
    expect(enabled.exit, 'the enable exit').toEqual({ code: 0, signal: null })
    expect(enabled.stdout, 'the enable output').toBe('web=enabled\n')
    expect(enabled.stderrEmpty, 'a successful enable wrote stderr').toBe(true)
    const enabledStatus = await scene.hostStatus(host)
    expect(enabledStatus.localHost?.hostPid, 'the enable replaced the Host PID').toBe(hostPid)
    expect(enabledStatus.localHost?.instanceId, 'the enable replaced the Host instance').toBe(instanceId)
    expect(enabledStatus.services?.piTuiWebAccess, 'the Host lost its WebAccess service').toBe(true)

    // ── `url` is the ONE raw-output exception; the Worker sees safe facts ──
    const url = await scene.webCli('url')
    expect(url.exit, 'the url exit').toEqual({ code: 0, signal: null })
    expect(url.stdout, 'the raw URL must never leave the Supervisor').toBe('')
    expect(url.stderrEmpty, 'a successful url wrote stderr').toBe(true)
    expect(url.facts.urlShape, 'the url stdout shape').toBe('canonical')
    expect(url.facts.tokenPresent, 'the url carried no token').toBe(true)
    expect(url.facts.exchangeStatus, 'the token exchange').toBe(303)
    expect(url.facts.exchangeNoStore, 'the token exchange was not no-store').toBe(true)
    expect(url.facts.cookieIssued, 'the token exchange minted no cookie').toBe(true)
    expect(url.facts.indexStatus, 'the cookie did not reach the authenticated index').toBe(200)
    expect(url.facts.hasModuleLoader, 'the authenticated index has no official module loader').toBe(true)
    expect((await scene.webCli('status')).stdout, 'the url read changed the Web state').toBe('web=enabled\n')

    // ── `open` uses the isolated OS opener exactly once ───────────────────
    const open = await scene.webCli('open')
    expect(open.exit, 'the open exit').toEqual({ code: 0, signal: null })
    expect(open.stdout, 'the open output').toBe('browser=requested\n')
    expect(open.stderrEmpty, 'a successful open wrote stderr').toBe(true)
    expect(open.facts.openerInvocations, 'the local opener invocation count').toBe(1)
    expect(open.facts.openerSameOrigin, 'the opener received a non-Host URL').toBe(true)
    expect(open.facts.openerTokenPresent, 'the opener URL carried no token').toBe(true)
    expect(open.facts.openerSingleToken, 'the opener URL carried an unexpected query').toBe(true)
    expect(open.facts.urlEmitted, 'the open output leaked the authenticated URL').toBe(false)
    expect((await scene.webCli('status')).stdout, 'the open action changed the Web state').toBe('web=enabled\n')

    // ── Disable keeps the Host and the authenticated non-Web surface ──────
    const disabledAgain = await scene.webCli('disable')
    expect(disabledAgain.stdout, 'the disable output').toBe('web=disabled\n')
    const finalStatus = await scene.hostStatus(host)
    expect(finalStatus.localHost?.instanceId, 'the disable replaced the Host instance').toBe(instanceId)
    expect(finalStatus.localHost?.hostPid, 'the disable replaced the Host PID').toBe(hostPid)
    expect((await scene.webCli('disable')).stdout, 'the repeated disable was not idempotent').toBe('web=disabled\n')

    // ── Normal Host stop leaves no Host for the CLI and no helper behind ──
    await scene.stopHost(host)
    host = undefined
    expectFailure(await scene.webCli('status'), 'HOST_NOT_RUNNING', 3)
    expect(instanceRecords(scene), 'the stopped Host left a published instance record').toEqual([])
  } finally {
    if (host !== undefined && !host.exited) {
      await scene.stopHost(host).catch(() => undefined)
    }
    await scene.dispose()
  }
})
