/**
 * Pure helpers for the Sport 5 VOD JSON feed (VodCentertDS.txt).
 *
 * The feed is one object: Category.Category is the list of top-level
 * categories. Each of those carries the recent Items for that series.
 * Nested Category nodes name seasons and rounds; this file does not
 * include their Items.
 *
 * stream_url is usually "about:blank;" and the playable watch URL is in
 * stream_url_bak. The watch URL wraps the HLS playlist in the src query
 * parameter. Items whose src is empty, relative, or otherwise unplayable
 * are skipped.
 */

const { PREFIX } = require("./constants");

const CATALOG_SUBTYPE = "s";
const CATALOG_TYPE = "series";
const SERIES_LINK_BASE = "https://vod.sport5.co.il/?Vc=";

function asList(value) {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
}

function stripBom(text) {
    return String(text || "").replace(/^\uFEFF/, "");
}

/**
 * Accept the raw feed as a string (with or without a UTF-8 BOM), a Buffer,
 * or an already-parsed object. HTML error pages and invalid JSON return null.
 */
function parseSport5Feed(raw) {
    if (raw == null) return null;
    if (typeof raw === "object" && !Buffer.isBuffer(raw) && !Array.isArray(raw)) {
        return raw;
    }
    const text = stripBom(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw)).trim();
    if (!text || text.startsWith("<")) return null;
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        return parsed;
    } catch (error) {
        return null;
    }
}

function categoriesFromFeed(feed) {
    const root = feed && feed.Category && feed.Category.Category;
    return asList(root).filter((category) => category && typeof category === "object");
}

function itemsFromCategory(category) {
    const items = category && category.Items && category.Items.Item;
    return asList(items).filter((item) => item && typeof item === "object");
}

function isBlankStream(value) {
    const text = String(value == null ? "" : value).trim();
    if (!text) return true;
    if (/^about:blank;?$/i.test(text) || text.toLowerCase().startsWith("about:blank")) return true;
    return !/^https?:\/\//i.test(text);
}

/**
 * Prefer stream_url when it is a real http(s) URL. Otherwise use
 * stream_url_bak. Live items commonly set stream_url to "about:blank;".
 */
function pickWatchUrl(item) {
    if (!item || typeof item !== "object") return "";
    if (!isBlankStream(item.stream_url)) return String(item.stream_url).trim();
    if (!isBlankStream(item.stream_url_bak)) return String(item.stream_url_bak).trim();
    return "";
}

function isPlayableMediaUrl(url) {
    const text = String(url || "").trim();
    if (!/^https?:\/\//i.test(text)) return false;
    return /\.m3u8(\?|$)/i.test(text) || /\.mp4(\?|$)/i.test(text);
}

/**
 * Sport 5 wraps the CDN playlist in watch.sport5.co.il?src=....
 * Stremio needs the inner HLS (or MP4) URL. An empty src is not playable.
 */
function extractPlayableUrl(watchUrl) {
    const text = String(watchUrl || "").trim();
    if (!text) return "";
    try {
        const url = new URL(text);
        if (url.hostname.replace(/^www\./, "") === "watch.sport5.co.il") {
            const src = String(url.searchParams.get("src") || "").trim();
            return isPlayableMediaUrl(src) ? src : "";
        }
    } catch (error) {
        return "";
    }
    return isPlayableMediaUrl(text) ? text : "";
}

function resolveItemStream(item) {
    return extractPlayableUrl(pickWatchUrl(item));
}

/**
 * Feed dates look like "23:22 - 21.12.26". Two-digit years 00-69 are 2000s.
 */
function parseSport5Date(value) {
    const match = String(value || "").trim().match(
        /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/
    );
    if (!match) return "";
    const hour = match[1].padStart(2, "0");
    const minute = match[2];
    const day = match[3].padStart(2, "0");
    const month = match[4].padStart(2, "0");
    let year = Number(match[5]);
    if (match[5].length === 2) year += year >= 70 ? 1900 : 2000;
    const iso = `${year}-${month}-${day}T${hour}:${minute}:00.000Z`;
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function genresFromTags(tags) {
    const names = [];
    const seen = new Set();
    const text = String(tags || "");
    const pattern = /<tag_name>(.*?)<\/tag_name>/g;
    let match;
    while ((match = pattern.exec(text))) {
        const name = String(match[1] || "").trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
    }
    return names;
}

function sport5SeriesId(categoryId) {
    return PREFIX + "sport5_" + String(categoryId);
}

function seriesLink(categoryId) {
    return SERIES_LINK_BASE + encodeURIComponent(String(categoryId));
}

function videoFromItem(item, seriesId, seriesName, episodeNumber) {
    const streamUrl = resolveItemStream(item);
    if (!streamUrl) return null;
    const docId = String(item.doc_id || item.id || episodeNumber);
    const title = String(item.title || "").trim() || seriesName;
    const video = {
        id: seriesId + ":" + docId,
        name: title,
        season: 1,
        episode: episodeNumber,
        description: String(item.abstract || "").trim(),
        thumbnail: String(item.img_upload || "").trim(),
        episodeLink: String(item.url || "").trim(),
        streams: [{ url: streamUrl, name: title }]
    };
    const released = parseSport5Date(item.video_date);
    if (released) video.released = released;
    return video;
}

/**
 * Map the feed to Stremio series records. Categories with no playable
 * items are omitted. skipped counts items that had no valid stream.
 */
function catalogFromFeed(raw) {
    const feed = parseSport5Feed(raw);
    if (!feed) {
        return { series: [], skipped: 0, categories: 0, parsed: false };
    }
    const categories = categoriesFromFeed(feed);
    const series = [];
    let skipped = 0;

    for (const category of categories) {
        const categoryId = category.ID;
        const name = String(category.Name || "").trim();
        if (categoryId == null || categoryId === "" || !name) continue;

        const id = sport5SeriesId(categoryId);
        const videos = [];
        const genres = [];
        const seenGenres = new Set();

        for (const item of itemsFromCategory(category)) {
            const video = videoFromItem(item, id, name, videos.length + 1);
            if (!video) {
                skipped += 1;
                continue;
            }
            videos.push(video);
            for (const genre of genresFromTags(item.tags)) {
                if (seenGenres.has(genre)) continue;
                seenGenres.add(genre);
                genres.push(genre);
            }
        }

        if (videos.length === 0) continue;

        series.push({
            id,
            name,
            link: seriesLink(categoryId),
            poster: videos[0].thumbnail || "",
            description: "",
            genres: genres.length > 0 ? genres : ["ספורט"],
            videos
        });
    }

    return {
        series,
        skipped,
        categories: categories.length,
        parsed: true
    };
}

module.exports = {
    CATALOG_SUBTYPE,
    CATALOG_TYPE,
    asList,
    parseSport5Feed,
    categoriesFromFeed,
    itemsFromCategory,
    isBlankStream,
    pickWatchUrl,
    extractPlayableUrl,
    resolveItemStream,
    parseSport5Date,
    genresFromTags,
    sport5SeriesId,
    catalogFromFeed
};
