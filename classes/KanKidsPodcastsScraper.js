/**
 * Kan Kids podcasts as their own catalog.
 *
 * Show list: the Umbraco RecommendedPodcast endpoint with a large page
 * size returns every kids show in one HTML fragment. The lobby page and
 * the old paged load-more endpoint stay as fallbacks.
 *
 * Episodes: mobapi program feed for the kids program id, then the matching
 * Kan podcast program id, then the HTML show page.
 *
 * Series ids stay the ones already published for these shows
 * (il_kan_podcasts_<id> when the show was previously in kanpodcasts).
 * A kids-only show keeps il_kan_kidspodcasts_<kidsId>.
 */

const BaseScraper = require("./BaseScraper.js");
const { PODCASTS } = require("./constants.js");
const { rethrowIfKanBlocked } = require("./kanSession.js");
const { loadPreviousCatalog } = require("./catalogGate.js");
const {
    KIDS_SUBTYPE,
    parseKidsShowCards,
    mergeKidsShows,
    matchKidsShows,
    normalizePodcastTitle
} = require("./kanKidsPodcasts.js");
const { programForSeries, podcastVideosFromProgram } = require("./kanMobileCatalog.js");
const KanPodcastsScraper = require("./KanPodcastsScraper.js");

const log4js = require("log4js");
const logger = log4js.getLogger("KanKidsPodcastsScraper");

const CATALOG_SUBTYPE = KIDS_SUBTYPE;

class KanKidsPodcastsScraper extends BaseScraper {
    constructor() {
        super("KanKidsPodcasts", {
            exportFilename: "stremio-kankidspodcasts",
            databaseKey: "kankidspodcasts"
        });
        this.logger = logger;
        this._adultPodcasts = [];
        this._previousPodcastIdsByTitle = new Map();
    }

    async crawlContent() {
        await this.loadPreviousPodcastIds();
        this._adultPodcasts = await this.loadAdultPodcastIndex();
        const shows = await this.discoverKidsShows();
        if (!shows || shows.length === 0) {
            throw new Error("Kan Kids podcasts list did not load");
        }
        logger.info(`crawlContent => ${shows.length} kids podcast shows`);
        await this.processBatch(
            shows,
            async (show) => this.processOneShow(show),
            "kids-podcast-series"
        );
    }

    async loadPreviousPodcastIds() {
        this._previousPodcastIdsByTitle = new Map();
        try {
            const previous = await loadPreviousCatalog("stremio-kanpodcasts", { logger, remote: false });
            const data = previous && previous.data;
            if (!data) return;
            for (const series of Object.values(data)) {
                if (!series || series.subtype !== "h") continue;
                const key = normalizePodcastTitle(series.name);
                if (key && series.id) this._previousPodcastIdsByTitle.set(key, series.id);
            }
        } catch (error) {
            logger.warn(`loadPreviousPodcastIds => ${error.message}`);
        }
    }

    async loadAdultPodcastIndex() {
        const helper = new KanPodcastsScraper();
        helper.fetchCatalogDocument = this.fetchCatalogDocument.bind(this);
        try {
            const list = await helper.getAllSeries(PODCASTS.KAN_CATEGORIES);
            return (list || []).map((entry) => ({
                id: String(entry.id),
                title: entry.title,
                url: (entry.link && entry.link.href ? entry.link.href : "").replace("?app=true", ""),
                poster: entry.media_group && entry.media_group[0] && entry.media_group[0].media_item
                    && entry.media_group[0].media_item[0]
                    ? String(entry.media_group[0].media_item[0].src || "").split("?")[0]
                    : ""
            }));
        } catch (error) {
            logger.warn(`loadAdultPodcastIndex => ${error.message}`);
            return [];
        }
    }

    async discoverKidsShows() {
        try {
            const all = await this.fetchCatalogDocument(PODCASTS.KIDS_GET_RECOMMENDED_URL, false, {
                nodeId: PODCASTS.KIDS_LOBBY_NODE_ID,
                currentPageNumber: 0,
                itemsPerPage: 10000,
                componentItemsToSkip: 0,
                componentItemsToTake: 2147483647
            });
            if (!all.timeout && all.doc) {
                const shows = parseKidsShowCards(all.doc, { base: PODCASTS.KIDS_BASE_URL });
                if (shows.length > 0) {
                    logger.info(`discoverKidsShows => Umbraco endpoint listed ${shows.length} shows`);
                    return shows;
                }
            }
        } catch (error) {
            rethrowIfKanBlocked(error);
            logger.warn(`discoverKidsShows => Umbraco endpoint failed: ${error.message}`);
        }
        return this.discoverKidsShowsFromLobby();
    }

    async discoverKidsShowsFromLobby() {
        const lobby = await this.fetchCatalogDocument(PODCASTS.KIDS_LOBBY_URL, false);
        if (lobby.timeout || !lobby.doc) return null;
        const lists = [parseKidsShowCards(lobby.doc, { base: PODCASTS.KIDS_BASE_URL })];
        if (lists[0].length === 0) return null;
        let known = lists[0].length;
        for (let page = 1; page <= PODCASTS.KIDS_MAX_RECOMMENDED_PAGES; page++) {
            const loaded = await this.fetchCatalogDocument(PODCASTS.KIDS_GET_RECOMMENDED_URL, false, {
                nodeId: PODCASTS.KIDS_LOBBY_NODE_ID,
                currentPageNumber: page,
                itemsPerPage: PODCASTS.KIDS_ITEMS_PER_PAGE,
                componentItemsToSkip: 0,
                componentItemsToTake: 2147483647
            });
            if (loaded.timeout || !loaded.doc) break;
            lists.push(parseKidsShowCards(loaded.doc, { base: PODCASTS.KIDS_BASE_URL }));
            const total = mergeKidsShows(...lists).length;
            if (total === known) break;
            known = total;
        }
        return mergeKidsShows(...lists);
    }

    seriesIdentity(show) {
        const titleKey = normalizePodcastTitle(show.title);
        const previousKidsId = this.seriesIdFor(show.url, PODCASTS.SUBPREFIX_KIDS, show.title);
        if (this._seriesIndex && this._seriesIndex.byId && this._seriesIndex.byId.has(previousKidsId)) {
            return { id: previousKidsId, pageUrl: show.url, programId: show.id };
        }
        const previousPodcastId = this._previousPodcastIdsByTitle.get(titleKey);
        const matched = matchKidsShows([show], this._adultPodcasts);
        const adult = matched.matched[0] && this._adultPodcasts.find((row) => row.id === matched.matched[0].adultIds[0]);
        if (previousPodcastId) {
            return {
                id: previousPodcastId,
                pageUrl: adult && adult.url ? adult.url : show.url,
                programId: adult ? adult.id : show.id,
                fallbackProgramId: show.id
            };
        }
        if (adult) {
            return {
                id: this.seriesIdFor(adult.url, PODCASTS.SUBPREFIX, adult.title),
                pageUrl: adult.url,
                programId: adult.id,
                fallbackProgramId: show.id,
                poster: adult.poster
            };
        }
        return { id: previousKidsId, pageUrl: show.url, programId: show.id };
    }

    async processOneShow(show) {
        const identity = this.seriesIdentity(show);
        const previousVideos = (this._seriesIndex && this._seriesIndex.byId.get(identity.id)
            && this._seriesIndex.byId.get(identity.id).series
            && this._seriesIndex.byId.get(identity.id).series.meta
            && this._seriesIndex.byId.get(identity.id).series.meta.videos) || [];
        let program = await programForSeries(identity.pageUrl, identity.programId, previousVideos, logger);
        if (!program && identity.fallbackProgramId && identity.fallbackProgramId !== identity.programId) {
            program = await programForSeries(show.url, identity.fallbackProgramId, previousVideos, logger);
        }
        if (program) {
            const videos = podcastVideosFromProgram(program, identity.id, previousVideos);
            if (videos.length > 0) {
                this.addToJsonObject(
                    identity.id,
                    show.title,
                    identity.pageUrl,
                    show.poster || identity.poster || videos[0].thumbnail || "",
                    show.description || "",
                    [],
                    videos,
                    CATALOG_SUBTYPE,
                    "Podcasts"
                );
                return { id: identity.id, title: show.title };
            }
        }
        return this.scrapeShowPage(show, identity);
    }

    async scrapeShowPage(show, identity) {
        const helper = new KanPodcastsScraper();
        helper.fetchCatalogDocument = this.fetchCatalogDocument.bind(this);
        const episodes = await helper.getEpisodes(show.id, show.url);
        if (!Array.isArray(episodes) || episodes.length === 0) {
            logger.warn(`scrapeShowPage => No episodes for ${show.title}`);
            return null;
        }
        const videos = episodes.map((episode, index) => {
            const episodeNo = episodes.length - index;
            let uniqueTitle = episode.title;
            if (!/^פרק \d+/.test(uniqueTitle)) uniqueTitle = `פרק ${episodeNo}: ${uniqueTitle}`;
            return {
                id: `${identity.id}:1:${episodeNo}`,
                title: uniqueTitle,
                name: uniqueTitle,
                season: 1,
                episode: episodeNo,
                description: episode.description,
                thumbnail: episode.thumbnail,
                released: episode.released,
                episodeLink: episode.episodeLink,
                streams: []
            };
        });
        this.addToJsonObject(
            identity.id,
            show.title,
            identity.pageUrl,
            show.poster || "",
            show.description || "",
            [],
            videos,
            CATALOG_SUBTYPE,
            "Podcasts"
        );
        return { id: identity.id, title: show.title };
    }
}

module.exports = KanKidsPodcastsScraper;
module.exports.CATALOG_SUBTYPE = CATALOG_SUBTYPE;
