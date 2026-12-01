const test = require("node:test");
const assert = require("node:assert/strict");
const { shortName, isPublic, toReview, summarize, getProductReviews } = require("../lib/judgeme");

const RAW = {
  id: 7,
  title: " Ayos ",
  body: " Maganda ang packaging. ",
  rating: 5,
  reviewer: { name: "Ma. Lorna Bernardo", email: "secret@example.com", phone: "+639171234567" },
  ip_address: "203.0.113.9",
  curated: "ok",
  published: true,
  hidden: false,
  verified: "verified-purchase",
  pinned: false,
  created_at: "2026-11-30T19:57:13+00:00",
  pictures: [
    { hidden: false, urls: { original: "https://img/o.jpg", compact: "https://img/c.jpg", huge: "https://img/h.jpg" } },
    { hidden: true, urls: { original: "https://img/hidden.jpg" } },
  ],
};

test("shortName keeps first names and the last initial", () => {
  assert.equal(shortName("Ma. Lorna Bernardo"), "Ma. Lorna B.");
  assert.equal(shortName("juan dela cruz"), "juan dela C.");
  assert.equal(shortName("Cher"), "Cher");
  assert.equal(shortName("  "), "Customer");
  assert.equal(shortName(undefined), "Customer");
});

test("isPublic keeps only published, visible, non-spam reviews", () => {
  assert.equal(isPublic(RAW), true);
  assert.equal(isPublic({ ...RAW, published: false }), false);
  assert.equal(isPublic({ ...RAW, hidden: true }), false);
  assert.equal(isPublic({ ...RAW, curated: "spam" }), false);
  assert.equal(isPublic(null), false);
});

test("toReview passes on no contact details and skips hidden pictures", () => {
  const r = toReview(RAW);
  assert.deepEqual(r, {
    id: 7,
    rating: 5,
    title: "Ayos",
    body: "Maganda ang packaging.",
    author: "Ma. Lorna B.",
    verified: true,
    createdAt: "2026-11-30T19:57:13+00:00",
    pinned: false,
    pictures: [{ thumb: "https://img/c.jpg", full: "https://img/h.jpg" }],
  });
  const text = JSON.stringify(r);
  for (const leak of ["secret@example.com", "639171234567", "203.0.113.9", "Bernardo"]) assert.ok(!text.includes(leak), leak);
  assert.equal(toReview({ ...RAW, verified: "nothing", title: null, rating: 9 }).verified, false);
  assert.equal(toReview({ ...RAW, rating: 9 }).rating, 5);
});

test("summarize gives the average, count and per-star counts", () => {
  assert.deepEqual(summarize([{ rating: 5 }, { rating: 4 }, { rating: 4 }]), { average: 4.33, count: 3, counts: { 5: 1, 4: 2, 3: 0, 2: 0, 1: 0 } });
  assert.deepEqual(summarize([]), { average: 0, count: 0, counts: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 } });
});

test("getProductReviews refuses bad handles before calling Judge.me", async () => {
  await assert.rejects(getProductReviews("../products"), (e) => e.status === 400);
  await assert.rejects(getProductReviews("Bad Handle"), (e) => e.status === 400);
});
