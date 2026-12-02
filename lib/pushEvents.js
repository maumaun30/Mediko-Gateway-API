// Order-progress push notifications from Shopify's fulfillment_events/create
// webhook: "out for delivery" and "delivered" (the courier's tracking updates,
// as Shopify receives them). Order shipped comes from fulfillments/create in
// lib/sms.js. Each event notifies once (push_log kind + fulfillment id).
const { log } = require("./log");
const { notifyCustomer } = require("./push");
const { shopifyConfigured, shopifyGraphQL } = require("./shopifyAdmin");
const { verifyShopifyWebhook } = require("./sms");

const MESSAGES = {
  out_for_delivery: (name) => ({ title: `Order ${name} arrives today`, body: "Your order is out for delivery. Please keep your phone nearby for the courier." }),
  delivered: (name) => ({ title: `Order ${name} was delivered`, body: "Your order has arrived. Thank you for shopping with Mediko!" }),
};

/** The order's name ("#1042") and customer id, or null. */
async function orderCustomer(orderId) {
  if (!shopifyConfigured() || !orderId) return null;
  const data = await shopifyGraphQL(`query OrderCustomer($id: ID!) { order(id: $id) { name customer { id } } }`, { id: `gid://shopify/Order/${orderId}` });
  const customerId = String(data?.order?.customer?.id || "").split("/").pop();
  return /^\d+$/.test(customerId) ? { name: data.order.name || `#${orderId}`, customerId } : null;
}

/** Push for one fulfillment event payload (only statuses we notify about). */
async function notifyFulfillmentEvent(ev) {
  const make = MESSAGES[ev.status];
  if (!make || !ev.fulfillment_id) return;
  const o = await orderCustomer(ev.order_id);
  if (!o) return;
  const number = (/^#?(\d+)$/.exec(o.name) || [])[1];
  await notifyCustomer(o.customerId, {
    kind: `order_${ev.status}`,
    ref: String(ev.fulfillment_id),
    topic: "orders",
    ...make(o.name),
    path: number ? `/order/${number}` : "/orders",
  });
}

async function handleFulfillmentEventWebhook(req, res) {
  if (!verifyShopifyWebhook(req.body, req.get("X-Shopify-Hmac-Sha256"))) {
    log("warn", "push_webhook_bad_hmac", { ip: req.ip });
    return res.status(401).send("Unauthorized");
  }
  if (req.get("X-Shopify-Topic") !== "fulfillment_events/create") return res.status(200).send("ignored");
  let ev;
  try {
    ev = JSON.parse(req.body.toString("utf8"));
  } catch {
    return res.status(400).send("Bad JSON");
  }
  res.status(200).send("ok");
  notifyFulfillmentEvent(ev || {}).catch((err) => log("error", "push_fulfillment_event_failed", { status: ev?.status, message: err.message }));
}

module.exports = { MESSAGES, notifyFulfillmentEvent, handleFulfillmentEventWebhook };
