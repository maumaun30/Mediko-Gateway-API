const test = require('node:test')
const assert = require('node:assert/strict')
const { templateHtml } = require('../lib/emailFormat')

test('templateHtml: paragraphs, bold, escaping', () => {
  const h = templateHtml('Hello **Ana** <b>x</b>\n\nLine 2')
  assert.match(h, /<p[^>]*>Hello <strong>Ana<\/strong> &lt;b&gt;x&lt;\/b&gt;<\/p><p[^>]*>Line 2<\/p>/)
})

test('templateHtml: https links become clickable (query kept, trailing punctuation outside)', () => {
  const h = templateHtml('Continue here: https://store.mediko.ph/pages/chat?mdk_chat=a.b.c&x=1.')
  assert.match(h, /<a href="https:\/\/store\.mediko\.ph\/pages\/chat\?mdk_chat=a\.b\.c&amp;x=1"[^>]*>https:\/\/store\.mediko\.ph\/pages\/chat\?mdk_chat=a\.b\.c&amp;x=1<\/a>\./)
})

test('templateHtml: no javascript: or http-only links, quotes cannot break out', () => {
  const h = templateHtml('javascript:alert(1) http://x.ph "https://evil.ph/"onmouseover=1')
  assert.ok(!/href="javascript|href="http:/.test(h))
  assert.ok(!/"onmouseover/.test(h))
})

const { bodyHtml, plainText, preheaderFrom, customerSender } = require('../lib/emailFormat')

test('templateHtml: full branded layout with title and preheader', () => {
  const h = templateHtml('Hello Ana,\n\nWe got your request.', { title: 'Hi <there>' })
  assert.match(h, /^<!doctype html>/)
  assert.match(h, /<title>Hi &lt;there&gt;<\/title>/)
  assert.match(h, /We got your request\.&nbsp;/) // preheader skips the greeting
  assert.match(h, /mediko-logo-email\.png/)
  assert.ok(!/Unsubscribe/.test(h))
  assert.match(templateHtml('x', { unsubscribeUrl: 'https://g.ph/u?e=a&t=b' }), /href="https:\/\/g\.ph\/u\?e=a&amp;t=b"[^>]*>Unsubscribe/)
})

test('bodyHtml: [Label](url) alone is a button, inline is a link, javascript: never', () => {
  assert.match(bodyHtml('[Open chat](https://store.mediko.ph/pages/chat?a=1&b=2)'), /<a href="https:\/\/store\.mediko\.ph\/pages\/chat\?a=1&amp;b=2" style="display:inline-block;[^"]*">Open chat<\/a>/)
  const inline = bodyHtml('See [our FAQ](https://store.mediko.ph/pages/faq) for more.')
  assert.match(inline, /See <a href="https:\/\/store\.mediko\.ph\/pages\/faq"[^>]*>our FAQ<\/a> for more\./)
  assert.ok(!/href="javascript/.test(bodyHtml('[x](javascript:alert(1))')))
  assert.ok(!/<script/.test(bodyHtml('[<script>](https://a.ph/"onload=1)')))
})

test('bodyHtml: Label: value lines become a details box; one line stays text', () => {
  const h = bodyHtml('Reference ID: #12\nOrder: **#MK1028**')
  assert.match(h, /<table[^>]*background:#f7faff[\s\S]*>Reference ID<\/td>[\s\S]*>#12<\/td>[\s\S]*>Order<\/td>[\s\S]*<strong>#MK1028<\/strong>/)
  assert.match(bodyHtml('Note: we are closed Sunday.'), /^<p[^>]*>Note: we are closed Sunday\.<\/p>$/)
})

test('bodyHtml: bold first line is a heading', () => {
  assert.match(bodyHtml('**What happens next?**\nWe call you.'), /<p[^>]*font:700[^>]*>What happens next\?<\/p><p[^>]*>We call you\.<\/p>/)
})

test('plainText and preheaderFrom', () => {
  assert.equal(plainText('Hi **Ana**\n\n[Open chat](https://a.ph/c)'), 'Hi Ana\n\nOpen chat: https://a.ph/c')
  assert.equal(preheaderFrom('Hello Ana,\n\nYour **return** is approved.'), 'Your return is approved.')
})

test('customerSender: replies go to the team address', () => {
  process.env.MAIL_FROM = 'no-reply@mediko.ph'
  assert.deepEqual(customerSender('admin@mediko.ph, cc@mediko.ph'), { from: '"Mediko.ph" <no-reply@mediko.ph>', replyTo: 'admin@mediko.ph' })
  assert.deepEqual(customerSender(''), { from: '"Mediko.ph" <no-reply@mediko.ph>' })
})

test('chat replies render as one quote box', () => {
  const { quoteMessages } = require('../lib/liveChat')
  const q = quoteMessages(['Opo, available po.\n\nPuwede na pong mag-order.', 'Salamat po!'])
  assert.equal(q, '> Opo, available po.\n>\n> Puwede na pong mag-order.\n>\n> Salamat po!')
  const h = bodyHtml(`Sumagot na po:\n\n${q}\n\nSalamat.`)
  assert.equal((h.match(/border-left:4px/g) || []).length, 1)
  assert.match(h, /<p[^>]*>Opo, available po\.<\/p><p[^>]*>Puwede na pong mag-order\.<\/p><p[^>]*>Salamat po!<\/p>/)
  assert.ok(!/&gt;/.test(h))
  assert.equal(bodyHtml('> <b>x</b>').includes('<b>'), false)
})
