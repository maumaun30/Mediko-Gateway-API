// Mobile app content managed from the portal: home banners, which
// collections the app shows, the marketing popup and the social links. The app reads it from the public
// GET /api/app/config (routes/mobileApp.js); staff edit it on the portal's
// Mobile app page.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { queryAsync } = require("./db");
const { log } = require("./log");

// Banner images live in uploads/ (kept across deploys) in their own folder,
// served publicly at /app-media.
const MEDIA_DIR = path.join(__dirname, "..", "uploads", "app-media");
const MEDIA_ROUTE = "/app-media";
const MAX_BANNER_BYTES = 5 * 1024 * 1024;
const MAX_BANNERS = 10;
const MAX_COLLECTIONS = 30;

const LINK_TYPES = ["none", "collection", "product", "url"];
const HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONFIG_KEYS = { shopCollections: "shop_collections", homeCollections: "home_collections", socialLinks: "social_links" };
const MIN_POPUP_WIDTH = 300;
const MAX_BUTTON_TEXT = 30;

// Social pages the app can show (it has an icon for each), in display order.
const SOCIAL_NETWORKS = ["facebook", "instagram", "tiktok", "youtube", "x"];

function publicBase(req) {
  return (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
}

/**
 * Image type and pixel size from the file's own bytes (JPEG, PNG, WebP).
 * The upload's declared mimetype is never trusted. Returns null for anything else.
 */
function imageInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  // PNG: signature, then IHDR width/height.
  if (buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    return { type: "png", ext: ".png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG: walk the segments to the first SOFn frame header.
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = buf.readUInt16BE(i + 2);
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) return { type: "jpeg", ext: ".jpg", width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      i += 2 + len;
    }
    return null;
  }
  // WebP: RIFF....WEBP then a VP8 / VP8L / VP8X chunk.
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8 " && buf.length >= 30) {
      return { type: "webp", ext: ".webp", width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      return { type: "webp", ext: ".webp", width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X" && buf.length >= 30) {
      return { type: "webp", ext: ".webp", width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    }
  }
  return null;
}

/** Checks a banner's editable fields. Returns { value } or { error }. */
function validateBannerFields(input = {}) {
  const alt = String(input.alt ?? "").trim();
  if (alt.length > 200) return { error: "Description must be 200 characters or fewer." };
  const linkType = String(input.link_type ?? "none");
  if (!LINK_TYPES.includes(linkType)) return { error: "Unknown link type." };
  let linkValue = String(input.link_value ?? "").trim();
  if (linkType === "none") linkValue = "";
  else if (linkType === "url") {
    let u;
    try {
      u = new URL(linkValue);
    } catch {
      return { error: "Link must be a full web address (https://…)." };
    }
    if (u.protocol !== "https:") return { error: "Link must start with https://." };
    linkValue = u.toString();
  } else {
    linkValue = linkValue.toLowerCase();
    if (!HANDLE_RE.test(linkValue)) return { error: `Pick a ${linkType} for the link.` };
  }
  const startsOn = String(input.starts_on ?? "").trim();
  const endsOn = String(input.ends_on ?? "").trim();
  if (startsOn && !DAY_RE.test(startsOn)) return { error: "Start date is invalid." };
  if (endsOn && !DAY_RE.test(endsOn)) return { error: "End date is invalid." };
  if (startsOn && endsOn && endsOn < startsOn) return { error: "End date is before the start date." };
  const active = input.active === undefined ? true : input.active === true || input.active === "true" || input.active === "1";
  return { value: { alt, link_type: linkType, link_value: linkValue, starts_on: startsOn || null, ends_on: endsOn || null, active: active ? 1 : 0 } };
}

/** Popup fields: the banner fields plus an optional button text. Returns { value } or { error }. */
function validatePopupFields(input = {}) {
  const base = validateBannerFields(input);
  if (base.error) return base;
  const buttonText = String(input.button_text ?? "").trim();
  if (buttonText.length > MAX_BUTTON_TEXT) return { error: `Button text must be ${MAX_BUTTON_TEXT} characters or fewer.` };
  if (buttonText && base.value.link_type === "none") return { error: "Add a link for the button, or leave the button text empty." };
  return { value: { ...base.value, button_text: buttonText } };
}

/**
 * Social links: [{ network, url }] in SOCIAL_NETWORKS order, https only, one per
 * network. An empty list is allowed (hides the links in the app).
 */
function validateSocialLinks(list) {
  if (!Array.isArray(list)) return { error: "Social links must be a list." };
  const byNetwork = {};
  for (const item of list) {
    const network = String(item?.network || "");
    if (!SOCIAL_NETWORKS.includes(network)) return { error: `Unknown social network "${network.slice(0, 20)}".` };
    const raw = String(item?.url || "").trim();
    if (!raw) continue;
    let u;
    try {
      u = new URL(raw);
    } catch {
      return { error: `${network}: enter a full web address (https://…).` };
    }
    if (u.protocol !== "https:") return { error: `${network}: the link must start with https://.` };
    byNetwork[network] = u.toString();
  }
  return { value: SOCIAL_NETWORKS.filter((n) => byNetwork[n]).map((n) => ({ network: n, url: byNetwork[n] })) };
}

/** Today in Manila as YYYY-MM-DD (banner dates are whole days, store time). */
function manilaToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** live | scheduled | ended | hidden */
function bannerState(b, today = manilaToday()) {
  if (!b.active) return "hidden";
  if (b.starts_on && today < b.starts_on) return "scheduled";
  if (b.ends_on && today > b.ends_on) return "ended";
  return "live";
}

/** Validates a list of collection handles (order kept, duplicates dropped). */
function validateHandles(list, label) {
  if (!Array.isArray(list)) return { error: `${label} must be a list.` };
  const out = [];
  for (const h of list) {
    const v = String(h || "").trim().toLowerCase();
    if (!HANDLE_RE.test(v)) return { error: `${label}: "${String(h).slice(0, 40)}" is not a collection handle.` };
    if (!out.includes(v)) out.push(v);
  }
  if (out.length > MAX_COLLECTIONS) return { error: `${label}: at most ${MAX_COLLECTIONS} collections.` };
  return { value: out };
}

function bannerJson(row, base, today) {
  return {
    id: row.id,
    image: `${base}${MEDIA_ROUTE}/${encodeURIComponent(row.file_name)}`,
    width: row.width,
    height: row.height,
    alt: row.alt || "",
    link: row.link_type === "none" ? null : { type: row.link_type, value: row.link_value },
    starts_on: row.starts_on,
    ends_on: row.ends_on,
    active: Boolean(row.active),
    state: bannerState(row, today),
  };
}

/**
 * The popup for the portal (with state) and, via publicPopup, for the app.
 * `version` changes on every edit, so "Don't show again today" applies to
 * one version: a changed popup shows again.
 */
function popupJson(row, base, today) {
  if (!row) return null;
  const banner = bannerJson(row, base, today);
  const updated = row.updated_at instanceof Date ? row.updated_at.getTime() : String(row.updated_at || "");
  return { ...banner, buttonText: row.button_text || "", version: `${row.id}-${updated}` };
}

const publicPopup = (p) => (p && p.state === "live" ? { id: p.id, version: p.version, image: p.image, width: p.width, height: p.height, alt: p.alt, buttonText: p.buttonText, link: p.link } : null);

// ── Storage ───────────────────────────────────────────────────────────────────

async function ensureMobileAppTables() {
  try {
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS mobile_banners (
         id INT AUTO_INCREMENT PRIMARY KEY,
         file_name VARCHAR(255) NOT NULL,
         width INT NOT NULL,
         height INT NOT NULL,
         alt VARCHAR(255) NOT NULL DEFAULT '',
         link_type VARCHAR(16) NOT NULL DEFAULT 'none',
         link_value VARCHAR(512) NOT NULL DEFAULT '',
         starts_on CHAR(10) NULL,
         ends_on CHAR(10) NULL,
         active TINYINT(1) NOT NULL DEFAULT 1,
         sort_order INT NOT NULL DEFAULT 0,
         updated_by VARCHAR(120) NULL,
         created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
       )`,
    );
    // One app review per customer per product (the review itself lives in Judge.me).
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS app_review_submissions (
         id INT AUTO_INCREMENT PRIMARY KEY,
         customer_id VARCHAR(80) NOT NULL,
         product_handle VARCHAR(255) NOT NULL,
         created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         UNIQUE KEY customer_product (customer_id, product_handle)
       )`,
    );
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS mobile_app_config (
         config_key VARCHAR(64) PRIMARY KEY,
         config_value TEXT NULL,
         updated_by VARCHAR(120) NULL,
         updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
       )`,
    );
    // The marketing popup shown when the app opens: at most one row.
    await queryAsync(
      `CREATE TABLE IF NOT EXISTS mobile_popups (
         id INT AUTO_INCREMENT PRIMARY KEY,
         file_name VARCHAR(255) NOT NULL,
         width INT NOT NULL,
         height INT NOT NULL,
         alt VARCHAR(255) NOT NULL DEFAULT '',
         button_text VARCHAR(64) NOT NULL DEFAULT '',
         link_type VARCHAR(16) NOT NULL DEFAULT 'none',
         link_value VARCHAR(512) NOT NULL DEFAULT '',
         starts_on CHAR(10) NULL,
         ends_on CHAR(10) NULL,
         active TINYINT(1) NOT NULL DEFAULT 1,
         updated_by VARCHAR(120) NULL,
         created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
       )`,
    );
    await fs.promises.mkdir(MEDIA_DIR, { recursive: true });
    log("info", "migration_mobile_app_tables_ready");
  } catch (err) {
    log("error", "migration_mobile_app_tables_failed", { message: err.message });
  }
}

const listBanners = () => queryAsync("SELECT * FROM mobile_banners ORDER BY sort_order, id");
const getPopupRow = async () => (await queryAsync("SELECT * FROM mobile_popups ORDER BY id DESC LIMIT 1"))[0] || null;

async function readConfig() {
  const rows = await queryAsync("SELECT config_key, config_value FROM mobile_app_config");
  const raw = Object.fromEntries(rows.map((r) => [r.config_key, r.config_value]));
  const list = (key) => {
    try {
      const v = JSON.parse(raw[key] || "[]");
      return Array.isArray(v) ? v.filter((h) => typeof h === "string" && HANDLE_RE.test(h)) : [];
    } catch {
      return [];
    }
  };
  // null = never saved: the app keeps its built-in social links.
  let socialLinks = null;
  if (raw[CONFIG_KEYS.socialLinks] != null) {
    try {
      const v = validateSocialLinks(JSON.parse(raw[CONFIG_KEYS.socialLinks]));
      socialLinks = v.value || [];
    } catch {
      socialLinks = [];
    }
  }
  return { shopCollections: list(CONFIG_KEYS.shopCollections), homeCollections: list(CONFIG_KEYS.homeCollections), socialLinks };
}

async function writeConfig(values, by) {
  for (const [field, key] of Object.entries(CONFIG_KEYS)) {
    if (!(field in values)) continue;
    await queryAsync(
      `INSERT INTO mobile_app_config (config_key, config_value, updated_by) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), updated_by = VALUES(updated_by)`,
      [key, JSON.stringify(values[field]), by],
    );
  }
}

/** Saves validated image bytes under a random name; returns the file name. */
async function saveBannerFile(buf, ext) {
  const name = `banner-${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`;
  await fs.promises.mkdir(MEDIA_DIR, { recursive: true });
  await fs.promises.writeFile(path.join(MEDIA_DIR, name), buf, { flag: "wx" });
  return name;
}

async function deleteBannerFile(name) {
  // Names are generated by saveBannerFile; refuse anything that could leave the folder.
  if (!/^banner-[\w-]+\.(jpg|png|webp)$/.test(String(name))) return;
  await fs.promises.unlink(path.join(MEDIA_DIR, name)).catch(() => {});
}

module.exports = {
  MEDIA_DIR,
  MEDIA_ROUTE,
  MAX_BANNER_BYTES,
  MAX_BANNERS,
  LINK_TYPES,
  SOCIAL_NETWORKS,
  MIN_POPUP_WIDTH,
  imageInfo,
  validateBannerFields,
  validatePopupFields,
  validateSocialLinks,
  popupJson,
  publicPopup,
  getPopupRow,
  validateHandles,
  manilaToday,
  bannerState,
  bannerJson,
  publicBase,
  ensureMobileAppTables,
  listBanners,
  readConfig,
  writeConfig,
  saveBannerFile,
  deleteBannerFile,
};
