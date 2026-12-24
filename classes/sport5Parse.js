/**
 * Pure helpers for the Sport 5 VOD JSON feed (VodCentertDS.txt) and the
 * per-subcategory GetAllCategories.aspx payloads.
 *
 * The feed is one object: Category.Category is the list of top-level
 * categories. Each of those carries the recent Items for that series.
 * Nested Category nodes name seasons and rounds; VodCentertDS.txt does
 * not include their Items. Those items come from
 * /ajax/GetAllCategories.aspx/GettMessage?catID=<id>.
 *
 * stream_url is usually "about:blank;" and the playable watch URL is in
 * stream_url_bak. Watch URLs wrap the HLS playlist in src, videoUrl, or
 * clipId. Items whose inner URL is empty, relative, or otherwise
 * unplayable are skipped.
 */

const { PREFIX } = require("./constants");

const CATALOG_SUBTYPE = "s";
const CATALOG_TYPE = "series";
const SERIES_LINK_BASE = "https://vod.sport5.co.il/?Vc=";
const CLIP_HLS_BASE = "https://sport5-vh.akamaihd.net/i/";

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

function childCategories(category) {
    return asList(category && category.Category).filter((child) => child && typeof child === "object");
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

function decodeQueryValue(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    try {
        return decodeURIComponent(text.replace(/\+/g, " ")).trim();
    } catch (error) {
        return text;
    }
}

function queryParam(url, name) {
    const text = String(url || "").trim();
    if (!text) return "";
    try {
        const parsed = new URL(text);
        const value = parsed.searchParams.get(name);
        if (value) return String(value).trim();
    } catch (error) {
        // Fall through to a regex for slightly malformed watch URLs.
    }
    const pattern = new RegExp("[?&]" + name + "=([^&]*)", "i");
    const match = text.match(pattern);
    return match ? decodeQueryValue(match[1]) : "";
}

/**
 * Legacy Sport 5 clips expose clipId instead of a playlist URL.
 * UEFA Champions League 2017 clips live under the UEFA/ path.
 */
function clipIdToHlsUrl(clipId, originalUrl) {
    const id = String(clipId || "").trim();
    if (!id) return "";
    const uefa = String(originalUrl || "").includes("/UCL2017") ? "UEFA/" : "";
    return CLIP_HLS_BASE + uefa + "video" + id + ".csmil/master.m3u8";
}

/**
 * Sport 5 wraps the CDN playlist in watch.sport5.co.il?src=...,
 * videoUrl=..., or clipId=.... Stremio needs the inner HLS (or MP4) URL.
 * An empty src is not playable.
 */
function extractPlayableUrl(watchUrl, depth) {
    const text = String(watchUrl || "").trim();
    const nest = depth == null ? 0 : depth;
    if (!text || nest > 4) return "";
    if (isPlayableMediaUrl(text)) return text;

    const videoUrl = queryParam(text, "videoUrl");
    if (videoUrl) {
        const inner = extractPlayableUrl(videoUrl, nest + 1);
        if (inner) return inner;
    }

    const clipId = queryParam(text, "clipId");
    if (clipId) {
        const built = clipIdToHlsUrl(clipId, text);
        if (isPlayableMediaUrl(built)) return built;
    }

    const src = queryParam(text, "src");
    if (src) {
        const inner = extractPlayableUrl(src, nest + 1);
        if (inner) return inner;
    }

    return "";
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

/**
 * Season folders are named "2026/27" or contain a year such as
 * "עונה חדשה של בובה - 2026". Top-level recent items stay season 1.
 */
function seasonFromPath(pathNames) {
    for (const name of pathNames || []) {
        const text = String(name || "");
        const slash = text.match(/(20\d{2})\s*\/\s*\d{2}/);
        if (slash) return Number(slash[1]);
        const year = text.match(/(20\d{2})/);
        if (year) return Number(year[1]);
    }
    return 1;
}

/**
 * Nested Category nodes under each top-level series. VodCentertDS.txt
 * lists them without Items; each id is fetched separately.
 */
function nestedCategoryJobs(feed) {
    const jobs = [];
    const parsed = feed && feed.Category ? feed : parseSport5Feed(feed);
    if (!parsed) return jobs;

    function walk(category, topLevelId, pathNames) {
        for (const child of childCategories(category)) {
            const id = child.ID;
            const name = String(child.Name || "").trim();
            const nextPath = name ? pathNames.concat([name]) : pathNames.slice();
            if (id != null && id !== "") {
                jobs.push({
                    id: String(id),
                    name,
                    topLevelId: String(topLevelId),
                    path: nextPath,
                    season: seasonFromPath(nextPath)
                });
            }
            walk(child, topLevelId, nextPath);
        }
    }

    for (const category of categoriesFromFeed(parsed)) {
        if (category.ID == null || category.ID === "") continue;
        walk(category, category.ID, []);
    }
    return jobs;
}

/**
 * GetAllCategories.aspx returns { Category: { Category: { Items } } }.
 * Category may be a single object or a one-element list.
 */
function itemsFromSubcategoryPayload(raw) {
    const feed = parseSport5Feed(raw);
    if (!feed) return [];
    const root = feed.Category && feed.Category.Category;
    const node = Array.isArray(root) ? root[0] : root;
    if (!node || typeof node !== "object") return [];
    return itemsFromCategory(node);
}

function videoFromItem(item, seriesId, seriesName, episodeNumber, season, pathLabel) {
    const streamUrl = resolveItemStream(item);
    if (!streamUrl) return null;
    const docId = String(item.doc_id || item.id || episodeNumber);
    const title = String(item.title || "").trim() || seriesName;
    const abstract = String(item.abstract || "").trim();
    const video = {
        id: seriesId + ":" + docId,
        name: title,
        season: season || 1,
        episode: episodeNumber,
        description: abstract || String(pathLabel || "").trim(),
        thumbnail: String(item.img_upload || "").trim(),
        episodeLink: String(item.url || "").trim(),
        streams: [{ url: streamUrl, name: title }]
    };
    const released = parseSport5Date(item.video_date);
    if (released) video.released = released;
    return video;
}

function assignEpisodeNumbers(videos) {
    const counters = new Map();
    for (const video of videos) {
        const season = video.season || 1;
        const next = (counters.get(season) || 0) + 1;
        counters.set(season, next);
        video.episode = next;
    }
}

function subcategoryItemsMap(subcategoryItems) {
    if (!subcategoryItems || typeof subcategoryItems !== "object") return {};
    return subcategoryItems;
}

/**
 * Map the feed to Stremio series records. Categories with no playable
 * items are omitted. skipped counts items that had no valid stream.
 * subcategoryItems is an optional map of nested category id -> items.
 * Episodes are deduplicated by doc_id within each top-level series.
 */
function catalogFromFeed(raw, subcategoryItems) {
    const feed = parseSport5Feed(raw);
    if (!feed) {
        return { series: [], skipped: 0, categories: 0, parsed: false };
    }
    const categories = categoriesFromFeed(feed);
    const extras = subcategoryItemsMap(subcategoryItems);
    const jobs = nestedCategoryJobs(feed);
    const jobsByTop = new Map();
    for (const job of jobs) {
        if (!jobsByTop.has(job.topLevelId)) jobsByTop.set(job.topLevelId, []);
        jobsByTop.get(job.topLevelId).push(job);
    }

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
        const seenDocs = new Set();

        const addItem = (item, season, pathLabel) => {
            const docId = String(item.doc_id || item.id || "").trim();
            if (docId && seenDocs.has(docId)) return;
            const video = videoFromItem(item, id, name, videos.length + 1, season, pathLabel);
            if (!video) {
                skipped += 1;
                return;
            }
            if (docId) seenDocs.add(docId);
            videos.push(video);
            for (const genre of genresFromTags(item.tags)) {
                if (seenGenres.has(genre)) continue;
                seenGenres.add(genre);
                genres.push(genre);
            }
        };

        for (const item of itemsFromCategory(category)) {
            addItem(item, 1, "");
        }

        for (const job of jobsByTop.get(String(categoryId)) || []) {
            const nestedItems = asList(extras[job.id]).filter((item) => item && typeof item === "object");
            const pathLabel = job.path.join(" · ");
            for (const item of nestedItems) {
                addItem(item, job.season, pathLabel);
            }
        }

        if (videos.length === 0) continue;
        assignEpisodeNumbers(videos);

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
        nestedCategories: jobs.length,
        parsed: true
    };
}

module.exports = {
    CATALOG_SUBTYPE,
    CATALOG_TYPE,
    asList,
    parseSport5Feed,
    categoriesFromFeed,
    childCategories,
    itemsFromCategory,
    isBlankStream,
    pickWatchUrl,
    isPlayableMediaUrl,
    extractPlayableUrl,
    resolveItemStream,
    parseSport5Date,
    genresFromTags,
    sport5SeriesId,
    seasonFromPath,
    nestedCategoryJobs,
    itemsFromSubcategoryPayload,
    clipIdToHlsUrl,
    catalogFromFeed
};
