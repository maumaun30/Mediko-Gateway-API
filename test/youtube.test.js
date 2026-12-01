const test = require("node:test");
const assert = require("node:assert/strict");
const { parseFeed, toVideo } = require("../lib/youtube");

const FEED = `<?xml version="1.0"?><feed>
<entry><id>yt:video:jlN8-WREx50</id><yt:videoId>jlN8-WREx50</yt:videoId>
<title>DO&#39;S AND DONT&#39;S BAGO MATULOG &amp; more</title>
<published>2026-11-26T10:00:00+00:00</published>
<media:group><media:community><media:statistics views="7835"/></media:community></media:group></entry>
<entry><yt:videoId>bad id!</yt:videoId><title>skip me</title></entry>
<entry><yt:videoId>uOPO863nEjs</yt:videoId><title>Health Benefits ng Avocado</title><published>2026-04-13T00:00:00+00:00</published></entry>
</feed>`;

test("parseFeed reads ids, decoded titles, dates and views; skips bad ids", () => {
  assert.deepEqual(parseFeed(FEED), [
    { id: "jlN8-WREx50", title: "DO'S AND DONT'S BAGO MATULOG & more", published: "2026-11-26T10:00:00+00:00", views: 7835 },
    { id: "uOPO863nEjs", title: "Health Benefits ng Avocado", published: "2026-04-13T00:00:00+00:00", views: null },
  ]);
  assert.deepEqual(parseFeed("not xml"), []);
});

test("toVideo builds watch/shorts links and 16:9 or vertical thumbnails", () => {
  const v = toVideo({ id: "jlN8-WREx50", title: "x", published: null, views: 1 }, "video");
  assert.equal(v.url, "https://www.youtube.com/watch?v=jlN8-WREx50");
  assert.equal(v.thumb, "https://i.ytimg.com/vi/jlN8-WREx50/mqdefault.jpg");
  assert.equal(v.thumbLarge, "https://i.ytimg.com/vi/jlN8-WREx50/hq720.jpg");
  const s = toVideo({ id: "uOPO863nEjs", title: "y", published: null, views: null }, "short");
  assert.equal(s.url, "https://www.youtube.com/shorts/uOPO863nEjs");
  assert.equal(s.thumb, "https://i.ytimg.com/vi/uOPO863nEjs/hqdefault.jpg");
});
