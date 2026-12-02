import assert from 'node:assert/strict'
import test from 'node:test'
import { beginArchivePresentationHold } from '../../src/app/session/archive-presentation-hold.ts'

test('an archived Split Client commits the root hold BEFORE withdrawing the local seat', () => {
  const order: string[] = []
  const hold = beginArchivePresentationHold({
    delivery: { beginNavigationHold: () => { order.push('hold'); return { release: () => { order.push('release') } } } },
    hasWithdrawablePresentation: true,
    withdraw: () => { order.push('withdraw') },
  })
  assert.deepEqual(order, ['hold', 'withdraw'], 'the root hold must exist before the withdrawal')
  hold!.release()
  assert.deepEqual(order, ['hold', 'withdraw', 'release'])
})

test('Direct never withdraws a presentation it has no root hold to protect', () => {
  let withdrawn = false
  const hold = beginArchivePresentationHold({
    delivery: undefined,
    hasWithdrawablePresentation: true,
    withdraw: () => { withdrawn = true },
  })
  assert.equal(hold, undefined)
  assert.equal(withdrawn, false, 'Direct keeps the official presentation with its Host lifetime')
})

test('a continued form/refused wait is not withdrawable and acquires no hold', () => {
  let begun = false
  let withdrawn = false
  const hold = beginArchivePresentationHold({
    delivery: { beginNavigationHold: () => { begun = true; return { release: () => {} } } },
    hasWithdrawablePresentation: false,
    withdraw: () => { withdrawn = true },
  })
  assert.equal(hold, undefined)
  assert.equal(begun, false, 'no root hold without a withdrawable forwarded presentation')
  assert.equal(withdrawn, false)
})

test('a throwing withdrawal releases the hold before propagating', () => {
  let released = 0
  assert.throws(() => beginArchivePresentationHold({
    delivery: { beginNavigationHold: () => ({ release: () => { released += 1 } }) },
    hasWithdrawablePresentation: true,
    withdraw: () => { throw new Error('withdraw failed') },
  }), /withdraw failed/u)
  assert.equal(released, 1, 'a failed withdrawal can never strand the root hold')
})
