import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { DirectJobObservationPort } from '../../../src/runtime/direct/job-observation-direct.ts'
import type { JobObservedSnapshot } from '../../../src/runtime/job-observation-port.ts'
import { createDiag } from '../../../src/runtime/process/diagnostics.ts'

const diag = createDiag({ filePath: undefined, stderrLevel: 'off' })

type JobFrame = {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly status: string
  readonly progress?: string
  readonly detail?: string
  readonly output: { readonly earliest: number; readonly total: number }
}

type Frame =
  | { readonly type: 'opened'; readonly job: JobFrame; readonly from: number }
  | { readonly type: 'output'; readonly chunks: readonly { text: string; gapBefore?: true }[]; readonly next: number; readonly lossy?: true }
  | { readonly type: 'status'; readonly job: JobFrame }

function observe(frames: readonly Frame[], failure?: Error) {
  const snapshots: JobObservedSnapshot[] = []
  const port = new DirectJobObservationPort({
    get: () => ({
      follow: () => (async function* () {
        for (const frame of frames) yield frame
        if (failure !== undefined) throw failure
      })(),
    }),
  }, diag)
  const close = port.open('s1', 'job-1', snapshot => snapshots.push(snapshot))
  return { snapshots, close }
}

const job = (overrides: Partial<JobFrame> = {}): JobFrame => ({
  id: 'job-1', kind: 'bash', label: 'build', status: 'running',
  output: { earliest: 0, total: 0 }, ...overrides,
})

test('Direct maps the live tail and terminal settlement without losing gap evidence', async () => {
  const { snapshots, close } = observe([
    { type: 'opened', job: job(), from: 0 },
    { type: 'output', chunks: [{ text: 'line one\n' }], next: 9 },
    { type: 'output', chunks: [{ text: 'line two\n', gapBefore: true }], next: 18, lossy: true },
    { type: 'status', job: job({ status: 'completed', detail: 'exit 0' }) },
  ])
  try {
    await vi.waitFor(() => assert.equal(snapshots.at(-1)?.settled, true))
    assert.deepEqual(snapshots[1], {
      jobId: 'job-1', kind: 'bash', label: 'build', status: 'running',
      text: 'line one\n', gapBefore: false, settled: false,
    })
    assert.deepEqual(snapshots.at(-1), {
      jobId: 'job-1', kind: 'bash', label: 'build', status: 'completed',
      detail: 'exit 0', text: 'line one\nline two\n', gapBefore: true, settled: true,
    })
  } finally {
    close()
  }
})

test('Direct keeps the retained output and running status when follow fails', async () => {
  const { snapshots, close } = observe([
    { type: 'opened', job: job({ output: { earliest: 4096, total: 8192 } }), from: 4096 },
    { type: 'output', chunks: [{ text: 'retained tail' }], next: 8192 },
  ], new Error('stream broke'))
  try {
    await vi.waitFor(() => assert.equal(snapshots.at(-1)?.error, 'stream broke'))
    assert.deepEqual(snapshots.at(-1), {
      jobId: 'job-1', kind: 'bash', label: 'build', status: 'running',
      text: 'retained tail', gapBefore: true, settled: false, error: 'stream broke',
    })
  } finally {
    close()
  }
})

test('closing the observer aborts the official stream and ignores a late frame', async () => {
  const waiting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  let signal: AbortSignal | undefined
  const controller = {
    follow: (_request: unknown, ownerSignal: AbortSignal) => (async function* () {
      signal = ownerSignal
      try {
        yield { type: 'opened', job: job(), from: 0 }
        waiting.resolve()
        await release.promise
        // Deliberately deliver one frame already in flight after cancellation.
        yield { type: 'output', chunks: [{ text: 'late' }], next: 4 }
      } finally {
        finished.resolve()
      }
    })(),
  }
  const port = new DirectJobObservationPort({ get: () => controller }, diag)
  const seen: JobObservedSnapshot[] = []
  const close = port.open('s', 'job-1', snapshot => seen.push(snapshot))
  try {
    await waiting.promise
    assert.equal(seen.length, 1)
    close()
    close()
    assert.equal(signal?.aborted, true)
    release.resolve()
    await finished.promise
    assert.equal(seen.length, 1, 'a retired observer must not publish the late frame')
  } finally {
    close()
    release.resolve()
  }
})

test('a missing jobController service fails loud', () => {
  const port = new DirectJobObservationPort({ get: () => undefined }, diag)
  assert.throws(() => port.open('s', 'j', () => {}), /jobController service unavailable/)
})

test('a registry get throw is a proven not-found and never reaches kill', async () => {
  const kill = vi.fn()
  const port = new DirectJobObservationPort({ get: () => ({
    get: () => { throw new Error('job job-1 belongs to another session') },
    kill,
  }) }, diag)
  assert.deepEqual(await port.stop('s1', 'job-1'), { kind: 'not-found' })
  assert.equal(kill.mock.calls.length, 0, 'a no-longer-visible row must not be killed')
})

test('a registry kill throw is a proven refusal', async () => {
  const port = new DirectJobObservationPort({ get: () => ({
    get: () => ({}),
    kill: () => { throw new Error('the producer refused cancellation') },
  }) }, diag)
  assert.deepEqual(await port.stop('s1', 'job-1'), {
    kind: 'rejected',
    message: 'the producer refused cancellation',
  })
})

test('stop fails loud when the local Job registry is absent', async () => {
  const port = new DirectJobObservationPort({ get: () => undefined }, diag)
  await assert.rejects(port.stop('s1', 'job-1'), /jobs service unavailable/)
})
