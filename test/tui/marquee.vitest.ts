import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { visibleWidth } from '@xmoon76/pi-tui'
import { SelectedMarquee } from '../../src/tui/components/marquee.ts'
import { singlePhysicalLine } from '../../src/tui/presentation/lines.ts'

afterEach(() => {
  vi.useRealTimers()
})

function setup() {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  const requestRender = vi.fn()
  const marquee = new SelectedMarquee({ requestRender })
  const render = (key = 'row', text = '0123456789abcdef', maxWidth = 8, selected = true) =>
    marquee.render({ key, text, maxWidth, selected })
  return { marquee, requestRender, render }
}

test('only a selected overflowing label animates through its full cycle', () => {
  const { marquee, requestRender, render } = setup()
  try {
    assert.equal(render('other', 'a very long label', 10, false).replace(/\x1b\[[0-9;]*m/g, ''), 'a very lo…')
    assert.equal(render('fit', 'short'), 'short')
    assert.equal(vi.getTimerCount(), 0)
    assert.equal(render(), '01234567')
    assert.equal(vi.getTimerCount(), 1)
    vi.advanceTimersByTime(799)
    assert.equal(requestRender.mock.calls.length, 0)
    assert.equal(render(), '01234567')
    vi.advanceTimersByTime(1)
    assert.equal(requestRender.mock.calls.length, 1)
    assert.equal(render(), '01234567')
    vi.advanceTimersByTime(250)
    assert.equal(requestRender.mock.calls.length, 2)
    assert.equal(render(), '12345678')
    vi.advanceTimersByTime(7 * 250)
    assert.equal(render(), '89abcdef')
    vi.advanceTimersByTime(699)
    assert.equal(render(), '89abcdef')
    vi.advanceTimersByTime(1)
    assert.equal(render(), '01234567')
    assert.equal(vi.getTimerCount(), 1)
  } finally {
    marquee.dispose()
  }
})

test('repaints of other rows do not postpone the selected label or its repaint deadline', () => {
  const { marquee, requestRender, render } = setup()
  try {
    render()
    for (let i = 0; i < 15; i++) {
      vi.advanceTimersByTime(50)
      render('other', 'other-row-label', 8, false)
      assert.equal(render(), '01234567')
      assert.equal(vi.getTimerCount(), 1)
    }
    vi.advanceTimersByTime(50)
    assert.equal(requestRender.mock.calls.length, 1)
    render()
    vi.advanceTimersByTime(250)
    assert.equal(requestRender.mock.calls.length, 2)
    assert.equal(render(), '12345678')
  } finally {
    marquee.dispose()
  }
})

test('a new selection owns a fresh pause; fitting selection, reset and disposal release the timer', () => {
  const { marquee, requestRender, render } = setup()
  try {
    render('a')
    vi.advanceTimersByTime(400)
    assert.equal(render('b'), '01234567')
    vi.advanceTimersByTime(400)
    assert.equal(requestRender.mock.calls.length, 0, 'old selection cannot repaint')
    vi.advanceTimersByTime(400)
    assert.equal(requestRender.mock.calls.length, 1)
    render('b')
    vi.advanceTimersByTime(250)
    assert.equal(render('b'), '12345678')
    assert.equal(render('fit', 'short'), 'short')
    assert.equal(vi.getTimerCount(), 0)
    render('c')
    marquee.reset()
    assert.equal(vi.getTimerCount(), 0)
    render('c')
    const before = requestRender.mock.calls.length
    assert.equal(vi.getTimerCount(), 1)
    marquee.dispose()
    assert.equal(vi.getTimerCount(), 0)
    vi.advanceTimersByTime(10_000)
    assert.equal(requestRender.mock.calls.length, before)
  } finally {
    marquee.dispose()
  }
})

test('clock movement between reads does not move an already scheduled repaint', () => {
  vi.useFakeTimers()
  let ticks = 0
  const requestRender = vi.fn()
  const marquee = new SelectedMarquee({ requestRender, now: () => ++ticks * 10 })
  try {
    marquee.render({ key: 'row', text: 'abcdefghijklmnop', maxWidth: 8, selected: true })
    // The observation clock advances by ten ms per read, while the timer
    // clock advances by ten ms between the two actual render calls.
    vi.advanceTimersByTime(10)
    marquee.render({ key: 'row', text: 'abcdefghijklmnop', maxWidth: 8, selected: true })
    vi.advanceTimersByTime(789)
    assert.equal(requestRender.mock.calls.length, 0)
    vi.advanceTimersByTime(1)
    assert.equal(requestRender.mock.calls.length, 1)
  } finally {
    marquee.dispose()
  }
})

test('cell-width windows preserve complete CJK and emoji graphemes', () => {
  const { marquee, render } = setup()
  try {
    const text = '中🙂'.repeat(20)
    const start = render('u', text, 6)
    assert.equal(start, '中🙂中')
    vi.advanceTimersByTime(800 + 250)
    const next = render('u', text, 6)
    assert.equal(visibleWidth(next), 6)
    assert.notEqual(next, start)
    assert.match(next, /^(?:中|🙂| )+$/u)
  } finally {
    marquee.dispose()
  }
})

test('singlePhysicalLine collapses a CR/LF run without trimming ordinary spaces', () => {
  assert.equal(singlePhysicalLine('first\r\nsecond\nthird\rfourth'), 'first second third fourth')
  assert.equal(singlePhysicalLine('a\r\n\r\n\nb'), 'a b')
  assert.equal(singlePhysicalLine('  padded  '), '  padded  ')
})

test('multiline labels use a single row and projection-equivalent text keeps the same cycle', () => {
  const { marquee, render } = setup()
  try {
    const text = 'first\r\nsecond\nthird\rfourth'
    assert.equal(render('fit', text, 40), 'first second third fourth')
    assert.equal(vi.getTimerCount(), 0)
    assert.equal(render('other', text, 10, false).replace(/\x1b\[[0-9;]*m/g, ''), 'first sec…')
    assert.equal(render('k', 'abcdefgh\nijkl'), 'abcdefgh')
    vi.advanceTimersByTime(800 + 250)
    assert.equal(render('k', 'abcdefgh ijkl'), 'bcdefgh ')
    vi.advanceTimersByTime(250)
    assert.equal(render('k', 'zzzzzzzz yyyy'), 'zzzzzzzz')
  } finally {
    marquee.dispose()
  }
})
