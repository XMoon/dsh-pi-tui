import { wrapTextWithAnsi } from '@xmoon76/pi-tui'
import { sanitizeDisplayText } from './terminal-text.ts'
import { color } from '../theme/runtime.ts'

export type DaemonSetupAction = 'install-enable' | 'install-only' | 'autostart'
export type DaemonSetupChoice = DaemonSetupAction | 'keep' | 'later'
export type DaemonSetupCapability =
  | { readonly profile: string; readonly choices: readonly { readonly id: DaemonSetupChoice; readonly label: string }[]; readonly risk: readonly string[] }
  | { readonly reason: string }
export type DaemonSetupStep =
  | { readonly verb: 'install' | 'enable'; readonly outcome: 'reported'; readonly result: {
    readonly code: number
    readonly stdout: string
    readonly stderr: string
  } }
  | { readonly verb: 'install' | 'enable'; readonly outcome: 'unknown' }
  | { readonly verb: 'install' | 'enable'; readonly outcome: 'not-attempted'; readonly reason: string }
export type DaemonSetupConfirm = (choice: DaemonSetupAction, settle: (steps: readonly DaemonSetupStep[]) => void) => void

/** Both setup surfaces project the same native results, never a second
 * manager status or an inference from the selected choice. */
export function daemonSetupResultLines(steps: readonly DaemonSetupStep[], width: number): string[] {
  const content: string[] = []
  const line = (text: string, paint = color.text): void => {
    for (const record of sanitizeDisplayText(text).split('\n')) {
      for (const part of wrapTextWithAnsi(record, width)) content.push(paint(part))
    }
  }
  for (const step of steps) {
    const verb = step.verb === 'install' ? 'Install' : 'Enable'
    if (step.outcome === 'reported') {
      line(`${verb}: ${step.result.code === 0 ? 'completed' : 'not confirmed'} (code ${step.result.code})`, step.result.code === 0 ? color.textStrong : color.error)
      if (step.result.stdout.trim() !== '') line(step.result.stdout.trim())
      if (step.result.stderr.trim() !== '') line(step.result.stderr.trim(), color.textDim)
    } else {
      line(`${verb}: ${step.outcome === 'unknown' ? 'outcome not confirmed' : 'not attempted · ' + step.reason}`, color.warning)
    }
  }
  line('The current Host is unchanged.', color.textDim)
  return content
}
