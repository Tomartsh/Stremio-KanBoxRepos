/**
 * Helpers for 13tv's /allshows/series/<id>/ layout.
 *
 * The old /all-shows/<slug>.json route is still the primary episode source.
 * When that route fails, the scraper walks this layout. `position` is the
 * season tab order, not the season number: המקור lists עונה 25 at position 1.
 */

const { episodeThumbFromImages, upgradeReshetEpisodeImageUrl } = require("./reshetArtwork.js");

const NUMBERED_SEASON = /^עונה\s+(\d+)$/;
const ENTRY_ID = /\/entryId\/([^/?#]+)/i;

/**
 * Season number from a label that is exactly "עונה N".
 * "VIP עונה 1" is not numbered: האח הגדול also has a plain "עונה 1".
 */
function numberedSeasonFromLabel(name) {
    const match = String(name == null ? "" : name).trim().match(NUMBERED_SEASON);
    return match ? match[1] : "";
}

/**
 * Season ids for one seasonsList.
 *
 * Numbered labels keep N from "עונה N". Other labels stay distinct from
 * those numbers:
 * - "כל העונות" is season 1 when it is the only season (יאיר לפיד).
 * - "עונות קודמות", "VIP עונה 1", "העונה החמה • קיץ 2021" and similar titles
 *   take the tab position when that number is not already a numbered season.
 *   האח הגדול lists "העונה החמה" at position 6 while "עונה 6" also exists, so
 *   that bucket takes the next unused number. Episodes already published keep
 *   the season stored for their Kaltura entryId.
 */
function assignCurrentSeasonIds(seasonsList) {
    const list = Array.isArray(seasonsList) ? seasonsList.filter((item) => item && typeof item === "object") : [];
    const numberedIds = new Set();
    for (const season of list) {
        const numbered = numberedSeasonFromLabel(season.name);
        if (numbered) numberedIds.add(numbered);
    }

    const used = new Set(numberedIds);
    const assigned = [];
    const pending = [];
    for (const season of list) {
        const numbered = numberedSeasonFromLabel(season.name);
        if (numbered) {
            assigned.push({
                season: season,
                seasonId: numbered,
                position: season.position,
                name: season.name || ""
            });
            continue;
        }
        pending.push(season);
    }

    const onlyAllSeasons = pending.length === 1
        && numberedIds.size === 0
        && String(pending[0].name || "").trim() === "כל העונות";
    if (onlyAllSeasons) {
        assigned.push({
            season: pending[0],
            seasonId: "1",
            position: pending[0].position,
            name: pending[0].name || ""
        });
        return assigned;
    }

    for (const season of pending) {
        const position = season.position == null || season.position === "" ? "" : String(season.position);
        let seasonId = position && !used.has(position) ? position : "";
        if (!seasonId) {
            let next = 1;
            while (used.has(String(next))) next += 1;
            seasonId = String(next);
        }
        used.add(seasonId);
        assigned.push({
            season: season,
            seasonId: seasonId,
            position: season.position,
            name: season.name || ""
        });
    }
    return assigned;
}

function kalturaIdFromStreamUrl(url) {
    const match = String(url || "").match(ENTRY_ID);
    if (!match) return "";
    try {
        return decodeURIComponent(match[1]);
    } catch (error) {
        return match[1];
    }
}

function streamList(video) {
    if (!video || typeof video !== "object") return [];
    const raw = video.streams;
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === "object") return [raw];
    return [];
}

function kalturaIdFromPublishedVideo(video) {
    for (const stream of streamList(video)) {
        const id = kalturaIdFromStreamUrl(stream && stream.url);
        if (id) return id;
    }
    return "";
}

function posterFromCurrentEpisode(raw) {
    if (!raw || typeof raw !== "object") return "";
    if (raw.video && raw.video.poster) return upgradeReshetEpisodeImageUrl(String(raw.video.poster));
    if (raw.poster) return upgradeReshetEpisodeImageUrl(String(raw.poster));
    if (Array.isArray(raw.images)) return episodeThumbFromImages(raw.images);
    return "";
}

function currentSeriesJsonPath(buildId, seriesId) {
    return "/_next/data/" + buildId + "/he/allshows/series/" + seriesId + ".json";
}

function currentSeasonJsonPath(buildId, seriesId, position) {
    return "/_next/data/" + buildId + "/he/allshows/series/" + seriesId + "/season/" + position + ".json";
}

module.exports = {
    numberedSeasonFromLabel,
    assignCurrentSeasonIds,
    kalturaIdFromStreamUrl,
    kalturaIdFromPublishedVideo,
    posterFromCurrentEpisode,
    currentSeriesJsonPath,
    currentSeasonJsonPath
};
