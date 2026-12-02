const test = require("node:test");
const assert = require("node:assert/strict");
const { toCartGid, toCartToken, mergePlan } = require("../lib/cartSync");

const GID = "gid://shopify/Cart/hWNJoDOsTxSznr6yhwsqZuNg?key=fb194ed0ff2e58aace92b08ceec284fc";
const TOKEN = "hWNJoDOsTxSznr6yhwsqZuNg?key=fb194ed0ff2e58aace92b08ceec284fc";

test("website cart cookie and app cart id are the same cart", () => {
  assert.equal(toCartGid(GID), GID);
  assert.equal(toCartGid(TOKEN), GID);
  assert.equal(toCartGid(encodeURIComponent(TOKEN)), GID); // raw cookie value
  assert.equal(toCartToken(GID), TOKEN);
});

test("toCartGid rejects anything that isn't a Shopify cart reference", () => {
  for (const bad of [null, "", "abc", "gid://shopify/Cart/short?key=1", "gid://shopify/Order/123", `${TOKEN}&x=1`, "javascript:alert(1)", "2b0d411891847acac62719e5b8cad1c4"]) {
    assert.equal(toCartGid(bad), null, String(bad));
  }
});

test("mergePlan adds only what's missing, keeping the larger quantity per product", () => {
  const saved = new Map([["v1", 2], ["v2", 1]]);
  const local = new Map([["v1", 1], ["v2", 3], ["v3", 2]]);
  assert.deepEqual(mergePlan(saved, local), [
    { merchandiseId: "v2", quantity: 2 },
    { merchandiseId: "v3", quantity: 2 },
  ]);
  assert.deepEqual(mergePlan(saved, new Map()), []);
});
