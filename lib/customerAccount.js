// Who is the signed-in app customer? The mobile app sends its Shopify Customer
// Account API access token; the gateway asks Shopify for that customer's id,
// name and email with it. A token Shopify rejects means "not signed in". The
// token is only passed on to Shopify, never logged or stored.
const { log } = require("./log");

const STORE_HOST = () => process.env.CUSTOMER_ACCOUNT_STORE_HOST || "store.mediko.ph";
const FETCH_TIMEOUT_MS = 8000;
const USER_AGENT = "MedikoGateway/1.0";
const TOKEN_RE = /^[\w.~+/=-]{20,4096}$/;

let graphqlUrl = null; // from the store's discovery document, cached for the process

async function endpoint() {
  if (graphqlUrl) return graphqlUrl;
  const res = await fetch(`https://${STORE_HOST()}/.well-known/customer-account-api`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Customer Account discovery ${res.status}`);
  const url = (await res.json())?.graphql_api;
  if (!/^https:\/\//.test(url || "")) throw new Error("Customer Account discovery has no graphql_api");
  graphqlUrl = url;
  return url;
}

const CUSTOMER_QUERY = `query GatewayCustomer { customer { id firstName lastName displayName emailAddress { emailAddress } phoneNumber { phoneNumber } } }`;

/** "Bearer abc" or "abc" → the token, or null when it doesn't look like one. */
function tokenFrom(header) {
  const t = String(header || "").replace(/^Bearer\s+/i, "").trim();
  return TOKEN_RE.test(t) ? t : null;
}

/**
 * The customer behind an access token: { id, name, email, phone }, or null when the
 * token is missing, expired or not Shopify's. Throws only when Shopify can't be
 * reached (so callers answer 500, not "sign in again").
 */
async function customerFromToken(token) {
  if (!token) return null;
  const res = await fetch(await endpoint(), {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT, Authorization: token },
    body: JSON.stringify({ query: CUSTOMER_QUERY }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`Customer Account API ${res.status}`);
  const json = await res.json();
  const c = json?.data?.customer;
  if (!c?.id) {
    log("warn", "customer_account_no_customer", { errors: (json?.errors || []).length });
    return null;
  }
  const name = [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.displayName || "";
  return { id: c.id, name, email: c.emailAddress?.emailAddress || null, phone: c.phoneNumber?.phoneNumber || null };
}

module.exports = { tokenFrom, customerFromToken, CUSTOMER_QUERY };
