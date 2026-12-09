// Article ↔ product matching (lib/articleMatcher.js): the app's
// "articles for this product" list, and the portal's Article matching card.
const { requireAdmin } = require("../lib/auth");
const { log } = require("../lib/log");
const { adminName } = require("../lib/settings");
const am = require("../lib/articleMatcher");
const { cartSyncLimiter } = require("../lib/limits");

const HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;

module.exports = function register(app) {
  // Public: [{ kind, id }] of mediko.ph articles matched to a product (newest first).
  app.get("/api/app/articles/related/:handle", async (req, res) => {
    const handle = String(req.params.handle || "").toLowerCase();
    if (!HANDLE_RE.test(handle)) return res.status(400).json({ error: "Bad product handle" });
    try {
      const items = await am.articlesForProduct(handle);
      res.set("Cache-Control", "public, max-age=600").json({ items });
    } catch (err) {
      log("error", "related_articles_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't load articles" });
    }
  });

  // Public: the app counts a tap on a product shown in an article. 204 whether or not it counted, so callers learn nothing.
  app.post("/api/app/articles/tap", cartSyncLimiter, async (req, res) => {
    const tap = am.validateTap(req.body);
    if (!tap) return res.status(400).json({ error: "Bad tap" });
    res.status(204).end();
    try {
      await am.recordTap(tap);
    } catch (err) {
      log("error", "article_tap_failed", { message: err.message });
    }
  });

  app.get("/api/article-matcher", requireAdmin, async (_req, res) => {
    try {
      res.json(await am.matcherStatus());
    } catch (err) {
      log("error", "article_matcher_status_failed", { message: err.message });
      res.status(500).json({ error: "Couldn't load article matching" });
    }
  });

  // { limit? } — runs in the background; poll GET /api/article-matcher for progress.
  app.post("/api/article-matcher/run", requireAdmin, async (req, res) => {
    if (!am.configured()) return res.status(503).json({ error: "Article matching isn't set up on the server (.env)." });
    const raw = Number(req.body?.limit);
    const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 5000) : Infinity;
    const status = await am.matcherStatus();
    if (status.run.running) return res.status(409).json({ error: "Matching is already running." });
    am.runMatching({ limit, by: adminName(req) }).catch(() => {});
    log("info", "article_matching_started", { by: adminName(req), limit: Number.isFinite(limit) ? limit : "all" });
    res.status(202).json({ started: true });
  });

  app.post("/api/article-matcher/stop", requireAdmin, (_req, res) => {
    am.stopMatching();
    res.json({ stopping: true });
  });

  // Re-reads the article list from WordPress (no Claude calls, no cost).
  app.post("/api/article-matcher/sync", requireAdmin, async (_req, res) => {
    try {
      res.json(await am.syncArticles());
    } catch (err) {
      log("error", "article_sync_failed", { message: err.message });
      res.status(500).json({ error: `Couldn't read mediko.ph: ${err.message}` });
    }
  });

  app.put("/api/article-matcher/auto", requireAdmin, async (req, res) => {
    const on = req.body?.on === true;
    await am.setState("auto", on ? "1" : "0");
    log("info", "article_matching_auto", { on, by: adminName(req) });
    res.json({ auto: on });
  });
};
