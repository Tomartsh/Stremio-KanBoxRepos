/**
 * Pure helpers for Sport 5 radio and podcasts (radio.sport5.co.il/data/data.json).
 *
 * The payload is a node map under data. root.children are the two sections
 * "5 באוויר" and "פודקאסטים". Folders hold shows; videos carry a direct HLS
 * url. Series ids use il_sport5_radio_<gid> so they cannot collide with
 * VOD series ids il_sport5_<categoryId>.
 */

const { PREFIX } = require("./constants");
const { parseSport5Feed, isPlayableMediaUrl } = require("./sport5Parse");

const RADIO_BASE = "https://radio.sport5.co.il/";
const RADIO_LINK = "https://radio.sport5.co.il/";

function sport5RadioSeriesId(gid) {
    return PREFIX + "sport5_radio_" + String(gid);
}

function radioImageUrl(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    if (/^https?:\/\//i.test(text)) return text;
    return RADIO_BASE + text.replace(/^\//, "");
}

/**
 * A few radio urls in the live feed are missing a scheme, prefixed with a
 * dot, or start with a right-to-left mark. Repair those before playback.
 */
function sanitizeRadioUrl(value) {
    let text = String(value || "").replace(/\u200f/g, "").trim();
    text = text.replace(/^\.+/, "");
    if (text.startsWith("//")) text = "https:" + text;
    const scheme = text.match(/https?:\/\//i);
    if (scheme && scheme.index > 0) text = text.slice(scheme.index);
    if (/^akamaihd\.net\//i.test(text)) text = "https://rgesport5-vh." + text;
    return text;
}

function parseRadioDate(value) {
    const match = String(value || "").trim().match(
        /^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?$/
    );
    if (!match) return "";
    const year = match[1];
    const month = match[2].padStart(2, "0");
    const day = match[3].padStart(2, "0");
    const hour = (match[4] || "00").padStart(2, "0");
    const minute = match[5] || "00";
    const iso = `${year}-${month}-${day}T${hour}:${minute}:00.000Z`;
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function radioNodes(feed) {
    if (!feed || typeof feed !== "object") return null;
    if (feed.data && typeof feed.data === "object" && !Array.isArray(feed.data)) {
        return feed.data;
    }
    if (feed.root && typeof feed.root === "object") return feed;
    return null;
}

function videoFromRadioItem(item, seriesId, seriesName, episodeNumber) {
    const streamUrl = sanitizeRadioUrl(item && item.url);
    if (!isPlayableMediaUrl(streamUrl)) return null;
    const gid = String(item.gid || episodeNumber);
    const title = String(item.name || "").trim() || seriesName;
    const thumbnail = radioImageUrl(item.videoImageUrl || item.imageUrl);
    const video = {
        id: seriesId + ":" + gid,
        name: title,
        season: 1,
        episode: episodeNumber,
        description: String(item.description || "").trim(),
        thumbnail,
        episodeLink: RADIO_LINK,
        streams: [{ url: streamUrl, name: title }]
    };
    const released = parseRadioDate(item.time);
    if (released) video.released = released;
    return video;
}

/**
 * Each folder that has direct video children becomes a series. Nested
 * folders are published separately, matching the radio site navigation.
 * Empty folders are omitted. skipped counts videos with no playable HLS.
 */
function catalogFromRadioFeed(raw) {
    const feed = parseSport5Feed(raw);
    const nodes = radioNodes(feed);
    if (!nodes || !nodes.root || typeof nodes.root !== "object") {
        return { series: [], skipped: 0, shows: 0, parsed: false };
    }

    const series = [];
    let skipped = 0;
    let shows = 0;
    const seenFolders = new Set();

    function visitFolder(gid, sectionName) {
        const id = String(gid || "");
        if (!id || seenFolders.has(id)) return;
        seenFolders.add(id);
        const node = nodes[id];
        if (!node || node.type !== "folder") return;

        const name = String(node.name || "").trim();
        const children = Array.isArray(node.children) ? node.children : [];
        const videos = [];
        const childFolders = [];

        for (const childId of children) {
            const child = nodes[childId];
            if (!child || typeof child !== "object") continue;
            if (child.type === "folder") {
                childFolders.push(childId);
                continue;
            }
            if (child.type !== "video") continue;
            const seriesId = sport5RadioSeriesId(id);
            const video = videoFromRadioItem(child, seriesId, name, videos.length + 1);
            if (!video) {
                skipped += 1;
                continue;
            }
            videos.push(video);
        }

        if (name && videos.length > 0) {
            shows += 1;
            const seriesId = sport5RadioSeriesId(id);
            series.push({
                id: seriesId,
                name,
                link: RADIO_LINK,
                poster: radioImageUrl(node.imageUrl) || (videos[0] && videos[0].thumbnail) || "",
                description: sectionName && sectionName !== name ? sectionName : "",
                genres: sectionName ? [sectionName] : ["רדיו"],
                videos
            });
        }

        for (const childId of childFolders) {
            visitFolder(childId, sectionName || name);
        }
    }

    const rootChildren = Array.isArray(nodes.root.children) ? nodes.root.children : [];
    for (const sectionId of rootChildren) {
        const section = nodes[sectionId];
        const sectionName = section && section.name ? String(section.name).trim() : "";
        visitFolder(sectionId, sectionName);
    }

    return {
        series,
        skipped,
        shows,
        parsed: true
    };
}

module.exports = {
    RADIO_BASE,
    RADIO_LINK,
    sport5RadioSeriesId,
    radioImageUrl,
    sanitizeRadioUrl,
    parseRadioDate,
    catalogFromRadioFeed
};
