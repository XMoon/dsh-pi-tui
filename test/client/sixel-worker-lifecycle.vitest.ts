/**
 * The single SIXEL encode lane's failure and lifecycle
 * contract.
 *
 * These cases use the real encoder (real `sharp`, real worker) because the
 * claims are about ordering, ownership and recovery: a mocked pipeline could
 * not show that a cancelled job really releases the lane before the next one
 * starts.
 *
 * Deliberately NOT covered here, with the reason:
 * - codec crash: the pinned codec only fails on resource exhaustion, so no
 *   deterministic trigger exists through the public contract;
 * - output overflow (>8 MiB): the raster caps (800x600, 256 colors) bound the
 *   payload far below the 8 MiB guard, so the guard is unreachable by design.
 *
 * The worker DEADLINE is covered: for the first job only, the parent is made
 * blind to that worker's `message` and `exit` events, so a real worker produces
 * no observable answer before the deadline. That injects the fault at the port
 * boundary without touching production code or adding a test-only parameter.
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { setImmediate } from 'node:timers/promises'
import {
  SixelEncodeBusyError,
  SixelEncodeFailedError,
  SixelEncodeRejectedError,
  SixelEncoder,
} from '../../src/client/media/sixel/encode.ts'
import type { SixelRasterRequest } from '../../src/client/media/sixel/types.ts'
import { decodeSixel, pixelAt } from '../support/sixel-oracle.ts'

const CELL_WIDTH_PX = 10
const CELL_HEIGHT_PX = 20

/** Build a real PNG whose dominant color identifies the job. */
async function solidPng(red: number, green: number, blue: number, width = 40, height = 40): Promise<Uint8Array> {
  const { default: sharp } = await import('sharp')
  const rgba = new Uint8Array(width * height * 4)
  for (let index = 0; index < width * height; index += 1) {
    rgba[index * 4] = red
    rgba[index * 4 + 1] = green
    rgba[index * 4 + 2] = blue
    rgba[index * 4 + 3] = 255
  }
  return new Uint8Array(await sharp(Buffer.from(rgba), { raw: { width, height, channels: 4 } }).png().toBuffer())
}

function request(png: Uint8Array, signal: AbortSignal, overrides: Partial<SixelRasterRequest> = {}): SixelRasterRequest {
  return {
    png,
    cellWidthPx: CELL_WIDTH_PX,
    cellHeightPx: CELL_HEIGHT_PX,
    maxColumns: 8,
    maxRows: 4,
    cropTopRows: 0,
    backgroundRgb: 0x282c34,
    signal,
    ...overrides,
  }
}

test('concurrent requests return pixels from their own input', async () => {
  const encoder = new SixelEncoder()
  try {
    const red = await solidPng(255, 0, 0)
    const green = await solidPng(0, 255, 0)
    const blue = await solidPng(0, 0, 255)
    const signals = [new AbortController(), new AbortController(), new AbortController()]

    const results = await Promise.all([
      encoder.encode(request(red, signals[0]!.signal)),
      encoder.encode(request(green, signals[1]!.signal)),
      encoder.encode(request(blue, signals[2]!.signal)),
    ])

    assert.deepEqual(results.map(raster => pixelAt(decodeSixel(raster!.sequence), 0, 0)),
      [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]])
  } finally {
    await encoder.dispose()
  }
})

test('rejects a queued job on abort and still completes its neighbours', async () => {
  const encoder = new SixelEncoder()
  try {
    const red = await solidPng(255, 0, 0)
    const green = await solidPng(0, 255, 0)
    const blue = await solidPng(0, 0, 255)
    const abortedController = new AbortController()

    const first = encoder.encode(request(red, new AbortController().signal))
    const second = encoder.encode(request(green, abortedController.signal))
    const third = encoder.encode(request(blue, new AbortController().signal))

    abortedController.abort()

    await assert.rejects(() => second, SixelEncodeRejectedError)
    assert.notEqual(await first, null)
    assert.notEqual(await third, null)
  } finally {
    await encoder.dispose()
  }
})

test('aborting during preparation releases the lane for the next job', async () => {
  const encoder = new SixelEncoder()
  try {
    // A larger raster keeps the first job in flight long enough to cancel it.
    const big = await solidPng(200, 30, 30, 700, 500)
    const small = await solidPng(0, 0, 255, 20, 20)
    const activeController = new AbortController()

    const active = encoder.encode(request(big, activeController.signal, { maxColumns: 80, maxRows: 30 }))
    const following = encoder.encode(request(small, new AbortController().signal))

    activeController.abort()

    await assert.rejects(() => active, SixelEncodeRejectedError)
    const raster = await following
    assert.notEqual(raster, null)
    assert.deepEqual(pixelAt(decodeSixel(raster!.sequence), 0, 0), [0, 0, 255, 255])
  } finally {
    await encoder.dispose()
  }
})

test('reports a real overload instead of dropping work', async () => {
  const encoder = new SixelEncoder()
  try {
    const png = await solidPng(120, 120, 120, 24, 24)
    const pending: Promise<unknown>[] = []
    // 1 active + 16 queued is the documented bound; the next request must fail.
    for (let index = 0; index < 17; index += 1) {
      pending.push(encoder.encode(request(png, new AbortController().signal)))
    }
    await assert.rejects(() => encoder.encode(request(png, new AbortController().signal)), SixelEncodeBusyError)
    const outcomes = await Promise.allSettled(pending)
    assert.ok(outcomes.every(outcome => outcome.status === 'fulfilled' && outcome.value !== null),
      'every admitted request completes')
  } finally {
    await encoder.dispose()
  }
})

test('an already aborted request is rejected without an encoded raster', async () => {
  const encoder = new SixelEncoder()
  try {
    const png = await solidPng(255, 0, 0)
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(() => encoder.encode(request(png, controller.signal)), SixelEncodeRejectedError)
  } finally {
    await encoder.dispose()
  }
})

test('dispose cancels queued work, is idempotent, and refuses later encodes', async () => {
  const encoder = new SixelEncoder()
  const png = await solidPng(255, 255, 255)
  const active = assert.rejects(encoder.encode(request(png, new AbortController().signal)), SixelEncodeRejectedError)
  const queued = assert.rejects(encoder.encode(request(png, new AbortController().signal)), SixelEncodeRejectedError)

  await encoder.dispose()
  await encoder.dispose()

  await Promise.all([active, queued])
  await assert.rejects(() => encoder.encode(request(png, new AbortController().signal)), SixelEncodeRejectedError)
})

/**
 * Wait until the encoder has wired handlers onto a freshly constructed worker.
 * `#quantize` calls `worker.once(...)` immediately after `new Worker(...)`, so
 * this is a deterministic "a worker is alive right now" signal — unlike a sleep,
 * which loses the window under load.
 */
async function waitForWorker(created: unknown[]): Promise<void> {
  for (let attempt = 0; attempt < 20000 && created.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  assert.ok(created.length > 0, 'the encoder never constructed a worker')
}

test('the lane waits for the REAL worker termination before starting the next job', async () => {
  const workerThreads = await import('node:worker_threads')
  type Once = typeof workerThreads.Worker.prototype.once
  type Terminate = typeof workerThreads.Worker.prototype.terminate
  const originalOnce: Once = workerThreads.Worker.prototype.once
  const originalTerminate: Terminate = workerThreads.Worker.prototype.terminate
  const created: unknown[] = []
  const actualExit = Promise.withResolvers<void>()
  const releaseTermination = Promise.withResolvers<void>()
  const queuedControllers: AbortController[] = []
  let terminationReleased = false
  let successorStartedBeforeRelease = false

  workerThreads.Worker.prototype.once = function patchedOnce(
    this: InstanceType<typeof workerThreads.Worker>,
    event: string,
    listener: (...args: unknown[]) => void,
  ): InstanceType<typeof workerThreads.Worker> {
    if (!created.includes(this)) {
      if (created.length > 0 && !terminationReleased) successorStartedBeforeRelease = true
      created.push(this)
    }
    return originalOnce.call(this, event, listener)
  } as Once
  // Hold the actual termination promise at the external resource boundary.
  // The worker really exits; the lane must still await its shared completion.
  workerThreads.Worker.prototype.terminate = function patchedTerminate(
    this: InstanceType<typeof workerThreads.Worker>,
  ): Promise<number> {
    const actual = originalTerminate.call(this)
    if (this !== created[0]) return actual
    return actual.then(async (code) => {
      actualExit.resolve()
      await releaseTermination.promise
      return code
    })
  } as Terminate

  const encoder = new SixelEncoder()
  const big = await solidPng(180, 30, 30, 800, 600)
  const small = await solidPng(0, 0, 255, 20, 20)
  try {
    const controller = new AbortController()
    const active = assert.rejects(encoder.encode(request(big, controller.signal, { maxColumns: 80, maxRows: 30 })),
      SixelEncodeRejectedError)
    await waitForWorker(created)

    const following = encoder.encode(request(small, new AbortController().signal))
      .then(raster => ({ raster }), (error: unknown) => ({ error }))
    // Occupy the remaining queue slots. A prematurely released active lane
    // shifts the successor from the queue, admitting an extra request.
    const queued = Array.from({ length: 15 }, () => {
      const controller = new AbortController()
      queuedControllers.push(controller)
      return encoder.encode(request(small, controller.signal)).then(() => undefined, () => undefined)
    })
    controller.abort()

    await active
    await actualExit.promise
    // The exit event and its promise continuations have run before this turn.
    // The external termination completion remains explicitly held.
    await setImmediate()
    const extraController = new AbortController()
    queuedControllers.push(extraController)
    let refusal: unknown
    const extra = encoder.encode(request(small, extraController.signal)).then(
      () => undefined,
      error => { refusal = error },
    )
    await Promise.resolve()
    assert.ok(refusal instanceof SixelEncodeBusyError, 'no queue slot opens before termination settles')
    for (const queuedController of queuedControllers) queuedController.abort()
    await Promise.all([...queued, extra])
    terminationReleased = true
    releaseTermination.resolve()
    const result = await following
    assert.ok('raster' in result && result.raster, 'the following request succeeds')
    assert.deepEqual(pixelAt(decodeSixel(result.raster.sequence), 0, 0), [0, 0, 255, 255])
    assert.equal(successorStartedBeforeRelease, false)
  } finally {
    for (const controller of queuedControllers) controller.abort()
    releaseTermination.resolve()
    workerThreads.Worker.prototype.once = originalOnce
    workerThreads.Worker.prototype.terminate = originalTerminate
    await encoder.dispose()
  }
})

test('dispose rejects with the disposal error even after the worker started', async () => {
  const workerThreads = await import('node:worker_threads')
  type Once = typeof workerThreads.Worker.prototype.once
  type Terminate = typeof workerThreads.Worker.prototype.terminate
  const originalOnce: Once = workerThreads.Worker.prototype.once
  const originalTerminate: Terminate = workerThreads.Worker.prototype.terminate
  const created: unknown[] = []
  const terminatedWorkers: unknown[] = []

  workerThreads.Worker.prototype.once = function patchedOnce(
    this: InstanceType<typeof workerThreads.Worker>,
    event: string,
    listener: (...args: unknown[]) => void,
  ): InstanceType<typeof workerThreads.Worker> {
    if (!created.includes(this)) created.push(this)
    return originalOnce.call(this, event, listener)
  } as Once
  workerThreads.Worker.prototype.terminate = function patchedTerminate(
    this: InstanceType<typeof workerThreads.Worker>,
  ): Promise<number> {
    terminatedWorkers.push(this as unknown)
    return originalTerminate.call(this)
  } as Terminate

  const encoder = new SixelEncoder()
  const big = await solidPng(200, 40, 40, 800, 600)
  try {
    const pending = encoder.encode(
      request(big, new AbortController().signal, { maxColumns: 80, maxRows: 30 }),
    )
    // Handler first: disposal settles the request synchronously.
    const outcome = pending.then(
      () => 'resolved' as const,
      (error: unknown) => error,
    )
    await waitForWorker(created)
    const liveWorker = created[0]

    await encoder.dispose()
    const result = await outcome
    assert.ok(
      result instanceof SixelEncodeRejectedError,
      `dispose must reject with the disposal error, got ${String(result)}`,
    )
    assert.ok(
      terminatedWorkers.includes(liveWorker),
      'dispose must have terminated the worker that was already running',
    )
  } finally {
    workerThreads.Worker.prototype.once = originalOnce
    workerThreads.Worker.prototype.terminate = originalTerminate
    await encoder.dispose()
  }
})

test('a concurrent second dispose waits for the same in-flight termination', async () => {
  const workerThreads = await import('node:worker_threads')
  type Once = typeof workerThreads.Worker.prototype.once
  type Terminate = typeof workerThreads.Worker.prototype.terminate
  const originalOnce: Once = workerThreads.Worker.prototype.once
  const originalTerminate: Terminate = workerThreads.Worker.prototype.terminate
  const created: unknown[] = []
  const actualExit = Promise.withResolvers<void>()
  const releaseTermination = Promise.withResolvers<void>()

  workerThreads.Worker.prototype.once = function patchedOnce(
    this: InstanceType<typeof workerThreads.Worker>,
    event: string,
    listener: (...args: unknown[]) => void,
  ): InstanceType<typeof workerThreads.Worker> {
    if (!created.includes(this)) created.push(this)
    return originalOnce.call(this, event, listener)
  } as Once
  workerThreads.Worker.prototype.terminate = function patchedTerminate(
    this: InstanceType<typeof workerThreads.Worker>,
  ): Promise<number> {
    const actual = originalTerminate.call(this)
    return actual.then(async (code) => {
      actualExit.resolve()
      await releaseTermination.promise
      return code
    })
  } as Terminate

  const encoder = new SixelEncoder()
  const big = await solidPng(200, 40, 40, 800, 600)
  try {
    const pending = encoder.encode(
      request(big, new AbortController().signal, { maxColumns: 80, maxRows: 30 }),
    )
    const outcome = pending.then(
      () => 'resolved' as const,
      (error: unknown) => error,
    )
    await waitForWorker(created)

    const first = encoder.dispose()
    const second = encoder.dispose()
    let completed = 0
    const completions = [first, second].map(disposal => disposal.then(() => { completed += 1 }))
    await actualExit.promise
    await setImmediate()
    assert.equal(completed, 0, 'neither disposer completes while termination is held')
    releaseTermination.resolve()
    await Promise.all(completions)
    assert.equal(completed, 2)
    const result = await outcome
    assert.ok(result instanceof SixelEncodeRejectedError, 'disposal must reject the request')
  } finally {
    releaseTermination.resolve()
    workerThreads.Worker.prototype.once = originalOnce
    workerThreads.Worker.prototype.terminate = originalTerminate
    await encoder.dispose()
  }
})

test('a worker that never replies fails the job at the deadline and frees the lane', { timeout: 15_000 }, async () => {
  const workerThreads = await import('node:worker_threads')
  type Once = typeof workerThreads.Worker.prototype.once
  type Terminate = typeof workerThreads.Worker.prototype.terminate
  const originalOnce: Once = workerThreads.Worker.prototype.once
  const originalTerminate: Terminate = workerThreads.Worker.prototype.terminate
  const created: unknown[] = []
  const terminations: { worker: unknown; resolved: boolean }[] = []
  // For the FIRST worker only, the parent is made blind to both its reply and
  // its exit, which is exactly the state the deadline exists for: a worker that
  // produced no observable answer. Nothing in production code changes.
  let silentWorker = true

  workerThreads.Worker.prototype.once = function patchedOnce(
    this: InstanceType<typeof workerThreads.Worker>,
    event: string,
    listener: (...args: unknown[]) => void,
  ): InstanceType<typeof workerThreads.Worker> {
    if (!created.includes(this)) created.push(this)
    if (silentWorker && (event === 'message' || event === 'exit')) return this
    return originalOnce.call(this, event, listener)
  } as Once
  workerThreads.Worker.prototype.terminate = function patchedTerminate(
    this: InstanceType<typeof workerThreads.Worker>,
  ): Promise<number> {
    const record = { worker: this as unknown, resolved: false }
    terminations.push(record)
    return originalTerminate.call(this).then((code) => {
      record.resolved = true
      return code
    })
  } as Terminate

  const encoder = new SixelEncoder()
  const slowPng = await solidPng(120, 40, 200, 400, 300)
  const nextPng = await solidPng(0, 0, 255, 20, 20)
  try {
    const startedAt = Date.now()
    // Handler first: the deadline rejection must not be an unhandled rejection.
    const outcome = encoder
      .encode(request(slowPng, new AbortController().signal, { maxColumns: 60, maxRows: 20 }))
      .then(
        () => 'resolved' as const,
        (error: unknown) => error,
      )
    await waitForWorker(created)
    const stuckWorker = created[0]
    silentWorker = false // every later worker behaves normally

    const result = await outcome
    const elapsed = Date.now() - startedAt
    assert.ok(
      result instanceof SixelEncodeFailedError,
      `a missed deadline must fail the request, got ${String(result)}`,
    )
    assert.match(String(result.message), /worker encode exceeded/i)
    assert.ok(elapsed >= 5000, `the deadline must really elapse, took ${elapsed} ms`)

    // The lane must be free only AFTER the stuck worker terminated.
    const next = await encoder.encode(request(nextPng, new AbortController().signal))
    assert.notEqual(next, null, 'the following job must succeed once the lane is released')
    const record = terminations.find((entry) => entry.worker === stuckWorker)
    assert.ok(record !== undefined, 'the timed-out job must terminate its own worker')
    assert.equal(record.resolved, true, 'the next job may only start after that termination finished')
  } finally {
    workerThreads.Worker.prototype.once = originalOnce
    workerThreads.Worker.prototype.terminate = originalTerminate
    await encoder.dispose()
  }
})
