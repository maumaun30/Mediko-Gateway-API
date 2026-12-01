const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { findUpload, safeExt, UPLOAD_DIRS, UPLOADS_ROOT } = require("../lib/uploads");

test("safeExt takes the extension from the image type, not the file name", () => {
  assert.equal(safeExt("image/jpeg"), ".jpg");
  assert.equal(safeExt("image/PNG"), ".png");
  assert.equal(safeExt("image/webp"), ".webp");
  assert.equal(safeExt("image/svg+xml"), ".img");
  assert.equal(safeExt("text/html"), ".img");
});

test("findUpload only resolves ID-/RET- names inside the uploads folders", () => {
  const sorted = path.join(UPLOAD_DIRS.ID, "ID-test-sorted.jpg");
  const legacy = path.join(UPLOADS_ROOT, "RET-test-legacy.webp");
  fs.mkdirSync(UPLOAD_DIRS.ID, { recursive: true });
  fs.writeFileSync(sorted, "x");
  fs.writeFileSync(legacy, "x");
  try {
    assert.equal(findUpload("ID-test-sorted.jpg"), sorted);
    assert.equal(findUpload("RET-test-legacy.webp"), legacy);
    assert.equal(findUpload("ID-missing.jpg"), null);
    assert.equal(findUpload("../.env"), null);
    assert.equal(findUpload("ID-../../.env"), null);
    assert.equal(findUpload("app-media/banner-1.jpg"), null);
    assert.equal(findUpload(".env"), null);
    assert.equal(findUpload(""), null);
  } finally {
    fs.unlinkSync(sorted);
    fs.unlinkSync(legacy);
  }
});
