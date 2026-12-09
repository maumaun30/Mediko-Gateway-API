// Article ↔ product matching for the Mediko app.
//
// mediko.ph articles (blog posts plus the health-library types) carry an ACF
// field "related_products" (Shopify product handles). Staff can set it by hand
// (ACF "Matched by" = Staff); otherwise this agent fills it: it reads the
// article and the store's product list and asks Claude which products a
// reader of that article would find relevant.
//
// The gateway keeps a copy of every article's products (table
// article_matches), so the app can ask "which articles go with this product"
// in one query (GET /api/app/articles/related/:handle). Writes go through the
// mu-plugin endpoint POST /wp-json/mediko/v1/related-products/<type>/<id>,
// which saves the field without touching the post's modified date.
//
// Nothing that costs money runs on its own: matching starts only from the
// portal (Match now) or the daily run once staff switch it on.
const Anthropic = require("@anthropic-ai/sdk");
const { queryAsync } = require("./db");
const { log } = require("./log");

const STOREFRONT_API_VERSION = "2026-01";
const DEFAULT_MODEL = "claude-opus-5-5";
// Per million tokens [input, output], for the portal's cost figures.
const PRICES = { "claude-opus-5-5": [4, 20], "claude-sonnet-5-5": [2, 10], "claude-haiku-5-5": [0.1, 0.5] };
const MAX_PRODUCTS = 4;
const DAILY_LIMIT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

/** WordPress type → REST base (same list as the app's lib/wordpress.ts). */
const KINDS = { post: "posts", diseases: "diseases", symptom: "symptom", cures: "cures", gamot: "gamot", nutrition: "nutrition", procedure: "procedure" };
const KIND_LABELS = { post: "blog article", diseases: "disease", symptom: "symptom", cures: "treatment", gamot: "medicine or herb", nutrition: "nutrient", procedure: "medical procedure" };

const site = () => (process.env.WP_MATCHER_SITE || "https://mediko.ph").replace(/\/+$/, "");
const model = () => process.env.MATCHER_MODEL || DEFAULT_MODEL;
const wpCredentials = () => Buffer.from(`${process.env.WP_MATCHER_USER}:${String(process.env.WP_MATCHER_PASSWORD || "").replace(/\s+/g, "")}`).toString("base64");
// The mediko.ph server drops the Authorization header before PHP, so the login
// is also sent as X-Mediko-Auth (read by the mu-plugin, checked as an application password).
const wpAuthHeaders = () => ({ Authorization: `Basic ${wpCredentials()}`, "X-Mediko-Auth": wpCredentials() });

function configured() {
  return Boolean(process.env.WP_MATCHER_USER && process.env.WP_MATCHER_PASSWORD && process.env.ANTHROPIC_API_KEY);
}

let client = null;
const anthropic = () => (client ||= new Anthropic());

// ── Storage ───────────────────────────────────────────────────────────────────

async function ensureArticleMatchTable() {
  try {
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS article_matches (
         kind VARCHAR(20) NOT NULL,
         wp_id INT NOT NULL,
         title VARCHAR(512) NOT NULL DEFAULT '',
         link VARCHAR(1024) NOT NULL DEFAULT '',
         wp_modified CHAR(19) NOT NULL DEFAULT '',
         matched_modified CHAR(19) NULL,
         products TEXT NULL,
         status VARCHAR(16) NOT NULL DEFAULT 'pending',
         reason TEXT NULL,
         error VARCHAR(255) NULL,
         model VARCHAR(64) NULL,
         input_tokens INT NULL,
         output_tokens INT NULL,
         matched_at DATETIME NULL,
         updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
         PRIMARY KEY (kind, wp_id),
         KEY status (status)
       )`,
    );
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS article_matcher_state (
         state_key VARCHAR(64) PRIMARY KEY,
         state_value TEXT NULL,
         updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
       )`,
    );
    // App taps on products shown in articles: one counter per day, article, product and placement (no personal data).
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS article_product_taps (
         day DATE NOT NULL,
         kind VARCHAR(20) NOT NULL,
         wp_id INT NOT NULL,
         handle VARCHAR(255) NOT NULL,
         placement VARCHAR(10) NOT NULL,
         taps INT NOT NULL DEFAULT 0,
         PRIMARY KEY (day, kind, wp_id, handle, placement)
       )`,
    );
    log("info", "migration_article_matches_ready");
  } catch (err) {
    log("error", "migration_article_matches_failed", { message: err.message });
  }
}

async function getState(key) {
  const [row] = await queryAsync("SELECT state_value FROM article_matcher_state WHERE state_key = ?", [key]);
  return row ? row.state_value : null;
}
async function setState(key, value) {
  await queryAsync(
    `INSERT INTO article_matcher_state (state_key, state_value) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE state_value = VALUES(state_value)`,
    [key, value == null ? null : String(value)],
  );
}

// ── WordPress ─────────────────────────────────────────────────────────────────

async function wpGet(path, auth = false) {
  const r = await fetch(`${site()}/wp-json/${path}`, { headers: auth ? wpAuthHeaders() : {} });
  if (!r.ok) throw new Error(`WordPress ${r.status} on ${path.split("?")[0]}`);
  return { data: await r.json(), totalPages: Number(r.headers.get("x-wp-totalpages") || 1) };
}

const decodeEntities = (s) =>
  String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&[a-z]+;/gi, " ");

/** Article HTML as plain text (headings and paragraphs on their own lines). */
function htmlToText(html) {
  return decodeEntities(
    String(html || "")
      .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\/(p|h[1-6]|li|blockquote|tr)>|<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/**
 * Reads every published article's id, title, link, modified date and ACF
 * fields, and updates article_matches: new or edited articles become pending;
 * articles staff set by hand are copied as they are; deleted ones are removed.
 */
async function syncArticles() {
  const counts = { seen: 0, added: 0, changed: 0, manual: 0, removed: 0 };
  for (const [kind, rest] of Object.entries(KINDS)) {
    const existing = new Map((await queryAsync("SELECT wp_id, wp_modified, matched_modified, status FROM article_matches WHERE kind = ?", [kind])).map((r) => [r.wp_id, r]));
    const seen = new Set();
    for (let page = 1, pages = 1; page <= pages; page++) {
      const { data, totalPages } = await wpGet(`wp/v2/${rest}?per_page=100&page=${page}&status=publish&_fields=id,title,link,modified_gmt,acf`);
      pages = totalPages;
      for (const a of data) {
        seen.add(a.id);
        counts.seen++;
        run.read = counts.seen;
        const acf = a.acf || {};
        const acfProducts = Array.isArray(acf.related_products) ? acf.related_products.filter((h) => typeof h === "string") : [];
        const title = decodeEntities(a.title?.rendered || "").slice(0, 500);
        const modified = String(a.modified_gmt || "").slice(0, 19);
        const row = existing.get(a.id);
        let status;
        let products = null;
        if (acf.related_products_source === "manual") {
          status = "manual";
          products = acfProducts;
          counts.manual++;
        } else if (!row) {
          // Matched before (e.g. the table was reset): keep what WordPress has.
          status = acfProducts.length ? "matched" : "pending";
          products = acfProducts.length ? acfProducts : null;
          counts.added++;
        } else if (row.status === "manual") {
          status = "pending"; // switched back to Agent
          counts.changed++;
        } else if (row.status === "matched" && row.matched_modified !== modified) {
          status = "pending"; // edited since it was matched
          counts.changed++;
        } else {
          status = row.status;
        }
        await queryAsync(
          `INSERT INTO article_matches (kind, wp_id, title, link, wp_modified, matched_modified, products, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE title = VALUES(title), link = VALUES(link), wp_modified = VALUES(wp_modified), status = VALUES(status),
             products = IF(VALUES(status) = 'manual', VALUES(products), products),
             matched_modified = IF(VALUES(status) = 'manual', VALUES(wp_modified), matched_modified)`,
          [kind, a.id, title, String(a.link || "").slice(0, 1000), modified, status === "pending" ? null : modified, products ? JSON.stringify(products) : null, status],
        );
      }
    }
    const gone = [...existing.keys()].filter((id) => !seen.has(id));
    if (gone.length) {
      await queryAsync(`DELETE FROM article_matches WHERE kind = ? AND wp_id IN (${gone.map(() => "?").join(",")})`, [kind, ...gone]);
      counts.removed += gone.length;
    }
  }
  await setState("last_sync", new Date().toISOString());
  relatedCache.clear();
  return counts;
}

/**
 * Checks the matcher's WordPress login before any Claude call is paid for.
 * Throws a message staff can act on.
 */
async function checkWordPressLogin() {
  const r = await fetch(`${site()}/wp-json/wp/v2/users/me?context=edit&_fields=id,roles`, { headers: wpAuthHeaders() });
  const body = await r.json().catch(() => ({}));
  if (r.ok) {
    if (!body.roles?.length) throw new Error(`WordPress user ${process.env.WP_MATCHER_USER} has no role on ${site()} (add it as Editor).`);
    return;
  }
  if (body.code === "rest_not_logged_in") throw new Error("WordPress didn't receive the login (the server drops the Authorization header; see .htaccess).");
  if (body.code === "invalid_username" || body.code === "invalid_email") throw new Error(`WordPress has no user "${process.env.WP_MATCHER_USER}" (check WP_MATCHER_USER in .env).`);
  if (body.code === "incorrect_password") throw new Error(`WordPress rejected the application password for "${process.env.WP_MATCHER_USER}" (check WP_MATCHER_PASSWORD in .env: it must be an application password, not the login password).`);
  if (body.code === "application_passwords_disabled_for_user") throw new Error(`Application passwords are turned off for "${process.env.WP_MATCHER_USER}".`);
  throw new Error(`WordPress login check failed (${r.status} ${body.code || ""}).`);
}

/** Saves the products on the article in WordPress without changing its modified date. */
async function writeToWordPress(kind, wpId, products) {
  const r = await fetch(`${site()}/wp-json/mediko/v1/related-products/${kind}/${wpId}`, {
    method: "POST",
    headers: { ...wpAuthHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ products }),
  });
  if (r.status === 409) return "manual"; // staff took it over meanwhile
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    throw new Error(`WordPress ${r.status}: ${String(body.message || body.code || "").slice(0, 120)}`);
  }
  return "saved";
}

// ── Products ──────────────────────────────────────────────────────────────────

let catalogCache = { at: 0, products: null };

/** The store's products, as the app sees them (Storefront API). Kept for an hour. */
async function loadCatalog() {
  if (catalogCache.products && Date.now() - catalogCache.at < 60 * 60 * 1000) return catalogCache.products;
  const shop = process.env.SHOPIFY_SHOP_DOMAIN;
  if (!shop) throw new Error("SHOPIFY_SHOP_DOMAIN is not set.");
  const token = process.env.SHOPIFY_STOREFRONT_TOKEN;
  const r = await fetch(`https://${shop}/api/${STOREFRONT_API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { "X-Shopify-Storefront-Access-Token": token } : {}) },
    body: JSON.stringify({ query: "{ products(first: 250, sortKey: TITLE) { nodes { handle title description productType tags } } }" }),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok || json.errors?.length) throw new Error(json.errors?.[0]?.message || `Storefront API ${r.status}`);
  const products = json.data.products.nodes.map((p) => ({
    handle: p.handle,
    title: p.title,
    type: p.productType || "",
    tags: (p.tags || []).join(", "),
    // A catalog summary: the opening of each description says what the product is for.
    description: String(p.description || "").replace(/\s+/g, " ").trim().slice(0, 900),
  }));
  catalogCache = { at: Date.now(), products };
  return products;
}

// ── Matching ──────────────────────────────────────────────────────────────────

function systemPrompt(catalog) {
  const list = catalog
    .map((p) => `- handle: ${p.handle}\n  name: ${p.title}${p.type ? `\n  type: ${p.type}` : ""}${p.tags ? `\n  tags: ${p.tags}` : ""}\n  about: ${p.description || "(no description)"}`)
    .join("\n");
  return `You match health articles from Mediko.ph (mostly in Filipino/Tagalog) to products in the Mediko online store, for a "Related products" row shown with each article in the Mediko app. Most readers are senior citizens and persons with disabilities.

The store sells food supplements and vitamins only, no prescription medicines. Its products:

${list}

Pick the products a reader of the article would reasonably find relevant: the product's ingredients or intended use relate directly to the article's topic (for example a collagen supplement for an article about joint pain, or vitamin C and zinc for an article about colds and immunity). Rules:
- Return at most ${MAX_PRODUCTS} handles, most relevant first. Returning none is correct and common when nothing fits well.
- Use only handles from the list above, exactly as written.
- Don't match on a passing mention; the connection must be about the article's main topic.
- Never suggest a supplement as a treatment or cure for a serious or emergency condition (cancer, stroke, heart attack, infections that need antibiotics, mental health crises, pregnancy complications, poisoning and the like). For those, return none unless a product clearly supports general wellbeing that the article itself discusses.
- If the article is about a drug, procedure or condition unrelated to any product, return none.

Give a one-sentence reason in English.`;
}

const OUTPUT_SCHEMA = (handles) => ({
  type: "object",
  properties: {
    products: { type: "array", items: { type: "string", enum: handles } },
    reason: { type: "string" },
  },
  required: ["products", "reason"],
  additionalProperties: false,
});

/** Asks Claude for one article's products. Resolves { products, reason, usage }. */
async function matchArticle(kind, wpId, catalog) {
  const { data: a } = await wpGet(`wp/v2/${KINDS[kind]}/${wpId}?_fields=id,title,excerpt,content`);
  const title = decodeEntities(a.title?.rendered || "");
  const text = htmlToText(a.content?.rendered || a.excerpt?.rendered || "");
  const handles = catalog.map((p) => p.handle);

  const id = model();
  // Refused requests are retried on a fallback model chosen by the API (not offered for Haiku).
  const fallback = /haiku/.test(id) ? {} : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };
  const response = await anthropic().beta.messages.create({
    model: id,
    max_tokens: 4000,
    ...fallback,
    output_config: { effort: "low", format: { type: "json_schema", schema: OUTPUT_SCHEMA(handles) } },
    // The product list is the same for every article: cached between requests.
    system: [{ type: "text", text: systemPrompt(catalog), cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: `Article type: ${KIND_LABELS[kind]}\nTitle: ${title}\n\n${text}` }],
  });
  const usage = { input: (response.usage.input_tokens || 0) + (response.usage.cache_read_input_tokens || 0) + (response.usage.cache_creation_input_tokens || 0), output: response.usage.output_tokens || 0 };
  if (response.stop_reason === "refusal") throw Object.assign(new Error(`Declined (${response.stop_details?.category || "no category"})`), { usage });
  if (response.stop_reason === "max_tokens") throw Object.assign(new Error("Answer was cut off"), { usage });
  const textBlock = response.content.find((b) => b.type === "text");
  let parsed;
  try {
    parsed = JSON.parse(textBlock?.text || "");
  } catch {
    throw Object.assign(new Error("Unreadable answer"), { usage });
  }
  const products = [...new Set((parsed.products || []).filter((h) => handles.includes(h)))].slice(0, MAX_PRODUCTS);
  return { products, reason: String(parsed.reason || "").slice(0, 1000), usage, model: response.model };
}

// ── Runs ──────────────────────────────────────────────────────────────────────

const run = { running: false, phase: null, read: 0, stopRequested: false, total: 0, done: 0, failed: 0, startedAt: null, finishedAt: null, by: null, error: null };

/**
 * Syncs, then matches pending articles one at a time (up to `limit`).
 * Runs in the background; progress is in `run`. Resolves when finished.
 */
async function runMatching({ limit = Infinity, by = "schedule" } = {}) {
  if (run.running) return false;
  if (!configured()) throw new Error("Article matching isn't set up on the server (.env).");
  Object.assign(run, { running: true, phase: "login", read: 0, stopRequested: false, total: 0, done: 0, failed: 0, startedAt: new Date().toISOString(), finishedAt: null, by, error: null });
  try {
    await checkWordPressLogin();
    run.phase = "reading";
    await syncArticles();
    run.phase = "matching";
    const catalog = await loadCatalog();
    const pending = await queryAsync(`SELECT kind, wp_id FROM article_matches WHERE status IN ('pending','failed') ORDER BY status = 'failed', wp_modified DESC LIMIT ?`, [Number.isFinite(limit) ? limit : 100000]);
    run.total = pending.length;
    for (const row of pending) {
      if (run.stopRequested) break;
      try {
        const m = await matchArticle(row.kind, row.wp_id, catalog);
        const saved = await writeToWordPress(row.kind, row.wp_id, m.products);
        if (saved === "manual") {
          await queryAsync("UPDATE article_matches SET status = 'manual' WHERE kind = ? AND wp_id = ?", [row.kind, row.wp_id]);
        } else {
          await queryAsync(
            `UPDATE article_matches SET status = 'matched', products = ?, reason = ?, error = NULL, model = ?, input_tokens = ?, output_tokens = ?,
               matched_at = NOW(), matched_modified = wp_modified WHERE kind = ? AND wp_id = ?`,
            [JSON.stringify(m.products), m.reason, m.model, m.usage.input, m.usage.output, row.kind, row.wp_id],
          );
        }
        run.done++;
      } catch (err) {
        run.failed++;
        await queryAsync("UPDATE article_matches SET status = 'failed', error = ?, input_tokens = ?, output_tokens = ? WHERE kind = ? AND wp_id = ?", [
          String(err.message).slice(0, 250),
          err.usage?.input ?? null,
          err.usage?.output ?? null,
          row.kind,
          row.wp_id,
        ]);
        log("warn", "article_match_failed", { kind: row.kind, id: row.wp_id, message: err.message });
        // A bad key or no credit fails every article: stop instead of burning through the list.
        if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError || (err instanceof Anthropic.BadRequestError && /credit/i.test(err.message))) {
          run.error = err.message;
          break;
        }
      }
    }
    relatedCache.clear();
    log("info", "article_matching_run", { by, total: run.total, done: run.done, failed: run.failed, stopped: run.stopRequested });
  } catch (err) {
    run.error = err.message;
    log("error", "article_matching_run_failed", { message: err.message });
  } finally {
    run.running = false;
    run.phase = null;
    run.finishedAt = new Date().toISOString();
    await setState("last_run", JSON.stringify({ ...run })).catch(() => {});
  }
  return true;
}

function stopMatching() {
  run.stopRequested = true;
}

/** Daily run (only when staff switched "Match new articles every day" on). */
let timer = null;
function startArticleMatcher() {
  if (timer || !configured()) return;
  const tick = async () => {
    try {
      if ((await getState("auto")) === "1") await runMatching({ limit: DAILY_LIMIT, by: "daily" });
    } catch (err) {
      log("error", "article_matching_daily_failed", { message: err.message });
    }
  };
  timer = setInterval(tick, DAY_MS);
  timer.unref?.();
  setTimeout(tick, 10 * 60 * 1000).unref?.(); // first check 10 minutes after boot
  log("info", "article_matcher_started", { model: model() });
}

const costOf = (modelId, input, output) => {
  const [pin, pout] = PRICES[modelId] || PRICES[DEFAULT_MODEL];
  return (input * pin + output * pout) / 1e6;
};

/** Portal summary: counts, spend so far, estimated cost of what's pending, current run. */
async function matcherStatus() {
  const [counts] = await queryAsync(
    `SELECT COUNT(*) AS total,
       SUM(status = 'matched') AS matched, SUM(status = 'pending') AS pending, SUM(status = 'failed') AS failed, SUM(status = 'manual') AS manual,
       SUM(status IN ('matched','manual') AND products IS NOT NULL AND products <> '[]') AS withProducts
     FROM article_matches`,
  );
  const spend = await queryAsync("SELECT model, SUM(input_tokens) AS input, SUM(output_tokens) AS output, COUNT(*) AS n FROM article_matches WHERE input_tokens IS NOT NULL GROUP BY model");
  let spent = 0;
  let spentN = 0;
  for (const s of spend) {
    spent += costOf(s.model, Number(s.input), Number(s.output));
    spentN += Number(s.n);
  }
  const perArticle = spentN >= 10 ? spent / spentN : costOf(model(), 9000, 600); // measured once there's enough data
  const todo = Number(counts.pending || 0) + Number(counts.failed || 0);
  const recent = await queryAsync(
    `SELECT kind, wp_id, title, link, products, reason, matched_at FROM article_matches
     WHERE status = 'matched' AND matched_at IS NOT NULL ORDER BY matched_at DESC LIMIT 30`,
  );
  let titles = {};
  try {
    titles = Object.fromEntries((await loadCatalog()).map((p) => [p.handle, p.title]));
  } catch {
    // product names are a nicety; handles are shown instead
  }
  const recentMatches = recent.map((r) => {
    const handles = JSON.parse(r.products || "[]");
    return {
      kind: r.kind,
      id: r.wp_id,
      title: r.title,
      link: r.link,
      editUrl: `${site()}/wp-admin/post.php?post=${r.wp_id}&action=edit`,
      products: handles.map((h) => ({ handle: h, title: titles[h] || h })),
      reason: r.reason,
      matchedAt: r.matched_at,
    };
  });
  const recentFailures = await queryAsync("SELECT kind, wp_id, title, error FROM article_matches WHERE status = 'failed' ORDER BY updated_at DESC LIMIT 5");
  return {
    configured: configured(),
    model: model(),
    auto: (await getState("auto")) === "1",
    lastSync: await getState("last_sync"),
    lastRun: JSON.parse((await getState("last_run")) || "null"),
    run: { ...run },
    counts: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v || 0)])),
    spentUsd: Math.round(spent * 100) / 100,
    estimateUsd: Math.round(perArticle * todo * 100) / 100,
    perArticleUsd: Math.round(perArticle * 1000) / 1000,
    dailyLimit: DAILY_LIMIT,
    recentFailures,
    recentMatches,
    taps: await tapStats(30, titles),
  };
}

// ── App: taps on products in articles ─────────────────────────────────────────

const TAP_PLACEMENTS = ["top", "bottom"];
const HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;

/** The tap body from the app, or null when it is malformed. */
function validateTap(body) {
  const b = body || {};
  const kind = String(b.kind || "");
  const id = Number(b.id);
  const handle = String(b.handle || "").toLowerCase();
  const placement = String(b.placement || "");
  if (!Object.hasOwn(KINDS, kind) || !Number.isInteger(id) || id <= 0 || !HANDLE_RE.test(handle) || !TAP_PLACEMENTS.includes(placement)) return null;
  return { kind, id, handle, placement };
}

/**
 * Counts one tap. Only products that are really on that article count, so the
 * public endpoint can't fill the table with made-up rows. Returns false when ignored.
 */
async function recordTap({ kind, id, handle, placement }) {
  const [row] = await queryAsync("SELECT products FROM article_matches WHERE kind = ? AND wp_id = ?", [kind, id]);
  let handles = [];
  try {
    handles = JSON.parse(row?.products || "[]");
  } catch {
    handles = [];
  }
  if (!Array.isArray(handles) || !handles.includes(handle)) return false;
  await queryAsync(
    `INSERT INTO article_product_taps (day, kind, wp_id, handle, placement, taps) VALUES (CURDATE(), ?, ?, ?, ?, 1)
     ON DUPLICATE KEY UPDATE taps = taps + 1`,
    [kind, id, handle, placement],
  );
  return true;
}

/** Portal report: taps in the last `days` days, total and the top article × product pairs. */
async function tapStats(days = 30, titles = {}) {
  const [total] = await queryAsync("SELECT COALESCE(SUM(taps), 0) AS n FROM article_product_taps WHERE day >= CURDATE() - INTERVAL ? DAY", [days]);
  const top = await queryAsync(
    `SELECT t.kind, t.wp_id, t.handle, SUM(t.taps) AS taps, m.title, m.link
     FROM article_product_taps t LEFT JOIN article_matches m ON m.kind = t.kind AND m.wp_id = t.wp_id
     WHERE t.day >= CURDATE() - INTERVAL ? DAY
     GROUP BY t.kind, t.wp_id, t.handle, m.title, m.link ORDER BY taps DESC LIMIT 20`,
    [days],
  );
  return {
    days,
    total: Number(total?.n || 0),
    top: top.map((r) => ({ kind: r.kind, id: r.wp_id, title: r.title || "", link: r.link || "", handle: r.handle, product: titles[r.handle] || r.handle, taps: Number(r.taps) })),
  };
}

// ── App: articles for a product ───────────────────────────────────────────────

const relatedCache = new Map(); // handle → { at, items }

/** Articles matched to a product, newest first: [{ kind, id }]. Kept 10 minutes. */
async function articlesForProduct(handle, limit = 6) {
  const hit = relatedCache.get(handle);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.items;
  const rows = await queryAsync(
    `SELECT kind, wp_id FROM article_matches
     WHERE status IN ('matched','manual') AND products IS NOT NULL AND JSON_CONTAINS(products, JSON_QUOTE(?))
     ORDER BY status = 'manual' DESC, wp_modified DESC LIMIT ?`,
    [handle, limit],
  );
  const items = rows.map((r) => ({ kind: r.kind, id: r.wp_id }));
  if (relatedCache.size > 500) relatedCache.clear();
  relatedCache.set(handle, { at: Date.now(), items });
  return items;
}

module.exports = {
  KINDS,
  configured,
  ensureArticleMatchTable,
  syncArticles,
  runMatching,
  stopMatching,
  startArticleMatcher,
  matcherStatus,
  setState,
  articlesForProduct,
  validateTap,
  recordTap,
  tapStats,
  htmlToText,
  systemPrompt,
};
