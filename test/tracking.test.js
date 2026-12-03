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

const { carrierFor } = require("../lib/tracking");

test("carrierFor maps Shopify courier names to 17TRACK PH carriers", () => {
  assert.equal(carrierFor("J&T Express").code, 100240);
  assert.equal(carrierFor("LBC").code, 100264);
  assert.equal(carrierFor("LBC Express").code, 100264);
  assert.equal(carrierFor("Ninja Van").code, 100126);
  assert.equal(carrierFor("Flash Express").code, 100480);
  assert.equal(carrierFor("JRS Express").code, 101509);
  assert.equal(carrierFor("Grab Express"), null);
  assert.equal(carrierFor(""), null);
});
