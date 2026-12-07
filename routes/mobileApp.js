// Mobile app content: the public config the app reads, and the portal's
// Mobile app page (banners and collection lists). See lib/mobileApp.js.
const multer = require("multer");
const { requireAdmin } = require("../lib/auth");
const { queryAsync } = require("../lib/db");
const { log } = require("../lib/log");
const { adminName } = require("../lib/settings");
const m = require("../lib/mobileApp");
const { getChannelVideos } = require("../lib/youtube");
const judgeme = require("../lib/judgeme");
const { tokenFrom, customerFromToken } = require("../lib/customerAccount");
const { cartSyncLimiter, reviewLimiter } = require("../lib/limits");
const { syncCustomerCart } = require("../lib/cartSync");
const push = require("../lib/push");
const { shopifyGraphQL } = require("../lib/shopifyAdmin");
const { numericCustomerId } = require("../lib/chatTicket");
const { signCustomerTicket } = require("../lib/chatTicket");
const { getFaq } = require("../lib/faq");

const STOREFRONT_API_VERSION = "2026-01";

// Kept in memory so the bytes are checked (real JPEG/PNG/WebP) before anything is written.
const bannerUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: m.MAX_BANNER_BYTES, files: 1 } });

function receiveImage(req, res, next) {
  bannerUpload.single("image")(req, res, (err) => {
    if (!err) return next();
    const msg = err.code === "LIMIT_FILE_SIZE" ? "Image must be 5 MB or smaller." : "Couldn't read the upload.";
    res.status(400).json({ error: msg });
  });
}

const parseId = (v) => {
  const id = parseInt(v, 10);
  return Number.isInteger(id) && id > 0 ? id : null;
};

module.exports = function register(app) {
  // ── Public: what the app shows ──────────────────────────────────────────────
  // No auth: it holds only what the app displays anyway. Cached briefly so a
  // busy day doesn't hit the DB on every app launch.
  app.get("/api/app/config", async (req, res) => {
    try {
      const [rows, config, popupRow] = await Promise.all([m.listBanners(), m.readConfig(), m.getPopupRow()]);
      const base = m.publicBase(req);
      const today = m.manilaToday();
      const banners = rows
        .map((r) => m.bannerJson(r, base, today))
        .filter((b) => b.state === "live")
        .map(({ id, image, width, height, alt, link }) => ({ id, image, width, height, alt, link }));
      res.set("Cache-Control", "public, max-age=300");
      res.json({
        version: 1,
        banners,
        shopCollections: config.shopCollections,
        homeCollections: config.homeCollections,
        // null = not set in the portal: the app keeps its built-in links.
        socialLinks: config.socialLinks,
        popup: m.publicPopup(m.popupJson(popupRow, base, today)),
      });
    } catch (err) {
      log("error", "app_config_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't load app settings." });
    }
  });

  // Latest YouTube videos and Shorts (public; see lib/youtube.js).
  app.get("/api/app/videos", async (_req, res) => {
    try {
      const data = await getChannelVideos();
      res.set("Cache-Control", "public, max-age=600");
      res.json(data);
    } catch (err) {
      log("error", "app_videos_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't load videos." });
    }
  });

  // The store FAQ from the live theme (public; see lib/faq.js).
  app.get("/api/app/faq", async (_req, res) => {
    try {
      const faq = await getFaq();
      res.set("Cache-Control", "public, max-age=900");
      res.json(faq);
    } catch (err) {
      log("error", "app_faq_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't load the FAQ.", url: "https://store.mediko.ph/pages/faq" });
    }
  });

  // A product's published reviews from Judge.me (public; see lib/judgeme.js).
  // ?page=1&limit=10 pages through them; the summary covers all of them.
  // { enabled: false } until JUDGEME_API_TOKEN is set, so the app hides reviews.
  app.get("/api/app/reviews/:handle", async (req, res) => {
    if (!judgeme.configured()) return res.json({ enabled: false });
    const page = Math.max(1, Math.min(100, parseInt(req.query.page, 10) || 1));
    const limit = Math.max(1, Math.min(50, parseInt(req.query.limit, 10) || 10));
    try {
      const { summary, reviews } = await judgeme.getProductReviews(String(req.params.handle).toLowerCase());
      const start = (page - 1) * limit;
      res.set("Cache-Control", "public, max-age=300");
      res.json({ enabled: true, summary, reviews: reviews.slice(start, start + limit), page, hasMore: start + limit < reviews.length });
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: "Unknown product." });
      log("error", "app_reviews_failed", { handle: req.params.handle, message: err.message });
      res.status(500).json({ error: "Couldn't load reviews." });
    }
  });

  // A signed-in app customer reviews a product. Authorization carries their
  // Customer Account API access token; the review goes to Judge.me (and its
  // moderation) under their account name and email. One review per customer
  // per product. 401 = sign in again, 409 = already reviewed.
  app.post("/api/app/reviews/:handle", reviewLimiter, async (req, res) => {
    if (!judgeme.configured()) return res.status(503).json({ error: "Reviews are not available right now." });
    const handle = String(req.params.handle).toLowerCase();
    if (!judgeme.validHandle(handle)) return res.status(400).json({ error: "Unknown product." });
    const review = judgeme.validateReview(req.body);
    if (review.error) return res.status(400).json({ error: review.error });

    let customer;
    try {
      customer = await customerFromToken(tokenFrom(req.get("authorization")));
    } catch (err) {
      log("error", "app_review_customer_failed", { message: err.message });
      return res.status(500).json({ error: "Couldn't check your sign-in. Please try again." });
    }
    if (!customer) return res.status(401).json({ error: "Please sign in again to write a review." });
    if (!customer.email) return res.status(400).json({ error: "Your account needs an email address to write a review." });

    try {
      await queryAsync("INSERT INTO app_review_submissions (customer_id, product_handle) VALUES (?, ?)", [customer.id, handle]);
    } catch (err) {
      if (err.code === "ER_DUP_ENTRY") return res.status(409).json({ error: "You’ve already reviewed this product." });
      log("error", "app_review_record_failed", { message: err.message });
      return res.status(500).json({ error: "Couldn't send your review. Please try again." });
    }

    try {
      await judgeme.createReview(handle, customer, review);
      log("info", "app_review_submitted", { handle, rating: review.rating });
      res.status(201).json({ ok: true });
    } catch (err) {
      // Let them try again: the review never reached Judge.me.
      await queryAsync("DELETE FROM app_review_submissions WHERE customer_id = ? AND product_handle = ?", [customer.id, handle]).catch(() => {});
      if (err.status === 404) return res.status(404).json({ error: "This product can’t be reviewed yet." });
      log("error", "app_review_submit_failed", { handle, message: err.message });
      res.status(500).json({ error: "Couldn't send your review. Please try again." });
    }
  });

  // Chat ticket for a signed-in app customer (Customer Account access token in
  // Authorization). The app hands it to the chat service's /customer-session
  // to open the customer's one conversation without the chat form.
  app.post("/api/app/chat-ticket", reviewLimiter, async (req, res) => {
    let customer;
    try {
      customer = await customerFromToken(tokenFrom(req.get("authorization")));
    } catch (err) {
      log("error", "app_chat_ticket_customer_failed", { message: err.message });
      return res.status(500).json({ error: "Couldn't check your sign-in. Please try again." });
    }
    if (!customer) return res.status(401).json({ error: "Please sign in again to chat." });
    const ticket = signCustomerTicket(customer);
    if (!ticket) return res.status(503).json({ error: "Chat isn't available right now." });
    res.set("Cache-Control", "no-store");
    res.json({ ticket, apiUrl: process.env.CHAT_API_URL || null });
  });

  // The signed-in app customer's cart, shared with the website (lib/cartSync.js).
  // Body { cartId } = the app's current cart (or null); answers { cartId } to use.
  app.post("/api/app/cart/sync", cartSyncLimiter, async (req, res) => {
    let customer;
    try {
      customer = await customerFromToken(tokenFrom(req.get("authorization")));
    } catch (err) {
      log("error", "app_cart_sync_customer_failed", { message: err.message });
      return res.status(500).json({ error: "Couldn't check your sign-in." });
    }
    const id = customer && numericCustomerId(customer.id);
    if (!id) return res.status(401).json({ error: "Please sign in again." });
    try {
      const cartId = await syncCustomerCart(id, req.body && req.body.cartId, "app");
      res.set("Cache-Control", "no-store");
      res.json({ cartId });
    } catch (err) {
      log("error", "app_cart_sync_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't sync your cart." });
    }
  });

  // An app install's push token and topic choices. Authorization (optional)
  // carries the signed-in customer's access token: then the install is linked
  // to them; without it (signed out) the link is removed.
  app.post("/api/app/push/register", cartSyncLimiter, async (req, res) => {
    const { token, platform, topics, appVersion } = req.body || {};
    if (!push.validToken(token)) return res.status(400).json({ error: "Invalid push token." });
    let customerId = null;
    const access = tokenFrom(req.get("authorization"));
    if (access) {
      try {
        const customer = await customerFromToken(access);
        customerId = customer ? numericCustomerId(customer.id) : null;
      } catch (err) {
        log("warn", "push_register_customer_failed", { message: err.message });
        return res.status(500).json({ error: "Couldn't check your sign-in." });
      }
    }
    try {
      await push.registerDevice({ token, platform, customerId, topics, appVersion });
      res.json({ ok: true, linked: Boolean(customerId) });
    } catch (err) {
      log("error", "push_register_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't save notification settings." });
    }
  });

  // The app's notification inbox. Signed in (Customer Account access token):
  // the customer's notifications plus promotions; signed out: promotions only.
  app.get("/api/app/notifications", cartSyncLimiter, async (req, res) => {
    let customerId = null;
    const access = tokenFrom(req.get("authorization"));
    if (access) {
      try {
        const customer = await customerFromToken(access);
        customerId = customer ? numericCustomerId(customer.id) : null;
      } catch (err) {
        log("warn", "app_inbox_customer_failed", { message: err.message });
      }
    }
    try {
      res.set("Cache-Control", "no-store");
      res.json({ signedIn: Boolean(customerId), notifications: await push.inboxFor(customerId) });
    } catch (err) {
      log("error", "app_inbox_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't load notifications." });
    }
  });

  // Portal › Marketing › Push notifications: installs and recent notifications.
  app.get("/api/push", requireAdmin, async (_req, res) => {
    try {
      res.json(await push.pushStats());
    } catch (err) {
      log("error", "push_stats_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  // Portal: a promotion to every install with Promotions on.
  app.post("/api/push/promo", requireAdmin, async (req, res) => {
    const promo = push.validatePromo(req.body);
    if (promo.error) return res.status(400).json({ error: promo.error });
    try {
      const r = await push.sendPromo(promo, adminName(req));
      if (!r.devices) return res.status(400).json({ error: "No phones have Promotions turned on yet." });
      res.json(r);
    } catch (err) {
      log("error", "push_promo_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  // Portal: test notification to one customer's app (by their store email).
  app.post("/api/push/test", requireAdmin, async (req, res) => {
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Enter the customer's email." });
    try {
      const data = await shopifyGraphQL(
        `query PushTestCustomer($q: String!) { customers(first: 1, query: $q) { nodes { id } } }`,
        { q: `email:"${email.replace(/["\\]/g, "")}"` },
      );
      const id = String(data?.customers?.nodes?.[0]?.id || "").split("/").pop();
      if (!/^\d+$/.test(id)) return res.status(404).json({ error: "No customer with that email." });
      const r = await push.notifyCustomer(id, {
        kind: "test",
        ref: `${Date.now()}`,
        topic: "orders",
        title: "Test from Mediko",
        body: "Notifications are working. Tap to open your orders.",
        path: "/orders",
        sentBy: adminName(req),
      });
      if (!r.devices) return res.status(404).json({ error: "That customer has no app with notifications on (or isn't signed in on it)." });
      res.json(r);
    } catch (err) {
      log("error", "push_test_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  // ── Portal ──────────────────────────────────────────────────────────────────
  app.get("/api/mobile-app", requireAdmin, async (req, res) => {
    try {
      const [rows, config, popupRow] = await Promise.all([m.listBanners(), m.readConfig(), m.getPopupRow()]);
      const base = m.publicBase(req);
      const today = m.manilaToday();
      res.json({
        banners: rows.map((r) => m.bannerJson(r, base, today)),
        popup: m.popupJson(popupRow, base, today),
        config,
        socialNetworks: m.SOCIAL_NETWORKS,
        today,
        maxBanners: m.MAX_BANNERS,
      });
    } catch (err) {
      log("error", "mobile_app_load_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  // Store collections to pick from. Read through the Storefront API (as the app
  // does), so the list is exactly the collections the app can show. Uses the
  // public SHOPIFY_STOREFRONT_TOKEN (Headless channel) when set, else Shopify's
  // tokenless access.
  app.get("/api/mobile-app/collections", requireAdmin, async (_req, res) => {
    const shop = process.env.SHOPIFY_SHOP_DOMAIN;
    if (!shop) return res.status(503).json({ error: "SHOPIFY_SHOP_DOMAIN is not set on the server." });
    try {
      const token = process.env.SHOPIFY_STOREFRONT_TOKEN;
      const r = await fetch(`https://${shop}/api/${STOREFRONT_API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { "X-Shopify-Storefront-Access-Token": token } : {}) },
        body: JSON.stringify({ query: "{ collections(first: 100, sortKey: TITLE) { nodes { handle title } } }" }),
      });
      const json = await r.json().catch(() => ({}));
      if (!r.ok || json.errors?.length) throw new Error(json.errors?.[0]?.message || `Storefront API ${r.status}`);
      res.json({ collections: json.data.collections.nodes.map((c) => ({ handle: c.handle, title: c.title })) });
    } catch (err) {
      log("error", "mobile_app_collections_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/mobile-app/banners", requireAdmin, receiveImage, async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "Choose an image." });
    const info = m.imageInfo(req.file.buffer);
    if (!info || !info.width || !info.height) return res.status(400).json({ error: "Image must be a JPEG, PNG or WebP file." });
    if (info.width < 600) return res.status(400).json({ error: `Image is ${info.width}px wide; use at least 600px (1200px recommended).` });
    const fields = m.validateBannerFields(req.body);
    if (fields.error) return res.status(400).json({ error: fields.error });
    try {
      const [{ n }] = await queryAsync("SELECT COUNT(*) AS n FROM mobile_banners");
      if (n >= m.MAX_BANNERS) return res.status(400).json({ error: `At most ${m.MAX_BANNERS} banners. Delete an old one first.` });
      const fileName = await m.saveBannerFile(req.file.buffer, info.ext);
      const v = fields.value;
      const r = await queryAsync(
        `INSERT INTO mobile_banners (file_name, width, height, alt, link_type, link_value, starts_on, ends_on, active, sort_order, updated_by)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(MAX(sort_order), 0) + 1, ? FROM mobile_banners`,
        [fileName, info.width, info.height, v.alt, v.link_type, v.link_value, v.starts_on, v.ends_on, v.active, adminName(req)],
      );
      log("info", "mobile_banner_added", { id: r.insertId, width: info.width, height: info.height, by: adminName(req) });
      res.json({ success: true, id: r.insertId });
    } catch (err) {
      log("error", "mobile_banner_add_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  app.patch("/api/mobile-app/banners/:id", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid id" });
    const fields = m.validateBannerFields(req.body || {});
    if (fields.error) return res.status(400).json({ error: fields.error });
    const v = fields.value;
    try {
      const r = await queryAsync(
        `UPDATE mobile_banners SET alt = ?, link_type = ?, link_value = ?, starts_on = ?, ends_on = ?, active = ?, updated_by = ? WHERE id = ?`,
        [v.alt, v.link_type, v.link_value, v.starts_on, v.ends_on, v.active, adminName(req), id],
      );
      if (!r.affectedRows) return res.status(404).json({ error: "Not found" });
      log("info", "mobile_banner_updated", { id, by: adminName(req) });
      res.json({ success: true });
    } catch (err) {
      log("error", "mobile_banner_update_failed", { id, message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/mobile-app/banners/:id", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid id" });
    try {
      const rows = await queryAsync("SELECT file_name FROM mobile_banners WHERE id = ?", [id]);
      if (!rows.length) return res.status(404).json({ error: "Not found" });
      await queryAsync("DELETE FROM mobile_banners WHERE id = ?", [id]);
      await m.deleteBannerFile(rows[0].file_name);
      log("info", "mobile_banner_deleted", { id, by: adminName(req) });
      res.json({ success: true });
    } catch (err) {
      log("error", "mobile_banner_delete_failed", { id, message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  // Body { ids: [3, 1, 2] }: the full banner order.
  app.put("/api/mobile-app/banners/order", requireAdmin, async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(parseId) : null;
    if (!ids || ids.some((x) => !x) || new Set(ids).size !== ids.length) return res.status(400).json({ error: "Invalid order." });
    try {
      for (const [i, id] of ids.entries()) await queryAsync("UPDATE mobile_banners SET sort_order = ? WHERE id = ?", [i + 1, id]);
      res.json({ success: true });
    } catch (err) {
      log("error", "mobile_banner_order_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  // Body { shopCollections?: [handles], homeCollections?: [handles] }.
  // ── Marketing popup (one at a time) ─────────────────────────────────────────
  // POST creates it or replaces it with a new image; PATCH edits the fields.
  app.post("/api/mobile-app/popup", requireAdmin, receiveImage, async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "Choose an image." });
    const info = m.imageInfo(req.file.buffer);
    if (!info || !info.width || !info.height) return res.status(400).json({ error: "Image must be a JPEG, PNG or WebP file." });
    if (info.width < m.MIN_POPUP_WIDTH) return res.status(400).json({ error: `Image is ${info.width}px wide; use at least ${m.MIN_POPUP_WIDTH}px (1080px recommended).` });
    const fields = m.validatePopupFields(req.body);
    if (fields.error) return res.status(400).json({ error: fields.error });
    const v = fields.value;
    try {
      const old = await m.getPopupRow();
      const fileName = await m.saveBannerFile(req.file.buffer, info.ext);
      const r = await queryAsync(
        `INSERT INTO mobile_popups (file_name, width, height, alt, button_text, link_type, link_value, starts_on, ends_on, active, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [fileName, info.width, info.height, v.alt, v.button_text, v.link_type, v.link_value, v.starts_on, v.ends_on, v.active, adminName(req)],
      );
      if (old) {
        await queryAsync("DELETE FROM mobile_popups WHERE id <> ?", [r.insertId]);
        await m.deleteBannerFile(old.file_name);
      }
      log("info", "mobile_popup_saved", { id: r.insertId, replaced: Boolean(old), by: adminName(req) });
      res.json({ success: true, id: r.insertId });
    } catch (err) {
      log("error", "mobile_popup_save_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  app.patch("/api/mobile-app/popup", requireAdmin, async (req, res) => {
    const fields = m.validatePopupFields(req.body || {});
    if (fields.error) return res.status(400).json({ error: fields.error });
    const v = fields.value;
    try {
      const row = await m.getPopupRow();
      if (!row) return res.status(404).json({ error: "There is no popup yet." });
      await queryAsync(
        `UPDATE mobile_popups SET alt = ?, button_text = ?, link_type = ?, link_value = ?, starts_on = ?, ends_on = ?, active = ?, updated_by = ? WHERE id = ?`,
        [v.alt, v.button_text, v.link_type, v.link_value, v.starts_on, v.ends_on, v.active, adminName(req), row.id],
      );
      log("info", "mobile_popup_updated", { id: row.id, by: adminName(req) });
      res.json({ success: true });
    } catch (err) {
      log("error", "mobile_popup_update_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/mobile-app/popup", requireAdmin, async (req, res) => {
    try {
      const rows = await queryAsync("SELECT id, file_name FROM mobile_popups");
      if (!rows.length) return res.status(404).json({ error: "There is no popup." });
      await queryAsync("DELETE FROM mobile_popups");
      for (const r of rows) await m.deleteBannerFile(r.file_name);
      log("info", "mobile_popup_deleted", { by: adminName(req) });
      res.json({ success: true });
    } catch (err) {
      log("error", "mobile_popup_delete_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/mobile-app/config", requireAdmin, async (req, res) => {
    const body = req.body || {};
    const values = {};
    for (const [field, label] of [["shopCollections", "Shop page"], ["homeCollections", "Home shortcuts"]]) {
      if (!(field in body)) continue;
      const r = m.validateHandles(body[field], label);
      if (r.error) return res.status(400).json({ error: r.error });
      values[field] = r.value;
    }
    if ("socialLinks" in body) {
      const r = m.validateSocialLinks(body.socialLinks);
      if (r.error) return res.status(400).json({ error: r.error });
      values.socialLinks = r.value;
    }
    if (!Object.keys(values).length) return res.status(400).json({ error: "Nothing to save." });
    try {
      await m.writeConfig(values, adminName(req));
      log("info", "mobile_app_config_saved", { fields: Object.keys(values), by: adminName(req) });
      res.json({ success: true });
    } catch (err) {
      log("error", "mobile_app_config_save_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });
};
