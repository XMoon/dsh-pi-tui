import type { Terminal } from '@xmoon76/pi-tui'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from './virtual-terminal.ts'
import { createAppLifecycleGuard } from './app-lifecycle-guard.ts'

export function createRenderingHarness() {
  const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
  function startApp(width = 100, height = 24): { vt: VirtualTerminal; app: TuiApp } {
    const vt = new VirtualTerminal(width, height)
    const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
    app.start()
    startedApps.add(app)
    return { vt, app }
  }

  async function viewport(vt: VirtualTerminal): Promise<string> {
    await vt.waitForRender()
    return vt.getViewport().join('\n')
  }
  /** A started app whose terminal writes are recorded (protocol queries included). */
  function startAppWithWrites(width = 100, height = 24): { vt: VirtualTerminal; app: TuiApp; writes: string[] } {
    const vt = new VirtualTerminal(width, height)
    const writes: string[] = []
    const spy = new Proxy(vt, {
      get(target, prop) {
        if (prop === 'write') {
          return (data: string): void => { writes.push(data); target.write(data) }
        }
        const value = Reflect.get(target, prop)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as unknown as Terminal
    const app = new TuiApp(spy, { onSubmit: () => {}, onExit: () => {} })
    app.start()
    startedApps.add(app)
    return { vt, app, writes }
  }
  /** Pin the image protocol for one ordinary (non-image) app construction: an
   *  ambient SIXEL handle would turn the report-triggered observation's first call
   *  into the §4.4 drain and consume this test's reply. The real drain path is
   *  covered by the SIXEL integration suite. */
  /** Send an SGR primary-button press+release (1-based coords) at a screen row. */
  function clickCell(vt: { sendInput: (data: string) => void }, x: number, y: number): void {
    vt.sendInput(`\x1b[<0;${x + 1};${y + 1}M`)
    vt.sendInput(`\x1b[<0;${x + 1};${y + 1}m`)
  }

  return { startedApps, disposeStartedApps, startApp, viewport, startAppWithWrites, clickCell }
}
