const test = require("node:test");
const assert = require("node:assert/strict");
const { imageInfo, validateBannerFields, validateHandles, bannerState, manilaToday } = require("../lib/mobileApp");

function png(w, h) {
  const b = Buffer.alloc(33);
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(0x0d0a1a0a, 4);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

function jpeg(w, h) {
  // SOI, an APP0 segment, then SOF0 with the frame size.
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

function webpVp8x(w, h) {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(22, 4);
  b.write("WEBP", 8, "ascii");
  b.write("VP8X", 12, "ascii");
  b.writeUInt32LE(10, 16);
  b.writeUIntLE(w - 1, 24, 3);
  b.writeUIntLE(h - 1, 27, 3);
  return b;
}

test("imageInfo reads PNG, JPEG and WebP sizes from the bytes", () => {
  assert.deepEqual(imageInfo(png(1200, 393)), { type: "png", ext: ".png", width: 1200, height: 393 });
  assert.deepEqual(imageInfo(jpeg(1200, 375)), { type: "jpeg", ext: ".jpg", width: 1200, height: 375 });
  assert.deepEqual(imageInfo(webpVp8x(1600, 500)), { type: "webp", ext: ".webp", width: 1600, height: 500 });
});

test("imageInfo rejects anything that is not one of those images", () => {
  assert.equal(imageInfo(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>".padEnd(40))), null);
  assert.equal(imageInfo(Buffer.from("GIF89a".padEnd(40, "\0"))), null);
  assert.equal(imageInfo(Buffer.alloc(10)), null);
  assert.equal(imageInfo("not a buffer"), null);
});

test("validateBannerFields normalizes links and dates", () => {
  assert.deepEqual(validateBannerFields({ alt: " Sale ", link_type: "collection", link_value: "Collagen", starts_on: "2026-12-01", ends_on: "2026-12-31" }).value, {
    alt: "Sale", link_type: "collection", link_value: "collagen", starts_on: "2026-12-01", ends_on: "2026-12-31", active: 1,
  });
  assert.equal(validateBannerFields({ link_type: "none", link_value: "ignored" }).value.link_value, "");
  assert.equal(validateBannerFields({ link_type: "url", link_value: "https://mediko.ph/x" }).value.link_value, "https://mediko.ph/x");
  assert.equal(validateBannerFields({ active: "false" }).value.active, 0);
});

test("validateBannerFields refuses bad input", () => {
  assert.ok(validateBannerFields({ link_type: "url", link_value: "javascript:alert(1)" }).error);
  assert.ok(validateBannerFields({ link_type: "url", link_value: "http://mediko.ph" }).error);
  assert.ok(validateBannerFields({ link_type: "product", link_value: "../etc" }).error);
  assert.ok(validateBannerFields({ link_type: "script" }).error);
  assert.ok(validateBannerFields({ starts_on: "2026-12-10", ends_on: "2026-12-01" }).error);
  assert.ok(validateBannerFields({ starts_on: "12/01/2026" }).error);
  assert.ok(validateBannerFields({ alt: "x".repeat(201) }).error);
});

test("validateHandles keeps order and drops duplicates", () => {
  assert.deepEqual(validateHandles(["collagen", "Vitamins", "collagen"], "Shop").value, ["collagen", "vitamins"]);
  assert.ok(validateHandles("collagen", "Shop").error);
  assert.ok(validateHandles(["bad handle"], "Shop").error);
});

test("bannerState follows active flag and Manila dates", () => {
  const b = { active: 1, starts_on: "2026-12-01", ends_on: "2026-12-31" };
  assert.equal(bannerState(b, "2026-11-30"), "scheduled");
  assert.equal(bannerState(b, "2026-12-01"), "live");
  assert.equal(bannerState(b, "2026-12-31"), "live");
  assert.equal(bannerState(b, "2027-01-01"), "ended");
  assert.equal(bannerState({ ...b, active: 0 }, "2026-12-05"), "hidden");
  assert.equal(bannerState({ active: 1 }, "2026-12-05"), "live");
});

test("manilaToday uses Manila time (UTC+8)", () => {
  assert.equal(manilaToday(new Date("2026-11-30T16:30:00Z")), "2026-12-01");
  assert.equal(manilaToday(new Date("2026-11-30T15:30:00Z")), "2026-11-30");
});

test("validatePopupFields: button text needs a link and is capped", () => {
  const { validatePopupFields } = require("../lib/mobileApp");
  assert.equal(validatePopupFields({ button_text: "Shop now", link_type: "none" }).error, "Add a link for the button, or leave the button text empty.");
  assert.match(validatePopupFields({ button_text: "x".repeat(31), link_type: "collection", link_value: "collagen" }).error, /30 characters/);
  const ok = validatePopupFields({ button_text: " Shop now ", link_type: "collection", link_value: "Collagen" });
  assert.equal(ok.value.button_text, "Shop now");
  assert.equal(ok.value.link_value, "collagen");
  assert.equal(validatePopupFields({}).value.button_text, "");
});

test("validateSocialLinks: https only, known networks, display order, blanks dropped", () => {
  const { validateSocialLinks } = require("../lib/mobileApp");
  assert.match(validateSocialLinks([{ network: "myspace", url: "https://a.b" }]).error, /Unknown/);
  assert.match(validateSocialLinks([{ network: "facebook", url: "http://facebook.com/x" }]).error, /https/);
  assert.match(validateSocialLinks([{ network: "facebook", url: "facebook" }]).error, /full web address/);
  assert.deepEqual(validateSocialLinks([]).value, []);
  const v = validateSocialLinks([
    { network: "youtube", url: "https://youtube.com/@medikoph" },
    { network: "tiktok", url: "" },
    { network: "facebook", url: "https://facebook.com/medikoph" },
  ]).value;
  assert.deepEqual(v.map((x) => x.network), ["facebook", "youtube"]);
  assert.equal(validateSocialLinks("nope").error, "Social links must be a list.");
});

test("popupJson / publicPopup: only live popups reach the app, version changes on edit", () => {
  const { popupJson, publicPopup } = require("../lib/mobileApp");
  const row = { id: 3, file_name: "banner-1-abc.jpg", width: 1080, height: 1350, alt: "Sale", button_text: "Shop", link_type: "collection", link_value: "collagen", starts_on: null, ends_on: null, active: 1, updated_at: new Date(1000) };
  const live = popupJson(row, "https://g.example", "2026-12-07");
  assert.equal(live.state, "live");
  assert.equal(live.version, "3-1000");
  assert.deepEqual(publicPopup(live), { id: 3, version: "3-1000", image: "https://g.example/app-media/banner-1-abc.jpg", width: 1080, height: 1350, alt: "Sale", buttonText: "Shop", link: { type: "collection", value: "collagen" } });
  assert.equal(popupJson({ ...row, updated_at: new Date(2000) }, "https://g.example", "2026-12-07").version, "3-2000");
  assert.equal(publicPopup(popupJson({ ...row, active: 0 }, "https://g.example", "2026-12-07")), null);
  assert.equal(publicPopup(popupJson({ ...row, ends_on: "2026-12-01" }, "https://g.example", "2026-12-07")), null);
  assert.equal(popupJson(null), null);
});
