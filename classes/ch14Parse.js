/**
 * Pure helpers for Channel 14 (עכשיו 14) VOD on the Univtec Insight API.
 *
 * Tenant header x-tenant-id: channel14.
 * Show list: CMS series/findOnlyPublish filtered by the Channel 14 account,
 * merged with the "כל התכניות" page. Episodes come from pages/series/{id}.
 * When that page returns no seasons, CMS vods filtered by mainProgram are
 * the fallback. Playable streams are HLS master playlists, then MP4.
 * Shows and episodes with no http(s) HLS/MP4 URL are skipped.
 */

const { PREFIX } = require("./constants");

const CATALOG_SUBTYPE = "c";
const CATALOG_TYPE = "series";
const ACCOUNT_ID = "6397753fff871971ae6a3c03";
const SERIES_LINK_BASE = "https://vod.c14.co.il/serie/";
const EPISODE_LINK_BASE = "https://vod.c14.co.il/vod/";
const DEFAULT_GENRE = "עכשיו 14";

function asList(value) {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
}

function text(value) {
    return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
}

function stripHtml(value) {
    return text(String(value == null ? "" : value).replace(/<[^>]+>/g, " "));
}

function ch14SeriesId(sourceId) {
    return PREFIX + "ch14_" + String(sourceId);
}

function ch14EpisodeId(seriesId, episodeSourceId) {
    return seriesId + ":" + String(episodeSourceId);
}

function seriesLink(sourceId) {
    return SERIES_LINK_BASE + encodeURIComponent(String(sourceId));
}

function episodeLink(episodeSourceId) {
    return EPISODE_LINK_BASE + encodeURIComponent(String(episodeSourceId));
}

function isPlayableMediaUrl(url) {
    const value = text(url);
    if (!/^https?:\/\//i.test(value)) return false;
    return /\.m3u8(\?|$)/i.test(value) || /\.mp4(\?|$)/i.test(value);
}

function isHlsUrl(url) {
    return /\.m3u8(\?|$)/i.test(text(url));
}

/**
 * Univtec timestamps are milliseconds. Seconds are accepted too.
 * Returns an ISO string, or "" when the value is missing or invalid.
 */
function releasedFromTimestamp(value) {
    if (value == null || value === "") return "";
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return "";
    const ms = numeric < 1e12 ? numeric * 1000 : numeric;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function firstHttpUrl(values) {
    for (const value of values) {
        const url = text(value);
        if (/^https?:\/\//i.test(url)) return url;
    }
    return "";
}

function posterFromContent(content) {
    const assets = asList(content).filter((item) => item && typeof item === "object");
    const ranked = [];
    for (const asset of assets) {
        const url = text(asset.downloadUrl);
        if (!/^https?:\/\//i.test(url)) continue;
        const name = text(asset.typeName || asset.assetTypes || "");
        let rank = 3;
        if (/poster v/i.test(name)) rank = 0;
        else if (/poster h/i.test(name)) rank = 1;
        else if (asset.type === "image" || /\.(png|jpe?g|webp)(\?|$)/i.test(url)) rank = 2;
        else continue;
        ranked.push({ rank, url });
    }
    ranked.sort((a, b) => a.rank - b.rank);
    return ranked.length ? ranked[0].url : "";
}

function imageFromItem(item) {
    if (!item || typeof item !== "object") return "";
    return firstHttpUrl([
        item.poster,
        item.optimizedPoster,
        item.image,
        item.optimizedImage,
        posterFromContent(item.content)
    ]);
}

function backgroundFromItem(item) {
    if (!item || typeof item !== "object") return "";
    const assets = asList(item.content).filter((asset) => asset && typeof asset === "object");
    for (const asset of assets) {
        if (/background/i.test(text(asset.typeName)) && /^https?:\/\//i.test(text(asset.downloadUrl))) {
            return text(asset.downloadUrl);
        }
    }
    return firstHttpUrl([item.image, item.optimizedImage, item.poster, item.optimizedPoster]);
}

/**
 * Prefer an HLS playlist. Fall back to the highest listed MP4.
 * pages/series episodes usually already carry videoUrl.
 * CMS vods keep the same URLs on content[].downloadUrl.
 */
function streamFromEpisode(episode) {
    if (!episode || typeof episode !== "object") return "";
    const direct = [episode.videoUrl, episode.contentUrl, episode.hlsUrl, episode.url];
    for (const candidate of direct) {
        if (isHlsUrl(candidate) && isPlayableMediaUrl(candidate)) return text(candidate);
    }

    const assets = asList(episode.content).filter((item) => item && typeof item === "object");
    let hls = "";
    let mp4 = "";
    for (const asset of assets) {
        const url = text(asset.downloadUrl || asset.m3u8);
        if (!isPlayableMediaUrl(url)) continue;
        if (isHlsUrl(url) || /hls/i.test(text(asset.typeName || asset.type || asset.format))) {
            if (!hls) hls = url;
        } else if (!mp4) {
            mp4 = url;
        }
    }
    if (hls) return hls;
    for (const candidate of direct) {
        if (isPlayableMediaUrl(candidate)) return text(candidate);
    }
    return mp4;
}

function genresFromItem(item) {
    const genres = [];
    const seen = new Set();
    const raw = item && (item.genre || item.genres);
    for (const part of asList(raw)) {
        const name = text(part);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        genres.push(name);
    }
    if (genres.length === 0) genres.push(DEFAULT_GENRE);
    return genres;
}

function showFromListingItem(item) {
    if (!item || typeof item !== "object") return null;
    const id = text(item.id || item._id);
    const title = text(item.title || item.name);
    if (!id || !title) return null;
    return {
        id,
        title,
        description: stripHtml(item.description || item.longDescription),
        poster: imageFromItem(item),
        background: backgroundFromItem(item),
        genres: genresFromItem(item),
        guid: text(item.guid),
        accountId: text(item.accountId || item.customerCode)
    };
}

function showsFromProgramsPage(page) {
    const sections = asList(page && page.sections);
    const shows = [];
    const seen = new Set();
    for (const section of sections) {
        for (const item of asList(section && section.items)) {
            const show = showFromListingItem(item);
            if (!show || seen.has(show.id)) continue;
            seen.add(show.id);
            shows.push(show);
        }
    }
    return shows;
}

function showsFromCmsList(list) {
    const shows = [];
    const seen = new Set();
    for (const item of asList(list)) {
        if (!item || typeof item !== "object") continue;
        if (item.accountId && text(item.accountId) !== ACCOUNT_ID) continue;
        const show = showFromListingItem(item);
        if (!show || seen.has(show.id)) continue;
        seen.add(show.id);
        shows.push(show);
    }
    return shows;
}

function mergeShows(primary, secondary) {
    const merged = [];
    const index = new Map();
    for (const show of asList(primary).concat(asList(secondary))) {
        if (!show || !show.id) continue;
        const existing = index.get(show.id);
        if (!existing) {
            const copy = Object.assign({}, show);
            index.set(show.id, copy);
            merged.push(copy);
            continue;
        }
        if (!existing.description && show.description) existing.description = show.description;
        if (!existing.poster && show.poster) existing.poster = show.poster;
        if (!existing.background && show.background) existing.background = show.background;
        if ((!existing.genres || existing.genres.length === 0) && show.genres) existing.genres = show.genres;
    }
    return merged;
}

function episodeDateValue(episode) {
    const raw = episode && (episode.date || episode.publishDate || episode.airDate || episode.paginationDate);
    const numeric = Number(raw);
    return Number.isFinite(numeric) ? numeric : 0;
}

function videoFromEpisode(episode, seriesId, seasonNumber, episodeNumber) {
    const sourceId = text(episode && (episode.id || episode._id || episode.guid));
    const streamUrl = streamFromEpisode(episode);
    if (!sourceId || !streamUrl) return null;
    const title = text(episode.title || episode.name) || sourceId;
    const video = {
        id: ch14EpisodeId(seriesId, sourceId),
        name: title,
        season: seasonNumber,
        episode: episodeNumber,
        description: stripHtml(episode.description || episode.keywords),
        thumbnail: imageFromItem(episode),
        episodeLink: episodeLink(sourceId),
        streams: [{ url: streamUrl, name: title }]
    };
    const released = releasedFromTimestamp(episodeDateValue(episode));
    if (released) video.released = released;
    return video;
}

function seasonsFromSeriesPage(page) {
    return asList(page && page.seasons).filter((season) => season && typeof season === "object");
}

function episodesFromVods(vods) {
    return asList(vods).filter((vod) => vod && typeof vod === "object");
}

/**
 * Build one Stremio series from a show stub plus a pages/series payload
 * and/or CMS vods. Duplicate episode ids are kept once. Episodes with no
 * playable stream are counted in skipped.
 */
function seriesFromShow(show, seriesPage, vods) {
    if (!show || !show.id) {
        return { series: null, skipped: 0 };
    }
    const seriesId = ch14SeriesId(show.id);
    const page = seriesPage && typeof seriesPage === "object" && !Array.isArray(seriesPage) ? seriesPage : null;
    const seasons = seasonsFromSeriesPage(page);
    const videos = [];
    const seen = new Set();
    let skipped = 0;

    const addEpisode = (episode, seasonNumber) => {
        const sourceId = text(episode && (episode.id || episode._id || episode.guid));
        if (sourceId && seen.has(sourceId)) return;
        const video = videoFromEpisode(episode, seriesId, seasonNumber, videos.length + 1);
        if (!video) {
            skipped += 1;
            return;
        }
        if (sourceId) seen.add(sourceId);
        videos.push(video);
    };

    if (seasons.length > 0) {
        const ordered = seasons.slice().sort((a, b) => {
            const aKey = Number(a.pageKey) || 0;
            const bKey = Number(b.pageKey) || 0;
            if (aKey && bKey && aKey !== bKey) return aKey - bKey;
            const aDate = Math.min(...asList(a.episodes).map(episodeDateValue).filter(Boolean), Number.POSITIVE_INFINITY);
            const bDate = Math.min(...asList(b.episodes).map(episodeDateValue).filter(Boolean), Number.POSITIVE_INFINITY);
            return aDate - bDate;
        });
        ordered.forEach((season, index) => {
            const episodes = asList(season.episodes).slice().sort((a, b) => episodeDateValue(a) - episodeDateValue(b));
            for (const episode of episodes) addEpisode(episode, index + 1);
        });
    } else {
        const episodes = episodesFromVods(vods).slice().sort((a, b) => episodeDateValue(a) - episodeDateValue(b));
        for (const episode of episodes) addEpisode(episode, 1);
    }

    if (videos.length === 0) {
        return { series: null, skipped };
    }

    const numbered = [];
    const counters = new Map();
    for (const video of videos) {
        const next = (counters.get(video.season) || 0) + 1;
        counters.set(video.season, next);
        numbered.push(Object.assign({}, video, { episode: next }));
    }

    const poster = (page && imageFromItem(page)) || show.poster || numbered[0].thumbnail || "";
    const description = (page && stripHtml(page.description || page.longDescription)) || show.description || "";
    return {
        series: {
            id: seriesId,
            name: text((page && page.title) || show.title),
            link: seriesLink(show.id),
            poster,
            background: (page && backgroundFromItem(page)) || show.background || poster,
            description,
            genres: (page && genresFromItem(page)) || show.genres || [DEFAULT_GENRE],
            videos: numbered
        },
        skipped
    };
}

function catalogFromShows(shows, pagesById, vodsById) {
    const series = [];
    let skipped = 0;
    let empty = 0;
    const pages = pagesById && typeof pagesById === "object" ? pagesById : {};
    const vods = vodsById && typeof vodsById === "object" ? vodsById : {};
    for (const show of asList(shows)) {
        const built = seriesFromShow(show, pages[show.id], vods[show.id]);
        skipped += built.skipped;
        if (!built.series) {
            empty += 1;
            continue;
        }
        series.push(built.series);
    }
    return { series, skipped, empty, shows: asList(shows).length };
}

module.exports = {
    CATALOG_SUBTYPE,
    CATALOG_TYPE,
    ACCOUNT_ID,
    SERIES_LINK_BASE,
    EPISODE_LINK_BASE,
    asList,
    text,
    stripHtml,
    ch14SeriesId,
    ch14EpisodeId,
    seriesLink,
    episodeLink,
    isPlayableMediaUrl,
    releasedFromTimestamp,
    imageFromItem,
    streamFromEpisode,
    showsFromProgramsPage,
    showsFromCmsList,
    mergeShows,
    videoFromEpisode,
    seasonsFromSeriesPage,
    seriesFromShow,
    catalogFromShows
};
