/**
 * Pure helpers for Channel 9 (9 канал) VOD on the Univtec Insight API.
 *
 * Tenant header x-tenant-id: channel9. The public site is stream.9tv.co.il.
 * Show list: CMS series/findOnlyPublish filtered by the Channel 9 account,
 * merged with the home page and the "Все программы" section. Home-page
 * clips that carry mainProgramId also recover their parent series.
 * Clip rails with no parent series (Интервью, Коротко о главном) become
 * one series per section.
 *
 * Episodes come from pages/series/{id}. News programs keep extra VODs on
 * CMS fields.mainProgram. Drama series keep them on CMS fields.serie, and
 * some series pages list only a subset of those VODs, so CMS rows are
 * merged in. Playable streams are HLS master playlists, then MP4.
 */

const { PREFIX } = require("./constants");

const CATALOG_SUBTYPE = "9";
const CATALOG_TYPE = "series";
const ACCOUNT_ID = "686d1a07d9a706e5318b5d6b";
const SERIES_LINK_BASE = "https://stream.9tv.co.il/serie/";
const EPISODE_LINK_BASE = "https://stream.9tv.co.il/vod/";
const DEFAULT_GENRE = "9 канал";
const SKIP_SECTION_TITLES = Object.freeze([
    "продолжить просмотр",
    "рекомендовано для вас",
    "мой список",
    "прямой эфир"
]);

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

function cleanTitle(value) {
    return text(String(value == null ? "" : value).replace(/\.mp4$/i, "").replace(/_/g, " "));
}

function usefulDescription(value) {
    const cleaned = stripHtml(value);
    if (!cleaned || cleaned === ".") return "";
    return cleaned;
}

function ch9SeriesId(sourceId) {
    return PREFIX + "ch9_" + String(sourceId);
}

function ch9EpisodeId(seriesId, episodeSourceId) {
    return seriesId + ":" + String(episodeSourceId);
}

function seriesLink(sourceId) {
    return SERIES_LINK_BASE + encodeURIComponent(String(sourceId));
}

function episodeLink(episodeSourceId) {
    return EPISODE_LINK_BASE + encodeURIComponent(String(episodeSourceId));
}

function isHttpUrl(url) {
    return /^https?:\/\//i.test(text(url));
}

function isNullWrappedImage(url) {
    return /[?&]url=null(?:&|$)/i.test(text(url)) || /\/null(?:\?|$)/i.test(text(url));
}

function isPlayableMediaUrl(url) {
    const value = text(url);
    if (!isHttpUrl(value)) return false;
    return /\.m3u8(\?|$)/i.test(value) || /\.mp4(\?|$)/i.test(value);
}

function isHlsUrl(url) {
    return /\.m3u8(\?|$)/i.test(text(url));
}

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
        if (isHttpUrl(url) && !isNullWrappedImage(url)) return url;
    }
    return "";
}

function posterFromContent(content) {
    const assets = asList(content).filter((item) => item && typeof item === "object");
    const ranked = [];
    for (const asset of assets) {
        const url = text(asset.downloadUrl);
        if (!isHttpUrl(url) || isNullWrappedImage(url)) continue;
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
        if (/background/i.test(text(asset.typeName)) && isHttpUrl(asset.downloadUrl) && !isNullWrappedImage(asset.downloadUrl)) {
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
    const genres = [DEFAULT_GENRE];
    const seen = new Set(genres);
    const raw = item && (item.genre || item.genres);
    for (const part of asList(raw)) {
        const name = text(part);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        genres.push(name);
    }
    return genres;
}

function isSeriesItem(item) {
    if (!item || typeof item !== "object") return false;
    if (item.entity === "channels" || item.type === "channel") return false;
    return item.entity === "series" || item.type === "shows" || item.type === "show" || item.seriesType === "program" || item.seriesType === "series";
}

function isClipItem(item) {
    if (!item || typeof item !== "object") return false;
    if (item.entity === "channels" || item.type === "channel") return false;
    return item.entity === "vods" || item.type === "clips" || item.type === "episode" || item.type === "vod";
}

function skipSectionTitle(title) {
    const value = text(title).toLowerCase();
    return !value || SKIP_SECTION_TITLES.includes(value);
}

function showFromListingItem(item) {
    if (!item || typeof item !== "object") return null;
    const id = text(item.id || item._id);
    const title = cleanTitle(item.title || item.name);
    if (!id || !title) return null;
    return {
        id,
        title,
        description: usefulDescription(item.description || item.longDescription),
        poster: imageFromItem(item),
        background: backgroundFromItem(item),
        genres: genresFromItem(item),
        guid: text(item.guid),
        accountId: text(item.accountId || item.customerCode),
        amountOfEpisodes: Number(item.amountOfEpisodes) || 0,
        kind: "series"
    };
}

function showFromClipProgram(item) {
    if (!isClipItem(item)) return null;
    const id = text(item.mainProgramId);
    const title = cleanTitle(item.mainProgram) || cleanTitle(item.title);
    if (!id || !title) return null;
    return {
        id,
        title,
        description: usefulDescription(item.description),
        poster: imageFromItem(item),
        background: backgroundFromItem(item),
        genres: genresFromItem(item),
        guid: "",
        accountId: text(item.accountId || item.customerCode),
        amountOfEpisodes: 0,
        kind: "series"
    };
}

function showsFromItems(items) {
    const shows = [];
    const seen = new Set();
    for (const item of asList(items)) {
        const show = isSeriesItem(item)
            ? showFromListingItem(item)
            : showFromClipProgram(item);
        if (!show || seen.has(show.id)) continue;
        seen.add(show.id);
        shows.push(show);
    }
    return shows;
}

function showsFromHomePage(page) {
    const shows = [];
    const seen = new Set();
    for (const section of asList(page && page.sections)) {
        if (skipSectionTitle(section && section.title) && text(section && section.title)) continue;
        for (const show of showsFromItems(section && section.items)) {
            if (seen.has(show.id)) continue;
            seen.add(show.id);
            shows.push(show);
        }
    }
    return shows;
}

function showsFromSection(section) {
    return showsFromItems(section && section.items);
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
        if (!existing.title && show.title) existing.title = show.title;
        if (!existing.amountOfEpisodes && show.amountOfEpisodes) existing.amountOfEpisodes = show.amountOfEpisodes;
        if (existing.kind !== "clips" && show.kind) existing.kind = existing.kind || show.kind;
    }
    return merged;
}

function clipSectionsFromHomePage(page) {
    const sections = [];
    for (const section of asList(page && page.sections)) {
        const title = text(section && section.title);
        if (skipSectionTitle(title)) continue;
        const items = asList(section && section.items);
        if (items.length === 0) continue;
        if (items.some((item) => isSeriesItem(item))) continue;
        const orphanClips = items.filter((item) => isClipItem(item) && !text(item.mainProgramId) && streamFromEpisode(item));
        if (orphanClips.length === 0) continue;
        const sectionId = text(section.sectionId || section._id || section.id);
        if (!sectionId) continue;
        sections.push({
            id: sectionId,
            title,
            count: Number(section.count) || items.length,
            listed: items.length,
            poster: imageFromItem(orphanClips[0]),
            kind: "clips"
        });
    }
    return sections;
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
    const title = cleanTitle(episode.title || episode.name) || sourceId;
    const video = {
        id: ch9EpisodeId(seriesId, sourceId),
        name: title,
        season: seasonNumber,
        episode: episodeNumber,
        description: usefulDescription(episode.description || episode.keywords),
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

function listedEpisodeCount(page) {
    return seasonsFromSeriesPage(page).reduce((sum, season) => sum + asList(season.episodes).length, 0);
}

function seriesPageLooksIncomplete(page, show) {
    if (!pageHasEpisodes(page)) return true;
    const listed = listedEpisodeCount(page);
    const amount = Number((page && page.amountOfEpisodes) || (show && show.amountOfEpisodes) || 0);
    if (amount > listed) return true;
    for (const season of seasonsFromSeriesPage(page)) {
        const total = Number(season.totalEpisodes) || 0;
        if (total > asList(season.episodes).length) return true;
    }
    return false;
}

function pageHasEpisodes(page) {
    return seasonsFromSeriesPage(page).some((season) => Array.isArray(season.episodes) && season.episodes.length > 0);
}

/**
 * Build one Stremio series from a show stub plus a pages/series payload
 * and/or CMS vods. Duplicate episode ids are kept once. CMS vods fill
 * gaps when a series page lists only part of the catalog. Episodes with
 * no playable stream are counted in skipped.
 */
function seriesFromShow(show, seriesPage, vods) {
    if (!show || !show.id) {
        return { series: null, skipped: 0 };
    }
    const seriesId = ch9SeriesId(show.id);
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
            const aKey = Number(a.pageKey) || Number(a.season) || 0;
            const bKey = Number(b.pageKey) || Number(b.season) || 0;
            if (aKey && bKey && aKey !== bKey) return aKey - bKey;
            const aDate = Math.min(...asList(a.episodes).map(episodeDateValue).filter(Boolean), Number.POSITIVE_INFINITY);
            const bDate = Math.min(...asList(b.episodes).map(episodeDateValue).filter(Boolean), Number.POSITIVE_INFINITY);
            return aDate - bDate;
        });
        ordered.forEach((season, index) => {
            const episodes = asList(season.episodes).slice().sort((a, b) => episodeDateValue(a) - episodeDateValue(b));
            for (const episode of episodes) addEpisode(episode, index + 1);
        });
    }

    const extra = asList(vods).filter((vod) => vod && typeof vod === "object")
        .slice()
        .sort((a, b) => episodeDateValue(a) - episodeDateValue(b));
    for (const episode of extra) addEpisode(episode, seasons.length > 0 ? 1 : 1);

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
    const description = (page && usefulDescription(page.description || page.longDescription)) || show.description || "";
    return {
        series: {
            id: seriesId,
            name: cleanTitle((page && page.title) || show.title),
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

function seriesFromClipSection(section, items) {
    if (!section || !section.id) return { series: null, skipped: 0 };
    const show = {
        id: section.id,
        title: section.title,
        description: "",
        poster: section.poster || "",
        background: section.poster || "",
        genres: [DEFAULT_GENRE, section.title].filter(Boolean),
        kind: "clips"
    };
    return seriesFromShow(show, { id: section.id, title: section.title, seasons: [] }, items);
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
    SKIP_SECTION_TITLES,
    asList,
    text,
    stripHtml,
    cleanTitle,
    usefulDescription,
    ch9SeriesId,
    ch9EpisodeId,
    seriesLink,
    episodeLink,
    isPlayableMediaUrl,
    releasedFromTimestamp,
    imageFromItem,
    streamFromEpisode,
    showsFromHomePage,
    showsFromSection,
    showsFromCmsList,
    mergeShows,
    clipSectionsFromHomePage,
    videoFromEpisode,
    seasonsFromSeriesPage,
    listedEpisodeCount,
    seriesPageLooksIncomplete,
    pageHasEpisodes,
    seriesFromShow,
    seriesFromClipSection,
    catalogFromShows
};
