import fs from 'node:fs'
import type { Diag } from './diagnostics.ts'

/** Name the current entry thread without rewriting the OS command line.
 * A procfs write failure is diagnostic, not a startup admission condition. */
export function nameLinuxMainThread(
  name: 'xmdsh-host' | 'xmdsh-client',
  diag: Pick<Diag, 'warn'>,
): void {
  if (process.platform !== 'linux') return
  try {
    fs.writeFileSync('/proc/thread-self/comm', name)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (typeof code !== 'string') throw error
    diag.warn(`Linux thread naming unavailable (${code})`, { code })
  }
}
