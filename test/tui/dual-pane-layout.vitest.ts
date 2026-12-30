import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  DETAIL_PROSE_MAX_WIDTH,
  DETAIL_READABLE_MAX_WIDTH,
  DUAL_PANE_GUTTER,
  elasticDualListWidth,
} from '../../src/tui/presentation/dual-pane-layout.ts'

const PLUGINS = {
  minListWidth: 30,
  maxListWidth: 70,
  minDetailWidth: 36,
  ratio: 0.42,
  gutter: DUAL_PANE_GUTTER,
} as const

const WORKBENCH = {
  minListWidth: 34,
  maxListWidth: 68,
  minDetailWidth: 36,
  ratio: 0.42,
  gutter: DUAL_PANE_GUTTER,
} as const

test('shared detail readable caps stay at the accepted 88/96 cells', () => {
  assert.equal(DUAL_PANE_GUTTER, 2)
  assert.equal(DETAIL_READABLE_MAX_WIDTH, 88)
  assert.equal(DETAIL_PROSE_MAX_WIDTH, 96)
})

test('elastic dual list width follows the accepted width table', () => {
  const widths = [34, 76, 100, 120, 160, 200, 240] as const
  assert.deepEqual(widths.map(width => elasticDualListWidth(width, PLUGINS)), [16, 31, 41, 49, 66, 70, 70])
  assert.deepEqual(widths.map(width => elasticDualListWidth(width, WORKBENCH)), [16, 34, 41, 49, 66, 68, 68])
})

test('elastic dual list width is monotonic and preserves the detail floor from 76 cells', () => {
  for (const options of [PLUGINS, WORKBENCH]) {
    let previous = 0
    for (let width = 34; width <= 240; width += 1) {
      const listWidth = elasticDualListWidth(width, options)
      assert.ok(listWidth >= previous, `width ${String(width)} regressed from ${String(previous)} to ${String(listWidth)}`)
      assert.ok(listWidth >= 1 && listWidth <= options.maxListWidth)
      if (width >= 76) {
        assert.ok(width - DUAL_PANE_GUTTER - listWidth >= options.minDetailWidth,
          `width ${String(width)} left only ${String(width - DUAL_PANE_GUTTER - listWidth)} detail cells`)
      }
      previous = listWidth
    }
  }
})
