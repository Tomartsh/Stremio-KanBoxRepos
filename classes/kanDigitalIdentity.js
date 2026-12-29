"use strict";

// Kan Digital may list the same program through both mobile and HTML aliases.
// Do not treat a numeric series ID alone as proof that two rows are the same show.
const { normalizeSeriesLink, normalizeSeriesName, seriesLinkOf, seriesNameOf } = require("./seriesIdentity");
const { isValidSeriesTitle, stripSiteSuffix } = require("./kanDigitalParse");

function kanPath(link) {
    try {
        const u = new URL(String(link || ""));
        if (!["https:", "http:"].includes(u.protocol) || !["kan.org.il", "www.kan.org.il"].includes(u.hostname.toLowerCase())) return "";
        return u.pathname.replace(/\/+$/, "");
    } catch (_) {
        return "";
    }
}

// A real program root is p-N, not merely a slug that happens to contain digits.
function programRoot(link) {
    const match = kanPath(link).match(/\/p-(\d+)$/i);
    return match ? match[1] : "";
}

function validTitle(value) {
    const title = stripSiteSuffix(value);
    return isValidSeriesTitle(value) && isValidSeriesTitle(title) ? title : "";
}

function mobileTitle(program, item) {
    // The program title is stronger evidence than an HTML poster caption.
    for (const value of [program && program.title, item && item.TitleHint, item && item.ImageAlt]) {
        const valid = validTitle(value);
        if (valid) return valid;
    }
    return "";
}

function episodeKey(video) {
    const link = video && (video.episodeLink || video.url);
    const path = kanPath(link);
    // Fold URL aliases only when both the program AND episode content IDs agree.
    // Do not match arbitrary episode ids across different series.
    const numeric = path.match(/\/p-(\d+)\/(?:[^/]+\/)*(\d+)$/i);
    if (numeric) return "program:" + numeric[1] + ":episode:" + numeric[2];
    const key = normalizeSeriesLink(link);
    return key ? "link:" + key : "";
}

function matchesDigitalIdentity(row, candidate) {
    if (!row || String(row.id || row.meta?.id || "") !== String(candidate.id)) return false;
    const oldLink = seriesLinkOf(row);
    const newLink = candidate.pageUrl;
    const oldProgram = programRoot(oldLink);
    const newProgram = programRoot(newLink);
    // Two explicitly different program roots are not aliases.
    if (oldProgram && newProgram && oldProgram !== newProgram) return false;
    if (oldLink && newLink && normalizeSeriesLink(oldLink) === normalizeSeriesLink(newLink)) return true;
    if (oldProgram && oldProgram === newProgram) return true;
    const oldName = validTitle(seriesNameOf(row));
    const newName = validTitle(candidate.titleEvidence);
    if (oldName && newName && normalizeSeriesName(oldName) === normalizeSeriesName(newName)) return true;
    const oldEpisodes = new Set((row.meta?.videos || []).map(episodeKey).filter(Boolean));
    // evidenceVideos are raw observed episodes, not a list already merged with the seed.
    return (candidate.evidenceVideos || []).some(video => {
        const key = episodeKey(video);
        return key && oldEpisodes.has(key);
    });
}

function fillMissing(earlier, later) {
    const result = { ...earlier };
    for (const [key, value] of Object.entries(later)) {
        if (["id", "season", "episode", "episodeLink", "url"].includes(key)) continue;
        const old = result[key];
        if (old == null || old === "" || (Array.isArray(old) && old.length === 0)) {
            if (value != null && value !== "" && (!Array.isArray(value) || value.length > 0)) result[key] = value;
        }
    }
    return result;
}

/**
 * A first accepted observation has the existing parser's coverage semantics:
 * it does not unconditionally restore missing episodes, keeping loss detection
 * meaningful. Further observations of that SAME show are merged, not replaced.
 * Reserve all old IDs even when a first observation legitimately omits a row.
 */
function mergeDigitalVideos(seriesId, incoming, earlier = [], keepEarlier = false, published = []) {
    const priorByKey = new Map();
    const usedIds = new Set();
    for (const video of [...earlier, ...published]) {
        if (!video) continue;
        const key = episodeKey(video);
        if (key && !priorByKey.has(key)) priorByKey.set(key, video);
        if (video.id) usedIds.add(video.id);
    }
    const output = [];
    const outputByKey = new Map();
    function put(video, key) {
        if (!key) return;
        if (outputByKey.has(key)) {
            const i = outputByKey.get(key);
            output[i] = fillMissing(output[i], video);
        } else {
            outputByKey.set(key, output.length);
            output.push({ ...video });
        }
    }
    if (keepEarlier) {
        for (const video of earlier) if (video) put(video, episodeKey(video) || (video.id && "id:" + video.id));
    }
    // Assign known published/current IDs before allocating IDs for fresh episodes.
    for (const video of incoming || []) {
        if (!video) continue;
        const key = episodeKey(video);
        if (!key) continue;
        const prior = priorByKey.get(key);
        if (prior && prior.id) {
            const preferred = keepEarlier ? fillMissing(prior, video) : {
                ...fillMissing(video, prior), id: prior.id,
                season: prior.season ?? video.season, episode: prior.episode ?? video.episode
            };
            put(preferred, key);
            continue;
        }
        if (outputByKey.has(key)) {
            put(video, key);
            continue;
        }
        const season = Number.isInteger(Number(video.season)) && Number(video.season) > 0 ? Number(video.season) : 1;
        let episode = Number.isInteger(Number(video.episode)) && Number(video.episode) >= 0 ? Number(video.episode) : 1;
        let id = seriesId + ":" + season + ":" + episode;
        if (usedIds.has(id)) {
            episode = Math.max(1, episode);
            do { id = seriesId + ":" + season + ":" + episode++; } while (usedIds.has(id));
            episode--;
        }
        usedIds.add(id);
        put({ ...video, id, season, episode }, key);
    }
    return output;
}

function reconcileDigitalObservation(anchor, candidate, duplicate, published) {
    if (anchor && !matchesDigitalIdentity(anchor, candidate)) return null;
    const title = validTitle(seriesNameOf(anchor)) || validTitle(candidate.title);
    if (!title) return null;
    const fallback = anchor?.meta || {};
    const videos = mergeDigitalVideos(candidate.id, candidate.videos, fallback.videos || [], duplicate, published?.meta?.videos || []);
    if (!videos.length) return null;
    // Seeded identity is canonical. For later observations, richer first
    // metadata wins; an alias only fills fields that were absent.
    const keepMetadata = duplicate || !!(anchor && normalizeSeriesLink(seriesLinkOf(anchor)) !== normalizeSeriesLink(candidate.pageUrl));
    return {
        title,
        pageUrl: seriesLinkOf(anchor) || candidate.pageUrl,
        poster: keepMetadata ? (fallback.poster || candidate.poster) : (candidate.poster || fallback.poster || ""),
        description: keepMetadata ? (fallback.description || candidate.description) : (candidate.description || fallback.description || ""),
        genres: keepMetadata && fallback.genres?.length ? fallback.genres : (candidate.genres?.length ? candidate.genres : fallback.genres || []),
        videos
    };
}

module.exports = { programRoot, validTitle, mobileTitle, episodeKey, matchesDigitalIdentity, mergeDigitalVideos, reconcileDigitalObservation };
