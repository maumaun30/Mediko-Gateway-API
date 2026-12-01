// Latest MedikoPH YouTube videos and Shorts for the mobile app, from YouTube's
// public RSS feeds (no API key, no quota). The channel's "UULF" playlist holds
// its long videos and "UUSH" its Shorts. Results are kept in memory for 30
// minutes so phones never call YouTube directly; when YouTube fails, the last
// good copy keeps being served.
const { log } = require("./log");

const DEFAULT_CHANNEL_ID = "UCOYQ2r6N_IhttrtgbFb1mtw"; // youtube.com/@medikoph
const TTL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const VIDEO_ID_RE = /^[\w-]{11}$/;

const channelId = () => process.env.YOUTUBE_CHANNEL_ID || DEFAULT_CHANNEL_ID;
const feedUrl = (playlistId) => `https://www.youtube.com/feeds/videos.xml?playlist_id=${playlistId}`;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function decode(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Entries of a YouTube RSS feed: { id, title, published, views }. Bad entries are skipped. */
function parseFeed(xml) {
  const out = [];
  for (const [, entry] of String(xml).matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const id = /<yt:videoId>([^<]+)<\/yt:videoId>/.exec(entry)?.[1]?.trim();
    if (!id || !VIDEO_ID_RE.test(id)) continue;
    const title = decode(/<title>([\s\S]*?)<\/title>/.exec(entry)?.[1] ?? "").trim();
    const published = /<published>([^<]+)<\/published>/.exec(entry)?.[1]?.trim() ?? null;
    const views = Number(/<media:statistics views="(\d+)"/.exec(entry)?.[1]);
    out.push({ id, title, published, views: Number.isFinite(views) ? views : null });
  }
  return out;
}

function toVideo(e, kind) {
  return {
    ...e,
    url: kind === "short" ? `https://www.youtube.com/shorts/${e.id}` : `https://www.youtube.com/watch?v=${e.id}`,
    // mqdefault is 16:9 (320×180); hq720 is 16:9 (1280×720). Shorts use hqdefault,
    // which the app crops to the middle (the vertical video sits in a 4:3 frame).
    thumb: kind === "short" ? `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg` : `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg`,
    thumbLarge: kind === "short" ? `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg` : `https://i.ytimg.com/vi/${e.id}/hq720.jpg`,
  };
}

async function fetchFeed(playlistId) {
  const res = await fetch(feedUrl(playlistId), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`YouTube feed ${res.status}`);
  return parseFeed(await res.text());
}

const cache = { data: null, fetchedAt: 0, inFlight: null };

async function load() {
  const id = channelId().replace(/^UC/, "");
  const [videos, shorts] = await Promise.all([fetchFeed(`UULF${id}`), fetchFeed(`UUSH${id}`)]);
  return {
    channelUrl: `https://www.youtube.com/channel/${channelId()}`,
    videos: videos.map((v) => toVideo(v, "video")),
    shorts: shorts.map((v) => toVideo(v, "short")),
  };
}

/** Cached for 30 min; parallel callers share one fetch; stale data beats an error. */
async function getChannelVideos(now = Date.now()) {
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
    log("warn", "youtube_feed_failed", { message: err.message, servingStale: Boolean(cache.data) });
    if (cache.data) return cache.data;
    throw err;
  }
}

module.exports = { parseFeed, toVideo, getChannelVideos, _youtubeCache: cache };
