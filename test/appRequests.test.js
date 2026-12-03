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
