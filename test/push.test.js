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
