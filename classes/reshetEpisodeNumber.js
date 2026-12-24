/**
 * Episode numbers parsed from Reshet titles.
 *
 * Viewers see "פרק N" in the title. Sequential numbering from list order
 * drifts when a season skips a broadcast. Published episodes keep the
 * number already stored for their Kaltura entryId or Reshet episode id.
 */

const TITLE_EPISODE = /פרק\s*(?:מספר|מס['׳"]?)?\s*(\d+)/u;

function episodeNumberFromTitle(title) {
    const match = String(title == null ? "" : title).match(TITLE_EPISODE);
    if (!match) return null;
    const number = parseInt(match[1], 10);
    return Number.isFinite(number) && number > 0 ? number : null;
}

function publishedEpisodeNumber(video) {
    if (!video || video.episode == null || video.episode === "") return null;
    const number = Number(video.episode);
    return Number.isFinite(number) && number > 0 ? number : null;
}

/**
 * Number one season.
 *
 * 1. A published match keeps its stored episode number and id.
 * 2. Remaining episodes claim a free "פרק N" from the title.
 * 3. Anything left takes the next unused integer, in the given order.
 */
function assignReshetEpisodeNumbers(videos, options) {
    const opts = options || {};
    const seriesId = opts.seriesId == null ? "" : String(opts.seriesId);
    const seasonId = opts.seasonId == null ? "" : String(opts.seasonId);
    const lookup = typeof opts.publishedFor === "function" ? opts.publishedFor : () => null;
    const list = Array.isArray(videos) ? videos : [];
    const used = new Set();
    for (const number of opts.usedNumbers || []) {
        const value = Number(number);
        if (Number.isFinite(value) && value > 0) used.add(value);
    }
    const pending = [];

    for (const video of list) {
        if (!video || typeof video !== "object") continue;
        const published = lookup(video);
        const kept = publishedEpisodeNumber(published);
        if (kept != null) {
            video.episode = kept;
            if (published.id) video.id = published.id;
            else if (seriesId) video.id = seriesId + ":" + seasonId + ":" + kept;
            if (published.season != null && published.season !== "") video.season = published.season;
            used.add(kept);
            continue;
        }
        pending.push(video);
    }

    const leftovers = [];
    for (const video of pending) {
        const fromTitle = episodeNumberFromTitle(video.name || video.title);
        if (fromTitle != null && !used.has(fromTitle)) {
            video.episode = fromTitle;
            if (seriesId) video.id = seriesId + ":" + seasonId + ":" + fromTitle;
            used.add(fromTitle);
            continue;
        }
        leftovers.push(video);
    }

    let next = 1;
    for (const video of leftovers) {
        while (used.has(next)) next += 1;
        video.episode = next;
        if (seriesId) video.id = seriesId + ":" + seasonId + ":" + next;
        used.add(next);
        next += 1;
    }
    return list;
}

module.exports = {
    episodeNumberFromTitle,
    publishedEpisodeNumber,
    assignReshetEpisodeNumbers
};
