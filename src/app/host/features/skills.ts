/**
 * Host-owned Skills invalidation stream.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/features/skills
 */

import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  PI_TUI_SKILLS_NAMESPACE,
  type PiTuiSkillsInvalidationFrame,
} from '../../../runtime/remote/pi-tui-skills-contract.ts'

export class PiTuiSkillsHostService extends TypertRemoteService {
  static readonly inject = ['typert', 'skills']

  private readonly activeWakes = new Set<() => void>()
  private disposed = false

  /** The live Host-side invalidation subscriptions (qualification evidence:
   *  a Client teardown must return this to its baseline, never accumulate). */
  get activeSubscriptions(): number {
    return this.activeWakes.size
  }

  constructor(ctx: Context) {
    super(ctx, PI_TUI_SKILLS_NAMESPACE)
    ctx.effect(() => () => {
      this.disposed = true
      for (const wake of [...this.activeWakes]) wake()
    }, 'pi-tui-skills-watchers')
  }

  async *watchInvalidations(signal: AbortSignal): AsyncGenerator<PiTuiSkillsInvalidationFrame> {
    signal.throwIfAborted()
    let pending = true
    let wake: (() => void) | undefined
    const notify = (): void => {
      pending = true
      const resume = wake
      wake = undefined
      resume?.()
    }
    const stopWaiting = (): void => {
      const resume = wake
      wake = undefined
      resume?.()
    }
    const unsubscribe = this.ctx.on('skills/change', notify)
    this.activeWakes.add(stopWaiting)
    signal.addEventListener('abort', stopWaiting, { once: true })
    try {
      while (!signal.aborted && !this.disposed) {
        if (!pending) await new Promise<void>(resolve => { wake = resolve })
        if (signal.aborted || this.disposed) return
        pending = false
        yield { kind: 'invalidated' }
      }
    } finally {
      signal.removeEventListener('abort', stopWaiting)
      unsubscribe()
      this.activeWakes.delete(stopWaiting)
    }
  }
}
