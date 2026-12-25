/**
 * Pure helpers for i24NEWS VOD.
 *
 * Live catalogs currently come from the Univtec Insight API used by
 * video.i24news.tv (tenant i24israel). Hebrew, English, French, and Arabic
 * each have a home page. Hebrew, English, and French list series on that
 * page. Arabic lists clips; those clips carry mainProgramId, which is the
 * series id. Episodes come from pages/series/{id}. CMS vods filtered by
 * mainProgram are the fallback when a series page has no seasons.
 *
 * Wiztivi (api.i24news.wiztivi.io) is the older English/French/Arabic
 * catalog used by plugin.video.idanplus. It is kept as a fallback when a
 * Univtec language catalog is empty and the Wiztivi host answers.
 *
 * Playable streams are HLS master playlists, then MP4. Image URLs that
 * wrap a null asset (resize?url=null) are ignored.
 */

const { PREFIX } = require("./constants");

const CATALOG_SUBTYPE = "i";
const CATALOG_TYPE = "series";
const SERIES_LINK_BASE = "https://video.i24news.tv/serie/";
const DEFAULT_GENRE = "i24NEWS";

const LANGUAGES = Object.freeze({
    he: Object.freeze({
        code: "he",
        region: "hebrew",
        pageId: "6875657dd9a706e53126829d",
        label: "Hebrew",
        nativeLabel: "עברית",
        wiztiviCatalogId: "0e8ab8d2-dd73-44ce-a563-bcf82757ad45",
        wiztiviSearchKey: "search_he"
    }),
    en: Object.freeze({
        code: "en",
        region: "all",
        pageId: "69f250bfaa852e43acd716b9",
        label: "English",
        nativeLabel: "English",
        wiztiviCatalogId: "9e44d596-82e6-4c4c-8a1c-96f84ae49bd5",
        wiztiviSearchKey: "search_en"
    }),
    fr: Object.freeze({
        code: "fr",
        region: "french",
        pageId: "69f250caaa852e43acd716bc",
        label: "French",
        nativeLabel: "Français",
        wiztiviCatalogId: "",
        wiztiviSearchKey: "search_fr"
    }),
    ar: Object.freeze({
        code: "ar",
        region: "arabic",
        pageId: "69f250d1aa852e43acd716bf",
        label: "Arabic",
        nativeLabel: "العربية",
        wiztiviCatalogId: "",
        wiztiviSearchKey: "search_ar"
    })
});

const LANGUAGE_ORDER = Object.freeze(["he", "en", "fr", "ar"]);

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

function languageConfig(code) {
    return LANGUAGES[code] || null;
}

function i24SeriesId(language, sourceId) {
    return PREFIX + "i24news_" + String(language) + "_" + String(sourceId);
}

function i24EpisodeId(seriesId, episodeSourceId) {
    return seriesId + ":" + String(episodeSourceId);
}

function seriesLink(sourceId) {
    return SERIES_LINK_BASE + encodeURIComponent(String(sourceId));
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
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
        const parsed = Date.parse(value);
        return Number.isNaN(parsed) ? "" : new Date(parsed).toISOString();
    }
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

function genresForLanguage(language, item) {
    const lang = languageConfig(language);
    const genres = [DEFAULT_GENRE];
    if (lang) {
        genres.push(lang.label);
        if (lang.nativeLabel && lang.nativeLabel !== lang.label) genres.push(lang.nativeLabel);
    }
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
    return item.entity === "series" || item.type === "shows" || item.seriesType === "program";
}

function isClipItem(item) {
    if (!item || typeof item !== "object") return false;
    if (item.entity === "channels" || item.type === "channel") return false;
    return item.entity === "vods" || item.type === "clips" || item.type === "episode";
}

function showFromListingItem(item, language) {
    if (!item || typeof item !== "object") return null;
    const id = text(item.id || item._id);
    const title = text(item.title || item.name);
    if (!id || !title) return null;
    return {
        id,
        language,
        title,
        description: stripHtml(item.description || item.longDescription),
        poster: imageFromItem(item),
        genres: genresForLanguage(language, item),
        guid: text(item.guid),
        source: "univtec"
    };
}

function showFromClipProgram(item, language) {
    if (!isClipItem(item)) return null;
    const id = text(item.mainProgramId);
    const title = text(item.mainProgram) || text(item.title);
    if (!id || !title) return null;
    return {
        id,
        language,
        title,
        description: stripHtml(item.description),
        poster: imageFromItem(item),
        genres: genresForLanguage(language, item),
        guid: "",
        source: "univtec"
    };
}

function showsFromItems(items, language) {
    const shows = [];
    const seen = new Set();
    for (const item of asList(items)) {
        const show = isSeriesItem(item)
            ? showFromListingItem(item, language)
            : showFromClipProgram(item, language);
        if (!show || seen.has(show.id)) continue;
        seen.add(show.id);
        shows.push(show);
    }
    return shows;
}

function showsFromHomePage(page, language) {
    const shows = [];
    const seen = new Set();
    for (const section of asList(page && page.sections)) {
        for (const show of showsFromItems(section && section.items, language)) {
            if (seen.has(show.id)) continue;
            seen.add(show.id);
            shows.push(show);
        }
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
        if ((!existing.genres || existing.genres.length === 0) && show.genres) existing.genres = show.genres;
        if (!existing.title && show.title) existing.title = show.title;
    }
    return merged;
}

function episodeDateValue(episode) {
    const raw = episode && (episode.date || episode.publishDate || episode.airDate || episode.published_at);
    if (typeof raw === "string" && raw && Number.isNaN(Number(raw))) {
        const parsed = Date.parse(raw);
        return Number.isNaN(parsed) ? 0 : parsed;
    }
    const numeric = Number(raw);
    return Number.isFinite(numeric) ? numeric : 0;
}

function videoFromEpisode(episode, seriesId, seriesSourceId, seasonNumber, episodeNumber) {
    const sourceId = text(episode && (episode.id || episode._id || episode.guid));
    const streamUrl = streamFromEpisode(episode);
    if (!sourceId || !streamUrl) return null;
    const title = text(episode.title || episode.name) || sourceId;
    const video = {
        id: i24EpisodeId(seriesId, sourceId),
        name: title,
        season: seasonNumber,
        episode: episodeNumber,
        description: stripHtml(episode.description || episode.keywords),
        thumbnail: imageFromItem(episode),
        episodeLink: seriesLink(seriesSourceId),
        streams: [{ url: streamUrl, name: title }]
    };
    const released = releasedFromTimestamp(episodeDateValue(episode));
    if (released) video.released = released;
    return video;
}

function seasonsFromSeriesPage(page) {
    return asList(page && page.seasons).filter((season) => season && typeof season === "object");
}

function seriesFromShow(show, seriesPage, vods) {
    if (!show || !show.id || !show.language) {
        return { series: null, skipped: 0 };
    }
    const seriesId = i24SeriesId(show.language, show.id);
    const page = seriesPage && typeof seriesPage === "object" && !Array.isArray(seriesPage) ? seriesPage : null;
    const seasons = seasonsFromSeriesPage(page);
    const videos = [];
    const seen = new Set();
    let skipped = 0;

    const addEpisode = (episode, seasonNumber) => {
        const sourceId = text(episode && (episode.id || episode._id || episode.guid));
        if (sourceId && seen.has(sourceId)) return;
        const video = videoFromEpisode(episode, seriesId, show.id, seasonNumber, videos.length + 1);
        if (!video) {
            skipped += 1;
            return;
        }
        if (sourceId) seen.add(sourceId);
        videos.push(video);
    };

    if (seasons.length > 0) {
        seasons.forEach((season, index) => {
            const episodes = asList(season.episodes).slice().sort((a, b) => episodeDateValue(a) - episodeDateValue(b));
            for (const episode of episodes) addEpisode(episode, index + 1);
        });
    } else {
        const episodes = asList(vods).filter((vod) => vod && typeof vod === "object")
            .slice()
            .sort((a, b) => episodeDateValue(a) - episodeDateValue(b));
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
            description,
            genres: genresForLanguage(show.language, page || show),
            language: show.language,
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

function wiztiviImage(item) {
    const images = asList(item && item.images);
    for (const image of images) {
        const url = text(image && (image.url || image.src));
        if (isHttpUrl(url)) return url;
    }
    return imageFromItem(item);
}

function showsFromWiztiviCatalog(payload, language) {
    const shows = [];
    const seen = new Set();
    for (const item of asList(payload && payload.categories)) {
        const name = text(item && (item.name || item.title));
        const contentsUrl = text(item && item.contentsLocation);
        if (!name || !contentsUrl) continue;
        const id = text(item.id) || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        shows.push({
            id,
            language,
            title: name,
            description: stripHtml(item.description),
            poster: wiztiviImage(item),
            genres: genresForLanguage(language, item),
            contentsUrl,
            source: "wiztivi"
        });
    }
    return shows;
}

function parseWiztiviContentsUrl(contentsUrl, language) {
    const lang = languageConfig(language) || {};
    const fallback = {
        type: "DYNAMIC",
        value: "",
        provider: "brightcove",
        key: lang.wiztiviSearchKey || "search_en",
        value2: "-published_at"
    };
    try {
        const parsed = new URL(contentsUrl);
        return {
            type: parsed.searchParams.get("type") || fallback.type,
            value: parsed.searchParams.get("value") || fallback.value,
            provider: parsed.searchParams.get("provider") || fallback.provider,
            key: parsed.searchParams.get("key") || fallback.key,
            value2: parsed.searchParams.get("value2") || fallback.value2
        };
    } catch (error) {
        return fallback;
    }
}

function wiztiviStreamUrl(payload) {
    if (!payload) return "";
    if (typeof payload === "string") return isPlayableMediaUrl(payload) ? text(payload) : "";
    const url = text(payload.url || payload.streamUrl || payload.src);
    return isPlayableMediaUrl(url) ? url : "";
}

function seriesFromWiztiviShow(show, contents, streamsById) {
    if (!show || !show.id || !show.language) {
        return { series: null, skipped: 0 };
    }
    const seriesId = i24SeriesId(show.language, "wiztivi_" + show.id);
    const videos = [];
    const seen = new Set();
    let skipped = 0;
    const streams = streamsById && typeof streamsById === "object" ? streamsById : {};
    const episodes = asList(contents).filter((item) => item && typeof item === "object")
        .slice()
        .sort((a, b) => episodeDateValue(a) - episodeDateValue(b));

    for (const episode of episodes) {
        const sourceId = text(episode.id);
        if (!sourceId || seen.has(sourceId)) {
            skipped += 1;
            continue;
        }
        const streamUrl = wiztiviStreamUrl(streams[sourceId]);
        if (!streamUrl) {
            skipped += 1;
            continue;
        }
        seen.add(sourceId);
        const title = text(episode.name || episode.title) || sourceId;
        const video = {
            id: i24EpisodeId(seriesId, sourceId),
            name: title,
            season: 1,
            episode: videos.length + 1,
            description: stripHtml(episode.description),
            thumbnail: wiztiviImage(episode),
            episodeLink: seriesLink(show.id),
            streams: [{ url: streamUrl, name: title }]
        };
        const released = releasedFromTimestamp(episode.published_at || episode.date);
        if (released) video.released = released;
        videos.push(video);
    }

    if (videos.length === 0) return { series: null, skipped };
    return {
        series: {
            id: seriesId,
            name: show.title,
            link: seriesLink(show.id),
            poster: show.poster || videos[0].thumbnail || "",
            description: show.description || "",
            genres: show.genres || genresForLanguage(show.language, show),
            language: show.language,
            videos
        },
        skipped
    };
}

module.exports = {
    CATALOG_SUBTYPE,
    CATALOG_TYPE,
    SERIES_LINK_BASE,
    LANGUAGES,
    LANGUAGE_ORDER,
    asList,
    text,
    stripHtml,
    languageConfig,
    i24SeriesId,
    i24EpisodeId,
    seriesLink,
    isPlayableMediaUrl,
    isNullWrappedImage,
    releasedFromTimestamp,
    imageFromItem,
    streamFromEpisode,
    genresForLanguage,
    showsFromHomePage,
    showsFromItems,
    mergeShows,
    seasonsFromSeriesPage,
    seriesFromShow,
    catalogFromShows,
    showsFromWiztiviCatalog,
    parseWiztiviContentsUrl,
    wiztiviStreamUrl,
    seriesFromWiztiviShow
};
