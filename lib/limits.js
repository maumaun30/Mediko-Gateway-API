// Moved verbatim from index.js.
const rateLimit = require("express-rate-limit");
const { TESTING_MODE } = require("./config");
const { log } = require("./log");

const { ipKeyGenerator } = rateLimit;

const submitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3,
  message: { error: "Too many attempts. Please try again after 15 minutes." },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req),
  skip: () => TESTING_MODE,
  handler(req, res, _next, options) {
    log("warn", "rate_limit_hit", { ip: req.ip });
    res.status(options.statusCode).json(options.message);
  },
});

// App reviews: a few per hour per IP (each customer can review a product once anyway).
const reviewLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: { error: "Too many reviews from this network. Please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req),
  skip: () => TESTING_MODE,
  handler(req, res, _next, options) {
    log("warn", "rate_limit_hit", { ip: req.ip, route: "app_review" });
    res.status(options.statusCode).json(options.message);
  },
});

// Cart sync runs on app start/foreground and website page loads: generous, but bounded.
const cartSyncLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 120,
  message: { error: "Too many requests. Please try again shortly." },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req),
  skip: () => TESTING_MODE,
  handler(req, res, _next, options) {
    log("warn", "rate_limit_hit", { ip: req.ip, route: "cart_sync" });
    res.status(options.statusCode).json(options.message);
  },
});

// App requests (Senior/PWD, returns, account deletion): signed-in customers only, still bounded.
const appRequestLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 15,
  message: { error: "Too many requests from this network. Please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req),
  skip: () => TESTING_MODE,
  handler(req, res, _next, options) {
    log("warn", "rate_limit_hit", { ip: req.ip, route: "app_request" });
    res.status(options.statusCode).json(options.message);
  },
});

module.exports = { ipKeyGenerator, submitLimiter, reviewLimiter, cartSyncLimiter, appRequestLimiter };
