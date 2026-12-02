const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { numericCustomerId, signCustomerTicket } = require("../lib/chatTicket");

const S = "s".repeat(40);

test("numericCustomerId takes a GID or a number and rejects anything else", () => {
  assert.equal(numericCustomerId("gid://shopify/Customer/9768567013678"), "9768567013678");
  assert.equal(numericCustomerId(42), "42");
  assert.equal(numericCustomerId("gid://shopify/Order/1"), null);
  assert.equal(numericCustomerId("../1"), null);
  assert.equal(numericCustomerId(undefined), null);
});

test("signCustomerTicket signs a 2-minute customer ticket for the chat service", () => {
  process.env.CHAT_AGENT_SECRET = S;
  const t = signCustomerTicket({ id: "gid://shopify/Customer/123", name: "Lorna B", email: "l@example.com", phone: "+639171234567" });
  const p = jwt.verify(t, S, { algorithms: ["HS256"], issuer: "mediko-gateway", audience: "mediko-chat-customer" });
  assert.equal(p.sub, "customer:123");
  assert.equal(p.email, "l@example.com");
  assert.equal(p.exp - p.iat, 120);
  assert.equal(signCustomerTicket({ id: "nope" }), null);
  process.env.CHAT_AGENT_SECRET = "short";
  assert.equal(signCustomerTicket({ id: "123" }), null);
});
