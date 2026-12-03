// Senior/PWD applications and return requests: the steps after a request is
// saved (emails with the original photos, then shrink the photos on disk),
// shared by the website forms (routes/forms.js) and the app (routes/appRequests.js),
// plus what the app needs on top: who sent it and the customer's own list.
const { ensureColumnFor, queryAsync } = require("./db");
const { log } = require("./log");
const { sendApplicationEmails, sendReturnEmails } = require("./notifications");
const { optimizeImage } = require("./uploads");

function ensureRequestColumns() {
  for (const table of ["applications", "return_requests"]) {
    // Shopify customer id (numeric) for requests sent from the app; website
    // requests leave it empty. source: 'app' or NULL (website).
    ensureColumnFor(table, "customer_id", "VARCHAR(32) NULL");
    ensureColumnFor(table, "source", "VARCHAR(10) NULL");
  }
}

async function optimizeAll(files, ctx) {
  const out = [];
  for (const f of files) {
    try {
      out.push(await optimizeImage(f.path));
    } catch (err) {
      log("error", `${ctx.kind}_optimize_failed`, { id: ctx.id, file: f.path, message: err.message });
      out.push(f.path);
    }
  }
  return out;
}

/** After an application row is saved: emails (originals attached), then smaller photos. */
async function finishApplication(application, files, metadata) {
  await sendApplicationEmails(application, files, metadata);
  const paths = await optimizeAll(files, { kind: "apply", id: application.insertId });
  try {
    await queryAsync("UPDATE applications SET id_photo_path = ? WHERE id = ?", [paths.join(","), application.insertId]);
  } catch (err) {
    log("error", "apply_path_update_failed", { appId: application.insertId, message: err.message });
  }
}

/** After a return row is saved: emails (originals attached), then smaller photos. */
async function finishReturn(returnReq, files, metadata) {
  await sendReturnEmails(returnReq, files, metadata);
  const paths = await optimizeAll(files, { kind: "return", id: returnReq.id });
  try {
    await queryAsync("UPDATE return_requests SET image_paths = ? WHERE id = ?", [paths.join(","), returnReq.id]);
  } catch (err) {
    log("error", "return_path_update_failed", { returnId: returnReq.id, message: err.message });
  }
}

const iso = (d) => (d instanceof Date ? d.toISOString() : d ? String(d) : null);

/**
 * A signed-in customer's own requests: sent from the app (customer_id) or
 * from the website with their account email (Shopify verifies that email).
 * Only status fields go to the app, never ID numbers or photos.
 */
async function customerRequests(customerId, email) {
  const mail = String(email || "").trim().toLowerCase();
  const [apps, returns] = await Promise.all([
    queryAsync(
      `SELECT id, status, rejection_reason, created_at FROM applications
        WHERE customer_id = ? OR (? <> '' AND LOWER(email_address) = ?)
        ORDER BY created_at DESC LIMIT 5`,
      [customerId, mail, mail],
    ),
    queryAsync(
      `SELECT id, order_number, items_to_return, status, rejection_reason, created_at FROM return_requests
        WHERE customer_id = ? OR (? <> '' AND LOWER(email_address) = ?)
        ORDER BY created_at DESC LIMIT 20`,
      [customerId, mail, mail],
    ),
  ]);
  return {
    seniorPwd: apps.map((a) => ({
      id: a.id,
      status: a.status || "pending",
      reason: a.status === "rejected" ? a.rejection_reason || null : null,
      createdAt: iso(a.created_at),
    })),
    returns: returns.map((r) => ({
      id: r.id,
      order: String(r.order_number || "").replace(/^#?/, "#"),
      items: r.items_to_return || "",
      status: r.status || "pending",
      reason: r.status === "rejected" ? r.rejection_reason || null : null,
      createdAt: iso(r.created_at),
    })),
  };
}

/** "#1042" / "1042" / " 1042 " → "1042"; anything else → null. */
function orderNumberOnly(v) {
  const m = /^#?\s*(\d{3,10})$/.exec(String(v || "").trim());
  return m ? m[1] : null;
}

/**
 * Items the customer ticked, as the text the inbox shows:
 * [{ title, quantity }] → "Vitamin C 500mg ×2, Krill Oil ×1".
 */
function itemsText(items) {
  if (!Array.isArray(items)) return "";
  return items
    .slice(0, 50)
    .map((it) => {
      const title = String(it?.title || "").replace(/\s+/g, " ").trim().slice(0, 200);
      const qty = Math.max(1, Math.min(999, parseInt(it?.quantity, 10) || 1));
      return title ? `${title} ×${qty}` : "";
    })
    .filter(Boolean)
    .join(", ")
    .slice(0, 2000);
}

module.exports = { ensureRequestColumns, finishApplication, finishReturn, customerRequests, orderNumberOnly, itemsText };
