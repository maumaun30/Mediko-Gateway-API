// Account deletion requests (app stores + Data Privacy Act right to erasure).
// Customers *ask* (in the app, or on the public /account-deletion page for
// people without the app); staff approve or reject in Gateway › Requests ›
// Account deletion. There is no deadline: nothing is erased automatically.
// Approving asks Shopify to erase the customer (customerRequestDataErasure,
// which Shopify carries out after 5 days and can still be cancelled in the
// Shopify admin until then) and removes what the gateway links to them.
const { queryAsync } = require("./db");
const { log } = require("./log");
const { shopifyGraphQL } = require("./shopifyAdmin");

async function ensureDeletionTable() {
  try {
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS account_deletion_requests (
         id INT AUTO_INCREMENT PRIMARY KEY,
         customer_id VARCHAR(32) NULL,
         email_address VARCHAR(255) NOT NULL,
         full_name VARCHAR(255) NULL,
         reason TEXT NULL,
         source VARCHAR(10) NOT NULL DEFAULT 'app',
         status ENUM('pending','approved','rejected','cancelled') NOT NULL DEFAULT 'pending',
         open_orders INT NOT NULL DEFAULT 0,
         open_order_names VARCHAR(500) NULL,
         rejection_reason TEXT NULL,
         decided_by VARCHAR(120) NULL,
         decided_at TIMESTAMP NULL,
         metadata TEXT NULL,
         created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         INDEX idx_deletion_status (status, created_at),
         INDEX idx_deletion_customer (customer_id)
       )`,
    );
  } catch (err) {
    log("error", "migration_account_deletion_failed", { message: err.message });
  }
}

const isOpen = (o) => !o.cancelledAt && !o.closed && o.displayFulfillmentStatus !== "FULFILLED";

/** The customer's orders still in progress (not fulfilled, cancelled or archived), for staff. */
async function openOrders(customerId) {
  if (!customerId) return [];
  const data = await shopifyGraphQL(
    `query DeletionOrders($q: String!) {
       orders(first: 50, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { name cancelledAt closed displayFulfillmentStatus } }
     }`,
    { q: `customer_id:${customerId}` },
  );
  return (data?.orders?.nodes || []).filter(isOpen).map((o) => o.name);
}

/** Shopify customer id for an email (web requests), or null. */
async function customerIdByEmail(email) {
  const safe = String(email || "").replace(/["\\]/g, "");
  if (!safe) return null;
  const data = await shopifyGraphQL(
    `query CustomerByEmail($q: String!) { customers(first: 1, query: $q) { nodes { id } } }`,
    { q: `email:"${safe}"` },
  );
  const m = /\/(\d+)$/.exec(data?.customers?.nodes?.[0]?.id || "");
  return m ? m[1] : null;
}

/** Shopify erasure + the gateway's own rows for that customer. Throws if Shopify refuses. */
async function eraseCustomer(customerId) {
  const data = await shopifyGraphQL(
    `mutation EraseCustomer($id: ID!) {
       customerRequestDataErasure(customerId: $id) { customerId userErrors { field message code } }
     }`,
    { id: `gid://shopify/Customer/${customerId}` },
  );
  const errors = data?.customerRequestDataErasure?.userErrors || [];
  if (errors.length) throw new Error(errors.map((e) => e.message || e.code).join("; "));
  const gid = `gid://shopify/Customer/${customerId}`;
  for (const [sql, params] of [
    ["DELETE FROM push_devices WHERE customer_id = ?", [customerId]],
    ["DELETE FROM push_log WHERE customer_id = ?", [customerId]],
    ["DELETE FROM customer_carts WHERE customer_id = ?", [customerId]],
    ["DELETE FROM app_review_submissions WHERE customer_id IN (?, ?)", [customerId, gid]],
  ]) {
    try { await queryAsync(sql, params); } catch (err) { log("error", "account_cleanup_failed", { message: err.message }); }
  }
}

/** What the app shows: the latest request (not its staff notes), or null. */
function publicRequest(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    reason: row.status === "rejected" ? row.rejection_reason || null : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    decidedAt: row.decided_at instanceof Date ? row.decided_at.toISOString() : row.decided_at || null,
  };
}

module.exports = { ensureDeletionTable, openOrders, customerIdByEmail, eraseCustomer, publicRequest, isOpen };
