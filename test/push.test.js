const test = require("node:test");
const assert = require("node:assert/strict");
const { validToken, cleanTopics, shippedMessage } = require("../lib/push");

test("validToken accepts Expo push tokens only", () => {
  assert.equal(validToken("ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]"), true);
  assert.equal(validToken("ExpoPushToken[abcdefghijklmnop_-12]"), true);
  for (const bad of ["", null, "fcm-token-abc", "ExponentPushToken[]", "ExponentPushToken[a b]", "ExponentPushToken[x];DROP"]) assert.equal(validToken(bad), false, String(bad));
});

test("cleanTopics keeps only known boolean topics, with defaults", () => {
  assert.deepEqual(cleanTopics(undefined), { orders: true, chat: true, promos: false });
  assert.deepEqual(cleanTopics({ promos: true, orders: false, extra: true, chat: "yes" }), { orders: false, chat: true, promos: true });
});

test("shippedMessage names the order, courier and tracking, and links to the order", () => {
  assert.deepEqual(shippedMessage({ orderName: "#1042", orderNumber: "1042", company: "J&T Express", trackingNumber: "JT123" }), {
    title: "Order #1042 is on its way",
    body: "Your order has shipped with J&T Express. Tracking number: JT123. Tap to track it.",
    path: "/order/1042",
  });
  assert.equal(shippedMessage({ orderName: "#9" }).body, "Your order has shipped. Tap to track it.");
  assert.equal(shippedMessage({ orderName: "X" }).path, "/orders");
});

const { validatePromo } = require("../lib/push");

test("validatePromo trims text, checks lengths and opens app screens only", () => {
  assert.deepEqual(validatePromo({ title: "  Sale  ", body: "20% off  collagen", link: { type: "collection", value: "Genacol" } }), { title: "Sale", body: "20% off collagen", path: "/collection/genacol" });
  assert.equal(validatePromo({ title: "A", body: "B" }).path, "/");
  assert.equal(validatePromo({ title: "A", body: "B", link: { type: "health" } }).path, "/health");
  assert.ok(validatePromo({ title: "", body: "B" }).error);
  assert.ok(validatePromo({ title: "A".repeat(66), body: "B" }).error);
  assert.ok(validatePromo({ title: "A", body: "B".repeat(179) }).error);
  assert.ok(validatePromo({ title: "A", body: "B", link: { type: "product", value: "../x" } }).error);
  assert.ok(validatePromo({ title: "A", body: "B", link: { type: "url", value: "https://evil.example" } }).error);
});
