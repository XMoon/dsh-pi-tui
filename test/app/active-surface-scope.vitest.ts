import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  createActiveSurfaceScope,
  resolveActiveSurfaceWriterTarget,
  type ActiveSideScopeSource,
} from '../../src/app/bootstrap/active-surface-scope.ts'
import {
  SessionScopeSupersededError,
  type LiveSessionScope,
  type SessionScope,
} from '../../src/app/session/scope.ts'

function setup() {
  const mainLive = { sessionId: 'main-1' } as unknown as LiveSessionScope
  const mainScope = mainLive as SessionScope
  let mainCurrent = true
  let sideActive = false
  let sideScope: LiveSessionScope | undefined
  const calls: string[] = []
  const side: ActiveSideScopeSource = {
    isActive: () => sideActive,
    ownsScope: scope => sideActive && sideScope === scope,
    isScopeCurrent: scope => sideActive && sideScope === scope,
    captureLiveScope: () => sideActive ? sideScope : undefined,
    withScopeWriter: async <T,>(scope: LiveSessionScope, task: () => Promise<T> | T): Promise<T> => {
      if (!sideActive || sideScope !== scope) throw new SessionScopeSupersededError()
      calls.push(`side:writer:${scope.sessionId}`)
      return await task()
    },
    interrupt: async () => {
      if (!sideActive) throw new SessionScopeSupersededError()
      calls.push(`side:interrupt:${sideScope!.sessionId}`)
      return { kind: 'committed', value: undefined }
    },
  }
  const active = createActiveSurfaceScope({
    side: () => sideActive ? side : undefined,
    mainScope: {
      capture: () => mainScope,
      captureLive: () => mainLive,
      isCurrent: scope => mainCurrent && (scope === mainLive || scope === mainScope),
    },
    requireMainLiveScope: () => {
      if (!mainCurrent) throw new Error('main not live')
      calls.push('main:require')
      return mainLive
    },
    main: {
      withWriter: async (scope, task) => {
        if (!mainCurrent || (scope !== mainLive && scope !== mainScope)) throw new SessionScopeSupersededError()
        calls.push(`main:writer:${scope.sessionId}`)
        return await task()
      },
      interrupt: async scope => {
        if (!mainCurrent || (scope !== mainLive && scope !== mainScope)) throw new SessionScopeSupersededError()
        calls.push(`main:interrupt:${scope.sessionId}`)
        return { kind: 'committed', value: undefined }
      },
    },
  })
  const sideScopeOf = (id: string): LiveSessionScope => {
    const scope = { sessionId: id } as unknown as LiveSessionScope
    sideScope = scope
    return scope
  }
  return {
    active,
    mainLive,
    mainScope,
    calls,
    sideScopeOf,
    enterSide(id: string) {
      const scope = sideScopeOf(id)
      sideActive = true
      return scope
    },
    exitSide() { sideActive = false; sideScope = undefined },
    setMainCurrent(next: boolean) { mainCurrent = next },
  }
}

test('active surface writer: Main scope becomes stale while a Side is active; stale writers/interrupts reject', async () => {
  const h = setup()
  assert.equal(h.active.isCurrent(h.mainLive), true)
  await h.active.withWriter(h.mainLive, () => {})
  await h.active.interrupt(h.mainLive)
  assert.deepEqual(h.calls, ['main:writer:main-1', 'main:interrupt:main-1'])
  h.calls.length = 0

  const side = h.enterSide('side-1')
  assert.equal(h.active.isCurrent(h.mainLive), false, 'Main scope is stale while Side is displayed')
  assert.equal(h.active.capture()?.sessionId, 'side-1')
  assert.equal(h.active.require().sessionId, 'side-1')
  assert.deepEqual(h.calls, [], 'Side capture/require never touches Main require or writers')
  await assert.rejects(async () => { await h.active.withWriter(h.mainLive, () => {}) }, SessionScopeSupersededError)
  await assert.rejects(async () => { await h.active.interrupt(h.mainLive) }, SessionScopeSupersededError)
  assert.deepEqual(h.calls, [], 'a stale Main scope never reaches Main writer/interrupt')
  assert.equal(h.active.isCurrent(side), true)
  await h.active.withWriter(side, () => {})
  await h.active.interrupt(side)
  assert.deepEqual(h.calls, ['side:writer:side-1', 'side:interrupt:side-1'])
})

test('active surface writer: Side A scope is stale after Side B; Main scope is rejected until Side exits', async () => {
  const h = setup()
  const sideA = h.enterSide('side-a')
  await h.active.withWriter(sideA, () => {})
  h.calls.length = 0

  const sideB = h.enterSide('side-b')
  assert.equal(h.active.isCurrent(sideA), false)
  assert.equal(h.active.isCurrent(sideB), true)
  assert.equal(h.active.isCurrent(h.mainLive), false)
  await assert.rejects(async () => { await h.active.withWriter(sideA, () => {}) }, SessionScopeSupersededError)
  await assert.rejects(async () => { await h.active.interrupt(sideA) }, SessionScopeSupersededError)
  assert.deepEqual(h.calls, [], 'Side A stale scope reaches neither writer nor interrupt')
  await h.active.withWriter(sideB, () => {})
  assert.equal(h.active.require().sessionId, 'side-b')
  assert.deepEqual(h.calls, ['side:writer:side-b'])

  h.exitSide()
  assert.equal(h.active.isCurrent(h.mainLive), true)
  assert.equal(h.active.isCurrent(sideB), false, 'an exited Side scope never revives as a Main scope')
  await assert.rejects(async () => { await h.active.withWriter(sideB, () => {}) }, SessionScopeSupersededError)
  await assert.rejects(async () => { await h.active.interrupt(sideB) }, SessionScopeSupersededError)
  await h.active.withWriter(h.mainLive, () => {})
  await h.active.interrupt(h.mainLive)
  assert.deepEqual(h.calls, ['side:writer:side-b', 'main:writer:main-1', 'main:interrupt:main-1'])
})

test('active surface writer: the shell writer section override runs only for Main, and stale Main rejects', async () => {
  const h = setup()
  let mainSection = 0
  await h.active.withWriter(h.mainLive, () => {}, async () => { mainSection += 1 })
  assert.equal(mainSection, 1)
  const side = h.enterSide('side-1')
  await assert.rejects(async () => { await h.active.withWriter(h.mainLive, () => {}, async () => { mainSection += 1 }) }, SessionScopeSupersededError)
  assert.equal(mainSection, 1, 'the Main shell section is never entered while Side is active')
  await h.active.withWriter(side, () => {}, async () => { mainSection += 1 })
  assert.equal(mainSection, 1)
  h.exitSide()
  h.setMainCurrent(false)
  await assert.rejects(async () => { await h.active.withWriter(h.mainLive, () => {}) }, SessionScopeSupersededError)
  await assert.rejects(async () => { await h.active.interrupt(h.mainLive) }, SessionScopeSupersededError)
})

test('permission apply target resolves Main versus Side across Main→Side and Side A→Side B', () => {
  const sideA = { sideSessionId: 'side-a' }
  const sideB = { sideSessionId: 'side-b' }
  assert.equal(resolveActiveSurfaceWriterTarget(undefined, 'main-1', 'main-1'), undefined)
  assert.throws(() => resolveActiveSurfaceWriterTarget(sideA, 'main-1', 'main-1'), SessionScopeSupersededError,
    'an in-flight Main permission apply is superseded once Side is active')
  assert.equal(resolveActiveSurfaceWriterTarget(sideA, 'side-a', 'main-1'), sideA)
  assert.throws(() => resolveActiveSurfaceWriterTarget(sideB, 'side-a', 'main-1'), SessionScopeSupersededError,
    'Side A permission apply is superseded after switching to Side B')
  assert.equal(resolveActiveSurfaceWriterTarget(sideB, 'side-b', 'main-1'), sideB)
  assert.throws(() => resolveActiveSurfaceWriterTarget(undefined, 'side-b', 'main-1'), SessionScopeSupersededError,
    'a Side target never dispatches to Main after Side exits')
})
