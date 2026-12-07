const test = require("node:test");
const assert = require("node:assert");
const { htmlToText, systemPrompt, KINDS } = require("../lib/articleMatcher");

test("htmlToText keeps paragraphs and decodes entities", () => {
  const t = htmlToText("<h2>Ulcer &amp; sikmura</h2><p>Masakit&nbsp;ang <b>tiyan</b>.</p><script>x()</script><p>Uminom ng &#8220;tubig&#8221;</p>");
  assert.strictEqual(t, "Ulcer & sikmura\nMasakit ang tiyan .\nUminom ng “tubig”");
});

test("systemPrompt lists every product handle", () => {
  const p = systemPrompt([{ handle: "genacol", title: "Genacol", type: "", tags: "", description: "Collagen" }, { handle: "vit-c", title: "Vitamin C", type: "Vitamins", tags: "immunity", description: "" }]);
  assert.match(p, /handle: genacol/);
  assert.match(p, /handle: vit-c\n {2}name: Vitamin C\n {2}type: Vitamins\n {2}tags: immunity/);
  assert.match(p, /at most 4 handles/);
});

test("all health-library types are matched", () => {
  assert.deepStrictEqual(Object.keys(KINDS).sort(), ["cures", "diseases", "gamot", "nutrition", "post", "procedure", "symptom"]);
});
