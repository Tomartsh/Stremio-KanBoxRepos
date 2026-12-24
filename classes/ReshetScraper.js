const crypto = require("crypto");
const axios = require("axios");
const utils = require("./utilities.js");
const {
    LOG4JS,
    RESHET,
    PREFIX,
    SCRAPER_CONFIG
} = require ("./constants");
const {writeLog, extractReleaseDate, DeltaTracker, updateDatabaseFromJSON} = require("./utilities.js");
const { parseIsraeliDate } = require("./ScraperHelpers.js");
const { normalizeSeriesLink, stableSlugToken } = require("./seriesIdentity.js");
const {
    loadReshetExtraShows,
    discoverReshetShows,
    pageHasVodPlaylist,
    showSlugFromUrl,
    collectSeriesFromLeafPages,
    unmatchedLeafSeries,
    fillEmptyShowPosters,
    fillMissingShowIds,
    seriesHpToAllShowsUrl,
    mergeReshetShows
} = require("./reshetDiscovery.js");
const {
    assignCurrentSeasonIds,
    kalturaIdFromPublishedVideo,
    posterFromCurrentEpisode,
    currentSeriesJsonPath,
    currentSeasonJsonPath
} = require("./reshetCurrentProgram.js");
const {
    upgradeReshetPosterUrl,
    upgradeReshetEpisodeImageUrl,
    upgradePublishedArtwork
} = require("./reshetArtwork.js");
const {
    assignReshetEpisodeNumbers
} = require("./reshetEpisodeNumber.js");
const log4js = require("log4js");
const BaseScraper = require("./BaseScraper.js");
const TmdbHelper = require("./TmdbHelper.js");

/**
 * Series id from the show URL slug. The same path always yields the same id,
 * including when 13tv inserts a show and shifts the list.
 */
function reshetSeriesId(pageLink) {
    return PREFIX + "reshet_" + stableSlugToken(pageLink);
}

// Kaltura writes "no genre" with an ASCII apostrophe or a Hebrew geresh.
const NO_GENRE = "ללא ז'אנר";
const GENRE_TAG = /<OTTTAGGenre>(.*?)<\/OTTTAGGenre>/s;

function normalizeGenreLabel(value) {
    return String(value == null ? "" : value).replace(/[\u05F3\u2018\u2019]/g, "'").trim();
}

/**
 * Labels inside one metadata xml blob. The multirequest already asked for
 * this (call "4", response index 3). Missing xml yields no genres.
 */
function parseReshetGenreXml(xml) {
    if (typeof xml !== "string" || xml === "") return [];
    const match = xml.match(GENRE_TAG);
    if (!match) return [];
    const genres = [];
    const seen = new Set();
    for (const part of match[1].split("|")) {
        const genre = part.trim();
        if (!genre || normalizeGenreLabel(genre) === NO_GENRE || seen.has(genre)) continue;
        seen.add(genre);
        genres.push(genre);
    }
    return genres;
}

function genresFromKalturaResponse(streamJsonObj) {
    try {
        const xml = streamJsonObj?.[3]?.objects?.[0]?.xml;
        return parseReshetGenreXml(xml);
    } catch (error) {
        return [];
    }
}

/**
 * Distinct labels ordered by how many episodes carried them.
 * A tie keeps the order the labels were first seen.
 * Each episode counts a label once.
 */
function rankSeriesGenres(episodeGenreLists) {
    const counts = new Map();
    const order = [];
    for (const list of episodeGenreLists || []) {
        if (!Array.isArray(list)) continue;
        const seen = new Set();
        for (const raw of list) {
            const genre = String(raw == null ? "" : raw).trim();
            if (!genre || normalizeGenreLabel(genre) === NO_GENRE || seen.has(genre)) continue;
            seen.add(genre);
            if (!counts.has(genre)) {
                counts.set(genre, 0);
                order.push(genre);
            }
            counts.set(genre, counts.get(genre) + 1);
        }
    }
    return order.slice().sort((a, b) => counts.get(b) - counts.get(a));
}

function genreListFromSeries(series) {
    if (!series || typeof series !== "object") return [];
    const raw = (series.meta && series.meta.genres) || series.genres;
    if (!Array.isArray(raw)) return [];
    const genres = [];
    for (const item of raw) {
        const genre = String(item == null ? "" : item).trim();
        if (!genre || normalizeGenreLabel(genre) === NO_GENRE) continue;
        genres.push(genre);
    }
    return genres;
}

// A listing this much smaller than the published catalog is an outage or a
// truncated page, not a mass cancellation. 245 of 269 (the Dec 11 run) stays
// above this line. A lobby that collapses does not.
const LISTING_TRUST_RATIO = 0.8;
// 404s are counted one by one. Timeouts and empty VOD pages are not, once
// this many of them pile up: that is a sick site or a parser failure.
const OUTAGE_FAILURE_RATIO = 0.1;
const OUTAGE_FAILURE_MIN = 5;
// Absence from a healthy listing is checked page by page, up to this cap.
// More than that and the listing is not trusted to name what left.
const MISSING_PROBE_MIN = 30;
const MISSING_PROBE_RATIO = 0.15;

function pageLinkForShow(seriesUrl) {
    let value = String(seriesUrl || "").trim();
    if (!value || value.startsWith("/?")) return "";
    if (!/^https?:\/\//i.test(value)) {
        if (!value.startsWith("/")) value = "/" + value;
        value = RESHET.URL_BASE + value;
    }
    return normalizeSeriesLink(value);
}

function showFromPublished(record) {
    const series = (record && record.series) || {};
    let pathname = (record && record.link) || "";
    try {
        pathname = new URL(record.link).pathname;
    } catch (error) {
        pathname = (record && record.link) || "";
    }
    if (pathname && !pathname.endsWith("/")) pathname += "/";
    return {
        url: pathname,
        title: series.name || (series.meta && series.meta.name) || "",
        poster: upgradeReshetPosterUrl((series.meta && series.meta.poster) || series.poster || ""),
        id: record && record.id
    };
}

function publishedVideoCount(record) {
    const videos = record && record.series && record.series.meta && record.series.meta.videos;
    return Array.isArray(videos) ? videos.length : 0;
}

function countPlaylistEpisodes(seasons) {
    if (!seasons || typeof seasons !== "object") return 0;
    let total = 0;
    for (const episodesList of Object.values(seasons)) {
        const episodes = episodesList && episodesList.episodes;
        if (Array.isArray(episodes)) total += episodes.length;
    }
    return total;
}

/**
 * HTTP outcome for a 13tv or Kaltura response. 404 and 410 are the only
 * codes treated as "this show is gone". 504, 429, timeouts, and blocks keep
 * the previous episodes.
 */
function classifyReshetHttp(result) {
    if (!result) return { kind: "transient", reason: "no-response" };
    const error = result.error;
    const status = Number(error && (error.statusCode || (error.response && error.response.status))) || 0;
    if (result.timeout || status === 408) return { kind: "transient", reason: status ? `http-${status}` : "timeout" };
    if (status === 429) return { kind: "transient", reason: "http-429" };
    if (status >= 500) return { kind: "transient", reason: `http-${status}` };
    if (status === 404 || status === 410) return { kind: "removed", reason: `http-${status}` };
    if (status === 401 || status === 403) return { kind: "transient", reason: `http-${status}` };
    if (error || result.doc == null) {
        const message = String((error && error.message) || "");
        if (/timeout/i.test(message)) return { kind: "transient", reason: "timeout" };
        return { kind: "transient", reason: status ? `http-${status}` : "fetch-failed" };
    }
    return { kind: "ok", reason: "" };
}

/**
 * A Next data document that loaded. No PageGrid at all is an unreadable
 * page (keep the previous series). A VOD grid with no episodes is an empty
 * show. notFound is the JSON form of a removed page.
 */
function reshetDocumentStatus(doc) {
    if (!doc || typeof doc !== "object") return { kind: "transient", reason: "unreadable-page" };
    if (doc.notFound === true || (doc.pageProps && doc.pageProps.notFound === true)) {
        return { kind: "removed", reason: "not-found" };
    }
    const grids = doc.pageProps && doc.pageProps.page && doc.pageProps.page.Content && doc.pageProps.page.Content.PageGrid;
    if (!Array.isArray(grids)) return { kind: "transient", reason: "unreadable-page" };
    let episodes = 0;
    let playlist = false;
    for (const grid of grids) {
        if (!grid || grid.grid_type !== "VodPlaylist") continue;
        playlist = true;
        episodes += countPlaylistEpisodes(grid.episodesSeasonsMap);
    }
    if (!playlist || episodes === 0) return { kind: "empty", reason: "empty-vod" };
    return { kind: "ok", reason: "" };
}

function listingLooksComplete(showCount, previousCount) {
    const previous = Number(previousCount) || 0;
    const shows = Number(showCount) || 0;
    if (previous <= 0) return shows > 0;
    return shows >= previous * LISTING_TRUST_RATIO;
}

function missingConfirmationCap(previousCount) {
    const previous = Number(previousCount) || 0;
    return Math.max(MISSING_PROBE_MIN, Math.ceil(previous * MISSING_PROBE_RATIO));
}

function transientOutageLimit(previousCount, showCount) {
    const base = Math.max(Number(previousCount) || 0, Number(showCount) || 0);
    if (!base) return Number.POSITIVE_INFINITY;
    return Math.max(OUTAGE_FAILURE_MIN, Math.ceil(base * OUTAGE_FAILURE_RATIO));
}

/**
 * Numeric id on the current show URL. /all-shows/<slug>/ 301s here for live
 * shows and for removed ones, so the redirect itself is not a removal.
 */
function seriesIdFromLocation(url) {
    const match = String(url || "").match(/\/allshows\/series\/(\d+)(?:\/|$|\?|#)/i);
    return match ? match[1] : "";
}

function kalturaManifestUrl(kalturaId) {
    const id = String(kalturaId || "").trim();
    if (!id) return "";
    return "https://cdnapisec.kaltura.com/p/" + RESHET.PARTNER_ID + "/sp/" + RESHET.PARTNER_ID +
        "/playManifest/entryId/" + encodeURIComponent(id) + "/protocol/https/format/applehttp/a.m3u8";
}

function manifestTargetsFromPublished(series) {
    const urls = [];
    const videos = series && series.meta && series.meta.videos;
    if (!Array.isArray(videos)) return urls;
    for (const video of videos) {
        const streams = video && video.streams;
        const list = Array.isArray(streams) ? streams : (streams ? [streams] : []);
        for (const stream of list) {
            if (stream && stream.url) urls.push(String(stream.url));
        }
    }
    return urls;
}

function kalturaIdsFromDocument(doc) {
    const ids = [];
    const grids = doc && doc.pageProps && doc.pageProps.page && doc.pageProps.page.Content && doc.pageProps.page.Content.PageGrid;
    if (!Array.isArray(grids)) return ids;
    for (const grid of grids) {
        if (!grid || grid.grid_type !== "VodPlaylist" || !grid.episodesSeasonsMap) continue;
        for (const season of Object.values(grid.episodesSeasonsMap)) {
            const episodes = season && season.episodes;
            if (!Array.isArray(episodes)) continue;
            for (const episode of episodes) {
                const kalturaId = episode && episode.video && episode.video.kalturaId;
                if (kalturaId) ids.push(String(kalturaId));
            }
        }
    }
    return ids;
}

/**
 * The current /allshows/series/<id>/ payload. An empty episodes array with
 * totalCount 0 is the new show page. It is not, by itself, proof the files
 * are gone: נטעלי ואלמוג looks like that and its manifests still play.
 */
function programJsonFromHtml(body) {
    if (body && typeof body === "object" && typeof body.querySelector !== "function" && (body.pageProps || body.props)) {
        return body;
    }
    if (body && typeof body.querySelector === "function") {
        const script = body.querySelector("script#__NEXT_DATA__");
        if (!script || script.text == null) return null;
        try {
            return JSON.parse(script.text);
        } catch (error) {
            return null;
        }
    }
    const text = String(body || "");
    const match = text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    if (!match) return null;
    try {
        return JSON.parse(match[1]);
    } catch (error) {
        return null;
    }
}

function numericSeriesId(value) {
    const text = String(value == null ? "" : value).trim();
    return /^\d+$/.test(text) ? text : "";
}

function findProgramBlock(root) {
    const seen = new Set();
    const stack = [root];
    while (stack.length) {
        const node = stack.pop();
        if (!node || typeof node !== "object") continue;
        if (seen.has(node)) continue;
        seen.add(node);
        if (Array.isArray(node)) {
            for (const item of node) stack.push(item);
            continue;
        }
        if (node.program && typeof node.program === "object" && Array.isArray(node.program.episodes)) {
            return node.program;
        }
        if (Array.isArray(node.episodes) && Object.prototype.hasOwnProperty.call(node, "totalCount")) {
            return node;
        }
        for (const value of Object.values(node)) stack.push(value);
    }
    return null;
}

function normalizeAlternateEpisode(raw) {
    if (!raw || typeof raw !== "object") return null;
    const kalturaId = (raw.video && raw.video.kalturaId) || raw.kalturaId || raw.entryId;
    if (!kalturaId) return null;
    return {
        id: raw.id,
        title: raw.title || raw.name || "",
        secondaryTitle: raw.secondaryTitle || raw.description || "",
        air_date: raw.air_date || raw.airDate || "",
        link: raw.link || "",
        video: {
            kalturaId: kalturaId,
            poster: posterFromCurrentEpisode(raw)
        }
    };
}

/**
 * One live manifest keeps the series. Every manifest 404/410 and no uncertain
 * check means the series is dead. A timeout, a 504, or a 429 keeps it.
 * A 301 is not a dead result: live show pages redirect too.
 */
function manifestVerdict(results) {
    let dead = false;
    let unknown = false;
    for (const result of results || []) {
        const kind = result && result.kind;
        if (kind === "live") return "live";
        if (kind === "dead") dead = true;
        else unknown = true;
    }
    if (unknown) return "unknown";
    if (dead) return "dead";
    return "unknown";
}

var logger = log4js.getLogger("ReshetScraper");

class ReshetScraper extends BaseScraper {

    constructor(){
        // Initialize BaseScraper with the scraper name
        super('Reshet', { exportFilename: "stremio-reshet", databaseKey: 'reshet' });

        // Override the logger to use the specific name
        this.logger = logger;

        // Initialize Reshet-specific properties
        this._reshetJSONObj = {};
        this._buildId = "";
        this._videos = [];
        this.tmdbHelper = new TmdbHelper();
    }

    /**
     * Main scraping logic - required by BaseScraper
     */
    async crawlContent() {
        await this.crawlVOD();
    }

    async crawlVOD(){
        logger.trace("crawlVOD() => Entering");
        //writeLog("TRACE","ReshetScraper-crawl() => Entering");
        this._reshetTransient = 0;
        this._reshetEmpty = 0;
        this._confirmedRemovals = [];

        let seriesListJson;
        try {
            seriesListJson = await this.getJson(RESHET.URL_VOD);
        } catch (error) {
            logger.warn(`crawlVOD => Show list unavailable (${error.reshetKind || "transient"}): ${error.message}`);
            this.noteListingIncomplete(RESHET.URL_VOD);
            this._confirmedRemovals = [];
            return;
        }
        this._buildId = seriesListJson["buildId"];
        // all-shows-list omits some featured shows (for example ווארט).
        // Merge that list with a small extras seed, header/mobile menu
        // links, and series cards from homepage / VOD leafs.
        const discovered = await discoverReshetShows(seriesListJson, {
            extras: loadReshetExtraShows(),
            isVodPlaylist: async (candidate) => this.reshetPageIsVodPlaylist(candidate.slug)
        });
        const leafShows = await this.discoverShowsFromLeafPages(discovered.shows);
        const shows = mergeReshetShows(discovered.shows, leafShows);
        fillEmptyShowPosters(shows, this._leafSeries || []);
        fillMissingShowIds(shows, this._leafSeries || []);
        const previousCount = this._seriesIndex ? this._seriesIndex.byId.size : 0;

        // Process series using batch processor. The id comes from the show
        // URL, not from this list position.
        logger.info(`crawlVOD => Found ${shows.length} Reshet series to process (listed ${discovered.listedCount}, extras ${discovered.fromExtras.length}, menu ${discovered.fromMenu.length}, leafs ${leafShows.length})`);
        if (previousCount > 0 && !listingLooksComplete(shows.length, previousCount)) {
            logger.warn(
                `crawlVOD => Listing has ${shows.length} shows against ${previousCount} published series. ` +
                "Series this listing did not prove were removed keep their previous episodes."
            );
            this.noteListingIncomplete(RESHET.URL_VOD);
        }
        await this.processBatch(
            shows,
            async (series) => {
                return await this.processOneReshetSeries(series);
            },
            "reshet-series"
        );

        if (this._listingIncomplete || this.failureLooksLikeOutage(previousCount, shows.length)) {
            if (!this._listingIncomplete) {
                logger.warn(
                    `crawlVOD => ${this._reshetTransient || 0} transient failures and ${this._reshetEmpty || 0} empty show pages look like an outage. ` +
                    "Previous episodes will be kept."
                );
                this.noteListingIncomplete(RESHET.URL_VOD);
            }
            this._confirmedRemovals = [];
            logger.info("crawlVOD() => Exiting");
            return;
        }
        await this.probeUnlistedSeries(shows);
        if (this._listingIncomplete || this.failureLooksLikeOutage(previousCount, shows.length)) {
            if (!this._listingIncomplete) {
                logger.warn(
                    `crawlVOD => ${this._reshetTransient || 0} uncertain stream checks after the listing. Previous episodes will be kept.`
                );
                this.noteListingIncomplete(RESHET.URL_VOD);
            }
            this._confirmedRemovals = [];
        }

        logger.info("crawlVOD() => Exiting");
        //writeLog("TRACE","ReshetScraper-crawl() => Exiting");
    }

    failureLooksLikeOutage(previousCount, showCount) {
        const limit = transientOutageLimit(previousCount, showCount);
        return (this._reshetTransient || 0) >= limit || (this._reshetEmpty || 0) >= limit;
    }

    /**
     * Published series missing from a complete listing are not removed just
     * because all-shows-list dropped them. The old /_next/data episode JSON
     * still returns HTTP 200 and the old kaltura ids after a show is gone,
     * and a 301 from /all-shows/<slug>/ to /allshows/series/<id>/ is how live
     * shows move too. A series leaves the catalog only when its Kaltura
     * playManifest URLs return 404/410. A manifest that still plays (as with
     * נטעלי ואלמוג) keeps the published episodes. A timeout keeps them too.
     */
    async probeUnlistedSeries(shows) {
        const index = this._seriesIndex;
        if (!index || index.byId.size === 0) return;
        const discovered = new Set();
        for (const show of shows || []) {
            const link = pageLinkForShow(show && show.url);
            if (link) discovered.add(link);
        }
        const missing = [];
        for (const record of index.byId.values()) {
            if (!record || !record.link || discovered.has(record.link)) continue;
            if (this._jsonObj[record.id]) continue;
            missing.push(record);
        }
        const cap = missingConfirmationCap(index.byId.size);
        if (missing.length > cap) {
            logger.warn(
                `crawlVOD => ${missing.length} published series are absent from the listing, above the confirmation cap of ${cap}. ` +
                "Keeping the previous episodes."
            );
            this.noteListingIncomplete(RESHET.URL_VOD);
            this._confirmedRemovals = [];
            return;
        }
        if (missing.length === 0) return;
        logger.info(`crawlVOD => Checking Kaltura streams for ${missing.length} published series missing from the listing`);
        await this.processBatch(
            missing,
            async (record) => this.confirmUnlistedSeries(record),
            "reshet-unlisted"
        );
    }

    async confirmUnlistedSeries(record) {
        const show = showFromPublished(record);
        const slug = showSlugFromUrl(show.url);
        const identity = {
            id: record.id,
            link: record.link || pageLinkForShow(show.url),
            name: show.title
        };
        const verdict = await this.verdictForPublished(record, slug);
        if (verdict === "live") {
            const copied = this.copyPublishedSeries(record.id, record.link, {
                name: show.title,
                poster: show.poster
            });
            logger.info(
                `confirmUnlistedSeries => ${identity.name || identity.id} is off the show list, but a Kaltura stream still plays. Keeping ${copied ? copied.videoCount : 0} published episodes.`
            );
            return copied;
        }
        if (verdict === "dead") {
            this.noteConfirmedRemoval(Object.assign({ reason: "kaltura-404" }, identity));
            logger.info(`confirmUnlistedSeries => ${identity.name || identity.id} playManifest streams returned 404. It will be removed if this run publishes.`);
            return null;
        }
        this._reshetTransient = (this._reshetTransient || 0) + 1;
        this.noteFailedSeries(identity);
        return null;
    }

    /**
     * Homepage and all-programs leafs. A failed leaf fetch does not mark the
     * listing incomplete: all-shows-list remains the primary catalog.
     */
    async loadReshetLeafPages() {
        const pages = [];
        const homeUrl = RESHET.URL_HOME || (RESHET.URL_BASE + "/allshows/");
        try {
            const home = await this.getJson(homeUrl);
            pages.push(home);
            const pageProps = home && home.props && home.props.pageProps;
            const allProgramsId = pageProps && (pageProps.allProgramsID || pageProps.allProgramsId);
            if (allProgramsId) {
                try {
                    pages.push(await this.getJson(
                        RESHET.URL_BASE + "/allshows/screen/" + allProgramsId + "/"
                    ));
                } catch (error) {
                    logger.warn(`crawlVOD => All-programs leafs unavailable: ${error && error.message ? error.message : error}`);
                }
            }
        } catch (error) {
            logger.warn(`crawlVOD => Homepage leafs unavailable: ${error && error.message ? error.message : error}`);
        }
        return pages;
    }

    async resolveLeafShow(candidate) {
        const seriesId = candidate && candidate.seriesId ? String(candidate.seriesId) : "";
        if (!seriesId || !this._buildId) return null;
        try {
            const loaded = await this.fetchSeriesPage(
                RESHET.URL_BASE + currentSeriesJsonPath(this._buildId, seriesId)
            );
            const httpStatus = classifyReshetHttp(loaded);
            if (httpStatus.kind !== "ok") return null;
            const program = findProgramBlock(loaded.doc);
            if (!program) return null;
            const mapped = seriesHpToAllShowsUrl(program.seriesHp);
            const url = mapped || ("/allshows/series/" + seriesId + "/");
            return {
                url: url,
                title: candidate.title || program.seriesName || seriesId,
                poster: candidate.poster || "",
                id: seriesId
            };
        } catch (error) {
            logger.warn(`resolveLeafShow => series ${seriesId}: ${error && error.message ? error.message : error}`);
            return null;
        }
    }

    /**
     * Shows present on homepage / VOD leafs but missing from all-shows-list.
     * Listed SeriesIDs and slugs stay unchanged.
     */
    async discoverShowsFromLeafPages(knownShows) {
        const pages = await this.loadReshetLeafPages();
        const leafSeries = collectSeriesFromLeafPages(...pages);
        this._leafSeries = leafSeries;
        const missing = unmatchedLeafSeries(leafSeries, knownShows);
        const resolved = [];
        for (const candidate of missing) {
            const show = await this.resolveLeafShow(candidate);
            if (!show) continue;
            candidate.url = show.url;
            const already = unmatchedLeafSeries([show], (knownShows || []).concat(resolved));
            if (already.length === 0) continue;
            resolved.push(show);
        }
        return resolved;
    }

    /**
     * True when /all-shows/{slug}/ is a VOD show page, not a category grid.
     */
    async reshetPageIsVodPlaylist(slug) {
        const token = String(slug || "").trim();
        if (!token) return false;
        const link = RESHET.URL_BASE + "/all-shows/" + token + "/";
        try {
            const pageJson = await this.getJson(link);
            return pageHasVodPlaylist(pageJson);
        } catch (error) {
            logger.warn(`reshetPageIsVodPlaylist => ${link} is not a VOD show page: ${error && error.message ? error.message : error}`);
            return false;
        }
    }

    /**
     * Process a single Reshet series (extracted from crawlVOD for batch processing)
     */
    async processOneReshetSeries(series) {
        var seriesUrl = series["url"];
        //if no URL we skip
        if ((seriesUrl == undefined) || (seriesUrl.startsWith("/?"))) {
            logger.debug("processOneReshetSeries => No valid URL, skipping");
            return null;
        }

        var picUrl = upgradeReshetPosterUrl(series["poster"] || "");
        var title = series["title"];
        var seriesReshetId = series["id"];
        logger.debug(`processOneReshetSeries => seriesReshetId: ${seriesReshetId} seriesUrl: ${seriesUrl} `);
        if (seriesUrl.endsWith("/")) seriesUrl = seriesUrl.slice(0, -1);
        var seriesReshetName = seriesUrl.substring(seriesUrl.lastIndexOf("/") + 1);
        const pageLink = /^https?:\/\//i.test(seriesUrl) ? seriesUrl : RESHET.URL_BASE + seriesUrl;
        var id = this._reshetSeriesId(pageLink);
        logger.debug(`processOneReshetSeries => seriesReshetName: ${seriesReshetName} id: ${id}`);
        const record = this.publishedSeriesRecord(id, pageLink);
        const identity = {
            id: (record && record.id) || id,
            link: pageLink,
            name: title || (record && record.series && record.series.name) || ""
        };
        const seriesData = {
            id: identity.id,
            name: identity.name,
            poster: picUrl || upgradeReshetPosterUrl((record && record.series && record.series.meta && record.series.meta.poster) || ""),
            link: pageLink,
            description: (record && record.series && record.series.meta && record.series.meta.description) || "",
            videoCount: publishedVideoCount(record)
        };
        // Incremental mode can skip the page when state says the series is
        // unchanged. Full runs still fetch the page, then reuse each
        // published stream that is not signed. A signed URL, or a series
        // whose saved streams are empty, is fetched.
        if (!this.shouldScrapeSeries(seriesData) && this.canReuseWholeSeries(id, pageLink)) {
            const copied = this.copyPublishedSeries(id, pageLink, { name: title, poster: picUrl });
            if (copied) {
                logger.info(`processOneReshetSeries => Reusing published series ${title || copied.title}`);
                await this.updateSeriesState(copied.id, {
                    name: copied.title,
                    poster: picUrl,
                    description: seriesData.description,
                    videoCount: copied.videoCount
                }, "SKIP");
                return { id: copied.id, title: copied.title, reused: true };
            }
        }

        var episodeResult = await this.getEpisodes(seriesReshetName, id, pageLink);
        let videos = [];
        let status = "ok";
        let reason = "";
        if (Array.isArray(episodeResult)) {
            videos = episodeResult;
        } else if (episodeResult === "-1" || episodeResult == null) {
            status = "transient";
            reason = "fetch-failed";
        } else {
            videos = Array.isArray(episodeResult.videos) ? episodeResult.videos : [];
            status = episodeResult.status || "ok";
            reason = episodeResult.reason || "";
        }
        const pageFailed = status === "transient" || status === "removed";
        const emptyWithHistory = status === "empty" && publishedVideoCount(record) > 0;
        if (pageFailed || emptyWithHistory) {
            const current = pageFailed
                ? await this.loadCurrentProgram(seriesReshetName, seriesReshetId)
                : { status: "ok", program: { episodes: [], totalCount: 0 }, seasons: [] };
            const seasons = current && Array.isArray(current.seasons) ? current.seasons : [];
            const episodeCount = seasons.reduce((sum, season) => {
                const episodes = season && Array.isArray(season.episodes) ? season.episodes : [];
                return sum + episodes.length;
            }, 0);
            // A complete seasons walk is required. The landing page only holds
            // one season, so a partial list must not replace the published show.
            if (current && current.status === "ok" && episodeCount > 0) {
                const collected = await this.collectCurrentProgramVideos(seasons, id, pageLink);
                if (!this._seriesGenreChoices) this._seriesGenreChoices = new Map();
                this._seriesGenreChoices.set(id, {
                    samples: collected.genreSamples,
                    anyFetched: collected.anyFetched,
                    episodeCount: collected.videos.length
                });
                if (collected.videos.length > 0) {
                    videos = collected.videos;
                    status = "ok";
                }
            }
            if (status !== "ok") {
                const sawEmptyProgram = current && current.status === "ok" && episodeCount === 0;
                if ((sawEmptyProgram || emptyWithHistory) && record) {
                    const verdict = await this.verdictForPublished(record, seriesReshetName);
                    if (verdict === "live") {
                        const copied = this.copyPublishedSeries(id, pageLink, { name: title, poster: picUrl });
                        logger.info(`processOneReshetSeries => ${identity.name} is off the old episode route, but a Kaltura stream still plays. Keeping published episodes.`);
                        return copied ? { id: copied.id, title: copied.title || title, reused: true } : null;
                    }
                    if (verdict === "dead") {
                        this.noteConfirmedRemoval(Object.assign({ reason: "kaltura-404" }, identity));
                        return null;
                    }
                }
                if (record) {
                    this._reshetTransient = (this._reshetTransient || 0) + 1;
                    this.noteFailedSeries(identity);
                    return null;
                }
                logger.error(
                    `processOneReshetSeries => ${identity.name || pageLink} failed (${reason || status}) and has no published episodes to keep`
                );
                return null;
            }
        }

        // Search TMDB for this series so it can merge with the TMDB addon
        const tmdbSeriesId = await this.tmdbHelper.searchTMDBSeries(title);
        if (tmdbSeriesId) {
            logger.info(`processOneReshetSeries => Found TMDB ID ${tmdbSeriesId} for "${title}"`);
        } else {
            logger.debug(`processOneReshetSeries => No TMDB ID found for "${title}"`);
        }

        const extraFields = tmdbSeriesId ? { tmdbId: tmdbSeriesId } : {};
        const genres = this.seriesGenresFor(id, pageLink);
        this.addToJsonObject(id, title, pageLink, picUrl, "", genres, videos, "r", "series", extraFields)
        logger.debug(`processOneReshetSeries => Added series ${title}`);
        if (this.isIncrementalMode()) {
            await this.updateSeriesState(identity.id, {
                name: title,
                poster: picUrl,
                description: seriesData.description,
                videoCount: videos.length
            }, "SCRAPE");
        }
        return { id, title, tmdbSeriesId };
    }

    async fetchSeriesPage(link) {
        return utils.fetchDataResult(link, true);
    }

    /**
     * Published playManifest URLs are ground truth. The old episode JSON is
     * used only to learn kaltura ids when the catalog stored no URL. A 200
     * from that JSON is not treated as the show still being available.
     */
    async verdictForPublished(record, slug) {
        let targets = manifestTargetsFromPublished(record && record.series);
        if (targets.length === 0 && slug) {
            const stale = await this.staleKalturaIds(slug);
            if (!stale || stale.kind === "transient") return "unknown";
            targets = (stale.ids || []).map((id) => kalturaManifestUrl(id));
        }
        if (targets.length === 0) return "unknown";
        return this.probeManifestTargets(targets);
    }

    async staleKalturaIds(slug) {
        const link = RESHET.URL_BASE + "/_next/data/" + this._buildId + "/he/all-shows/" + slug + ".json?all=all-shows&all=" + slug;
        const loaded = await this.fetchSeriesPage(link);
        const httpStatus = classifyReshetHttp(loaded);
        if (httpStatus.kind !== "ok") return { kind: httpStatus.kind, ids: [] };
        return { kind: "ok", ids: kalturaIdsFromDocument(loaded.doc) };
    }

    async probeManifestTargets(urls) {
        const seen = new Set();
        const results = [];
        for (const url of urls || []) {
            const target = String(url || "");
            if (!target || seen.has(target)) continue;
            seen.add(target);
            const result = await this.probeManifest(target);
            results.push(result);
            if (result && result.kind === "live") return "live";
        }
        return manifestVerdict(results);
    }

    /**
     * Status of one playManifest URL. Redirects are followed, so a 301 to a
     * playing file is live. 404 and 410 are dead. 504, 429, and timeouts are
     * unknown and must not delete the series.
     */
    async probeManifest(url) {
        try {
            const response = await axios.get(url, {
                timeout: 15000,
                maxRedirects: 5,
                validateStatus: () => true,
                responseType: "stream",
                headers: {
                    "User-Agent": RESHET.HEADERS["User-Agent"],
                    "Accept": "*/*"
                }
            });
            if (response.data && typeof response.data.destroy === "function") response.data.destroy();
            const status = Number(response.status) || 0;
            if (status === 404 || status === 410) return { kind: "dead", status: status };
            if (status >= 200 && status < 400) return { kind: "live", status: status };
            return { kind: "unknown", status: status };
        } catch (error) {
            const message = String(error && error.message || "");
            return {
                kind: "unknown",
                status: Number(error && (error.statusCode || (error.response && error.response.status))) || 0,
                reason: /timeout/i.test(message) ? "timeout" : "fetch-failed"
            };
        }
    }

    /**
     * Follow /all-shows/<slug>/ to the current show URL. Tests stub this.
     * A 301 to /allshows/series/<id>/ is how live shows move. The shared
     * fetch helper is used because a bare axios GET of these pages can 403.
     */
    async fetchCurrentShowPage(slug) {
        const token = String(slug || "").trim();
        const loaded = await utils.fetchDataResult(RESHET.URL_BASE + "/all-shows/" + token + "/", false);
        const status = Number(
            loaded && loaded.error && (loaded.error.statusCode || (loaded.error.response && loaded.error.response.status))
        ) || (loaded && loaded.doc ? 200 : 0);
        return {
            status: status,
            finalUrl: "",
            location: "",
            data: loaded && loaded.doc,
            timeout: !!(loaded && loaded.timeout)
        };
    }

    /**
     * Read every season on /allshows/series/<id>/ after the old episode JSON
     * fails. The landing payload only includes the open season, so each
     * remaining seasonsList position is fetched. Any failed season fetch
     * fails the whole fallback: a single-season list is not a successful read.
     */
    async loadCurrentProgram(slug, hintedSeriesId) {
        const token = String(slug || "").trim();
        const failed = { status: "unknown", program: null, seasons: [] };
        if (!token) return failed;
        try {
            const page = await this.fetchCurrentShowPage(token);
            const pageStatus = Number(page && page.status) || 0;
            if (pageStatus === 404 || pageStatus === 410) {
                logger.warn(`loadCurrentProgram => ${token}: current show page http-${pageStatus}`);
                return failed;
            }
            const pageJson = programJsonFromHtml(page && page.data);
            const pageProgram = findProgramBlock(pageJson);
            const seriesId = seriesIdFromLocation(page && page.finalUrl)
                || seriesIdFromLocation(page && page.location)
                || numericSeriesId(page && page.seriesId)
                || numericSeriesId(pageProgram && pageProgram.seriesId)
                || numericSeriesId(hintedSeriesId);
            if (!seriesId || !this._buildId) {
                logger.warn(`loadCurrentProgram => ${token}: no /allshows/series/<id>/ on the current show URL`);
                return failed;
            }
            const loaded = await this.fetchSeriesPage(RESHET.URL_BASE + currentSeriesJsonPath(this._buildId, seriesId));
            const httpStatus = classifyReshetHttp(loaded);
            if (httpStatus.kind !== "ok") {
                logger.warn(`loadCurrentProgram => ${token}: series ${seriesId} json ${httpStatus.reason}`);
                return failed;
            }
            const program = findProgramBlock(loaded.doc) || pageProgram;
            if (!program) {
                logger.warn(`loadCurrentProgram => ${token}: series ${seriesId} had no program`);
                return failed;
            }
            const seasons = await this.loadCurrentProgramSeasons(seriesId, program);
            if (!seasons) return failed;
            return { status: "ok", program: program, seasons: seasons, seriesId: seriesId };
        } catch (error) {
            logger.warn(`loadCurrentProgram => ${token}: ${error && error.message ? error.message : error}`);
            return failed;
        }
    }

    /**
     * Walk seasonsList and skip the season already present on the landing
     * program. Returns null when any season page fails.
     */
    async loadCurrentProgramSeasons(seriesId, program) {
        const landingEpisodes = program && Array.isArray(program.episodes) ? program.episodes : [];
        const landingSeason = program && program.season && typeof program.season === "object" ? program.season : {};
        const landingPosition = landingSeason.position;
        const list = program && Array.isArray(program.seasonsList) ? program.seasonsList : [];
        const source = list.length > 0
            ? list
            : [{
                name: landingSeason.name || "",
                position: landingPosition == null ? 1 : landingPosition
            }];
        const assigned = assignCurrentSeasonIds(source);
        const seasons = [];
        for (const row of assigned) {
            const position = row.position;
            let episodes;
            const alreadyLoaded = list.length === 0
                || (landingPosition != null && position != null && Number(position) === Number(landingPosition));
            if (alreadyLoaded) {
                episodes = landingEpisodes;
            } else {
                const loaded = await this.fetchSeriesPage(
                    RESHET.URL_BASE + currentSeasonJsonPath(this._buildId, seriesId, position)
                );
                const httpStatus = classifyReshetHttp(loaded);
                if (httpStatus.kind !== "ok") {
                    logger.warn(`loadCurrentProgram => series ${seriesId} season ${position} ${httpStatus.reason}`);
                    return null;
                }
                const seasonProgram = findProgramBlock(loaded.doc);
                if (!seasonProgram || !Array.isArray(seasonProgram.episodes)) {
                    logger.warn(`loadCurrentProgram => series ${seriesId} season ${position} had no episode list`);
                    return null;
                }
                episodes = seasonProgram.episodes;
            }
            seasons.push({
                seasonId: row.seasonId,
                position: position,
                name: row.name || "",
                episodes: episodes
            });
        }
        return seasons;
    }

    publishedEpisodesByKalturaId(seriesId, pageLink) {
        const byKaltura = new Map();
        const record = this.publishedSeriesRecord(seriesId, pageLink);
        const videos = record && record.series
            && ((record.series.meta && record.series.meta.videos) || record.series.videos);
        if (!Array.isArray(videos)) return byKaltura;
        for (const video of videos) {
            const kalturaId = kalturaIdFromPublishedVideo(video);
            if (!kalturaId || byKaltura.has(kalturaId)) continue;
            byKaltura.set(kalturaId, video);
        }
        return byKaltura;
    }

    /**
     * Build catalog videos from a complete current-layout seasons walk.
     * Matched Kaltura entryIds keep the published episode number, season,
     * released date, link, and reusable streams. New episodes are numbered
     * after the published ones in that season, oldest first.
     */
    async collectCurrentProgramVideos(seasons, id, pageLink) {
        const publishedByKaltura = this.publishedEpisodesByKalturaId(id, pageLink);
        const videos = [];
        const genreSamples = [];
        let anyFetched = false;
        for (const season of seasons || []) {
            const seasonId = String(season && season.seasonId != null ? season.seasonId : "1");
            const rawEpisodes = season && Array.isArray(season.episodes) ? season.episodes : [];
            const normalized = rawEpisodes.map(normalizeAlternateEpisode).filter(Boolean);
            // 13tv lists the newest episode first. Reverse so new numbers follow air order.
            const ordered = normalized.slice().reverse();
            const episodeData = ordered.map((episode, index) => ({
                episode: episode,
                index: index,
                seasonId: seasonId,
                published: publishedByKaltura.get(String(episode.video.kalturaId)) || null
            }));
            const episodeResults = await this.processBatch(
                episodeData,
                async (epData) => this.processOneReshetEpisode(epData, id, pageLink),
                `reshet-episodes (Season ${seasonId})`
            );
            const kept = [];
            const fresh = [];
            const usedNumbers = new Set();
            for (let index = 0; index < episodeResults.length; index++) {
                const result = episodeResults[index];
                if (!result || !result.video) continue;
                const published = episodeData[index] && episodeData[index].published;
                const video = result.video;
                if (published) {
                    if (published.reshetEpisodeId != null) video.reshetEpisodeId = published.reshetEpisodeId;
                    if (published.season != null && published.season !== "") video.season = published.season;
                    if (published.episode != null && published.episode !== "") video.episode = published.episode;
                    if (published.id) video.id = published.id;
                    if (published.episodeLink) video.episodeLink = published.episodeLink;
                    if (published.released) video.released = published.released;
                    if (published.thumbnail && !video.thumbnail) {
                        video.thumbnail = upgradeReshetEpisodeImageUrl(published.thumbnail);
                    }
                    const keptNumber = Number(published.episode);
                    if (Number.isFinite(keptNumber)) usedNumbers.add(keptNumber);
                    kept.push(video);
                } else {
                    fresh.push(video);
                }
                if (result.streamReused) continue;
                anyFetched = true;
                genreSamples.push(Array.isArray(result.genres) ? result.genres : []);
            }
            for (const video of fresh) video.season = seasonId;
            assignReshetEpisodeNumbers(fresh, {
                seriesId: id,
                seasonId: seasonId,
                publishedFor: () => null,
                usedNumbers: usedNumbers
            });
            const seasonVideos = kept.concat(fresh);
            seasonVideos.sort((a, b) => Number(a.episode) - Number(b.episode));
            for (const video of seasonVideos) videos.push(video);
        }
        return { videos: videos, genreSamples: genreSamples, anyFetched: anyFetched };
    }

    async collectSeasonVideos(episodes, seasonId, id, pageLink) {
        const episodeData = [];
        const list = Array.isArray(episodes) ? episodes : [];
        for (let i = 0; i < list.length; i++) {
            episodeData.push({
                episode: list[list.length - 1 - i],
                index: list.length - 1 - i,
                seasonId: seasonId
            });
        }
        const episodeResults = await this.processBatch(
            episodeData,
            async (epData) => this.processOneReshetEpisode(epData, id, pageLink),
            `reshet-episodes (Season ${seasonId})`
        );
        const seasonVideos = [];
        const genreSamples = [];
        let anyFetched = false;
        for (const result of episodeResults) {
            if (result && result.video) {
                seasonVideos.push(result.video);
                if (result.streamReused) continue;
                anyFetched = true;
                genreSamples.push(Array.isArray(result.genres) ? result.genres : []);
            }
        }
        seasonVideos.sort((a, b) => a.reshetEpisodeId - b.reshetEpisodeId);
        assignReshetEpisodeNumbers(seasonVideos, {
            seriesId: id,
            seasonId: seasonId,
            publishedFor: (video) => this.publishedEpisodeFor(
                id,
                pageLink,
                video.reshetEpisodeId,
                video.episodeLink,
                kalturaIdFromPublishedVideo(video)
            )
        });
        const videos = seasonVideos.slice();
        return { videos: videos, genreSamples: genreSamples, anyFetched: anyFetched };
    }

    async getEpisodes(seriesReshetName, id, pageLink){
        logger.debug("getEpisodes() => Entering");
        //writeLog("TRACE","ReshetScraper-getEpisodes() => Entering");
        var link = RESHET.URL_BASE + "/_next/data/" + this._buildId + "/he/all-shows/" + seriesReshetName + ".json?all=all-shows&all=" + seriesReshetName;
        logger.debug("getEpisodes() => link used " + link);
        const loaded = await this.fetchSeriesPage(link);
        const httpStatus = classifyReshetHttp(loaded);
        if (httpStatus.kind !== "ok") {
            logger.error(`getEpisodes() => ${httpStatus.reason} at ${link}`);
            return { videos: [], status: httpStatus.kind, reason: httpStatus.reason };
        }
        const documentStatus = reshetDocumentStatus(loaded.doc);
        if (documentStatus.kind !== "ok") {
            logger.warn(`getEpisodes() => ${documentStatus.reason} at ${link}`);
            return { videos: [], status: documentStatus.kind, reason: documentStatus.reason };
        }
        var seriesJson = loaded.doc;
        var grids = seriesJson["pageProps"]["page"]["Content"]["PageGrid"];
        var videos = [];
        var genreSamples = [];
        var anyFetched = false;
        var episodeCount = 0;

        for (var grid of grids){
            if (grid["grid_type"] == "VodPlaylist" ){
                //var seasons = {};
                var seasons = grid["episodesSeasonsMap"];

                var noOfSeasons = seasons.length;
                //the length operator has failed so we need to calculate in a different way
                if (noOfSeasons == undefined){
                    var seasonCounter = 0;
                    for (const [key, episodesList] of Object.entries(seasons)){
                        seasonCounter++;
                    }
                    if (seasonCounter > 0){
                        noOfSeasons = seasonCounter;
                    }
                }
                for (const [key, episodesList] of Object.entries(seasons)) {
                    //var seasonId = noOfSeasons - key + 1;
                    var seasonName = episodesList["name"];
                    var seasonId = this.setSeasonId(seasonName,key);

                    logger.debug("getEpisodes() => Retrieving season " + seasonName + " with ID " + seasonId );
                    var episodes = episodesList["episodes"]
                    var numEpisodes = episodes.length;

                    // Prepare episode data for batch processing (descending order)
                    const episodeData = [];
                    for (let i = 0; i < numEpisodes; i++) {
                        // Process from last to first (highest episode number first)
                        episodeData.push({
                            episode: episodes[numEpisodes - 1 - i],
                            index: numEpisodes - 1 - i,
                            seasonId: seasonId
                        });
                    }

                    // Process episodes in batches
                    logger.info(`getEpisodes() => Processing ${episodeData.length} episodes for season ${seasonId} - descending order`);
                    const episodeResults = await this.processBatch(
                        episodeData,
                        async (epData, index) => {
                            return await this.processOneReshetEpisode(epData, id, pageLink);
                        },
                        `reshet-episodes (Season ${seasonId})`
                    );

                    // Collect successful videos - they're already in descending order
                    var seasonVideos = [];
                    for (const result of episodeResults) {
                        if (result && result.video) {
                            seasonVideos.push(result.video);
                            episodeCount++;
                            // A reused stream skipped getStream, so it has no
                            // OTTTAGGenre sample and does not vote.
                            if (result.streamReused) continue;
                            anyFetched = true;
                            genreSamples.push(Array.isArray(result.genres) ? result.genres : []);
                        }
                    }

                    // Sort by reshetEpisodeId (ascending = air order). Published
                    // matches keep their stored numbers; new episodes take פרק N
                    // from the title when that number is free.
                    logger.debug("getEpisodes() => Sorting episodes by ID, oldest first");
                    seasonVideos.sort((a, b) => a.reshetEpisodeId - b.reshetEpisodeId);
                    assignReshetEpisodeNumbers(seasonVideos, {
                        seriesId: id,
                        seasonId: seasonId,
                        publishedFor: (video) => this.publishedEpisodeFor(
                            id,
                            pageLink,
                            video.reshetEpisodeId,
                            video.episodeLink,
                            kalturaIdFromPublishedVideo(video)
                        )
                    });

                    for (var videoItem of seasonVideos){
                        videos.push(videoItem);
                        logger.info(`Added: S${videoItem.season} E${videoItem.episode} - ${videoItem.name}`);
                    }
                }
            }
        }
        if (!this._seriesGenreChoices) this._seriesGenreChoices = new Map();
        this._seriesGenreChoices.set(id, {
            samples: genreSamples,
            anyFetched: anyFetched,
            episodeCount: episodeCount
        });
        return { videos: videos, status: "ok", reason: "" };
    }

    /**
     * Genres for one series. Fresh OTTTAGGenre samples win, most common first.
     * When every episode reused a published stream and getStream did not run,
     * keep the genres already published for this series. Otherwise leave empty.
     * meta.genres is an array, the same field Kan and Mako fill.
     */
    seriesGenresFor(id, pageLink) {
        const pending = this._seriesGenreChoices && this._seriesGenreChoices.get(id);
        if (!pending || !pending.anyFetched) {
            if (pending && pending.episodeCount > 0) {
                return this.publishedSeriesGenres(id, pageLink);
            }
            return [];
        }
        return rankSeriesGenres(pending.samples);
    }

    publishedSeriesRecord(seriesId, pageLink) {
        const index = this._seriesIndex;
        if (!index) return null;
        const link = normalizeSeriesLink(pageLink);
        const byId = seriesId != null ? index.byId.get(String(seriesId)) : null;
        if (byId) {
            const idLinkOk = !link || !byId.link || byId.link === link;
            if (idLinkOk) return byId;
        }
        if (link && index.byLink.has(link)) return index.byLink.get(link);
        return null;
    }

    publishedSeriesGenres(seriesId, pageLink) {
        const record = this.publishedSeriesRecord(seriesId, pageLink);
        if (!record) return [];
        return genreListFromSeries(record.series);
    }

    publishedEpisodeFor(seriesId, pageLink, reshetEpisodeId, episodeLink, kalturaId) {
        const record = this.publishedSeriesRecord(seriesId, pageLink);
        if (!record || !record.series) return null;
        const videos = (record.series.meta && record.series.meta.videos) || [];
        const wantedId = reshetEpisodeId == null || reshetEpisodeId === "" ? "" : String(reshetEpisodeId);
        const wantedLink = normalizeSeriesLink(episodeLink);
        const wantedKaltura = kalturaId == null || kalturaId === "" ? "" : String(kalturaId);
        if (wantedId) {
            for (const video of videos) {
                if (video && String(video.reshetEpisodeId) === wantedId) return video;
            }
        }
        if (wantedLink) {
            for (const video of videos) {
                if (video && normalizeSeriesLink(video.episodeLink) === wantedLink) return video;
            }
        }
        if (wantedKaltura) {
            for (const video of videos) {
                if (video && kalturaIdFromPublishedVideo(video) === wantedKaltura) return video;
            }
        }
        return null;
    }

    /**
     * Every published stream for this episode, when none of them is signed
     * or expiring. reusablePublishedStream refuses the whole set if any URL
     * needs a refetch. KAN_FULL_REFRESH=1 takes that path too.
     */
    reusableStreamsFor(publishedVideo) {
        if (!publishedVideo || publishedVideo.id == null) return null;
        const reused = this.reusablePublishedStream(publishedVideo.id);
        if (!reused) return null;
        const stored = this._publishedStreams && this._publishedStreams.get(String(publishedVideo.id));
        const list = stored && stored.length ? stored : [reused];
        return list.map((item) => Object.assign({}, item));
    }

    canReuseWholeSeries(seriesId, pageLink) {
        const record = this.publishedSeriesRecord(seriesId, pageLink);
        const videos = record && record.series && record.series.meta && record.series.meta.videos;
        if (!Array.isArray(videos) || videos.length === 0) return false;
        for (const video of videos) {
            if (!this.reusableStreamsFor(video)) return false;
        }
        return true;
    }

    copyPublishedSeries(seriesId, pageLink, fresh) {
        const record = this.publishedSeriesRecord(seriesId, pageLink);
        if (!record || !record.series) return null;
        const copy = JSON.parse(JSON.stringify(record.series));
        const id = String(copy.id || record.id);
        if (fresh && fresh.name) {
            copy.name = fresh.name;
            if (copy.meta) copy.meta.name = fresh.name;
        }
        if (fresh && fresh.poster) {
            if (!copy.meta) copy.meta = {};
            copy.meta.poster = fresh.poster;
            copy.meta.background = fresh.poster;
            copy.meta.logo = fresh.poster;
        }
        this._jsonObj[id] = copy;
        upgradePublishedArtwork(copy);
        const videos = (copy.meta && copy.meta.videos) || [];
        return { id: id, title: copy.name || "", videoCount: videos.length };
    }

    /**
     * Process a single Reshet episode (extracted from getEpisodes for batch processing)
     */
    async processOneReshetEpisode(epData, id, pageLink) {
        const { episode, index, seasonId } = epData;

        var kalturaId = episode["video"] && episode["video"]["kalturaId"];
        const episodeLink = RESHET.URL_BASE + (episode["link"] || "");
        const published = epData.published
            || this.publishedEpisodeFor(id, pageLink, episode["id"], episodeLink, kalturaId);
        const reusedStreams = this.reusableStreamsFor(published);
        if (!reusedStreams && kalturaId == undefined) {
            logger.warn("processOneReshetEpisode => No kalturaId found");
            return null;
        }
        var fetched;
        if (reusedStreams) {
            fetched = {
                streams: reusedStreams.map((item) => {
                    const copy = Object.assign({}, item);
                    if (episode["title"]) copy.name = episode["title"];
                    return copy;
                }),
                genres: [],
                streamReused: true
            };
        } else {
            fetched = await this.getStream(kalturaId, episode["title"]);
        }
        var streams = [];
        var genres = [];
        var streamReused = false;
        if (Array.isArray(fetched)) {
            streams = fetched;
            if (Array.isArray(fetched.genres)) genres = fetched.genres;
            streamReused = fetched.streamReused === true;
        } else if (fetched && typeof fetched === "object") {
            if (Array.isArray(fetched.streams)) streams = fetched.streams;
            if (Array.isArray(fetched.genres)) genres = fetched.genres;
            streamReused = fetched.streamReused === true;
        }

        // Parse Israeli date format
        var released = parseIsraeliDate(episode["air_date"]);

        var video = {
            reshetEpisodeId: episode["id"],
            id: id + ":" + seasonId + ":" ,
            name: episode["title"],
            season: seasonId,
            episode: "",
            description: episode["secondaryTitle"],
            thumbnail: upgradeReshetEpisodeImageUrl((episode["video"] && episode["video"]["poster"]) || ""),
            episodeLink: RESHET.URL_BASE + episode["link"],
            streams: streams
        }
        if (released != "") {video["released"] = released;}

        logger.debug("processOneReshetEpisode => ✓ processed episode  " + episode["title"] + " of season " + seasonId);
        return { video: video, genres: genres, streamReused: streamReused };
    }

    async getStream(kalturaId, streamName){
        logger.trace("getStream() => Entering");
        var streams = [];
        var genres = [];
        var user_data = {
            "1":{
                "service":"session",
                "action":"startWidgetSession",
                "widgetId":"_" + RESHET.PARTNER_ID
            },
            "2":{
                "service":"baseEntry",
                "action":"list",
                "ks":"{1:result:ks}",
                "filter":{
                    "redirectFromEntryId": kalturaId
                },
                "responseProfile":{
                    "type":1,
                    "fields":"id,referenceId,name,description,thumbnailUrl,dataUrl,duration,msDuration,flavorParamsIds,mediaType,type,tags,dvrStatus,externalSourceType,status"
                }
            },
            "3":{
                "service":"baseEntry",
                "action":"getPlaybackContext",
                "entryId":"{2:result:objects:0:id}",
                "ks":"{1:result:ks}",
                "contextDataParams":{
                    "objectType":"KalturaContextDataParams",
                    "flavorTags":"all"
                }
            },
            "4":{
                "service":"metadata_metadata",
                "action":"list",
                "filter":{
                    "objectType":"KalturaMetadataFilter",
                    "objectIdEqual":kalturaId,
                    "metadataObjectTypeEqual":"1"
                },
            "ks":"{1:result:ks}"},
            "apiVersion":"3.3.0",
            "format":1,
            "ks":"",
            "clientTag":"html5:v0.56.1",
            "partnerId": RESHET.PARTNER_ID
        }
        logger.trace("getStream() => Kaltura ID: " + kalturaId);
        var streamJsonObj = await utils.fetchData(RESHET.URL_STREAM, true, user_data, RESHET.HEADERS);
        if (streamJsonObj != undefined) {
            genres = genresFromKalturaResponse(streamJsonObj);
            var sources = streamJsonObj[2]["sources"];
            if (sources != undefined){
                for (var source of sources){
                    if ((source["url"]) && (source["format"] == "applehttp")){
                        var stream = {
                            url: source["url"],
                            name: streamName
                        }
                        streams.push(stream);
                    }
                }
            }
        }
        return { streams: streams, genres: genres };
    }

    async getJson(link){
        logger.trace("getJson() => Entering");
        logger.debug("getJson() => link: " + link);
        const loaded = await utils.fetchDataResult(link, false);
        const httpStatus = classifyReshetHttp(loaded);
        if (httpStatus.kind !== "ok") {
            const error = new Error(
                httpStatus.kind === "removed" ? `Page not found for ${link}` : `Failed to fetch ${link} (${httpStatus.reason})`
            );
            error.reshetKind = httpStatus.kind;
            error.statusCode = loaded && loaded.error && (loaded.error.statusCode || (loaded.error.response && loaded.error.response.status));
            throw error;
        }
        var retPage = loaded.doc;
        var script = retPage && typeof retPage.querySelector === "function"
            ? retPage.querySelector("script#__NEXT_DATA__")
            : null;
        if (!script || script.text == null) {
            const error = new Error(`Listing page had no __NEXT_DATA__ at ${link}`);
            error.reshetKind = "transient";
            throw error;
        }
        var retJson = JSON.parse(script.text);
        logger.trace("getJson() => JSON: " + retJson);
        return retJson;
    }

    _reshetSeriesId(pageLink) {
        if (!this._reshetIdClaims) this._reshetIdClaims = new Map();
        const link = normalizeSeriesLink(pageLink);
        const base = reshetSeriesId(pageLink);
        const claimed = this._reshetIdClaims.get(base);
        if (!claimed || claimed === link) {
            this._reshetIdClaims.set(base, link);
            return base;
        }
        const suffix = crypto.createHash("sha1").update(link || String(pageLink)).digest("hex").slice(0, 8);
        const id = `${base}_${suffix}`;
        this._reshetIdClaims.set(id, link);
        return id;
    }

    setSeasonId(seasonName, seasonKey){
        if ((seasonName != undefined) &&(seasonName.startsWith("עונה "))){
            seasonName = seasonName.replace("עונה ","");
            return seasonName;
        } else {
            return seasonKey;
        }
    }
}


/**********************************************************
 * Module Exports
 **********************************************************/
module.exports = ReshetScraper;
module.exports.reshetSeriesId = reshetSeriesId;
module.exports.parseReshetGenreXml = parseReshetGenreXml;
module.exports.genresFromKalturaResponse = genresFromKalturaResponse;
module.exports.rankSeriesGenres = rankSeriesGenres;
module.exports.loadReshetExtraShows = loadReshetExtraShows;
module.exports.discoverReshetShows = discoverReshetShows;
module.exports.pageHasVodPlaylist = pageHasVodPlaylist;
module.exports.showSlugFromUrl = showSlugFromUrl;
module.exports.classifyReshetHttp = classifyReshetHttp;
module.exports.reshetDocumentStatus = reshetDocumentStatus;
module.exports.listingLooksComplete = listingLooksComplete;
module.exports.missingConfirmationCap = missingConfirmationCap;
module.exports.transientOutageLimit = transientOutageLimit;
module.exports.seriesIdFromLocation = seriesIdFromLocation;
module.exports.kalturaManifestUrl = kalturaManifestUrl;
module.exports.manifestTargetsFromPublished = manifestTargetsFromPublished;
module.exports.kalturaIdsFromDocument = kalturaIdsFromDocument;
module.exports.findProgramBlock = findProgramBlock;
module.exports.manifestVerdict = manifestVerdict;
module.exports.normalizeAlternateEpisode = normalizeAlternateEpisode;
module.exports.assignCurrentSeasonIds = assignCurrentSeasonIds;
module.exports.kalturaIdFromPublishedVideo = kalturaIdFromPublishedVideo;
module.exports.upgradeKalturaImageUrl = require("./reshetArtwork.js").upgradeKalturaImageUrl;
module.exports.upgradeReshetPosterUrl = upgradeReshetPosterUrl;
module.exports.upgradeReshetEpisodeImageUrl = upgradeReshetEpisodeImageUrl;
module.exports.episodeNumberFromTitle = require("./reshetEpisodeNumber.js").episodeNumberFromTitle;
module.exports.assignReshetEpisodeNumbers = assignReshetEpisodeNumbers;
module.exports.collectSeriesFromLeafPages = collectSeriesFromLeafPages;
module.exports.unmatchedLeafSeries = unmatchedLeafSeries;
