// Account deletion requests: the app (signed-in customer), a public web page
// for people without the app (Google Play asks for one), and the staff side
// in Gateway › Requests › Account deletion. See lib/accountDeletion.js.
const express = require("express");
const { renderAdminEmail, gatewayLink } = require("../lib/adminEmail");
const { requireAdmin } = require("../lib/auth");
const { customerIdByEmail, eraseCustomer, openOrders, publicRequest } = require("../lib/accountDeletion");
const { tokenFrom, customerFromToken } = require("../lib/customerAccount");
const { numericCustomerId } = require("../lib/chatTicket");
const { TESTING_MODE } = require("../lib/config");
const { queryAsync } = require("../lib/db");
const { escapeHtml } = require("../lib/emailFormat");
const { appRequestLimiter, submitLimiter } = require("../lib/limits");
const { log } = require("../lib/log");
const { transporter } = require("../lib/mailer");
const { adminName, adminRecipients } = require("../lib/settings");
const { recordVars, sendTemplateEmail } = require("../lib/templates");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const clip = (v, max) => String(v ?? "").trim().slice(0, max);

async function signedInCustomer(req, res) {
  let c;
  try {
    c = await customerFromToken(tokenFrom(req.get("authorization")));
  } catch (err) {
    log("error", "deletion_customer_failed", { message: err.message });
    res.status(500).json({ error: "Couldn't check your sign-in. Please try again." });
    return null;
  }
  const id = c && numericCustomerId(c.id);
  if (!id) {
    res.status(401).json({ error: "Please sign in again." });
    return null;
  }
  return { ...c, numericId: id };
}

/** Saves a request, flags open orders for staff, emails the customer and the team. */
async function createRequest({ customerId, email, name, reason, source, metadata }) {
  let names = [];
  try { names = await openOrders(customerId); } catch (err) { log("error", "deletion_open_orders_failed", { message: err.message }); }
  const result = await queryAsync(
    `INSERT INTO account_deletion_requests
       (customer_id, email_address, full_name, reason, source, open_orders, open_order_names, metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [customerId, email, name || null, reason || null, source, names.length, names.join(", ").slice(0, 500) || null, metadata || null],
  );
  const id = result.insertId;
  log("info", "account_deletion_requested", { id, source, openOrders: names.length });

  sendTemplateEmail("account_deletion_received", email, recordVars("deletion", { id, full_name: name }), undefined, { deletionId: id });
  try {
    const { html, text } = renderAdminEmail({
      preheader: `${name || email} asked to delete their account`,
      eyebrow: "Account deletion",
      title: "Account deletion request",
      badge: { text: names.length ? `${names.length} open order${names.length === 1 ? "" : "s"}` : "Pending review", tone: names.length ? "warning" : "pending" },
      intro: `**${name || email}** asked to delete their Mediko.ph account${source === "web" ? " (from the website form, not signed in)" : " from the app"}.`,
      rows: [
        { label: "Request", value: `#${id}`, kind: "mono" },
        { label: "Email", value: email, kind: "email" },
        { label: "Open orders", value: names.length ? names.join(", ") : "None" },
      ],
      blocks: reason ? [{ label: "Reason", text: reason }] : [],
      cta: { label: "Review request", href: gatewayLink(`requests/account-deletion/${id}`) },
    });
    await transporter.sendMail({
      from: `"Mediko Gateway" <${process.env.MAIL_FROM}>`,
      ...adminRecipients(),
      subject: `[Mediko] Account deletion request #${id}`,
      html,
      text,
    });
  } catch (err) {
    log("error", "deletion_admin_email_failed", { id, message: err.message });
  }
  return id;
}

function webPage(title, body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Mediko.ph</title></head>
<body style="margin:0;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;background:#f1f5f9;color:#334155;padding:32px 16px;">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 1px 3px rgba(15,34,55,.08);">
<div style="background:#187adc;padding:20px;text-align:center;"><a href="https://store.mediko.ph"><img src="/admin-dashboard/mediko-logo-email.png" width="150" height="26" alt="Mediko.ph"></a></div>
<div style="height:4px;background:#ffb73a;"></div>
<div style="padding:24px 24px 28px;line-height:1.6;">${body}</div></div></body></html>`;
}

const field = "display:block;width:100%;box-sizing:border-box;margin:4px 0 14px;padding:12px;border:1px solid #cbd5e1;border-radius:10px;font:inherit;";

module.exports = function register(app) {
  // ── App (signed-in customer) ──────────────────────────────────────────────
  app.get("/api/app/account/deletion", appRequestLimiter, async (req, res) => {
    const c = await signedInCustomer(req, res);
    if (!c) return;
    try {
      const [row] = await queryAsync(
        "SELECT * FROM account_deletion_requests WHERE customer_id = ? ORDER BY created_at DESC LIMIT 1",
        [c.numericId],
      );
      res.set("Cache-Control", "no-store");
      res.json({ request: publicRequest(row) });
    } catch (err) {
      log("error", "deletion_status_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't load your request." });
    }
  });

  app.post("/api/app/account/deletion", appRequestLimiter, async (req, res) => {
    const c = await signedInCustomer(req, res);
    if (!c) return;
    if (!c.email) return res.status(400).json({ error: "Your account has no email address. Please contact us instead." });
    try {
      const [open] = await queryAsync(
        "SELECT id FROM account_deletion_requests WHERE customer_id = ? AND status = 'pending' LIMIT 1",
        [c.numericId],
      );
      if (open) return res.status(409).json({ error: "You already have a deletion request being reviewed." });
      const id = await createRequest({
        customerId: c.numericId, email: c.email, name: c.name, reason: clip(req.body?.reason, 1000), source: "app",
        metadata: JSON.stringify({ ip: req.ip, user_agent: req.get("User-Agent") }),
      });
      res.status(201).json({ id });
    } catch (err) {
      log("error", "deletion_create_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't send your request. Please try again." });
    }
  });

  app.delete("/api/app/account/deletion", appRequestLimiter, async (req, res) => {
    const c = await signedInCustomer(req, res);
    if (!c) return;
    try {
      const r = await queryAsync(
        "UPDATE account_deletion_requests SET status = 'cancelled', decided_at = NOW(), decided_by = 'customer' WHERE customer_id = ? AND status = 'pending'",
        [c.numericId],
      );
      if (!r.affectedRows) return res.status(404).json({ error: "There's no request to cancel." });
      log("info", "account_deletion_cancelled", { source: "app" });
      res.json({ ok: true });
    } catch (err) {
      log("error", "deletion_cancel_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't cancel your request. Please try again." });
    }
  });

  // Builds that erased right away: they must update (requests now go to staff).
  app.post("/api/app/account/delete", (_req, res) =>
    res.status(410).json({ error: "Please update the Mediko app to request account deletion." }));

  // ── Public web page (people without the app; linked from the store listing) ──
  app.get("/account-deletion", (_req, res) => {
    res.send(webPage("Delete your account", `
      <h1 style="margin:0 0 8px;font-size:22px;color:#1a2e4a;">Delete your Mediko.ph account</h1>
      <p style="margin:0 0 12px;">Use the email of your Mediko.ph account. Our team reviews every request and emails you when it's done. Your profile, saved addresses and app settings are erased; records we must keep by law (like past orders and receipts) are kept as described in our <a href="https://store.mediko.ph/policies/privacy-policy" style="color:#187adc;">Privacy Policy</a>.</p>
      <p style="margin:0 0 18px;">Have the app? Go to Account › Delete account instead.</p>
      <form method="POST" action="/account-deletion">
        <input type="hidden" name="form_loaded_at" value="${Date.now()}">
        <div style="position:absolute;left:-9999px;" aria-hidden="true"><input name="hp_website" tabindex="-1" autocomplete="off"></div>
        <label>Full name<input name="full_name" required maxlength="120" autocomplete="name" style="${field}"></label>
        <label>Account email<input name="email_address" type="email" required maxlength="255" autocomplete="email" style="${field}"></label>
        <label>Reason (optional)<textarea name="reason" maxlength="1000" rows="3" style="${field}"></textarea></label>
        <button type="submit" style="width:100%;background:#BB3A45;color:#fff;border:0;border-radius:10px;padding:14px;font-family:inherit;font-size:15px;font-weight:600;cursor:pointer;">Request account deletion</button>
      </form>`));
  });

  app.post("/account-deletion", submitLimiter, express.urlencoded({ extended: false, limit: "10kb" }), async (req, res) => {
    const b = req.body || {};
    const done = () => res.send(webPage("Request received", `
      <h1 style="margin:0 0 8px;font-size:22px;color:#1a2e4a;">Request received</h1>
      <p style="margin:0;">If there's a Mediko.ph account with that email, we've emailed you a confirmation. Our team will review it and let you know when it's done.</p>`));
    const email = clip(b.email_address, 255).toLowerCase();
    const name = clip(b.full_name, 120);
    if (!EMAIL_RE.test(email) || name.length < 2) {
      return res.status(400).send(webPage("Check your details", `<p>Please enter your name and the email of your Mediko.ph account. <a href="/account-deletion" style="color:#187adc;">Go back</a></p>`));
    }
    const loaded = parseInt(b.form_loaded_at, 10);
    if (!TESTING_MODE && (!loaded || Date.now() - loaded < 3000)) return done(); // time trap: silent
    if (Object.keys(b).some((k) => k.startsWith("hp_") && b[k])) return done(); // honeypot: silent
    try {
      const [open] = await queryAsync(
        "SELECT id FROM account_deletion_requests WHERE LOWER(email_address) = ? AND status = 'pending' LIMIT 1",
        [email],
      );
      if (open) return done();
      let customerId = null;
      try { customerId = await customerIdByEmail(email); } catch (err) { log("error", "deletion_lookup_failed", { message: err.message }); }
      await createRequest({
        customerId, email, name, reason: clip(b.reason, 1000), source: "web",
        metadata: JSON.stringify({ ip: req.ip, user_agent: req.get("User-Agent") }),
      });
      done();
    } catch (err) {
      log("error", "deletion_web_failed", { message: err.message });
      res.status(500).send(webPage("Something went wrong", `<p>Please try again later, or email us at info@mediko.ph.</p>`));
    }
  });

  // ── Staff (Gateway) ───────────────────────────────────────────────────────
  app.get("/api/account-deletions", requireAdmin, async (req, res) => {
    const status = ["pending", "approved", "rejected", "cancelled"].includes(req.query.status) ? req.query.status : null;
    try {
      const rows = await queryAsync(
        `SELECT id, customer_id, email_address, full_name, source, status, open_orders, created_at
           FROM account_deletion_requests ${status ? "WHERE status = ?" : ""} ORDER BY created_at DESC LIMIT 200`,
        status ? [status] : [],
      );
      res.json({ data: rows });
    } catch (err) {
      log("error", "deletion_list_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/account-deletions/:id", requireAdmin, async (req, res) => {
    try {
      const [row] = await queryAsync("SELECT * FROM account_deletion_requests WHERE id = ?", [parseInt(req.params.id, 10) || 0]);
      if (!row) return res.status(404).json({ error: "Not found." });
      // Refresh the open orders so staff see the current picture.
      if (row.status === "pending" && row.customer_id) {
        try { row.open_order_names = (await openOrders(row.customer_id)).join(", ") || null; } catch { /* keep saved */ }
      }
      res.json(row);
    } catch (err) {
      log("error", "deletion_get_failed", { message: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/account-deletions/:id/approve", requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10) || 0;
    try {
      const [row] = await queryAsync("SELECT * FROM account_deletion_requests WHERE id = ?", [id]);
      if (!row) return res.status(404).json({ error: "Not found." });
      if (row.status !== "pending") return res.status(409).json({ error: "This request was already handled." });
      let customerId = row.customer_id;
      if (!customerId) {
        try { customerId = await customerIdByEmail(row.email_address); } catch { /* handled below */ }
      }
      if (customerId) await eraseCustomer(customerId);
      await queryAsync(
        "UPDATE account_deletion_requests SET status = 'approved', customer_id = ?, decided_by = ?, decided_at = NOW() WHERE id = ?",
        [customerId, adminName(req), id],
      );
      log("info", "account_deletion_approved", { id, erased: Boolean(customerId), by: adminName(req) });
      const emailed = await sendTemplateEmail("account_deletion_approved", row.email_address, recordVars("deletion", { id, full_name: row.full_name }), undefined, { deletionId: id });
      res.json({ ok: true, erased: Boolean(customerId), emailed });
    } catch (err) {
      log("error", "account_deletion_approve_failed", { id, message: err.message });
      res.status(500).json({ error: `Shopify couldn't erase the account: ${err.message}` });
    }
  });

  app.post("/api/account-deletions/:id/reject", requireAdmin, async (req, res) => {
    const id = parseInt(req.params.id, 10) || 0;
    const reason = clip(req.body?.reason, 2000);
    if (reason.length < 5) return res.status(400).json({ error: "Tell the customer why (at least 5 characters)." });
    try {
      const [row] = await queryAsync("SELECT * FROM account_deletion_requests WHERE id = ?", [id]);
      if (!row) return res.status(404).json({ error: "Not found." });
      if (row.status !== "pending") return res.status(409).json({ error: "This request was already handled." });
      await queryAsync(
        "UPDATE account_deletion_requests SET status = 'rejected', rejection_reason = ?, decided_by = ?, decided_at = NOW() WHERE id = ?",
        [reason, adminName(req), id],
      );
      log("info", "account_deletion_rejected", { id, by: adminName(req) });
      const emailed = await sendTemplateEmail("account_deletion_rejected", row.email_address, recordVars("deletion", { id, full_name: row.full_name }, { reason }), undefined, { deletionId: id });
      res.json({ ok: true, emailed });
    } catch (err) {
      log("error", "account_deletion_reject_failed", { id, message: err.message });
      res.status(500).json({ error: err.message });
    }
  });
};
