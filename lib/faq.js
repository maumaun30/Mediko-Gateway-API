// The store's FAQ for the mobile app, read from the live theme.
//
// The FAQ page is built in the theme editor (templates/page.faq.json): rich-text
// sections give the page title, intro and group headings ("I. Membership and
// Account"), and collapsible-content sections hold the questions and answers.
// The Storefront API can't read theme content and the storefront itself blocks
// server requests, so the gateway reads the template with the Admin API
// (read_themes) and turns it into { title, intro, sections: [{ title, items:
// [{ q, a }] }] }. Answers stay HTML (from the store's own editor); the app
// renders them natively. Kept 1 hour in memory; stale copy on failure.
const { log } = require("./log");
const { shopifyGraphQL } = require("./shopifyAdmin");

const FAQ_FILE = "templates/page.faq.json";
const TTL_MS = 60 * 60 * 1000;

const stripTags = (html) => String(html || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

/** Theme JSON templates may start with a /* … *\/ comment that JSON.parse refuses. */
function parseTemplate(text) {
  return JSON.parse(String(text).replace(/^\s*\/\*[\s\S]*?\*\/\s*/, ""));
}

/** Blocks of a section in the editor's order, without disabled ones. */
function orderedBlocks(section) {
  const blocks = section.blocks || {};
  const order = Array.isArray(section.block_order) ? section.block_order : Object.keys(blocks);
  return order.map((id) => blocks[id]).filter((b) => b && !b.disabled);
}

/** page.faq.json → { title, intro, sections }. Unknown section types are skipped. */
function faqFromTemplate(template) {
  const sections = template.sections || {};
  const order = Array.isArray(template.order) ? template.order : Object.keys(sections);
  const out = { title: "Frequently Asked Questions", intro: [], sections: [] };
  let current = null;
  let sawTitle = false;

  for (const id of order) {
    const sec = sections[id];
    if (!sec || sec.disabled) continue;
    if (sec.type === "rich-text") {
      for (const b of orderedBlocks(sec)) {
        const s = b.settings || {};
        if (b.type === "heading" && s.heading) {
          if (!sawTitle && s.heading_size === "h1") {
            out.title = stripTags(s.heading);
            sawTitle = true;
          } else {
            current = { title: stripTags(s.heading), items: [] };
            out.sections.push(current);
          }
        } else if (b.type === "text" && s.text && !current) {
          out.intro.push(String(s.text)); // HTML paragraphs above the first group
        }
      }
    } else if (sec.type === "collapsible-content") {
      const heading = stripTags(sec.settings && sec.settings.heading);
      if (!current || heading) {
        current = { title: heading || current?.title || "", items: [] };
        out.sections.push(current);
      }
      for (const b of orderedBlocks(sec)) {
        const s = b.settings || {};
        if (b.type === "collapsible_row" && s.heading && s.row_content) {
          current.items.push({ q: stripTags(s.heading), a: String(s.row_content) });
        }
      }
    }
  }
  out.sections = out.sections.filter((s) => s.items.length);
  return out;
}

async function load() {
  const data = await shopifyGraphQL(
    `query AppFaq($files: [String!]!) {
       themes(first: 1, roles: [MAIN]) {
         nodes { id files(filenames: $files, first: 1) { nodes { filename updatedAt body { ... on OnlineStoreThemeFileBodyText { content } } } } }
       }
     }`,
    { files: [FAQ_FILE] },
  );
  const file = data?.themes?.nodes?.[0]?.files?.nodes?.[0];
  const content = file?.body?.content;
  if (!content) throw new Error("FAQ template not found in the live theme");
  return { ...faqFromTemplate(parseTemplate(content)), updatedAt: file.updatedAt || null, url: "https://store.mediko.ph/pages/faq" };
}

const cache = { data: null, fetchedAt: 0, inFlight: null };

/** The FAQ, cached 1 hour; parallel callers share one fetch; stale data beats an error. */
async function getFaq(now = Date.now()) {
  if (cache.data && now - cache.fetchedAt < TTL_MS) return cache.data;
  if (!cache.inFlight) {
    cache.inFlight = load()
      .then((data) => {
        cache.data = data;
        cache.fetchedAt = Date.now();
        return data;
      })
      .finally(() => {
        cache.inFlight = null;
      });
  }
  try {
    return await cache.inFlight;
  } catch (err) {
    log("warn", "faq_load_failed", { message: err.message, servingStale: Boolean(cache.data) });
    if (cache.data) return cache.data;
    throw err;
  }
}

module.exports = { FAQ_FILE, parseTemplate, faqFromTemplate, getFaq, _faqCache: cache };
