const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parseTemplate, faqFromTemplate } = require("../lib/faq");

const live = parseTemplate(fs.readFileSync(path.join(__dirname, "fixtures", "page.faq.json"), "utf8"));

test("faqFromTemplate reads the store FAQ: title, intro, groups and Q&A in order", () => {
  const faq = faqFromTemplate(live);
  assert.equal(faq.title, "Frequently Asked Questions");
  assert.ok(faq.intro.length >= 1);
  assert.equal(faq.sections[0].title, "I. Membership and Account");
  assert.equal(faq.sections[0].items[0].q, "How do I become a Mediko member?");
  assert.match(faq.sections[0].items[0].a, /^<p>/);
  assert.ok(faq.sections.every((s) => s.items.length > 0));
  assert.ok(faq.sections.length >= 5);
});

test("faqFromTemplate follows block_order and skips disabled sections and blocks", () => {
  const faq = faqFromTemplate({
    order: ["h", "g", "c", "off"],
    sections: {
      h: { type: "rich-text", blocks: { t: { type: "heading", settings: { heading: "FAQ", heading_size: "h1" } } } },
      g: { type: "rich-text", blocks: { t: { type: "heading", settings: { heading: "Group <b>A</b>", heading_size: "h2" } } } },
      c: {
        type: "collapsible-content",
        settings: {},
        block_order: ["2", "1", "x"],
        blocks: {
          1: { type: "collapsible_row", settings: { heading: "Q1", row_content: "<p>A1</p>" } },
          2: { type: "collapsible_row", settings: { heading: "Q2", row_content: "<p>A2</p>" } },
          x: { type: "collapsible_row", disabled: true, settings: { heading: "Hidden", row_content: "<p>no</p>" } },
        },
      },
      off: { type: "collapsible-content", disabled: true, blocks: { 1: { type: "collapsible_row", settings: { heading: "Nope", row_content: "x" } } } },
    },
  });
  assert.deepEqual(faq.sections, [{ title: "Group A", items: [{ q: "Q2", a: "<p>A2</p>" }, { q: "Q1", a: "<p>A1</p>" }] }]);
  assert.equal(faq.title, "FAQ");
});

test("parseTemplate tolerates the theme's leading comment", () => {
  assert.deepEqual(parseTemplate('/* auto-generated */\n{"a":1}'), { a: 1 });
});
