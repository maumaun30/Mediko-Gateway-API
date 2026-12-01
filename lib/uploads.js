// Customer uploads (Senior/PWD ID photos, return photos). These are private:
// never served statically, only through the admin route GET /api/uploads/:name
// (serveUpload below). New files are sorted into uploads/ids and
// uploads/returns; files saved before that stay in uploads/ and still open.
const crypto = require("crypto");
const fs = require("fs");
const multer = require("multer");
const path = require("path");

const UPLOADS_ROOT = path.join(__dirname, "..", "uploads");
const UPLOAD_DIRS = { ID: path.join(UPLOADS_ROOT, "ids"), RET: path.join(UPLOADS_ROOT, "returns") };

// The saved extension comes from the (filtered) image type, never from the
// customer's file name, so an upload can't be stored as .html or .svg.
const IMAGE_EXT = { "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif", "image/heic": ".heic", "image/heif": ".heif" };
const safeExt = (mimetype) => IMAGE_EXT[String(mimetype).toLowerCase()] || ".img";
const uniqueName = (prefix, file) => `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}${safeExt(file.mimetype)}`;

const storage = multer.diskStorage({
  destination: UPLOAD_DIRS.ID,
  filename: (_req, file, cb) => cb(null, uniqueName("ID", file)),
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new Error("Only image files are allowed!"), false);
    }
  },
});

const returnsStorage = multer.diskStorage({
  destination: UPLOAD_DIRS.RET,
  filename: (_req, file, cb) => cb(null, uniqueName("RET", file)),
});

const returnsUpload = multer({
  storage: returnsStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new Error("Only image files are allowed!"), false);
    }
  },
});

// Posts the file to the optimizer service, polls until ready, downloads the
// converted bytes, writes them next to the original (with a .webp extension by
// default), then deletes the original. Returns the new on-disk path. Callers
// should fall back to the original path on throw.
async function optimizeImage(filePath, { format = "webp", width = 1200 } = {}) {
  const baseUrl = process.env.IMAGE_OPTIMIZER_URL;
  if (!baseUrl) throw new Error("IMAGE_OPTIMIZER_URL not set");

  const fileBuffer = await fs.promises.readFile(filePath);
  const filename = path.basename(filePath);

  const form = new FormData();
  form.append("files", new Blob([fileBuffer]), filename);
  const uploadRes = await fetch(
    `${baseUrl}/images/upload?format=${format}&width=${width}`,
    { method: "POST", body: form },
  );
  if (!uploadRes.ok) throw new Error(`upload ${uploadRes.status}`);
  const { jobs } = await uploadRes.json();
  const jobId = jobs[0].id;

  const pollStart = Date.now();
  while (true) {
    if (Date.now() - pollStart > 60_000) throw new Error("poll timeout");
    await new Promise((r) => setTimeout(r, 1500));
    const s = await fetch(`${baseUrl}/images/status/${jobId}`);
    if (!s.ok) throw new Error(`status ${s.status}`);
    const job = await s.json();
    if (job.status === "ready") break;
    if (job.status === "failed" || job.status === "expired") {
      throw new Error(`job ${job.status}: ${job.error_message || ""}`);
    }
  }

  const dl = await fetch(`${baseUrl}/images/download/${jobId}`);
  if (!dl.ok) throw new Error(`download ${dl.status}`);
  const buf = Buffer.from(await dl.arrayBuffer());

  const dir = path.dirname(filePath);
  const stem = path.basename(filePath, path.extname(filePath));
  const newPath = path.join(dir, `${stem}.${format}`);
  await fs.promises.writeFile(newPath, buf);
  if (newPath !== filePath) {
    await fs.promises.unlink(filePath).catch(() => {});
  }
  return newPath;
}

// Content types for files we show inline; anything else is sent as a download.
const INLINE_TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };
const UPLOAD_NAME_RE = /^(ID|RET)-[A-Za-z0-9_-]+(\.[A-Za-z0-9]{1,5})?$/;

/** Where an uploaded file lives: its sorted folder first, then the old flat uploads/. */
function findUpload(name) {
  const m = UPLOAD_NAME_RE.exec(String(name || ""));
  if (!m) return null;
  for (const dir of [UPLOAD_DIRS[m[1]], UPLOADS_ROOT]) {
    const p = path.join(dir, name);
    if (path.dirname(p) === dir && fs.existsSync(p)) return p;
  }
  return null;
}

/** GET /api/uploads/:name (behind requireAdmin). */
function serveUpload(req, res) {
  const file = findUpload(req.params.name);
  if (!file) return res.status(404).json({ error: "Not found" });
  const type = INLINE_TYPES[path.extname(file).toLowerCase()];
  res.set({
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Content-Type": type || "application/octet-stream",
    "Content-Disposition": type ? "inline" : "attachment",
  });
  res.sendFile(file, { headers: { "Content-Type": type || "application/octet-stream" } });
}

module.exports = { optimizeImage, returnsStorage, returnsUpload, storage, upload, findUpload, serveUpload, safeExt, UPLOAD_DIRS, UPLOADS_ROOT };
