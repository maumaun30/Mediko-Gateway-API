// Delivery tracking for J&T Express PH shipments.
//
// Shopify doesn't get J&T Philippines tracking updates on its own, so shipped
// orders stayed "Shipped". The gateway follows each J&T shipment itself and
// writes the courier's progress onto the Shopify fulfillment
// (fulfillmentEventCreate, needs write_fulfillments). That fires Shopify's
// fulfillment_events/create webhook, which drives the app's order status and
// the out-for-delivery / delivered push notifications (lib/pushEvents.js).
//
// The status source is swappable (SOURCES). Today: 17TRACK's tracking API
// (TRACK17_API_KEY, carrier 100240 = J&T Express PH). When J&T's own API
// access arrives, add a source and set TRACKING_PROVIDER.
const { queryAsync } = require("./db");
const { log } = require("./log");
const { shopifyConfigured, shopifyGraphQL } = require("./shopifyAdmin");

const JT_RE = /\bj\s*&?\s*t\b|jtexpress|j&t/i;
const MAX_AGE_DAYS = 30;
const DEFAULT_POLL_MINUTES = 180;

// Courier status → Shopify FulfillmentEventStatus (null: nothing to write).
const SHOPIFY_STATUS = {
  in_transit: "IN_TRANSIT",
  out_for_delivery: "OUT_FOR_DELIVERY",
  ready_for_pickup: "READY_FOR_PICKUP",
  attempted_delivery: "ATTEMPTED_DELIVERY",
  delivered: "DELIVERED",
};

// ── Sources ────────────────────────────────────────────────────────────────
// Each source: register(numbers) (optional) and status(numbers) → Map(number →
// { status, at, message }) with status one of SHOPIFY_STATUS's keys or "pending".

const T17_URL = "https://api.17track.net/track/v2.4";
const T17_JT_PH = 100240;
const T17_STATUS = {
  InTransit: "in_transit",
  OutForDelivery: "out_for_delivery",
  AvailableForPickup: "ready_for_pickup",
  DeliveryFailure: "attempted_delivery",
  Delivered: "delivered",
};

async function t17(path, body) {
  const res = await fetch(`${T17_URL}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "17token": process.env.TRACK17_API_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.code !== 0) throw new Error(`17TRACK ${path}: ${json?.data?.errors?.[0]?.message || json.message || res.status}`);
  return json.data || {};
}

const seventeenTrack = {
  name: "17TRACK",
  configured: () => Boolean(process.env.TRACK17_API_KEY),
  /** Registers numbers (40 per call). Already-registered numbers count as done. */
  async register(numbers) {
    const done = new Set();
    for (let i = 0; i < numbers.length; i += 40) {
      const batch = numbers.slice(i, i + 40);
      const d = await t17("register", batch.map((number) => ({ number, carrier: T17_JT_PH })));
      for (const a of d.accepted || []) done.add(a.number);
      for (const r of d.rejected || []) if (/already/i.test(r.error?.message || "")) done.add(r.number);
    }
    return done;
  },
  async status(numbers) {
    const out = new Map();
    for (let i = 0; i < numbers.length; i += 40) {
      const batch = numbers.slice(i, i + 40);
      const d = await t17("gettrackinfo", batch.map((number) => ({ number, carrier: T17_JT_PH })));
      for (const a of d.accepted || []) {
        const latest = a.track_info?.latest_status?.status;
        const ev = a.track_info?.latest_event;
        out.set(a.number, { status: T17_STATUS[latest] || "pending", at: ev?.time_utc || null, message: ev?.description || null });
      }
    }
    return out;
  },
  async quota() {
    const d = await t17("getquota", {});
    return { total: d.quota_total ?? null, used: d.quota_used ?? null, remaining: d.quota_remain ?? null };
  },
};

const SOURCES = { "17track": seventeenTrack };

function source() {
  const s = SOURCES[String(process.env.TRACKING_PROVIDER || "17track").toLowerCase()];
  return s && s.configured() ? s : null;
}

const trackingConfigured = () => Boolean(source() && shopifyConfigured());

// ── Table ─────────────────────────────────────────────────────────────────

async function ensureTrackingTable() {
  try {
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS tracked_shipments (
         fulfillment_id BIGINT NOT NULL PRIMARY KEY,
         order_id BIGINT NULL,
         order_name VARCHAR(64) NULL,
         tracking_number VARCHAR(64) NOT NULL,
         status VARCHAR(24) NOT NULL DEFAULT 'pending',
         registered TINYINT(1) NOT NULL DEFAULT 0,
         last_event_at DATETIME NULL,
         last_checked DATETIME NULL,
         last_error VARCHAR(255) NULL,
         done TINYINT(1) NOT NULL DEFAULT 0,
         created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         INDEX idx_tracked_open (done, created_at)
       )`,
    );
  } catch (err) {
    log("error", "migration_tracked_shipments_failed", { message: err.message });
  }
}

const isJT = (company) => JT_RE.test(String(company || ""));
const cleanNumber = (n) => String(n || "").replace(/\s+/g, "").toUpperCase();
const validNumber = (n) => /^[A-Z0-9]{8,30}$/.test(n);

/** Starts following a J&T shipment (from the fulfillments/create webhook or a backfill). */
async function trackShipment({ fulfillmentId, orderId, orderName, company, trackingNumber }) {
  const number = cleanNumber(trackingNumber);
  if (!trackingConfigured() || !isJT(company) || !validNumber(number) || !fulfillmentId) return false;
  const r = await queryAsync(
    `INSERT IGNORE INTO tracked_shipments (fulfillment_id, order_id, order_name, tracking_number) VALUES (?, ?, ?, ?)`,
    [fulfillmentId, orderId || null, orderName ? String(orderName).slice(0, 64) : null, number],
  );
  if (r.affectedRows === 1) log("info", "tracking_started", { orderName, fulfillmentId });
  return r.affectedRows === 1;
}

/** Writes one courier update onto the Shopify fulfillment. */
async function writeShopifyEvent(fulfillmentId, update) {
  const data = await shopifyGraphQL(
    `mutation TrackingEvent($e: FulfillmentEventInput!) {
       fulfillmentEventCreate(fulfillmentEvent: $e) { fulfillmentEvent { id status } userErrors { field message } }
     }`,
    {
      e: {
        fulfillmentId: `gid://shopify/Fulfillment/${fulfillmentId}`,
        status: SHOPIFY_STATUS[update.status],
        ...(update.at ? { happenedAt: update.at } : {}),
        ...(update.message ? { message: String(update.message).slice(0, 255) } : {}),
      },
    },
  );
  const err = data?.fulfillmentEventCreate?.userErrors?.[0]?.message;
  if (err) throw new Error(err);
}

/**
 * One pass: register new shipments, read their latest status and write any
 * change to Shopify. Stops following a shipment once delivered or after 30 days.
 * Resolves { checked, updated }.
 */
async function pollOnce() {
  const src = source();
  if (!src || !shopifyConfigured()) return { checked: 0, updated: 0 };
  await queryAsync(`UPDATE tracked_shipments SET done = 1 WHERE done = 0 AND created_at < NOW() - INTERVAL ${MAX_AGE_DAYS} DAY`);
  const rows = await queryAsync("SELECT * FROM tracked_shipments WHERE done = 0 ORDER BY created_at LIMIT 400");
  if (!rows.length) return { checked: 0, updated: 0 };

  const unregistered = rows.filter((r) => !r.registered).map((r) => r.tracking_number);
  if (unregistered.length && src.register) {
    const ok = await src.register(unregistered);
    if (ok.size) await queryAsync("UPDATE tracked_shipments SET registered = 1 WHERE tracking_number IN (?)", [[...ok]]);
    rows.forEach((r) => ok.has(r.tracking_number) && (r.registered = 1));
  }
  const ready = rows.filter((r) => r.registered || !src.register);
  const statuses = await src.status([...new Set(ready.map((r) => r.tracking_number))]);

  let updated = 0;
  for (const r of ready) {
    const u = statuses.get(r.tracking_number);
    if (!u) {
      await queryAsync("UPDATE tracked_shipments SET last_checked = NOW() WHERE fulfillment_id = ?", [r.fulfillment_id]);
      continue;
    }
    const changed = u.status !== r.status && SHOPIFY_STATUS[u.status];
    let error = null;
    if (changed) {
      try {
        await writeShopifyEvent(r.fulfillment_id, u);
        updated += 1;
        log("info", "tracking_status_written", { orderName: r.order_name, status: u.status });
      } catch (err) {
        error = err.message.slice(0, 255);
        log("error", "tracking_write_failed", { orderName: r.order_name, status: u.status, message: err.message });
      }
    }
    await queryAsync(
      `UPDATE tracked_shipments SET status = ?, last_event_at = ?, last_checked = NOW(), last_error = ?, done = ? WHERE fulfillment_id = ?`,
      [error ? r.status : u.status, u.at ? new Date(u.at) : r.last_event_at, error, !error && u.status === "delivered" ? 1 : 0, r.fulfillment_id],
    );
  }
  return { checked: ready.length, updated };
}

let timer = null;
let running = false;
/** Starts the background poller (every TRACKING_POLL_MINUTES, default 180). */
function startTrackingPoller() {
  if (timer || !trackingConfigured()) return;
  const minutes = Math.max(30, Number(process.env.TRACKING_POLL_MINUTES) || DEFAULT_POLL_MINUTES);
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const r = await pollOnce();
      if (r.checked) log("info", "tracking_poll", r);
    } catch (err) {
      log("error", "tracking_poll_failed", { message: err.message });
    } finally {
      running = false;
    }
  };
  timer = setInterval(run, minutes * 60 * 1000);
  if (timer.unref) timer.unref();
  setTimeout(run, 60 * 1000).unref?.(); // first pass a minute after boot
  log("info", "tracking_poller_started", { provider: source().name, minutes });
}

/** Recent J&T fulfillments not yet delivered (for "Track recent shipments"). */
async function backfill(days = 14) {
  if (!trackingConfigured()) return 0;
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const data = await shopifyGraphQL(
    `query TrackingBackfill($q: String!) {
       orders(first: 100, query: $q, sortKey: CREATED_AT, reverse: true) {
         nodes { id name fulfillments(first: 5) { id status displayStatus trackingInfo(first: 1) { company number } } }
       }
     }`,
    { q: `fulfillment_status:shipped created_at:>=${since}` },
  );
  let added = 0;
  for (const o of data?.orders?.nodes || []) {
    for (const f of o.fulfillments || []) {
      if (f.status !== "SUCCESS" || f.displayStatus === "DELIVERED") continue;
      const t = (f.trackingInfo || [])[0];
      const ok = await trackShipment({
        fulfillmentId: String(f.id).split("/").pop(),
        orderId: String(o.id).split("/").pop(),
        orderName: o.name,
        company: t?.company,
        trackingNumber: t?.number,
      });
      if (ok) added += 1;
    }
  }
  return added;
}

async function trackingStatus() {
  const src = source();
  const [counts] = await queryAsync(
    `SELECT SUM(done = 0) AS following, SUM(status = 'delivered') AS delivered, SUM(last_error IS NOT NULL AND done = 0) AS errors FROM tracked_shipments`,
  );
  let quota = null;
  if (src?.quota) quota = await src.quota().catch(() => null);
  const recent = await queryAsync(
    "SELECT order_name, tracking_number, status, last_event_at, last_checked, last_error, done FROM tracked_shipments ORDER BY created_at DESC LIMIT 20",
  );
  return {
    configured: trackingConfigured(),
    provider: src?.name || null,
    following: Number(counts?.following || 0),
    delivered: Number(counts?.delivered || 0),
    errors: Number(counts?.errors || 0),
    quota,
    recent,
  };
}

module.exports = { SHOPIFY_STATUS, isJT, cleanNumber, validNumber, ensureTrackingTable, trackShipment, pollOnce, startTrackingPoller, backfill, trackingStatus, trackingConfigured };
