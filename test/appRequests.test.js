const test = require('node:test')
const assert = require('node:assert/strict')
const { itemsText, orderNumberOnly } = require('../lib/requests')

test('orderNumberOnly accepts #1042 / 1042 only', () => {
  assert.equal(orderNumberOnly('#1042'), '1042')
  assert.equal(orderNumberOnly(' 1042 '), '1042')
  assert.equal(orderNumberOnly('1042; DROP'), null)
  assert.equal(orderNumberOnly('MK1042'), null)
  assert.equal(orderNumberOnly(''), null)
})

test('itemsText: title ×qty, quantities clamped, junk dropped', () => {
  assert.equal(itemsText([{ title: 'Krill Oil', quantity: 2 }, { title: '  Spirulina\n100 ', quantity: 0 }, { title: '' }, null]), 'Krill Oil ×2, Spirulina 100 ×1')
  assert.equal(itemsText('x'), '')
  assert.equal(itemsText([{ title: 'A', quantity: 5000 }]), 'A ×999')
})

const { isOpen, publicRequest } = require('../lib/accountDeletion')

test('account deletion: open orders and what the app sees', () => {
  assert.equal(isOpen({ cancelledAt: null, closed: false, displayFulfillmentStatus: 'UNFULFILLED' }), true)
  assert.equal(isOpen({ cancelledAt: null, closed: false, displayFulfillmentStatus: 'FULFILLED' }), false)
  assert.equal(isOpen({ cancelledAt: '2026-01-01', closed: false, displayFulfillmentStatus: 'UNFULFILLED' }), false)
  assert.equal(isOpen({ cancelledAt: null, closed: true, displayFulfillmentStatus: 'IN_PROGRESS' }), false)
  const r = publicRequest({ id: 3, status: 'pending', rejection_reason: 'x', created_at: new Date('2026-12-03T00:00:00Z'), decided_at: null, open_order_names: '#1001' })
  assert.deepEqual(r, { id: 3, status: 'pending', reason: null, createdAt: '2026-12-03T00:00:00.000Z', decidedAt: null })
  assert.equal(publicRequest({ id: 4, status: 'rejected', rejection_reason: 'Order in progress', created_at: 'x' }).reason, 'Order in progress')
  assert.equal(publicRequest(undefined), null)
})
