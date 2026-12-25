/**
 * Kan mobile JSON API (https://mobapi.kan.org.il/api/mobile/...).
 *
 * Live feeds used by this project:
 *   subClass?id=4444  Kan 11 series
 *   subClass?id=4464  Digital series
 *   subClass?id=4462  Kan Kids (קטנטנים) series
 *   subClass?id=4453  Kan Teens / Hinuchit series
 *   subClass?id=4451  Kan podcasts
 *   program?id=<id>   seasons / episodes / artwork / stream metadata
 *
 * Category 4461 ("חינוכית - פודקאסטים") lists episodes, not shows, so it is
 * not a series catalog. Category 4562 (old kids podcasts) is empty.
 * Category 4504 is Kan 88 radio programs, a different catalog from the
 * published Kan 88 podcasts, so Kan88Scraper stays on its HTML lobby.
 *
 * Requests are serial, paced, and retried with exponential backoff on
 * HTTP 429, 403, and 5xx. Season numbers on the feed are not trusted:
 * some kids shows report a year (2023) or a production season that does
 * not match the published Stremio ids. Season comes from the episode URL
 * (/sN/ or /עונה-N/). Published video ids are kept when the same episode
 * content id was already in the catalog.
 */

const axios = require("axios");
const log4js = require("log4js");
function seasonNumberFromSlug(slug) {
    const text = String(slug || "");
    let decoded = text;
    try {
        decoded = decodeURIComponent(text);
    } catch (error) {
        decoded = text;
    }
    const latin = decoded.match(/^s(\d+)$/i);
    if (latin) return parseInt(latin[1], 10);
    const hebrew = decoded.match(/עונה-(\d+)/);
    if (hebrew) return parseInt(hebrew[1], 10);
    const english = decoded.match(/season-(\d+)/i);
    if (english) return parseInt(english[1], 10);
    return null;
}

const logger = log4js.getLogger("kanMobileApi");

const MOBILE_ORIGIN = "https://mobapi.kan.org.il";
const SUBCLASS_URL = MOBILE_ORIGIN + "/api/mobile/subClass";
const PROGRAM_URL = MOBILE_ORIGIN + "/api/mobile/program";
const PAGE_SIZE = 200;
const MAX_PAGES = 20;
const REQUEST_GAP_MS = 350;
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000];
const MAX_ATTEMPTS = 5;
const TIMEOUT_MS = 30000;
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

const CATEGORY = Object.freeze({
    KAN11: "4444",
    DIGITAL: "4464",
    KIDS: "4462",
    TEENS: "4453",
    PODCASTS: "4451"
});

let lastRequestAt = 0;
let chain = Promise.resolve();

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripQuery(url) {
    return String(url || "").split("?")[0];
}

function cleanHref(entry) {
    const link = entry && entry.link;
    const href = link && typeof link === "object" ? link.href : link;
    if (typeof href !== "string" || !href) return "";
    return href.replace("?app=true", "").replace(/\?app=true$/, "");
}

function programIdFromUrl(url) {
    const match = String(url || "").match(/\/p-(\d+)(?:\/|$|\?)/);
    return match ? match[1] : "";
}

function episodeContentId(url) {
    const path = stripQuery(url).replace(/\/+$/, "");
    const match = path.match(/\/(\d+)$/);
    return match ? match[1] : "";
}

function propsOf(entry) {
    const props = entry && entry.extensions && entry.extensions.analyticsCustomProperties;
    return props && typeof props === "object" ? props : {};
}

function pickImage(entry) {
    try {
        const items = entry.media_group[0].media_item || [];
        for (let i = items.length - 1; i >= 0; i--) {
            const src = items[i] && items[i].src;
            if (src) return stripQuery(src);
        }
    } catch (error) {
        // A missing media group is not an error; the caller keeps the previous poster.
    }
    return "";
}

function seasonFromEpisodeUrl(url) {
    const path = stripQuery(url);
    let decoded = path;
    try {
        decoded = decodeURIComponent(path);
    } catch (error) {
        decoded = path;
    }
    const latin = decoded.match(/\/s(\d+)(?:\/|$)/i);
    if (latin) return parseInt(latin[1], 10);
    const parts = decoded.split("/").filter(Boolean);
    for (const part of parts) {
        const season = seasonNumberFromSlug(part);
        if (season) return season;
    }
    return 1;
}

function episodeNumberFromTitle(title) {
    const found = String(title || "").match(/פרק\s*(\d+)/);
    return found ? parseInt(found[1], 10) : null;
}

function airedIso(entry) {
    const raw = propsOf(entry).content_customDimension_7 || "";
    const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(raw));
    if (match) {
        const iso = `${match[3]}-${match[2]}-${match[1]}T00:00:00.000Z`;
        const date = new Date(iso);
        if (!isNaN(date.getTime())) return date.toISOString();
    }
    const published = entry && (entry.published || entry.published_date || entry.updated);
    if (!published) return "";
    const date = new Date(published);
    return isNaN(date.getTime()) ? "" : date.toISOString();
}

function streamFromEntry(entry) {
    const content = (entry && entry.content) || {};
    const type = String(content.type || "");
    let src = String(content.src || "").trim();
    if (!src) return null;
    if (src.startsWith("//")) src = "https:" + src;
    if (type === "youtube-id") {
        return { kind: "youtube", url: "https://www.youtube.com/watch?v=" + src, raw: src };
    }
    if (/entryId\/(?:\/|$)/i.test(src) || /entryId\/format/i.test(src)) return null;
    if (/^https?:\/\//i.test(src)) {
        return { kind: type.indexOf("audio") >= 0 ? "audio" : "stream", url: src, raw: src };
    }
    return null;
}

function seriesFromEntry(entry) {
    if (!entry || entry.id == null) return null;
    const href = cleanHref(entry);
    if (!href) return null;
    return {
        id: String(entry.id),
        title: String(entry.title || "").trim(),
        description: String(entry.description || entry.summary || "").trim(),
        url: href,
        poster: pickImage(entry),
        programId: String(entry.id)
    };
}

function episodeFromEntry(entry) {
    if (!entry || entry.id == null) return null;
    const href = cleanHref(entry);
    if (!href) return null;
    const title = String(entry.title || "").trim();
    return {
        id: String(entry.id),
        title,
        description: String(entry.description || entry.summary || "").trim(),
        url: href,
        image: pickImage(entry),
        season: seasonFromEpisodeUrl(href),
        episodeNo: episodeNumberFromTitle(title),
        released: airedIso(entry),
        stream: streamFromEntry(entry),
        duration: propsOf(entry).duration || ""
    };
}

function retryableStatus(status) {
    return status === 429 || status === 403 || (status >= 500 && status <= 599);
}

function backoffMs(attempt, retryAfter) {
    if (retryAfter) {
        const seconds = Number(retryAfter);
        if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60000);
        const date = Date.parse(retryAfter);
        if (!Number.isNaN(date)) return Math.min(Math.max(date - Date.now(), 0), 60000);
    }
    return BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
}

async function pace() {
    const wait = Math.max(0, REQUEST_GAP_MS - (Date.now() - lastRequestAt));
    if (wait) await sleep(wait);
    lastRequestAt = Date.now();
}

async function requestJson(url, options = {}) {
    const client = options.client || axios;
    const run = async () => {
        let lastError = null;
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            await pace();
            try {
                const response = await client.get(url, {
                    timeout: TIMEOUT_MS,
                    headers: {
                        "User-Agent": USER_AGENT,
                        Accept: "application/json"
                    },
                    validateStatus: () => true
                });
                const status = response.status;
                if (status >= 200 && status < 300) {
                    const data = response.data;
                    if (data && typeof data === "object") return data;
                    throw new Error("mobile API returned a non-JSON body");
                }
                const error = new Error(`HTTP ${status} for ${url}`);
                error.statusCode = status;
                if (!retryableStatus(status) || attempt === MAX_ATTEMPTS - 1) throw error;
                const wait = backoffMs(attempt, response.headers && (response.headers["retry-after"] || response.headers["Retry-After"]));
                logger.warn(`kanMobileApi => HTTP ${status} on ${url}. Backing off ${wait}ms (attempt ${attempt + 1} of ${MAX_ATTEMPTS}).`);
                await sleep(wait);
                lastError = error;
            } catch (error) {
                if (error.statusCode && !retryableStatus(error.statusCode)) throw error;
                if (attempt === MAX_ATTEMPTS - 1) throw error;
                const wait = backoffMs(attempt);
                logger.warn(`kanMobileApi => ${error.message} on ${url}. Backing off ${wait}ms (attempt ${attempt + 1} of ${MAX_ATTEMPTS}).`);
                await sleep(wait);
                lastError = error;
            }
        }
        throw lastError || new Error("mobile API request failed");
    };
    const pending = chain.then(run, run);
    chain = pending.then(() => undefined, () => undefined);
    return pending;
}

async function fetchPaged(baseUrl, options = {}) {
    const entries = [];
    const seen = new Set();
    let title = "";
    let from = 1;
    for (let page = 0; page < MAX_PAGES; page++) {
        const url = from === 1 ? baseUrl : `${baseUrl}&from=${from}`;
        const data = await requestJson(url, options);
        title = data.title || title;
        const pageEntries = Array.isArray(data.entry) ? data.entry : [];
        let added = 0;
        for (const entry of pageEntries) {
            const id = entry && entry.id != null ? String(entry.id) : "";
            if (!id || seen.has(id)) continue;
            seen.add(id);
            entries.push(entry);
            added += 1;
        }
        if (pageEntries.length < PAGE_SIZE || added === 0) break;
        from = entries.length + 1;
    }
    return { title, entries };
}

function mobileApiEnabled() {
    const raw = process.env.KAN_MOBILE_API;
    if (raw == null || raw === "") return true;
    return !["0", "false", "no", "off"].includes(String(raw).toLowerCase());
}

async function listCategory(categoryId, options = {}) {
    if (!mobileApiEnabled()) return [];
    const id = String(categoryId || "");
    if (!id) return [];
    const feed = await fetchPaged(`${SUBCLASS_URL}?id=${encodeURIComponent(id)}`, options);
    return feed.entries.map(seriesFromEntry).filter(Boolean);
}

async function getProgram(programId, options = {}) {
    if (!mobileApiEnabled()) return { title: "", episodes: [] };
    const id = String(programId || "");
    if (!id) return { title: "", episodes: [] };
    const feed = await fetchPaged(`${PROGRAM_URL}?id=${encodeURIComponent(id)}`, options);
    return {
        title: feed.title || "",
        episodes: feed.entries.map(episodeFromEntry).filter(Boolean)
    };
}

function indexPreviousVideos(previousVideos) {
    const byContentId = new Map();
    const byLink = new Map();
    for (const video of previousVideos || []) {
        if (!video) continue;
        const link = stripQuery(video.episodeLink || video.url || "");
        const contentId = episodeContentId(link);
        if (contentId && !byContentId.has(contentId)) byContentId.set(contentId, video);
        if (link && !byLink.has(link)) byLink.set(link, video);
    }
    return { byContentId, byLink };
}

/**
 * Keep the published video id / season / episode when this episode was
 * already in the catalog. New episodes take unused numbers so existing
 * watch-history ids stay put even when the feed later returns more items.
 */
function preservePublishedVideoIds(videos, previousVideos, seriesId) {
    const index = indexPreviousVideos(previousVideos);
    const used = new Set();
    const kept = [];
    const fresh = [];
    for (const video of videos || []) {
        const contentId = episodeContentId(video.episodeLink);
        const prev = (contentId && index.byContentId.get(contentId))
            || index.byLink.get(stripQuery(video.episodeLink || ""));
        if (prev && prev.id) {
            used.add(prev.id);
            kept.push(Object.assign({}, video, {
                id: prev.id,
                season: prev.season != null ? prev.season : video.season,
                episode: prev.episode != null ? prev.episode : video.episode
            }));
        } else {
            fresh.push(video);
        }
    }
    let nextEpisode = 1;
    for (const video of kept) {
        const n = Number(video.episode);
        if (Number.isFinite(n) && n >= nextEpisode) nextEpisode = n + 1;
    }
    for (const video of fresh) {
        let season = Number(video.season) > 0 ? Number(video.season) : 1;
        let episode = Number(video.episode) > 0 ? Number(video.episode) : nextEpisode;
        let id = `${seriesId}:${season}:${episode}`;
        while (used.has(id)) {
            episode += 1;
            id = `${seriesId}:${season}:${episode}`;
        }
        used.add(id);
        if (episode >= nextEpisode) nextEpisode = episode + 1;
        kept.push(Object.assign({}, video, { id, season, episode }));
    }
    return kept;
}

function coverageKeepsPrevious(mobileEpisodes, previousVideos) {
    if (!previousVideos || previousVideos.length === 0) return (mobileEpisodes || []).length > 0;
    const mobileIds = new Set((mobileEpisodes || []).map((episode) => String(episode.id)));
    let missing = 0;
    for (const video of previousVideos) {
        const contentId = episodeContentId(video && video.episodeLink);
        if (contentId && !mobileIds.has(contentId)) missing += 1;
    }
    return missing === 0 && mobileEpisodes.length > 0;
}

function resetMobileApiForTests() {
    lastRequestAt = 0;
    chain = Promise.resolve();
}

module.exports = {
    MOBILE_ORIGIN,
    SUBCLASS_URL,
    PROGRAM_URL,
    PAGE_SIZE,
    CATEGORY,
    REQUEST_GAP_MS,
    cleanHref,
    programIdFromUrl,
    episodeContentId,
    pickImage,
    seasonFromEpisodeUrl,
    episodeNumberFromTitle,
    airedIso,
    streamFromEntry,
    seriesFromEntry,
    episodeFromEntry,
    requestJson,
    listCategory,
    getProgram,
    preservePublishedVideoIds,
    coverageKeepsPrevious,
    resetMobileApiForTests,
    mobileApiEnabled
};
