// One cart per signed-in customer, shared by the website and the mobile app.
//
// The website's cart cookie ("<token>?key=<key>") and the app's Storefront API
// cart ("gid://shopify/Cart/<token>?key=<key>") are the same Shopify cart, so
// syncing is just agreeing on one cart ID. The gateway remembers each
// customer's current cart (customer_carts) and answers every sync the same way:
// - no saved cart (or it was checked out): the caller's cart becomes theirs;
// - same cart: nothing to do;
// - different carts: the caller's items are merged into the saved cart (same
//   product: the larger quantity, never doubled) and the caller switches to it.
// Who the customer is comes from the app's sign-in or Shopify's app proxy
// signature, never from the request body.
const { queryAsync } = require("./db");
const { log } = require("./log");

const API_VERSION = "2026-01";
const TIMEOUT_MS = 8000;
const CART_GID_RE = /^gid:\/\/shopify\/Cart\/([A-Za-z0-9_-]{10,80})\?key=([a-f0-9]{16,64})$/;
const CART_TOKEN_RE = /^([A-Za-z0-9_-]{10,80})\?key=([a-f0-9]{16,64})$/;

async function ensureCartSyncTable() {
  try {
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS customer_carts (
         customer_id VARCHAR(32) NOT NULL PRIMARY KEY,
         cart_id VARCHAR(255) NOT NULL,
         source VARCHAR(16) NULL,
         updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
       )`,
    );
  } catch (err) {
    log("error", "migration_customer_carts_failed", { message: err.message });
  }
}

/** A cart ID or website cart token → the Storefront cart GID, or null when it isn't one. */
function toCartGid(value) {
  const v = String(value || "").trim();
  if (CART_GID_RE.test(v)) return v;
  const decoded = (() => {
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  })();
  const m = CART_TOKEN_RE.exec(decoded);
  return m ? `gid://shopify/Cart/${m[1]}?key=${m[2]}` : null;
}

/** Storefront cart GID → the website's cart cookie value ("<token>?key=<key>"). */
function toCartToken(gid) {
  const m = CART_GID_RE.exec(String(gid || ""));
  return m ? `${m[1]}?key=${m[2]}` : null;
}

async function storefront(query, variables) {
  const shop = process.env.SHOPIFY_SHOP_DOMAIN;
  if (!shop) throw new Error("SHOPIFY_SHOP_DOMAIN not set");
  const token = process.env.SHOPIFY_STOREFRONT_TOKEN;
  const res = await fetch(`https://${shop}/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { "X-Shopify-Storefront-Access-Token": token } : {}) },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Storefront ${res.status}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(json.errors[0].message);
  return json.data;
}

/** The cart's lines by variant, or null when the cart is gone (checked out or expired). */
async function cartLines(gid) {
  const d = await storefront(
    `query CartSync($id: ID!) @inContext(country: PH) {
       cart(id: $id) { id lines(first: 100) { nodes { quantity merchandise { ... on ProductVariant { id } } } } }
     }`,
    { id: gid },
  );
  if (!d.cart) return null;
  const qty = new Map();
  for (const l of d.cart.lines.nodes) {
    const v = l.merchandise?.id;
    if (v) qty.set(v, (qty.get(v) || 0) + l.quantity);
  }
  return qty;
}

/** Lines to add to `into` so it holds, per variant, the larger of the two quantities. */
function mergePlan(into, from) {
  const add = [];
  for (const [variant, q] of from) {
    const have = into.get(variant) || 0;
    if (q > have) add.push({ merchandiseId: variant, quantity: q - have });
  }
  return add;
}

async function addLines(gid, lines) {
  if (!lines.length) return;
  const d = await storefront(
    `mutation CartSyncAdd($id: ID!, $lines: [CartLineInput!]!) @inContext(country: PH) {
       cartLinesAdd(cartId: $id, lines: $lines) { cart { id } userErrors { message } }
     }`,
    { id: gid, lines },
  );
  const err = d.cartLinesAdd?.userErrors?.[0]?.message;
  if (err) throw new Error(err);
}

/**
 * Agrees on the customer's cart. `current` is the caller's cart (GID or website
 * token, or null). Resolves to the cart GID both sides should use, or null.
 */
async function syncCustomerCart(customerId, current, source) {
  const id = String(customerId);
  const [row] = await queryAsync("SELECT cart_id FROM customer_carts WHERE customer_id = ?", [id]);
  const local = toCartGid(current);
  let saved = row ? toCartGid(row.cart_id) : null;

  const [savedLines, localLines] = await Promise.all([saved ? cartLines(saved) : null, local && local !== saved ? cartLines(local) : null]);
  if (saved && !savedLines) saved = null; // checked out or expired

  const store = (gid) =>
    queryAsync(
      `INSERT INTO customer_carts (customer_id, cart_id, source) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE cart_id = VALUES(cart_id), source = VALUES(source)`,
      [id, gid, source],
    );

  if (!saved) {
    if (local && localLines) {
      await store(local);
      return local;
    }
    if (row) await queryAsync("DELETE FROM customer_carts WHERE customer_id = ?", [id]);
    return null;
  }
  if (local && local !== saved && localLines && localLines.size) {
    const plan = mergePlan(savedLines, localLines);
    await addLines(saved, plan);
    log("info", "cart_sync_merged", { source, lines: plan.length });
  }
  return saved;
}

module.exports = { ensureCartSyncTable, toCartGid, toCartToken, mergePlan, syncCustomerCart };
