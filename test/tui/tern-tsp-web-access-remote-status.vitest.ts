/**
 * The native TSP `/web` Details Host fact derives the real reachability and
 * address from the optional `RemoteAccessPort.getStatus()` the command owner
 * attaches to the WebAccessRequest — and falls back to the historical loopback
 * fact when the Host does not serve `piTuiRemoteAccess`.
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-web-access-remote-status.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { connect } from '@stencil-hq/tern'
import { mountTspRenderer } from '../../src/tui/tsp/session.ts'
import { runOwned } from '../../src/runtime/process/tasks.ts'
import type {
  WebAccessActionId,
  WebAccessMenuHandle,
  WebAccessReadOutcome,
  WebAccessRequest,
} from '../../src/app/command/web-access-presentation.ts'
import type { WebAccessStatus } from '../../src/runtime/web-access-port.ts'
import type { RemoteAccessStatus } from '../../src/runtime/remote-access-port.ts'
import { installTspPane, type TspPane } from '../support/tsp-terminal-fixture.ts'
import { waitUntil } from '../support/tsp-runner-harness.ts'
import {
  WEB_LAYER_PREFIX as W,
  layerNodes,
  pickerNode,
  pickerProps,
  sendActivate,
  sendSelect,
  type WireNode,
} from '../support/tsp-picker-wire.ts'

type RemoteReadableRequest = WebAccessRequest & {
  readonly readRemoteAccessStatus?: () => Promise<RemoteAccessStatus | undefined>
}

const props = (pane: TspPane): Record<string, unknown> => pickerProps(pane, W)
const items = (pane: TspPane): Array<Record<string, unknown>> =>
  (props(pane).items ?? []) as Array<Record<string, unknown>>

function nodeText(entry: WireNode): string {
  if (typeof entry.p.text === 'string') return entry.p.text
  const spans = entry.p.spans
  if (!Array.isArray(spans)) return ''
  return spans.map(part => typeof part === 'string'
    ? part
    : String((part as { t?: unknown }).t ?? '')).join('')
}

function layerText(pane: TspPane): string {
  return layerNodes(pane, W).map(nodeText).join(' | ')
}

const silentDiag = { debug() {}, info() {}, warn() {}, error() {}, dispose() {} }

const LIVE_STATUS: RemoteAccessStatus = {
  bindHost: '192.168.1.5',
  port: 3081,
  listenOrigin: 'http://192.168.1.5:3081',
  publicUrl: '',
  trustedHosts: [],
  advertisedBaseUrl: 'http://192.168.1.5:3081/',
  reachability: 'lan-direct',
  webserverOverridden: false,
}

async function mounted(
  t: { after(fn: () => unknown): void },
  openOptions: { readonly status: WebAccessStatus; readonly remote: RemoteAccessStatus | 'error' | 'absent' },
) {
  const pane = installTspPane({ webPicker: true })
  t.after(() => pane.restore())
  const session = await connect({ timeout: 500, exitHooks: false })
  assert.ok(session)
  const renderer = mountTspRenderer(session, {
    copyVisual: async () => false,
    requestExit() {},
    onFatal: (error) => assert.fail(String(error)),
  })
  t.after(() => renderer.dispose())
  renderer.bindInput({
    exit() {},
    cancel() {},
    submit: () => assert.fail('the picker must capture Enter'),
    steer() {},
    pasteMedia: () => {},
    pastedPath: () => {},
    admitPastedPathDelivery: () => true, shouldRememberInput: () => true,
    noteUserInput() {},
    listContinuedQuestions: () => [],
    reopenContinuedQuestion: () => false,
    openModelPicker() {}, openModelQuick() {}, openSessionBrowser() {}, sessionBrowserAvailable: () => true,
    openTasksBrowserUi() {}, tasksBrowserUiAvailable: () => true,
  })
  const actions: Array<WebAccessActionId | 'details'> = []
  let current = true
  const open = (): WebAccessMenuHandle => {
    assert.ok(renderer.webPresentation, 'the web pane must expose the native /web presenter')
    const request: RemoteReadableRequest = {
      isCurrent: () => current,
      readStatus: async (): Promise<WebAccessReadOutcome> => ({ kind: 'status', status: openOptions.status }),
      act: (action) => { actions.push(action) },
      runOwned: (label, task, runOptions) =>
        runOwned(label, task, { ...runOptions, diag: silentDiag }),
      ...(openOptions.remote === 'absent' ? {} : {
        readRemoteAccessStatus: async () => {
          if (openOptions.remote === 'error') throw new Error('piTuiRemoteAccess is not mounted')
          return openOptions.remote === 'absent' ? undefined : openOptions.remote
        },
      }),
    }
    return renderer.webPresentation.open(request)
  }
  return {
    pane,
    renderer,
    actions,
    open,
    ready: async (handle: WebAccessMenuHandle) => {
      await waitUntil('web picker ready', () => props(pane).state === 'ready')
      await waitUntil('web remote status settled', () => {
        const detail = String(items(pane)[0]?.detail ?? '')
        if (openOptions.remote === 'error' || openOptions.remote === 'absent') {
          return detail.includes('127.0.0.1') || detail.includes('served by this Host')
        }
        return detail.includes(openOptions.remote.advertisedBaseUrl)
      })
      handle.setStatus({ kind: 'status', status: openOptions.status })
      await waitUntil('the requested status is committed', () => items(pane)[0]?.label === `Status: ${openOptions.status.state}`)
    },
    openDetails: async () => {
      sendSelect(pane, 'web-details', pickerNode(pane, W)!.id)
      await waitUntil('details row highlighted', () => props(pane).selected === 'web-details')
      sendActivate(pane, 'web-details', pickerNode(pane, W)!.id)
      await waitUntil('web details reading', () => layerText(pane).includes('Back to Web'))
    },
  }
}

test('the Details Host fact states the live LAN bind address from RemoteAccessPort.getStatus()', async (t) => {
  const h = await mounted({ after: t.onTestFinished }, { status: { state: 'enabled' }, remote: LIVE_STATUS })
  const handle = h.open()
  await h.ready(handle)
  const enabledDetail = String(items(h.pane)[0]?.detail ?? '')
  assert.match(enabledDetail, /being served by this Host at http:\/\/192\.168\.1\.5:3081\//u)
  await h.openDetails()
  const text = layerText(h.pane)
  assert.match(text, /192\.168\.1\.5:3081 · LAN direct/u, 'the live LAN bind address is stated')
  assert.doesNotMatch(text, /127\.0\.0\.1/u, 'the loopback assumption is gone for a live LAN Host')
  assert.doesNotMatch(text, /token=|SECRET/u, 'no launch URL/token enters the Reading')
  assert.deepEqual(h.actions, [], 'opening the Reading writes nothing')
  handle.close()
})

test('the Details Host fact brackets an IPv6 bind address with its port', async (t) => {
  const h = await mounted({ after: t.onTestFinished }, {
    status: { state: 'enabled' },
    remote: {
      ...LIVE_STATUS,
      bindHost: '::1',
      listenOrigin: 'http://[::1]:3081',
      advertisedBaseUrl: 'http://[::1]:3081/',
      reachability: 'local-only',
    },
  })
  const handle = h.open()
  await h.ready(handle)
  await h.openDetails()
  assert.match(layerText(h.pane), /\[::1\]:3081 · local-only/u)
  handle.close()
})

test('the Details Host fact states the live publicUrl and reachability', async (t) => {
  const remote: RemoteAccessStatus = {
    ...LIVE_STATUS,
    publicUrl: 'https://proxy.example/ui/',
    trustedHosts: ['proxy.example'],
    advertisedBaseUrl: 'https://proxy.example/ui/',
    reachability: 'public-url',
  }
  const h = await mounted({ after: t.onTestFinished }, { status: { state: 'enabled' }, remote })
  const handle = h.open()
  await h.ready(handle)
  await h.openDetails()
  const text = layerText(h.pane)
  assert.match(text, /https:\/\/proxy\.example\/ui\/ · public-url \(listener 192\.168\.1\.5:3081\)/u)
  assert.doesNotMatch(text, /127\.0\.0\.1/u)
  handle.close()
})

test('a Host without piTuiRemoteAccess keeps the historical loopback Details fallback', async (t) => {
  const h = await mounted({ after: t.onTestFinished }, { status: { state: 'enabled' }, remote: 'error' })
  const handle = h.open()
  await h.ready(handle)
  await h.openDetails()
  const text = layerText(h.pane)
  assert.match(text, /127\.0\.0\.1 \(this machine only; no LAN, proxy or SSH tunnel\)/u)
  assert.match(text, /being served by this Host on 127\.0\.0\.1\./u)
  handle.close()
})

test('a request without the optional reader also keeps the historical fallback', async (t) => {
  const h = await mounted({ after: t.onTestFinished }, { status: { state: 'enabled' }, remote: 'absent' })
  const handle = h.open()
  await h.ready(handle)
  await h.openDetails()
  const text = layerText(h.pane)
  assert.match(text, /127\.0\.0\.1 \(this machine only; no LAN, proxy or SSH tunnel\)/u)
  handle.close()
})
