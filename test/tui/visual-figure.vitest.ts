/**
 * The inline published-visual figure: its action row, its selected device, its
 * painted cell geometry and its SVG thumbnail pixel-body eligibility.
 *
 * Evidence level: a component render. The press/release owner, the leased
 * viewer and the clipboard sink are proven by the TuiApp integration suites.
 * @module @xmoon76/dsh-pi-tui/tui/visual-figure.test
 */

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import sharp from 'sharp'
import { resetCapabilitiesCache, setCapabilities } from '@xmoon76/pi-tui'
import { SvgRasterLoader } from '../../src/client/media/svg/raster-loader.ts'
import type { ChartFact } from '../../src/domain/visual/chart.ts'
import type { PublishedVisual } from '../../src/domain/visual/publication.ts'
import { admitSvg, type SvgAdmissionOk } from '../../src/domain/visual/svg-admission.ts'
import { VisualFigureComponent } from '../../src/tui/components/transcript/visual-figure.ts'
import { color } from '../../src/tui/theme/runtime.ts'

const PNG = await sharp({ create: { width: 640, height: 320, channels: 3, background: '#3b82f6' } }).png().toBuffer()

const SVG_SOURCE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 32">'
  + '<rect width="64" height="32" fill="#3b82f6"/>'
  + '<text x="4" y="20" font-size="12" fill="#ffffff">Gateway</text></svg>'

const REF = `sv2_${'a'.repeat(20)}`

const CHART: ChartFact = {
  version: 1,
  type: 'chart',
  kind: 'bars',
  title: 'Request latency',
  unit: 'ms',
  series: [{ label: 'p50', value: 42 }, { label: 'p99', value: 70 }],
}

function chartPublication(): PublishedVisual {
  return {
    ref: REF,
    turn: 0,
    step: 1,
    stepStartSeq: 5,
    callSeq: 6,
    resultSeq: 7,
    callId: 'present-chart',
    source: {
      ref: REF,
      type: 'chart',
      title: CHART.title,
      turn: 0,
      step: 0,
      stepStartSeq: 1,
      callSeq: 2,
      resultSeq: 3,
      callId: 'chart-source',
      chart: CHART,
      svg: undefined,
      svgSource: undefined,
      svgAdmissionWidth: undefined,
    },
  }
}

function svgPublication(): PublishedVisual {
  const admission = admitSvg(SVG_SOURCE)
  if (!admission.ok) throw new Error('fixture SVG must be admissible')
  return {
    ref: REF,
    turn: 0,
    step: 1,
    stepStartSeq: 5,
    callSeq: 6,
    resultSeq: 7,
    callId: 'present-svg',
    source: {
      ref: REF,
      type: 'svg',
      title: 'Service topology',
      turn: 0,
      step: 0,
      stepStartSeq: 1,
      callSeq: 2,
      resultSeq: 3,
      callId: 'svg-source',
      chart: undefined,
      svg: {
        version: 1,
        type: 'svg',
        title: 'Service topology',
        description: 'Gateway -> App -> Database',
        digest: 'digest-svg',
        bytes: SVG_SOURCE.length,
      },
      svgSource: SVG_SOURCE,
      svgAdmissionWidth: 64,
      svgAdmission: admission,
    },
  }
}

function stripSgr(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/gu, '')
}

function figureOf(
  publication: PublishedVisual,
  overrides: Partial<ConstructorParameters<typeof VisualFigureComponent>[0]> = {},
): VisualFigureComponent {
  return new VisualFigureComponent({
    publication,
    selected: () => false,
    paint: text => color.textDim(text),
    requestRender: () => {},
    onCopy: () => {},
    ...overrides,
  })
}

test('the chart figure keeps the exact values and appends one full Copy Data action row', () => {
  const figure = figureOf(chartPublication())
  const lines = figure.render(80)
  const painted = stripSgr(lines.join('\n'))
  assert.ok(painted.includes('Request latency') && painted.includes('42 ms') && painted.includes('70 ms'), painted)
  const actionRow = lines.findIndex(line => stripSgr(line).includes('Copy Data'))
  assert.ok(actionRow > lines.findIndex(line => stripSgr(line).includes('Request latency')),
    'the action row follows the existing chart body')
  const hits = figure.paintedHitMap(80)
  assert.ok(hits !== undefined)
  assert.equal(hits.height, lines.length)
  assert.deepEqual(hits.actions, [{ action: 'copy', row: actionRow, startCol: 0, endCol: 9 }])
  assert.equal(stripSgr(lines[actionRow]!).slice(0, 9), 'Copy Data')
  figure.dispose()
})

test('the SVG figure keeps description + actions, and only an ACTUAL pixel body becomes a View cell', async () => {
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  try {
    const seenAdmissions: Array<SvgAdmissionOk | undefined> = []
    const loader = new SvgRasterLoader(async (_source, options) => {
      seenAdmissions.push(options.admission)
      return {
        png: PNG,
        base64: PNG.toString('base64'),
        widthPx: 640,
        heightPx: 320,
      }
    })
    let views = 0
    const figure = figureOf(svgPublication(), {
      onView: () => { views += 1 },
      svgLoader: loader,
      svgTheme: { fallbackColor: text => text },
      svgAdmissionWidth: 640,
    })
    const loading = figure.render(100)
    const loadingPainted = stripSgr(loading.join('\n'))
    assert.ok(loadingPainted.includes('Service topology') && loadingPainted.includes('Gateway -> App -> Database'))
    assert.ok(loadingPainted.includes('View') && loadingPainted.includes('Copy SVG'))
    const loadingHits = figure.paintedHitMap(100)
    assert.ok(loadingHits !== undefined)
    assert.equal(loadingHits.thumbnailBody, undefined, 'a loading placeholder is not a pixel body')
    assert.equal(loadingHits.actions.length, 2)
    const loadingActions = loadingHits.actions.map(hit => stripSgr(loading[hit.row]!).slice(hit.startCol, hit.endCol))
    assert.deepEqual(loadingActions, ['View', 'Copy SVG'])

    let ready: string[] = []
    await vi.waitFor(() => { ready = figure.render(100); assert.ok(figure.paintedHitMap(100)?.thumbnailBody) })
    assert.deepEqual(seenAdmissions, [admitSvg(SVG_SOURCE)],
      'the figure/thumbnail chain forwards the publication admission to the rasterizer')
    const readyHits = figure.paintedHitMap(100)
    assert.ok(readyHits !== undefined && readyHits.thumbnailBody !== undefined,
      'the ready Kitty render registers its real pixel body')
    const body = readyHits.thumbnailBody!
    assert.ok(body.startRow < body.endRow)
    assert.ok(body.endCol > 0)
    assert.ok(ready[body.startRow]!.startsWith('\x1b_G'), 'the body starts at the anchored Kitty sequence')
    assert.equal(views, 0, 'a render alone never opens the viewer')
    figure.dispose()
    loader.dispose()
  } finally {
    resetCapabilitiesCache()
  }
})

test('without a Kitty surface the SVG figure keeps description and actions but registers no pixel body', () => {
  setCapabilities({ images: null, trueColor: true, hyperlinks: false })
  try {
    const loader = new SvgRasterLoader(async () => {
      throw new Error('the fallback path must not raster')
    })
    const figure = figureOf(svgPublication(), {
      onView: () => {},
      svgLoader: loader,
      svgTheme: { fallbackColor: text => text },
      svgAdmissionWidth: 640,
    })
    const lines = figure.render(44)
    const painted = stripSgr(lines.join('\n'))
    assert.ok(painted.includes('Service topology') && painted.includes('View') && painted.includes('Copy SVG'))
    const hits = figure.paintedHitMap(44)
    assert.ok(hits !== undefined)
    assert.equal(hits.thumbnailBody, undefined)
    // Both actions still have a complete, distinct hit cell at the 44-column
    // floor (the frozen matrix requires each to remain clickable).
    const spans = hits.actions.map(hit => ({
      label: stripSgr(lines[hit.row]!).slice(hit.startCol, hit.endCol),
      start: hit.startCol,
      end: hit.endCol,
    }))
    assert.deepEqual(spans.map(span => span.label), ['View', 'Copy SVG'])
    assert.ok(spans.every(span => span.end > span.start))
    figure.dispose()
    loader.dispose()
  } finally {
    resetCapabilitiesCache()
  }
})

test('the selected device is a painted word and shifts the action cells by its visible width', () => {
  const normal = figureOf(chartPublication())
  normal.render(80)
  const normalHits = normal.paintedHitMap(80)
  assert.ok(normalHits !== undefined)
  assert.equal(stripSgr(normal.render(80).join('\n')).includes('[Selected]'), false)

  const selected = figureOf(chartPublication(), { selected: () => true })
  const lines = selected.render(80)
  const painted = stripSgr(lines.join('\n'))
  assert.ok(painted.includes('[Selected]'), painted)
  assert.ok(painted.includes('Copy Data'))
  const hits = selected.paintedHitMap(80)
  assert.ok(hits !== undefined)
  assert.deepEqual(hits.actions, [{ action: 'copy', row: hits.actions[0]!.row, startCol: 11, endCol: 20 }])
  const row = stripSgr(lines[hits.actions[0]!.row]!)
  assert.equal(row.slice(0, 10), '[Selected]')
  assert.equal(row.slice(11, 20), 'Copy Data')
  normal.dispose()
  selected.dispose()
})

test('a narrow action row drops whole labels instead of painting half a button', () => {
  // `Copy SVG` is dropped before `View`; both survive at the 44-column floor.
  const wide = figureOf(svgPublication(), { onView: () => {} })
  assert.equal(wide.paintedHitMap(44), undefined, 'no hit geometry before the first paint')
  wide.render(44)
  const floor = wide.paintedHitMap(44)
  assert.ok(floor !== undefined)
  assert.deepEqual(floor.actions.map(hit => hit.action), ['view', 'copy'])
  wide.dispose()

  const narrow = figureOf(svgPublication(), { onView: () => {} })
  const lines = narrow.render(12)
  const painted = stripSgr(lines.join('\n')).split('\n')
  const actionRow = painted.find(line => line.includes('View'))
  assert.ok(actionRow !== undefined, 'View remains reachable at an extreme width')
  assert.equal(painted.some(line => line.includes('Copy SVG')), false,
    'the lower-priority label is dropped whole, never truncated into a partial hit')
  const hits = narrow.paintedHitMap(12)
  assert.ok(hits !== undefined)
  assert.deepEqual(hits.actions.map(hit => hit.action), ['view'])
  narrow.dispose()
})

// ── PR-4B: the narrow-width matrix for the SVG figure ─────────────────────

test('the narrow-width matrix keeps description/actions clickable and pixel bodies only from real grants', async () => {
  setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
  try {
    const loader = new SvgRasterLoader(async () => ({
      png: PNG,
      base64: PNG.toString('base64'),
      widthPx: 640,
      heightPx: 320,
    }))
    const figure = figureOf(svgPublication(), {
      onView: () => {},
      svgLoader: loader,
      svgTheme: { fallbackColor: text => text },
      svgAdmissionWidth: 640,
    })
    // The PR-4B grant matrix: 1..2 cannot paint (no pixel width after the
    // 2-cell margins); 3..41 paint real pixels inside the grant; >=42 keeps
    // the previous placement. The first render at each width drives the load,
    // the second paints from the settled derivative (the same contract the
    // transcript uses). Whole-segment degradation may drop the title and the
    // action labels truncate to the grant, but the description text survives
    // wherever the wrap can carry it (from 3 columns up).
    for (const width of [1, 2, 3, 8, 12, 20, 30, 41, 42, 43, 80]) {
      figure.render(width)
      let lines = figure.render(width)
      if (width > 2) await vi.waitFor(() => { lines = figure.render(width); assert.ok(figure.paintedHitMap(width)?.thumbnailBody) })
      const hits = figure.paintedHitMap(width)
      assert.ok(hits !== undefined, `width ${width}: the figure paints a hit map`)
      const painted = stripSgr(lines.join('\n'))
      if (width >= 3) {
        // The description survives wherever its words fit the wrap: at the
        // narrow floor the wrap splits long words, so assert on a fragment.
        const needle = width >= 12 ? 'Gateway' : width >= 8 ? 'Gatew' : 'Gat'
        assert.ok(painted.includes(needle),
          `width ${width}: the description survives (${needle})`)
      }
      const actionLabels = hits.actions.map(hit => stripSgr(lines[hit.row]!).slice(hit.startCol, hit.endCol))
      assert.ok(
        actionLabels.every(label => label.length > 0 && !label.includes('\n')),
        `width ${width}: every painted action cell is a complete word`,
      )
      const body = hits.thumbnailBody
      if (width <= 2) {
        assert.equal(body, undefined, `width ${width}: no pixel body below the margin budget`)
      } else {
        assert.ok(body !== undefined && body.endCol > 0 && body.endCol <= width - 2,
          `width ${width}: the pixel body is real and inside the width-2 margins: ${JSON.stringify(body)}`)
        const bodyLine = lines[body.startRow] ?? ''
        assert.ok(/^\x1b_G/.test(bodyLine), `width ${width}: the body starts at an anchored Kitty APC`)
      }
    }
    figure.dispose()
    loader.dispose()
  } finally {
    resetCapabilitiesCache()
  }
})
