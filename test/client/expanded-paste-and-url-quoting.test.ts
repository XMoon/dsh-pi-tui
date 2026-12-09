/** URL launcher and fullscreen selection boundaries. */

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'node:test'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { openerFor } from '../../src/client/url/open.ts'
import { TranscriptFolder } from '../../src/transcript.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'


/** Re-vendor lifecycle follow-up P3: every TuiApp constructed in this file
 * is disposed after each test — the process slot (the vendored fork
 * keybindings are process-global) is released only by the FINAL dispose,
 * never by stop() (see src/tui/process-slot.ts). */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

test('openerFor carries hostile Windows URLs only as Base64 data through system PowerShell EncodedCommand', () => {
  const hostile = 'https://example.com/?a=1&b=%26&c="quoted"'
  const { command, args } = openerFor(hostile, 'win32', 'D:\\AltRoot')
  assert.equal(command, 'D:\\AltRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.deepEqual(args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
  assert.equal(args.length, 5)
  assert.match(args[4]!, /^[A-Za-z0-9+/]+={0,2}$/u, 'the EncodedCommand payload must be Base64-only')
  const script = Buffer.from(args[4]!, 'base64').toString('utf16le')
  const urlData = /FromBase64String\('([A-Za-z0-9+/]+={0,2})'\)/u.exec(script)?.[1]
  assert.ok(urlData !== undefined, 'the fixed script must carry one Base64 data literal')
  assert.equal(Buffer.from(urlData, 'base64').toString('utf8'), hostile)
  assert.ok(!script.includes(hostile), 'the raw URL must not become PowerShell source')
  assert.ok(!script.includes('&'), 'query metacharacters must not enter the fixed script')
  assert.ok(script.endsWith('Start-Process -FilePath $url -ErrorAction Stop'), 'the fixed script must request the default handler and fail truthfully')
  assert.throws(() => openerFor(hostile, 'win32', ''), /system root is unavailable/u)
  assert.throws(() => openerFor(hostile, 'win32', 'D:AltRoot'), /system root is unavailable/u)
})

test('openerFor passes the URL through on unix platforms', () => {
  assert.deepEqual(openerFor('https://example.com/x', 'darwin'), { command: 'open', args: ['https://example.com/x'] })
  assert.deepEqual(openerFor('https://example.com/x', 'linux'), { command: 'xdg-open', args: ['https://example.com/x'] })
})

test('fullscreen FOCUS_OUT with an active approval still cleans the selection and reaches app-level listeners (X036 × X043)', async () => {
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  const folder = new TranscriptFolder()
  folder.apply([
    { type: 'user/message', surfaceOp: 'append', seq: SessionSeq(0), time: 1_700_000_000_000, data: { id: MessageId('m1'), role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } } as SessionEvent,
    { type: 'assistant/message', surfaceOp: 'append', seq: SessionSeq(1), time: 1_700_000_000_001, data: { stream: [], turn: 0, step: 0, message: { id: MessageId('m2'), role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'alpha\nbeta' }] } } } as SessionEvent,
  ])
  app.setTranscript(folder.messages())
  app.setFullscreen(true)
  await vt.waitForRender()
  // An app-level listener registered AFTER the host router and the
  // viewport listener: the viewport listener deliberately does NOT
  // consume FOCUS reports, so this listener must still receive them.
  const alt = (app as unknown as { fullscreen: { addInputListener(listener: (data: string) => unknown): void } }).fullscreen
  assert.ok(alt !== undefined, 'fullscreen must be live')
  const focusReports: string[] = []
  alt.addInputListener((data: string) => { focusReports.push(data) })
  // Start an ACTIVE drag selection (press + drag, NO release).
  vt.sendInput('\x1b[<0;1;1M')
  vt.sendInput('\x1b[<32;10;5M')
  await vt.waitForRender()
  const selection = (app as unknown as {
    fullscreen: {
      selectionPressActive: boolean
      selectionAnchor: unknown
      selectionFocus: unknown
    }
  }).fullscreen
  assert.equal(selection.selectionPressActive, true, 'precondition: the drag selection must be active')
  assert.ok(selection.selectionAnchor !== undefined, 'precondition: the selection must have an anchor')
  // An approval is active: its key handler consumes EVERY key — without
  // the FOCUS pass-through it would starve the viewport listener of the
  // report and leave the selection active after focus loss.
  const decision = app.showApprovalPrompt({ toolName: 'bash' })
  await vt.waitForRender()
  vt.sendInput('\x1b[O') // FOCUS_OUT
  await vt.waitForRender()
  assert.equal(selection.selectionPressActive, false, 'FOCUS_OUT must cancel the active selection even under an approval')
  assert.equal(selection.selectionAnchor, undefined, 'the selection anchor must be cleared')
  assert.equal(selection.selectionFocus, undefined, 'the selection focus must be cleared')
  assert.ok(focusReports.includes('\x1b[O'), 'the FOCUS_OUT report must reach app-level listeners')
  vt.sendInput('n')
  assert.equal(await decision, 'rejected')
  app.stop()
})
