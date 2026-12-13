/**
 * Headless tests for the Ctrl+R history search source (history-search.ts):
 * scope semantics, legacy cwd recovery (Rules 1–3), case-insensitive
 * matching, ordering, dedupe and cancellation. The source is pure
 * filesystem — no terminal, no dsh services.
 * @module @xmoon76/dsh-pi-tui/history-search.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { testLifecycle, type TestLifecycle } from '../support/temp-lifecycle.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FileHistorySearchSource, HistorySearchContinuationError, HistorySearchContinuationStaleError, HistorySessionRecallReadError } from '../../src/client/history/search.ts'
import type { HistorySearchDebugStats, HistorySearchResult, HistoryScope } from '../../src/client/history/search.ts'
import { historyFilePath } from '../../src/client/history/store.ts'

function tempHome(life: TestLifecycle): string {
  return life.tempDir('pi-tui-history-search-')
}

/** Write a canonical history file for a cwd directly. */
function writeV2(home: string, cwd: string, rows: Array<{ content: string; ts: number | null; sessionId?: string; writeId?: string }>): void {
  const file = historyFilePath(home, cwd)
  mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true })
  const lines = rows.map(row => JSON.stringify({
    v: 2,
    content: row.content,
    cwd,
    ts: row.ts,
    ...(row.sessionId !== undefined ? { sessionId: row.sessionId } : {}),
    ...(row.writeId !== undefined ? { writeId: row.writeId } : {}),
  }))
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 })
}

function writeV1(home: string, cwd: string, rows: string[]): void {
  const file = historyFilePath(home, cwd)
  mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true })
  writeFileSync(file, rows.map(content => JSON.stringify({ content })).join('\n') + '\n', { mode: 0o600 })
}

function source(home: string, knownCwds?: Map<string, string>): FileHistorySearchSource {
  return new FileHistorySearchSource({ dshHome: home, knownCwds })
}

async function search(
  home: string,
  scope: HistoryScope,
  cwd: string,
  query: string,
  opts: { knownCwds?: Map<string, string>; signal?: AbortSignal; sessionId?: string } = {},
): Promise<HistorySearchResult[]> {
  const page = await source(home, opts.knownCwds).search({
    scope, cwd, sessionId: opts.sessionId, query, limit: 100, signal: opts.signal,
  })
  return page.results
}

test('current scope reads only the cwd file; v1 rows inherit the cwd', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV1(home, '/work/a', ['alpha', 'beta'])
  writeV1(home, '/work/b', ['gamma'])
  const results = await search(home, 'current', '/work/a', '')
  assert.equal(results.length, 2)
  assert.ok(results.every(row => row.cwd === '/work/a'), 'v1 rows inherit the effective cwd')
  // Legacy rows have no ts: within one file, newest row first (sourceIndex DESC).
  assert.equal(results[0]?.content, 'beta')
  assert.equal(results[1]?.content, 'alpha')
})

test('current scope with a query filters case-insensitively', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', [
    { content: '帮我检查\nNginx Reload', ts: 1 },
    { content: 'docker ps', ts: 2 },
  ])
  const results = await search(home, 'current', '/a', 'nginx')
  assert.equal(results.length, 1)
  assert.equal(results[0]?.content, '帮我检查\nNginx Reload')
  assert.deepEqual((await search(home, 'current', '/a', '检查')).map(row => row.content), ['帮我检查\nNginx Reload'])
})

test('all scope: a v2 row validates the file hash and its cwd inherits to v1 rows (Rule 1)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // One MIXED file: legacy rows first, then a v2 row that proves the hash.
  const file = historyFilePath(home, '/a')
  mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true })
  writeFileSync(file, [
    JSON.stringify({ content: 'legacy one' }),
    JSON.stringify({ content: 'legacy two' }),
    JSON.stringify({ v: 2, content: 'modern', cwd: '/a', ts: 5 }),
  ].join('\n') + '\n', { mode: 0o600 })
  const results = await search(home, 'all', '/nowhere', '')
  const legacy = results.find(row => row.content === 'legacy one')
  assert.ok(legacy !== undefined, 'legacy row survives the all-scope merge')
  assert.equal(legacy.cwd, '/a', 'legacy row inherits the file-proof cwd')
})

test('all scope: known-cwd hash map recovers a legacy-only file (Rule 2)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV1(home, '/legacy-dir', ['old prompt'])
  const known = new Map<string, string>()
  // The hash is derived from the file path (md5 of the cwd).
  known.set(historyFilePath(home, '/legacy-dir').split('/').pop()!.replace(/\.jsonl$/, ''), '/legacy-dir')
  const results = await search(home, 'all', '/nowhere', '', { knownCwds: known })
  assert.equal(results.length, 1)
  assert.equal(results[0]?.cwd, '/legacy-dir')
})

test('all scope: unresolved legacy rows are EXCLUDED (Rule 3 — no fabricated cwd)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV1(home, '/unknown', ['orphan prompt'])
  const results = await search(home, 'all', '/nowhere', '')
  assert.equal(results.length, 0, 'an unresolved legacy file must not show a fabricated cwd')
  // The same row remains findable in the CURRENT scope (its own file).
  const current = await search(home, 'current', '/unknown', '')
  assert.equal(current.length, 1)
  assert.equal(current[0]?.cwd, '/unknown')
})

test('all scope: knownCwds may be a RESOLVER — cwds learned after construction are immediately recoverable', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV1(home, '/later-dir', ['legacy in a later session'])
  // The resolver starts empty; the "session switch" adds the cwd AFTER
  // the source was constructed — the next search must see it (Rule 2 is
  // never a startup snapshot).
  const known = new Map<string, string>()
  const resolver = (): ReadonlyMap<string, string> => known
  const source = new FileHistorySearchSource({ dshHome: home, knownCwds: resolver })
  const before = await source.search({ scope: 'all', cwd: '/nowhere', query: '', limit: 100 })
  assert.equal(before.results.length, 0, 'unresolved before the cwd is known (Rule 3)')
  // The cwd joins the set later (a session created/switched).
  known.set(historyFilePath(home, '/later-dir').split('/').pop()!.replace(/\.jsonl$/, ''), '/later-dir')
  const after = await source.search({ scope: 'all', cwd: '/nowhere', query: '', limit: 100 })
  assert.equal(after.results.length, 1)
  assert.equal(after.results[0]?.cwd, '/later-dir', 'the resolver is read per search')
})

test('all scope: a v2 row whose cwd does NOT validate the file hash is not trusted', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // The FILE is md5('/a'); the v2 row claims '/b' (a moved directory or
  // a hand-edited row) — that cwd must never be trusted.
  const file = historyFilePath(home, '/a')
  mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true })
  writeFileSync(file, JSON.stringify({ v: 2, content: 'suspect', cwd: '/b', ts: 9 }) + '\n', { mode: 0o600 })
  // All scope: no v2 row validates the hash, no known-cwd map entry →
  // the file is unresolved, its rows are EXCLUDED (Rule 3), never shown
  // under a fabricated directory.
  const all = await search(home, 'all', '/nowhere', '')
  assert.equal(all.length, 0, 'an unvalidated v2 cwd must not surface in the all scope')
  // Current scope: the row still lives in THE current-directory file, so
  // it is displayable under the inherited effective cwd — not the
  // untrusted /b.
  const current = await search(home, 'current', '/a', '')
  assert.equal(current.length, 1)
  assert.equal(current[0]?.cwd, '/a', 'the inherited effective cwd replaces the unvalidated one')
})

test('all scope: an unvalidated v2 row inherits the file proof when one exists', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // The file is proven by row 1 (validating cwd '/a'); row 2's cwd
  // '/b' does not validate — it must NOT surface as /b.
  const file = historyFilePath(home, '/a')
  mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true })
  writeFileSync(file, [
    JSON.stringify({ v: 2, content: 'proven', cwd: '/a', ts: 5 }),
    JSON.stringify({ v: 2, content: 'suspect', cwd: '/b', ts: 6 }),
  ].join('\n') + '\n', { mode: 0o600 })
  const results = await search(home, 'all', '/nowhere', '')
  const suspect = results.find(row => row.content === 'suspect')
  assert.ok(suspect !== undefined, 'the row stays searchable')
  assert.equal(suspect.cwd, '/a', 'the unvalidated cwd degrades to the file proof, never /b')
})

test('current scope dedupes by content (newest wins)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', [
    { content: 'same', ts: 1 },
    { content: 'x', ts: 2 },
    { content: 'same', ts: 3 },
  ])
  const results = await search(home, 'current', '/a', '')
  const same = results.filter(row => row.content === 'same')
  assert.equal(same.length, 1, 'current dedupe keeps one row per content')
  assert.equal(same[0]?.ts, 3, 'the NEWEST occurrence wins')
})

test('all scope dedupes by (cwd, content) — the same prompt in two dirs stays two rows', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', [{ content: 'pnpm build', ts: 1 }, { content: 'pnpm build', ts: 3 }])
  writeV2(home, '/b', [{ content: 'pnpm build', ts: 2 }])
  const results = await search(home, 'all', '/nowhere', 'pnpm')
  assert.deepEqual(results.map(row => [row.cwd, row.ts]), [['/a', 3], ['/b', 2]], 'same-cwd duplicates collapse, but separate cwd identities survive')
})

test('an aborted search returns [] without partial results', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', [{ content: 'first', ts: 1 }])
  const controller = new AbortController()
  controller.abort()
  const results = await search(home, 'current', '/a', '', { signal: controller.signal })
  assert.deepEqual(results, [])
})

test('corrupt and unreadable files do not hide healthy search results', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', [{ content: 'healthy', ts: 1 }])
  // A corrupt file (not JSON) must not fail the whole search.
  writeFileSync(historyFilePath(home, '/corrupt'), 'not json\n', { mode: 0o600 })
  mkdirSync(join(home, 'user-history', 'broken.jsonl'))
  const results = await search(home, 'all', '/nowhere', '')
  assert.equal(results.length, 1)
  assert.equal(results[0]?.content, 'healthy')
})

test('limit caps the returned rows', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', [
    { content: 'one', ts: 1 },
    { content: 'two', ts: 2 },
    { content: 'three', ts: 3 },
  ])
  const limited = await source(home).search({ scope: 'current', cwd: '/a', query: '', limit: 2 })
  assert.equal(limited.results.length, 2)
  assert.equal(limited.results[0]?.content, 'three')
})

// ---------------------------------------------------------------------------
// Bounded recent-first scanning (the perf contract): global scan budget,
// mtime priority, page/continuation semantics, early exit, stats.
// ---------------------------------------------------------------------------

test('all scope shares one scan budget across mtime-ordered files but returns rows by timestamp', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', Array.from({ length: 100 }, (_, i) => ({ content: `a-${i}`, ts: i })))
  writeV2(home, '/b', Array.from({ length: 100 }, (_, i) => ({ content: `b-${i}`, ts: 100 + i })))
  const aFile = historyFilePath(home, '/a')
  const bFile = historyFilePath(home, '/b')
  const { utimesSync } = await import('node:fs')
  const old = new Date(Date.now() - 60_000)
  const newer = new Date(Date.now())
  utimesSync(bFile, old, old)
  utimesSync(aFile, newer, newer)
  const stats: HistorySearchDebugStats = { filesVisited: 0, physicalLinesScanned: 0, bytesRead: 0 }
  const src = new FileHistorySearchSource({ dshHome: home, scanLimit: 150, stats })
  const all = await src.search({ scope: 'all', cwd: '/nowhere', query: '', limit: 1000 })
  assert.equal(stats.physicalLinesScanned, 150)
  assert.deepEqual(all.results.map(row => row.content), [
    ...Array.from({ length: 50 }, (_, i) => `b-${99 - i}`),
    ...Array.from({ length: 100 }, (_, i) => `a-${99 - i}`),
  ], 'file mtime schedules the scan, but row timestamps determine the returned order')
  assert.equal(all.exhausted, false)
  assert.ok(all.continuation)
})

test('resultLimit and scanLimit are separate — a query never stops at 20 matches', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', Array.from({ length: 500 }, (_, i) => ({ content: `prompt-${i}`, ts: i })))
  const stats: HistorySearchDebugStats = { filesVisited: 0, physicalLinesScanned: 0, bytesRead: 0 }
  const src = new FileHistorySearchSource({ dshHome: home, scanLimit: 1000, stats })
  const page = await src.search({ scope: 'current', cwd: '/a', query: 'prompt', limit: 20 })
  assert.equal(page.results.length, 20)
  assert.equal(stats.physicalLinesScanned, 500, 'the scan ran to EOF, not to 20 matches')
  assert.equal(page.exhausted, false, 'the overflow still holds the unreported matches')
  assert.ok(page.continuation !== undefined)
})

test('a sparse query scans to the budget/EOF, not to the first matches', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  const rows = Array.from({ length: 6000 }, (_, i) => ({
    content: i % 350 === 0 ? `needle-${i}` : `filler-${i}`,
    ts: i,
  }))
  writeV2(home, '/a', rows)
  const stats: HistorySearchDebugStats = { filesVisited: 0, physicalLinesScanned: 0, bytesRead: 0 }
  const src = new FileHistorySearchSource({ dshHome: home, stats })
  const page = await src.search({ scope: 'current', cwd: '/a', query: 'needle', limit: 100 })
  // Needles in the newest 5000 rows (ts 1000..5999): 1050, 1400, ..., 5950.
  assert.equal(page.results.length, 15)
  assert.equal(stats.physicalLinesScanned, 5000, 'the scan ran to the budget, not to the matches')
  assert.equal(page.exhausted, false)
  assert.ok(page.continuation !== undefined)
})

test('an empty query stops early once this call has enough unique results', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', Array.from({ length: 10000 }, (_, i) => ({ content: `prompt-${i}`, ts: i })))
  const stats: HistorySearchDebugStats = { filesVisited: 0, physicalLinesScanned: 0, bytesRead: 0 }
  const src = new FileHistorySearchSource({ dshHome: home, scanLimit: 5000, stats })
  const page = await src.search({ scope: 'current', cwd: '/a', query: '', limit: 100 })
  assert.equal(page.results.length, 100)
  assert.ok(stats.physicalLinesScanned < 5000, `early exit did not trigger (scanned ${stats.physicalLinesScanned})`)
  assert.equal(page.exhausted, false)
  assert.ok(page.continuation !== undefined, 'older history remains reachable')
})

test('continuation pages resume without rescanning — no gaps, no duplicates', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  const rows = Array.from({ length: 12000 }, (_, i) => ({
    content: i % 400 === 0 ? `needle-${i}` : `filler-${i}`,
    ts: i,
  }))
  writeV2(home, '/a', rows)
  const stats: HistorySearchDebugStats = { filesVisited: 0, physicalLinesScanned: 0, bytesRead: 0 }
  const src = new FileHistorySearchSource({ dshHome: home, scanLimit: 5000, stats })
  const request = { scope: 'current' as const, cwd: '/a', query: 'needle', limit: 100 }
  const page1 = await src.search(request)
  const scanned1 = stats.physicalLinesScanned
  assert.equal(page1.results.length, 12, 'needles in rows 7000..11999')
  assert.equal(page1.exhausted, false)
  assert.ok(page1.continuation !== undefined)
  const { appendFileSync } = await import('node:fs')
  appendFileSync(historyFilePath(home, '/a'), JSON.stringify({ v: 2, content: 'needle-appended', cwd: '/a', ts: 12000 }) + '\n')
  const page2 = await src.search(request, page1.continuation)
  const scanned2 = stats.physicalLinesScanned
  assert.equal(page2.results.length, 13, 'needles in rows 2000..6999')
  assert.equal(page2.exhausted, false)
  assert.ok(page2.continuation !== undefined)
  const page3 = await src.search(request, page2.continuation)
  const scanned3 = stats.physicalLinesScanned
  assert.equal(page3.results.length, 5, 'needles in rows 0..1999')
  assert.equal(page3.exhausted, true)
  assert.equal(page3.continuation, undefined)
  // No rescan of the covered suffix: the three calls together scanned
  // exactly the file's 12000 rows (a rescan would exceed it).
  assert.equal(scanned1 + scanned2 + scanned3, 12000)
  // Merged pages: every needle exactly once, nothing missing.
  const merged = [...page1.results, ...page2.results, ...page3.results]
  assert.equal(merged.length, 30)
  assert.equal(new Set(merged.map(row => row.content)).size, 30, 'no duplicate rows across pages')
  assert.deepEqual(
    new Set(merged.map(row => row.content)),
    new Set(Array.from({ length: 30 }, (_, i) => `needle-${i * 400}`)),
    'no missing or appended rows across the original snapshot',
  )
  const fresh = await src.search(request)
  assert.equal(fresh.results[0]?.content, 'needle-appended', 'the matching appended row belongs to a fresh query')
})

test('page overflow is carried — no match is ever lost across pages', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // 100 rows, limit 10: a single batch collects far more than the page
  // can report — the overflow must drain on the following pages.
  writeV2(home, '/a', Array.from({ length: 100 }, (_, i) => ({ content: `prompt-${i}`, ts: i })))
  const src = new FileHistorySearchSource({ dshHome: home, scanLimit: 5000 })
  const request = { scope: 'current' as const, cwd: '/a', query: '', limit: 10 }
  const pages: HistorySearchResult[][] = []
  let continuation: import('../../src/client/history/search.ts').HistorySearchContinuation | undefined
  for (let i = 0; i < 20; i += 1) {
    const page = await src.search(request, continuation)
    pages.push(page.results)
    if (page.exhausted) break
    continuation = page.continuation
  }
  assert.equal(pages.length, 10)
  assert.deepEqual(pages.flat().map(row => row.content), Array.from({ length: 100 }, (_, index) => `prompt-${99 - index}`), 'every row is returned once in order')
})

test('a file fully scanned at the exact budget boundary is not re-scanned by the next page', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', Array.from({ length: 100 }, (_, i) => ({ content: `a-${i}`, ts: i })))
  writeV2(home, '/b', Array.from({ length: 100 }, (_, i) => ({ content: `b-${i}`, ts: 100 + i })))
  const stats: HistorySearchDebugStats = { filesVisited: 0, physicalLinesScanned: 0, bytesRead: 0 }
  const src = new FileHistorySearchSource({ dshHome: home, scanLimit: 100, stats })
  const request = { scope: 'all' as const, cwd: '/nowhere', query: 'zzz', limit: 100 }
  const page1 = await src.search(request)
  assert.equal(page1.exhausted, false)
  assert.ok(page1.continuation !== undefined)
  const page2 = await src.search(request, page1.continuation)
  assert.equal(stats.physicalLinesScanned, 100, 'page 2 scanned only file B — file A was not re-scanned')
  assert.equal(page2.exhausted, true)
})

test('all-scope pending rows survive across pages — a proof found on a later page recovers them', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // One validating v2 row (OLDEST) + 100 legacy v1 rows (newer): page 1
  // scans the v1 rows with no proof yet (all pending), page 2 finds the
  // proof — the pending rows from page 1 must still be recovered.
  const file = historyFilePath(home, '/a')
  mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true })
  const lines = [
    JSON.stringify({ v: 2, content: 'modern', cwd: '/a', ts: 5 }),
    ...Array.from({ length: 100 }, (_, i) => JSON.stringify({ content: `legacy-${i}` })),
  ]
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 })
  const src = new FileHistorySearchSource({ dshHome: home, scanLimit: 100 })
  const request = { scope: 'all' as const, cwd: '/nowhere', query: '', limit: 1000 }
  const page1 = await src.search(request)
  assert.equal(page1.results.length, 0, 'page 1 scanned only unresolved v1 rows')
  assert.equal(page1.exhausted, false)
  assert.ok(page1.continuation !== undefined)
  const page2 = await src.search(request, page1.continuation)
  const legacy = page2.results.filter(row => row.content.startsWith('legacy-'))
  assert.equal(legacy.length, 100, 'every pending legacy row is recovered by the later proof')
  assert.ok(legacy.every(row => row.cwd === '/a'), 'the recovered rows carry the proven cwd')
  assert.equal(page2.exhausted, true)
})

test('a knownCwds resolver update between pages recovers pending rows', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // 100 legacy v1 rows, no v2 proof anywhere: page 1 leaves them pending
  // (no proof in its window); the cwd becomes known BEFORE page 2 — the
  // resolver is read per search, so the pending rows must be recovered.
  writeV1(home, '/a', Array.from({ length: 100 }, (_, i) => `legacy-${i}`))
  const known = new Map<string, string>()
  const resolver = (): ReadonlyMap<string, string> => known
  const src = new FileHistorySearchSource({ dshHome: home, knownCwds: resolver, scanLimit: 50 })
  const request = { scope: 'all' as const, cwd: '/nowhere', query: '', limit: 1000 }
  const page1 = await src.search(request)
  assert.equal(page1.results.length, 0, 'page 1: no proof yet, all rows pending')
  assert.equal(page1.exhausted, false)
  assert.ok(page1.continuation !== undefined)
  // The cwd joins the set between pages (a session created/switched).
  known.set(historyFilePath(home, '/a').split('/').pop()!.replace(/\.jsonl$/, ''), '/a')
  const page2 = await src.search(request, page1.continuation)
  const legacy = page2.results.filter(row => row.content.startsWith('legacy-'))
  assert.equal(legacy.length, 100, 'the resolver update recovers the pending rows')
  assert.ok(legacy.every(row => row.cwd === '/a'), 'the recovered rows carry the proven cwd')
  assert.equal(page2.exhausted, true)
})

test('a newer occurrence found on a later page is re-reported (cross-page replacement)', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // File A (newest mtime) holds 'shared' at ts=1; file B (older mtime)
  // holds the same content at ts=100. Page 1 reports A's occurrence;
  // page 2 finds the NEWER one — the replacement must be re-reported so
  // the merged pages, re-deduped, equal the full-scan (newest-wins) set.
  writeV2(home, '/a', [{ content: 'shared', ts: 1, sessionId: 'ses_a' }])
  writeV2(home, '/b', [{ content: 'shared', ts: 100, sessionId: 'ses_a' }])
  const bFile = historyFilePath(home, '/b')
  const { utimesSync } = await import('node:fs')
  const old = new Date(Date.now() - 60_000)
  utimesSync(bFile, old, old) // /b is the OLDER mtime — scanned second
  const src = new FileHistorySearchSource({ dshHome: home, scanLimit: 1 })
  const request = { scope: 'session' as const, cwd: '/a', sessionId: 'ses_a', query: '', limit: 100 }
  const page1 = await src.search(request)
  assert.equal(page1.results.length, 1)
  assert.equal(page1.results[0]?.ts, 1, 'page 1 reports file A\'s occurrence')
  assert.ok(page1.continuation !== undefined)
  const page2 = await src.search(request, page1.continuation)
  assert.deepEqual(page2.results.map(row => [row.content, row.ts, row.cwd]), [['shared', 100, '/b']],
    'a newer occurrence of the SAME Session/content key is re-reported')
  assert.equal(page2.exhausted, true)
})

test('a fresh continuation file (exact budget boundary) still gets its knownCwds proof', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // File A (100 v2 rows) is fully scanned exactly at the budget; the
  // continuation's first file is the unscanned legacy-only file B, whose
  // cwd is known via the resolver — its rows must NOT be discarded.
  writeV2(home, '/a', Array.from({ length: 100 }, (_, i) => ({ content: `a-${i}`, ts: i })))
  writeV1(home, '/b', Array.from({ length: 50 }, (_, i) => `legacy-${i}`))
  // Pin the scan order: /a must be the newest mtime (scanned first and
  // fully consumed at the exact budget boundary) — without this the two
  // writes can land in different milliseconds and flip the order.
  const aFile = historyFilePath(home, '/a')
  const bFile = historyFilePath(home, '/b')
  const { utimesSync } = await import('node:fs')
  const old = new Date(Date.now() - 60_000)
  const newer = new Date(Date.now())
  utimesSync(bFile, old, old)
  utimesSync(aFile, newer, newer)
  const known = new Map<string, string>()
  known.set(historyFilePath(home, '/b').split('/').pop()!.replace(/\.jsonl$/, ''), '/b')
  const src = new FileHistorySearchSource({ dshHome: home, knownCwds: known, scanLimit: 100 })
  const request = { scope: 'all' as const, cwd: '/nowhere', query: '', limit: 1000 }
  const page1 = await src.search(request)
  assert.equal(page1.exhausted, false)
  assert.ok(page1.continuation !== undefined)
  const page2 = await src.search(request, page1.continuation)
  const legacy = page2.results.filter(row => row.content.startsWith('legacy-'))
  assert.equal(legacy.length, 50, 'the fresh continuation file is recovered via knownCwds')
  assert.ok(legacy.every(row => row.cwd === '/b'), 'the recovered rows carry the proven cwd')
  assert.equal(page2.exhausted, true)
})

test('a file shrunk under a continuation cursor is a stale-continuation error, not a silent skip', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', Array.from({ length: 300 }, (_, i) => ({ content: `p-${i}`, ts: i })))
  const src = new FileHistorySearchSource({ dshHome: home, scanLimit: 100 })
  const request = { scope: 'current' as const, cwd: '/a', query: 'zzz', limit: 100 }
  const page1 = await src.search(request)
  assert.equal(page1.exhausted, false)
  assert.ok(page1.continuation !== undefined)
  // Truncate the file: the cursor's byte positions are gone — the
  // continuation must NOT silently report exhausted and drop the rest.
  const file = historyFilePath(home, '/a')
  const { truncateSync } = await import('node:fs')
  truncateSync(file, 0)
  await assert.rejects(
    src.search(request, page1.continuation),
    (error: unknown) => error instanceof HistorySearchContinuationStaleError,
  )
})

// ---------------------------------------------------------------------------
// Session scope: eligibility, filtering
// order, dedupe, continuation and cwd isolation.
// ---------------------------------------------------------------------------

test('a continuation rejects a different request context', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/a', Array.from({ length: 1000 }, (_, i) => ({ content: `p-${i}`, ts: i, sessionId: 'ses_a' })))
  const src = new FileHistorySearchSource({ dshHome: home, scanLimit: 100 })
  const request = { scope: 'session' as const, cwd: '/a', sessionId: 'ses_a', query: 'zzz', limit: 100 }
  const page = await src.search(request)
  assert.ok(page.continuation !== undefined)
  for (const changed of [{ sessionId: 'ses_b' }, { query: 'different' }, { scope: 'all' as const }, { cwd: '/b' }, { limit: 50 }]) {
    await assert.rejects(src.search({ ...request, ...changed }, page.continuation), HistorySearchContinuationError)
  }
})

test('session scope searches EVERY cwd file for the exact session id', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // One Session submitted from three working directories; each row lives in
  // its own cwd-hashed file but carries the same sessionId.
  writeV2(home, '/ws/a', [
    { content: 'A1 from a', ts: 100, sessionId: 'ses_a' },
    { content: 'distractor from B in file a', ts: 150, sessionId: 'ses_b' },
  ])
  writeV2(home, '/ws/b', [
    { content: 'B1 from b', ts: 200, sessionId: 'ses_a' },
    { content: 'sessionless from b', ts: 250 },
    { content: 'unmatched prompt', ts: 260, sessionId: 'ses_a' },
  ])
  writeV2(home, '/ws/c', [{ content: 'C1 from c', ts: 300, sessionId: 'ses_a' }])
  writeV1(home, '/ws/legacy', ['legacy from a different file'])

  const session = await search(home, 'session', '/ws/a', 'from', { sessionId: 'ses_a' })
  assert.deepEqual(session.map(row => row.content), ['C1 from c', 'B1 from b', 'A1 from a'],
    'all three cwd files are searched; other sessions/sessionless/v1 never leak in')
  assert.ok(session.every(row => row.sessionId === 'ses_a'))
  assert.deepEqual(session.map(row => row.cwd), ['/ws/c', '/ws/b', '/ws/a'],
    'each result reports its REAL directory, never the open-time request cwd')

  // Current directory stays the ONE open-time cwd file (all trusted rows, any
  // session, v1 included) — the session fix must not widen this scope.
  const current = await search(home, 'current', '/ws/a', '')
  assert.deepEqual(new Set(current.map(row => row.content)), new Set(['A1 from a', 'distractor from B in file a']),
    'Current directory reads only the live cwd file')
  assert.ok(current.every(row => row.cwd === '/ws/a'))

  // All directories stays the pre-existing cross-file, cwd-proofed scope.
  const all = await search(home, 'all', '/ws/nowhere', '')
  assert.ok(all.some(row => row.content === 'C1 from c' && row.cwd === '/ws/c'))
  assert.ok(all.some(row => row.content === 'B1 from b' && row.cwd === '/ws/b'))
  assert.ok(all.some(row => row.content === 'A1 from a' && row.cwd === '/ws/a'))
  assert.ok(!all.some(row => row.content === 'legacy from a different file'),
    'an unresolved v1-only file stays excluded from All (Rule 3)')
})

test('session scope dedupes by content ACROSS files — the newest session occurrence wins', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/ws/a', [{ content: 'same prompt', ts: 5, sessionId: 'ses_a' }, { content: 'same prompt', ts: 10, sessionId: 'ses_a' }])
  writeV2(home, '/ws/b', [{ content: 'same prompt', ts: 20, sessionId: 'ses_a' }])
  const session = await search(home, 'session', '/ws/a', '', { sessionId: 'ses_a' })
  assert.equal(session.length, 1, 'session scope keeps ONE row per content across all files')
  assert.equal(session[0]?.ts, 20)
  assert.equal(session[0]?.cwd, '/ws/b', 'the winner reports the file it actually came from')
})

test('session scope returns content with cwd=null when the file carries no trusted cwd proof', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // The file is keyed by md5('/ws/x'), but its rows claim '/ws/y' — the hash
  // does not validate, and no known-cwd map entry exists. The session row is
  // still the requested session and MUST stay searchable; its directory is
  // honestly unknown (never the open-time request cwd).
  const file = historyFilePath(home, '/ws/x')
  mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true })
  writeFileSync(file, JSON.stringify({ v: 2, content: 'unprovable cwd row', cwd: '/ws/y', ts: 7, sessionId: 'ses_a' }) + '\n', { mode: 0o600 })
  const results = await search(home, 'session', '/ws/open-time', '', { sessionId: 'ses_a' })
  assert.deepEqual(results.map(row => row.content), ['unprovable cwd row'])
  assert.equal(results[0]?.cwd, null, 'no trusted proof => null, never the request cwd')
})

test('session continuation shares the scan budget across files and excludes foreign rows', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  const dirs = ['/ws/a', '/ws/b', '/ws/c']
  for (const [dirIndex, dir] of dirs.entries()) {
    writeV2(home, dir, Array.from({ length: 100 }, (_, index) => ({
      content: `needle-${dirIndex}-${index}`,
      ts: dirIndex * 1000 + index,
      sessionId: index % 2 === 0 ? 'ses_a' : 'ses_b',
    })))
  }
  // Make the scan order deterministic: /ws/a newest mtime, then /ws/b, /ws/c.
  const { utimesSync } = await import('node:fs')
  const now = Date.now()
  utimesSync(historyFilePath(home, '/ws/a'), new Date(now), new Date(now))
  utimesSync(historyFilePath(home, '/ws/b'), new Date(now - 10_000), new Date(now - 10_000))
  utimesSync(historyFilePath(home, '/ws/c'), new Date(now - 20_000), new Date(now - 20_000))
  const stats: HistorySearchDebugStats = { filesVisited: 0, physicalLinesScanned: 0, bytesRead: 0 }
  const src = new FileHistorySearchSource({ dshHome: home, scanLimit: 150, stats })
  const request = { scope: 'session' as const, cwd: '/ws/a', sessionId: 'ses_a', query: 'needle', limit: 100 }
  const page1 = await src.search(request)
  assert.equal(stats.physicalLinesScanned, 150, 'the budget is GLOBAL across files, never per file')
  assert.equal(stats.filesVisited, 2, 'file A was consumed fully, file B was cut at the shared budget')
  assert.equal(page1.exhausted, false)
  assert.ok(page1.continuation !== undefined)
  const contents = [...page1.results.map(row => row.content)]
  let continuation: import('../../src/client/history/search.ts').HistorySearchContinuation | undefined = page1.continuation
  let pages = 1
  while (continuation !== undefined) {
    const page = await src.search(request, continuation)
    pages += 1
    assert.ok(pages <= 5, 'the continuation must terminate')
    contents.push(...page.results.map(row => row.content))
    continuation = page.exhausted ? undefined : page.continuation
  }
  assert.equal(contents.length, 150)
  assert.deepEqual(new Set(contents), new Set(dirs.flatMap((_, dirIndex) => Array.from({ length: 50 }, (_, i) => `needle-${dirIndex}-${i * 2}`))), 'all and only the requested Session rows appear once')
})

// ---------------------------------------------------------------------------
// Cold session recall reader (readSessionRecall): the ↑/↓ hydration seed.
// A DIFFERENT read contract from search(): no content dedupe, no 5000-line
// search window, all cwd files, newest 100 by stored ts.
// ---------------------------------------------------------------------------

test('the cold session reader returns this Session\'s rows from every cwd, newest first, without dedupe', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/ws/a', [
    { content: 'A1', ts: 100, sessionId: 'ses_a' },
    { content: 'A1', ts: 200, sessionId: 'ses_a', writeId: 'w-a2' },
  ])
  writeV2(home, '/ws/b', [{ content: 'B1', ts: 300, sessionId: 'ses_a', writeId: 'w-b1' }])
  writeV2(home, '/ws/c', [{ content: 'A1', ts: 400, sessionId: 'ses_a', writeId: 'w-c1' }])
  const strangerFile = historyFilePath(home, '/ws/stranger')
  mkdirSync(strangerFile.slice(0, strangerFile.lastIndexOf('/')), { recursive: true })
  writeFileSync(strangerFile, [
    JSON.stringify({ v: 2, content: 'other session row', cwd: '/ws/stranger', ts: 500, sessionId: 'ses_b' }),
    JSON.stringify({ v: 2, content: 'sessionless row', cwd: '/ws/stranger', ts: 600 }),
    JSON.stringify({ content: 'legacy v1 row' }),
  ].join('\n') + '\n', { mode: 0o600 })
  const seed = await new FileHistorySearchSource({ dshHome: home }).readSessionRecall('ses_a')
  assert.deepEqual(seed.entries, ['A1', 'B1', 'A1', 'A1'])
  assert.deepEqual(seed.writeIds, ['w-c1', 'w-b1', 'w-a2', undefined])
})

test('search and cold recall order equal timestamps by file and offset and keep unknown time last', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/ws/a', [
    { content: 'a older', ts: 50, sessionId: 'ses_a' },
    { content: 'a newer', ts: 50, sessionId: 'ses_a' },
    { content: 'a unknown', ts: null, sessionId: 'ses_a' },
    { content: 'negative ts', ts: -5, sessionId: 'ses_a' },
    { content: 'zero ts', ts: 0, sessionId: 'ses_a' },
  ])
  writeV2(home, '/ws/b', [{ content: 'b same ts', ts: 50, sessionId: 'ses_a' }])
  const seed = await new FileHistorySearchSource({ dshHome: home }).readSessionRecall('ses_a')
  const aFile = historyFilePath(home, '/ws/a')
  const bFile = historyFilePath(home, '/ws/b')
  const firstFile = aFile.localeCompare(bFile) < 0 ? 'a' : 'b'
  const expected = [...(firstFile === 'a' ? ['a newer', 'a older', 'b same ts'] : ['b same ts', 'a newer', 'a older']), 'zero ts', 'negative ts', 'a unknown']
  assert.deepEqual(seed.entries, expected)
  const session = await search(home, 'session', '/ws/a', '', { sessionId: 'ses_a' })
  assert.deepEqual(session.map(row => row.content), expected, 'search and recall independently use timestamp/file/offset order, with unknown time last')
})

test('the cold session reader keeps only the globally newest 100 session rows', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // 120 rows spread across three cwds; ts is global across them.
  for (const [index, dir] of ['/ws/a', '/ws/b', '/ws/c'].entries()) {
    writeV2(home, dir, Array.from({ length: 40 }, (_, row) => ({
      content: `row-${index * 40 + row}`,
      ts: index * 40 + row,
      sessionId: 'ses_a',
    })))
  }
  const seed = await new FileHistorySearchSource({ dshHome: home, scanLimit: 10 }).readSessionRecall('ses_a')
  assert.deepEqual(seed.entries, Array.from({ length: 100 }, (_, index) => `row-${119 - index}`), 'cold recall is not restricted to the ordinary search budget')
})

test('the cold session reader treats a missing history directory as empty', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  const seed = await new FileHistorySearchSource({ dshHome: home }).readSessionRecall('ses_a')
  assert.deepEqual(seed, { entries: [], writeIds: [] })
})

test('the cold session reader reports a global enumeration failure instead of pretending empty', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  // `user-history` is a REGULAR FILE: readdir fails with ENOTDIR, not ENOENT.
  writeFileSync(join(home, 'user-history'), 'not a directory', { mode: 0o600 })
  const diagnostics: import('../../src/client/history/search.ts').HistorySourceDiagnostic[] = []
  const source = new FileHistorySearchSource({ dshHome: home, diagnostics: event => diagnostics.push(event) })
  await assert.rejects(
    source.readSessionRecall('ses_a'),
    (error: unknown) => error instanceof HistorySessionRecallReadError,
  )
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]?.kind, 'session-recall-global-failure')
})

test('a per-file cold-read failure is isolated and recorded; other files still seed', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/ws/a', [{ content: 'good row', ts: 1, sessionId: 'ses_a' }])
  // A DIRECTORY named *.jsonl: stat succeeds, opening/reading it fails.
  mkdirSync(join(home, 'user-history', 'broken.jsonl'), { recursive: true })
  const diagnostics: import('../../src/client/history/search.ts').HistorySourceDiagnostic[] = []
  const seed = await new FileHistorySearchSource({ dshHome: home, diagnostics: event => diagnostics.push(event) })
    .readSessionRecall('ses_a')
  assert.deepEqual(seed.entries, ['good row'])
  assert.ok(diagnostics.some(event => event.kind === 'session-recall-partial-file'),
    'the partial read is recorded, never reported as complete coverage')
})

test('readSessionRecall honours an abort signal with an AbortError', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = tempHome(life)
  writeV2(home, '/ws/a', [{ content: 'row', ts: 1, sessionId: 'ses_a' }])
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    new FileHistorySearchSource({ dshHome: home }).readSessionRecall('ses_a', controller.signal),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  )
})
