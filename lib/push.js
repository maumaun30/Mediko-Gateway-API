// Push notifications to the Mediko mobile app, sent through Expo's push
// service (which delivers to Firebase on Android and APNs on iOS).
//
// The app registers each install's Expo push token with its topic choices
// (orders, chat, promos) and, when signed in, the customer it belongs to
// (push_devices). Notifications are logged in push_log, whose (kind, ref)
// unique key also stops duplicates (Shopify retries webhooks). Tokens Expo
// reports as no longer registered are deleted. EXPO_ACCESS_TOKEN (optional,
// .env) is sent when set, for Expo's "enhanced security" push setting.
const { queryAsync } = require("./db");
const { log } = require("./log");

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const TOKEN_RE = /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{10,100}\]$/;
const TOPICS = ["orders", "chat", "promos"];
const DEFAULT_TOPICS = { orders: true, chat: true, promos: false };
const CHANNEL = { orders: "orders", chat: "chat", promos: "promos" }; // Android channels made by the app
const BATCH = 100;

async function ensurePushTables() {
  try {
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS push_devices (
         token VARCHAR(160) NOT NULL PRIMARY KEY,
         platform VARCHAR(10) NOT NULL,
         customer_id VARCHAR(32) NULL,
         topics VARCHAR(200) NOT NULL,
         app_version VARCHAR(20) NULL,
         created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         last_seen TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
         INDEX idx_push_customer (customer_id)
       )`,
    );
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS push_log (
         id INT AUTO_INCREMENT PRIMARY KEY,
         kind VARCHAR(32) NOT NULL,
         ref VARCHAR(64) NOT NULL,
         customer_id VARCHAR(32) NULL,
         title VARCHAR(120) NOT NULL,
         body VARCHAR(400) NOT NULL,
         path VARCHAR(200) NULL,
         devices INT NOT NULL DEFAULT 0,
         sent INT NOT NULL DEFAULT 0,
         failed INT NOT NULL DEFAULT 0,
         sent_by VARCHAR(120) NULL,
         created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         UNIQUE KEY uniq_push_kind_ref (kind, ref),
         INDEX idx_push_created (created_at)
       )`,
    );
  } catch (err) {
    log("error", "migration_push_tables_failed", { message: err.message });
  }
}

const validToken = (t) => typeof t === "string" && TOKEN_RE.test(t);

/** { orders, chat, promos } booleans from whatever the app sent (missing → defaults). */
function cleanTopics(input) {
  const out = { ...DEFAULT_TOPICS };
  if (input && typeof input === "object") for (const k of TOPICS) if (typeof input[k] === "boolean") out[k] = input[k];
  return out;
}

/** Saves or updates an install. customerId null = signed out (the link is removed). */
async function registerDevice({ token, platform, customerId, topics, appVersion }) {
  await queryAsync(
    `INSERT INTO push_devices (token, platform, customer_id, topics, app_version) VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE platform = VALUES(platform), customer_id = VALUES(customer_id),
       topics = VALUES(topics), app_version = VALUES(app_version), last_seen = CURRENT_TIMESTAMP`,
    [token, platform === "ios" ? "ios" : "android", customerId || null, JSON.stringify(cleanTopics(topics)), appVersion ? String(appVersion).slice(0, 20) : null],
  );
}

const wantsTopic = (row, topic) => {
  try {
    return cleanTopics(JSON.parse(row.topics))[topic] === true;
  } catch {
    return DEFAULT_TOPICS[topic];
  }
};

/** Sends to Expo in batches; deletes tokens Expo says are gone. Resolves { sent, failed }. */
async function expoSend(tokens, { title, body, data, topic }) {
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < tokens.length; i += BATCH) {
    const chunk = tokens.slice(i, i + BATCH);
    const messages = chunk.map((to) => ({ to, title, body, data, sound: "default", channelId: CHANNEL[topic] || "orders", priority: "high" }));
    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(process.env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` } : {}),
        },
        body: JSON.stringify(messages),
        signal: AbortSignal.timeout(15000),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.errors?.[0]?.message || `Expo push ${res.status}`);
      const tickets = Array.isArray(json.data) ? json.data : [];
      const gone = [];
      tickets.forEach((t, k) => {
        if (t && t.status === "ok") sent += 1;
        else {
          failed += 1;
          if (t?.details?.error === "DeviceNotRegistered") gone.push(chunk[k]);
        }
      });
      if (gone.length) await queryAsync("DELETE FROM push_devices WHERE token IN (?)", [gone]);
    } catch (err) {
      failed += chunk.length;
      log("error", "push_send_failed", { message: err.message, count: chunk.length });
    }
  }
  return { sent, failed };
}

/**
 * Sends one notification to every install of a customer that wants `topic`,
 * once per (kind, ref). Resolves { devices, sent, failed } or null when it was
 * already sent.
 */
async function notifyCustomer(customerId, { kind, ref, topic, title, body, path, sentBy }) {
  const claim = await queryAsync(
    `INSERT IGNORE INTO push_log (kind, ref, customer_id, title, body, path, sent_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [kind, String(ref).slice(0, 64), String(customerId), title.slice(0, 120), body.slice(0, 400), path || null, sentBy || null],
  );
  if (claim.affectedRows !== 1) return null;
  const rows = await queryAsync("SELECT token, topics FROM push_devices WHERE customer_id = ?", [String(customerId)]);
  const tokens = rows.filter((r) => wantsTopic(r, topic)).map((r) => r.token);
  const result = tokens.length ? await expoSend(tokens, { title, body, topic, data: path ? { path } : {} }) : { sent: 0, failed: 0 };
  await queryAsync("UPDATE push_log SET devices = ?, sent = ?, failed = ? WHERE id = ?", [tokens.length, result.sent, result.failed, claim.insertId]);
  log("info", "push_sent", { kind, devices: tokens.length, sent: result.sent, failed: result.failed });
  return { devices: tokens.length, ...result };
}

const HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;

/** A promotion's text and where it opens, or { error }. Opens app screens only. */
function validatePromo(input) {
  const title = String(input?.title ?? "").replace(/\s+/g, " ").trim();
  const body = String(input?.body ?? "").replace(/\s+/g, " ").trim();
  if (!title) return { error: "Enter a title." };
  if (title.length > 65) return { error: "Keep the title to 65 characters." };
  if (!body) return { error: "Enter the message." };
  if (body.length > 178) return { error: "Keep the message to 178 characters (longer text is cut off on phones)." };
  const type = input?.link?.type || "home";
  const value = String(input?.link?.value ?? "").trim().toLowerCase();
  let path;
  if (type === "home") path = "/";
  else if (type === "health") path = "/health";
  else if (type === "product" || type === "collection") {
    if (!HANDLE_RE.test(value)) return { error: `Enter the ${type} handle (the last part of its store link).` };
    path = `/${type}/${value}`;
  } else return { error: "Choose where the notification opens." };
  return { title, body, path };
}

/** Sends a promotion to every install with Promotions on (signed in or not). */
async function sendPromo({ title, body, path }, sentBy) {
  const rows = await queryAsync("SELECT token, topics FROM push_devices");
  const tokens = rows.filter((r) => wantsTopic(r, "promos")).map((r) => r.token);
  const claim = await queryAsync(
    "INSERT INTO push_log (kind, ref, title, body, path, devices, sent_by) VALUES ('promo', ?, ?, ?, ?, ?, ?)",
    [`promo-${Date.now()}`, title, body, path, tokens.length, sentBy || null],
  );
  const result = tokens.length ? await expoSend(tokens, { title, body, topic: "promos", data: { path } }) : { sent: 0, failed: 0 };
  await queryAsync("UPDATE push_log SET sent = ?, failed = ? WHERE id = ?", [result.sent, result.failed, claim.insertId]);
  log("info", "push_promo_sent", { devices: tokens.length, sent: result.sent, failed: result.failed });
  return { devices: tokens.length, ...result };
}

/** Installs a promotion would reach right now. */
async function promoAudience() {
  const rows = await queryAsync("SELECT topics FROM push_devices");
  return rows.filter((r) => wantsTopic(r, "promos")).length;
}

/** "Order #1042 is on its way" for a Shopify fulfillment. */
function shippedMessage({ orderName, orderNumber, company, trackingNumber }) {
  const via = company ? ` with ${company}` : "";
  const tracking = trackingNumber ? ` Tracking number: ${trackingNumber}.` : "";
  return {
    title: `Order ${orderName} is on its way`,
    body: `Your order has shipped${via}.${tracking} Tap to track it.`,
    path: orderNumber ? `/order/${orderNumber}` : "/orders",
  };
}

async function pushStats() {
  const [devices] = await queryAsync(
    `SELECT COUNT(*) AS total, SUM(customer_id IS NOT NULL) AS signedIn, SUM(platform = 'android') AS android, SUM(platform = 'ios') AS ios
     FROM push_devices`,
  );
  const recent = await queryAsync(
    "SELECT id, kind, ref, title, body, path, devices, sent, failed, sent_by, created_at FROM push_log ORDER BY id DESC LIMIT 50",
  );
  return {
    devices: {
      total: Number(devices?.total || 0),
      signedIn: Number(devices?.signedIn || 0),
      android: Number(devices?.android || 0),
      ios: Number(devices?.ios || 0),
      promos: await promoAudience(),
    },
    recent,
  };
}

module.exports = { TOPICS, DEFAULT_TOPICS, ensurePushTables, validToken, cleanTopics, registerDevice, expoSend, notifyCustomer, shippedMessage, pushStats, validatePromo, sendPromo };
