// Requests from signed-in customers in the Mediko app: Senior/PWD discount
// applications, return requests, their status, and deleting the account.
// The customer is proven by their Customer Account API token (as for app
// reviews and chat), so the website forms' bot checks (time trap, honeypot)
// don't apply; requests still land in the same tables, inbox, emails and
// decision flow, marked source = 'app'.
const fs = require("fs");
const { tokenFrom, customerFromToken } = require("../lib/customerAccount");
const { numericCustomerId } = require("../lib/chatTicket");
const { queryAsync } = require("../lib/db");
const { appRequestLimiter, reviewLimiter } = require("../lib/limits");
const { log } = require("../lib/log");
const { orderNameQuery, pickOrder } = require("../lib/orders");
const { customerRequests, finishApplication, finishReturn, itemsText, orderNumberOnly } = require("../lib/requests");
const { shopifyGraphQL } = require("../lib/shopifyAdmin");
const { returnsUpload, upload } = require("../lib/uploads");

const PH_MOBILE = /^(\+639|09)\d{9}$/;
const cleanPhone = (v) => String(v || "").replace(/[\s-]/g, "");
const text = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

function appMetadata(req) {
  return JSON.stringify({
    ip: req.ip,
    user_agent: req.get("User-Agent"),
    referer: "Mediko app",
    origin: "Mediko app",
    language: req.get("Accept-Language"),
  });
}

/** Signed-in customer from the Authorization header, or a 401/500 answer. */
async function requireCustomer(req, res, next) {
  let customer;
  try {
    customer = await customerFromToken(tokenFrom(req.get("authorization")));
  } catch (err) {
    log("error", "app_request_customer_failed", { message: err.message });
    return res.status(500).json({ error: "Couldn't check your sign-in. Please try again." });
  }
  const id = customer && numericCustomerId(customer.id);
  if (!id) return res.status(401).json({ error: "Please sign in again." });
  req.customer = { ...customer, numericId: id };
  next();
}

/** Multer with a JSON error instead of the generic error page. */
const photos = (mw, field, max) => (req, res, next) =>
  mw.array(field, max)(req, res, (err) => {
    if (!err) return next();
    const msg = err.code === "LIMIT_FILE_SIZE" ? "Each photo must be under 5 MB."
      : err.code === "LIMIT_UNEXPECTED_FILE" ? `Attach at most ${max} photos.`
      : "Photos must be images (JPEG, PNG or WebP).";
    res.status(400).json({ error: msg });
  });

/** Saved uploads aren't kept when the request is refused. */
function dropFiles(files) {
  for (const f of files || []) fs.unlink(f.path, () => {});
}

function validBirthday(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ""));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (Number.isNaN(d.getTime()) || d.getUTCDate() !== +m[3] || d > new Date() || +m[1] < 1900) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** The order on this customer's account, with its items, or null. */
async function customerOrder(customerId, number) {
  const data = await shopifyGraphQL(
    `query AppOrder($q: String!) {
       orders(first: 5, query: $q) {
         nodes { name customer { id } displayFulfillmentStatus cancelledAt lineItems(first: 50) { nodes { title variantTitle quantity } } }
       }
     }`,
    { q: orderNameQuery(number) },
  );
  const order = pickOrder(data?.orders?.nodes, number);
  if (!order || numericCustomerId(order.customer?.id) !== customerId) return null;
  return order;
}

/** Ticked items checked against the order: known titles only, at most the quantity bought. */
function matchItems(order, wanted) {
  const lines = (order.lineItems?.nodes || []).map((l) => ({
    key: [l.title, l.variantTitle].filter(Boolean).join(" - ").toLowerCase(),
    title: [l.title, l.variantTitle && l.variantTitle !== "Default Title" ? l.variantTitle : null].filter(Boolean).join(" - "),
    quantity: l.quantity,
  }));
  const out = [];
  for (const w of Array.isArray(wanted) ? wanted.slice(0, 50) : []) {
    const key = [w?.title, w?.variantTitle && w.variantTitle !== "Default Title" ? w.variantTitle : null].filter(Boolean).join(" - ").toLowerCase();
    const line = lines.find((l) => l.key === key || l.title.toLowerCase() === key);
    if (!line) continue;
    out.push({ title: line.title, quantity: Math.min(line.quantity, Math.max(1, parseInt(w.quantity, 10) || 1)) });
  }
  return out;
}

module.exports = function register(app) {
  // The customer's own Senior/PWD applications and return requests (status only).
  app.get("/api/app/requests", appRequestLimiter, requireCustomer, async (req, res) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json(await customerRequests(req.customer.numericId, req.customer.email));
    } catch (err) {
      log("error", "app_requests_list_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't load your requests." });
    }
  });

  app.post(
    "/api/app/requests/senior-pwd",
    appRequestLimiter,
    requireCustomer,
    photos(upload, "id_photos", 2),
    async (req, res) => {
      const c = req.customer;
      const files = req.files || [];
      const fail = (status, error) => { dropFiles(files); return res.status(status).json({ error }); };
      const b = req.body || {};
      const full_name = text(b.full_name, 120);
      const birthday = validBirthday(b.birthday);
      const contact_number = cleanPhone(b.contact_number);
      const id_number = text(b.id_number, 40);

      if (!c.email) return fail(400, "Add an email address to your account first.");
      if (full_name.length < 3) return fail(400, "Enter your full name as shown on your ID.");
      if (!birthday) return fail(400, "Enter a valid birthday.");
      if (!PH_MOBILE.test(contact_number)) return fail(400, "Enter a valid PH mobile number (09XX XXX XXXX).");
      if (id_number.length < 6) return fail(400, "Enter your Senior Citizen or PWD ID number.");
      if (!files.length) return fail(400, "Add a photo of your ID.");
      if (b.consent !== "true") return fail(400, "Please agree to the privacy notice to continue.");

      try {
        const [last] = await queryAsync(
          `SELECT status FROM applications WHERE customer_id = ? OR LOWER(email_address) = ?
            ORDER BY created_at DESC LIMIT 1`,
          [c.numericId, c.email.toLowerCase()],
        );
        if (last?.status === "pending") return fail(409, "Your application is already being reviewed.");
        if (last?.status === "approved") return fail(409, "Your Senior/PWD discount is already approved.");

        const metadata = appMetadata(req);
        const result = await queryAsync(
          `INSERT INTO applications
             (full_name, birthday, contact_number, email_address, id_number, id_photo_path, metadata, customer_id, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'app')`,
          [full_name, birthday, contact_number, c.email, id_number, files.map((f) => f.path).join(","), metadata, c.numericId],
        );
        log("info", "application_saved", { appId: result.insertId, source: "app", photoCount: files.length });
        res.status(201).json({ id: result.insertId });
        finishApplication(
          { full_name, email_address: c.email, id_number, birthday, contact_number, insertId: result.insertId },
          files,
          metadata,
        );
      } catch (err) {
        log("error", "app_application_failed", { message: err.message });
        fail(500, "Couldn't send your application. Please try again.");
      }
    },
  );

  app.post(
    "/api/app/requests/return",
    appRequestLimiter,
    requireCustomer,
    photos(returnsUpload, "attachments", 5),
    async (req, res) => {
      const c = req.customer;
      const files = req.files || [];
      const fail = (status, error) => { dropFiles(files); return res.status(status).json({ error }); };
      const b = req.body || {};
      const number = orderNumberOnly(b.order_number);
      const full_name = text(b.full_name, 120);
      const contact_number = cleanPhone(b.contact_number);
      const reason = String(b.reason || "").trim().slice(0, 2000);
      let wanted;
      try { wanted = JSON.parse(b.items || "[]"); } catch { wanted = []; }

      if (!c.email) return fail(400, "Add an email address to your account first.");
      if (!number) return fail(400, "Choose an order.");
      if (full_name.length < 3) return fail(400, "Enter your full name.");
      if (!PH_MOBILE.test(contact_number)) return fail(400, "Enter a valid PH mobile number (09XX XXX XXXX).");
      if (reason.length < 5) return fail(400, "Tell us why you're returning the items.");
      if (!files.length) return fail(400, "Add at least one photo of the items.");
      if (b.consent !== "true") return fail(400, "Please agree to the privacy notice to continue.");

      try {
        const order = await customerOrder(c.numericId, number);
        if (!order) return fail(404, "We couldn't find that order on your account.");
        if (order.cancelledAt) return fail(400, "This order was cancelled.");
        const items = matchItems(order, wanted);
        if (!items.length) return fail(400, "Choose the items you want to return.");

        const order_number = `#${number}`;
        const [open] = await queryAsync(
          `SELECT id FROM return_requests
            WHERE status = 'pending' AND (customer_id = ? OR LOWER(email_address) = ?)
              AND (order_number = ? OR order_number = ?) LIMIT 1`,
          [c.numericId, c.email.toLowerCase(), order_number, number],
        );
        if (open) return fail(409, "There's already a return request for this order being reviewed.");

        const items_to_return = itemsText(items);
        const metadata = appMetadata(req);
        const result = await queryAsync(
          `INSERT INTO return_requests
             (full_name, email_address, contact_number, order_number, items_to_return, reason, image_paths, metadata, customer_id, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'app')`,
          [full_name, c.email, contact_number, order_number, items_to_return, reason, files.map((f) => f.path).join(","), metadata, c.numericId],
        );
        log("info", "return_saved", { id: result.insertId, source: "app", attachmentCount: files.length });
        res.status(201).json({ id: result.insertId });
        finishReturn(
          { id: result.insertId, full_name, email_address: c.email, contact_number, order_number, items_to_return, reason },
          files,
          metadata,
        );
      } catch (err) {
        log("error", "app_return_failed", { message: err.message });
        fail(500, "Couldn't send your return request. Please try again.");
      }
    },
  );

  // Account deletion (App Store / Google Play rule): asks Shopify to erase the
  // customer's data (needs write_customer_data_erasure) and removes what the
  // gateway links to the account. Orders and Senior/PWD discount records stay
  // as the law requires (see the privacy policy).
  app.post("/api/app/account/delete", reviewLimiter, requireCustomer, async (req, res) => {
    const id = req.customer.numericId;
    try {
      const data = await shopifyGraphQL(
        `mutation EraseCustomer($id: ID!) {
           customerRequestDataErasure(customerId: $id) { customerId userErrors { field message code } }
         }`,
        { id: `gid://shopify/Customer/${id}` },
      );
      const errors = data?.customerRequestDataErasure?.userErrors || [];
      if (errors.length) {
        log("error", "account_erasure_refused", { codes: errors.map((e) => e.code).join(",") });
        return res.status(500).json({ error: "Couldn't delete your account. Please contact us." });
      }
    } catch (err) {
      log("error", "account_erasure_failed", { message: err.message });
      return res.status(500).json({ error: "Couldn't delete your account. Please try again." });
    }
    const gid = `gid://shopify/Customer/${id}`;
    const cleanup = [
      ["DELETE FROM push_devices WHERE customer_id = ?", [id]],
      ["DELETE FROM push_log WHERE customer_id = ?", [id]],
      ["DELETE FROM customer_carts WHERE customer_id = ?", [id]],
      ["DELETE FROM app_review_submissions WHERE customer_id IN (?, ?)", [id, gid]],
    ];
    for (const [sql, params] of cleanup) {
      try { await queryAsync(sql, params); } catch (err) { log("error", "account_cleanup_failed", { message: err.message }); }
    }
    log("info", "account_deletion_requested", { source: "app" });
    res.json({ ok: true });
  });
};
