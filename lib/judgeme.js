// Product reviews from Judge.me for the mobile app.
//
// Judge.me's API needs the private token (it can also edit reviews), so phones
// never call it: the gateway reads a product's reviews, keeps only published,
// non-spam ones, and passes on only what a shopper sees on the website. Never
// pass on reviewer emails, phone numbers or IP addresses (the API returns them).
// Each product's reviews are kept in memory for 15 minutes; when Judge.me fails,
// the last good copy keeps being served.
const { log } = require("./log");

const API = "https://judge.me/api/v1";
const TTL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const PER_PAGE = 100;
const MAX_PAGES = 5; // 500 reviews per product is plenty for the app
const MAX_CACHED = 500;
const HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;

const configured = () => Boolean(process.env.JUDGEME_API_TOKEN);
const shopDomain = () => process.env.JUDGEME_SHOP_DOMAIN || process.env.SHOPIFY_SHOP_DOMAIN;

async function call(path, params) {
  const url = new URL(`${API}${path}`);
  url.search = new URLSearchParams({ shop_domain: shopDomain(), api_token: process.env.JUDGEME_API_TOKEN, ...params }).toString();
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (res.status === 404) return null;
  // The URL carries the token: never log it.
  if (!res.ok) throw new Error(`Judge.me ${path} ${res.status}`);
  return res.json();
}

/** "Ma. Lorna Bernardo" → "Ma. Lorna B." (as review widgets show names). */
function shortName(name) {
  const words = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "Customer";
  if (words.length === 1) return words[0];
  return `${words.slice(0, -1).join(" ")} ${words[words.length - 1][0].toUpperCase()}.`;
}

/** Shown on the website: published, not hidden, not marked spam. */
const isPublic = (r) => Boolean(r) && r.published === true && r.hidden !== true && r.curated !== "spam";

/** Only the fields a shopper sees. */
function toReview(r) {
  return {
    id: r.id,
    rating: Math.max(1, Math.min(5, Math.round(Number(r.rating) || 0))),
    title: r.title ? String(r.title).trim() : null,
    body: String(r.body || "").trim(),
    author: shortName(r.reviewer?.name),
    verified: r.verified === "buyer" || r.verified === "verified-purchase",
    createdAt: r.created_at || null,
    pinned: Boolean(r.pinned),
    pictures: (r.pictures || [])
      .filter((p) => !p.hidden && p.urls?.original)
      .map((p) => ({ thumb: p.urls.compact || p.urls.small || p.urls.original, full: p.urls.huge || p.urls.original })),
  };
}

/** Average, count and how many reviews gave each star (5 → 1). */
function summarize(reviews) {
  const counts = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  for (const r of reviews) counts[r.rating] += 1;
  const total = reviews.length;
  const average = total ? Math.round((reviews.reduce((s, r) => s + r.rating, 0) / total) * 100) / 100 : 0;
  return { average, count: total, counts };
}

/** Pinned first, then newest. */
const byShown = (a, b) => Number(b.pinned) - Number(a.pinned) || String(b.createdAt).localeCompare(String(a.createdAt));

/** Checks a review from the app: { rating, title, body } cleaned, or { error }. */
function validateReview(input) {
  const rating = Number(input?.rating);
  const title = String(input?.title ?? "").replace(/\s+/g, " ").trim();
  const body = String(input?.body ?? "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return { error: "Choose 1 to 5 stars." };
  if (title.length > 100) return { error: "Keep the title to 100 characters." };
  if (body.length < 10) return { error: "Write at least a few words (10 characters)." };
  if (body.length > 3000) return { error: "Keep the review to 3,000 characters." };
  return { rating, title, body };
}

/**
 * Sends a review to Judge.me for the product, as the signed-in customer.
 * Judge.me applies the store's moderation (and marks verified buyers itself),
 * so it may not show until approved. Shown as "First L." like the website.
 */
async function createReview(handle, customer, review) {
  const found = await call("/products/-1", { handle });
  const externalId = found?.product?.external_id;
  if (!externalId) throw Object.assign(new Error("Product not found in Judge.me"), { status: 404 });
  const res = await fetch(`${API}/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      shop_domain: shopDomain(),
      api_token: process.env.JUDGEME_API_TOKEN,
      platform: "shopify",
      id: externalId,
      name: customer.name || "Customer",
      email: customer.email,
      rating: review.rating,
      ...(review.title ? { title: review.title } : {}),
      body: review.body,
      reviewer_name_format: "last_initial",
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Judge.me create review ${res.status}`);
  cache.delete(handle); // in case moderation is off and it shows right away
}

async function load(handle) {
  const found = await call("/products/-1", { handle });
  const productId = found?.product?.id;
  if (!productId) return { summary: summarize([]), reviews: [] };
  const raw = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const d = await call("/reviews", { product_id: String(productId), per_page: String(PER_PAGE), page: String(page) });
    const batch = d?.reviews || [];
    raw.push(...batch);
    if (batch.length < PER_PAGE) break;
  }
  const reviews = raw.filter(isPublic).map(toReview).sort(byShown);
  return { summary: summarize(reviews), reviews };
}

const cache = new Map(); // handle → { data, fetchedAt, inFlight }

/** A product's public reviews and summary. Cached 15 min per product; stale data beats an error. */
async function getProductReviews(handle, now = Date.now()) {
  if (!HANDLE_RE.test(handle)) throw Object.assign(new Error("Bad product handle"), { status: 400 });
  let entry = cache.get(handle);
  if (entry?.data && now - entry.fetchedAt < TTL_MS) return entry.data;
  if (!entry) {
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
    entry = { data: null, fetchedAt: 0, inFlight: null };
    cache.set(handle, entry);
  }
  if (!entry.inFlight) {
    entry.inFlight = load(handle)
      .then((data) => {
        entry.data = data;
        entry.fetchedAt = Date.now();
        return data;
      })
      .finally(() => {
        entry.inFlight = null;
      });
  }
  try {
    return await entry.inFlight;
  } catch (err) {
    log("warn", "judgeme_reviews_failed", { handle, message: err.message, servingStale: Boolean(entry.data) });
    if (entry.data) return entry.data;
    throw err;
  }
}

const validHandle = (h) => HANDLE_RE.test(h);

module.exports = { configured, validHandle, shortName, isPublic, toReview, summarize, validateReview, createReview, getProductReviews, _judgemeCache: cache };
