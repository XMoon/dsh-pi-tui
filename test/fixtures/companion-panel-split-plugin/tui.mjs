/**
 * Companion panel split E2E fixture plugin: one interactive companion panel
 * plus a sessionless `/test-panel-open` command. The plugin runs only in the
 * main Client and records its lifecycle to DSH_TEST_PANEL_LOG as JSONL.
 */
import { appendFileSync } from 'node:fs'

const logPath = process.env.DSH_TEST_PANEL_LOG

function record(event, extra = {}) {
  if (logPath === undefined || logPath === '') return
  appendFileSync(logPath, `${JSON.stringify({ event, ...extra })}\n`, { mode: 0o600 })
}

function textView(text) {
  return { kind: 'text', spans: [{ text }] }
}

export const name = 'companion-panel-split-fixture'
export const inject = ['piTuiExtensions']

export function apply(ctx) {
  const service = ctx.piTuiExtensions
  if (service === undefined) return
  if (!service.api().capabilities.has('advanced.companion.panel')) return
  const companion = {
    registerPanel: (spec) => service._advancedRegisterCompanionPanel(spec),
    openPanel: (id, options) => service._advancedOpenCompanionPanel(id, options),
  }

  companion.registerPanel({
    id: 'release-notes',
    label: 'Release notes',
    description: 'Read-only release summary',
    slotClass: 'interactive',
    order: 10,
    create(panelCtx) {
      record('create', {
        mode: panelCtx.mode,
        width: panelCtx.width,
        height: panelCtx.height,
      })
      return {
        initialView: textView(`Panel ready ${panelCtx.mode}`),
        onResize(width, height) {
          record('resize', { width, height })
        },
        onInput(event) {
          if (event.kind !== 'key') return
          if (event.key.ctrl || event.key.alt || event.key.super) return
          if (event.key.key !== 'u') return
          record('input', { key: 'u' })
          panelCtx.update(textView('Panel updated by u'))
          record('update')
        },
        dispose() {
          record('dispose')
        },
      }
    },
  })

  service.registerCommand({
    id: 'companion-panel-split-open',
    name: 'test-panel-open',
    description: 'Open the test companion panel',
    sessionless: true,
    async handler() {
      const result = await companion.openPanel('release-notes')
      if (result.kind === 'failed') {
        return { kind: 'error', text: `Panel open failed: ${result.reason}` }
      }
      return { kind: 'success', text: `Panel ${result.kind}` }
    },
  })
}
