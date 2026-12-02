const test = require("node:test");
const assert = require("node:assert/strict");
const { SHOPIFY_STATUS, isJT, cleanNumber, validNumber } = require("../lib/tracking");

test("isJT recognises J&T company names only", () => {
  for (const c of ["J&T Express", "J&T", "j&t express ph", "JT Express", "J & T Express", "jtexpress"]) assert.equal(isJT(c), true, c);
  for (const c of ["LBC", "Ninja Van", "Flash Express", "", null, "Grab"]) assert.equal(isJT(c), false, String(c));
});

test("tracking numbers are cleaned and checked", () => {
  assert.equal(cleanNumber(" 7803 1234 5678 "), "780312345678");
  assert.equal(validNumber(cleanNumber("780312345678")), true);
  assert.equal(validNumber("12"), false);
  assert.equal(validNumber("ABC-123"), false);
});

test("only courier statuses Shopify knows are written", () => {
  assert.deepEqual(Object.values(SHOPIFY_STATUS), ["IN_TRANSIT", "OUT_FOR_DELIVERY", "READY_FOR_PICKUP", "ATTEMPTED_DELIVERY", "DELIVERED"]);
  assert.equal(SHOPIFY_STATUS.pending, undefined);
});
