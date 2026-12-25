const utils = require("./utilities.js");
const {extractReleaseDate, DeltaTracker, updateDatabaseFromJSON} = require("./utilities.js");
const {
    LOG4JS,
    PODCASTS,
    KAN_BASE_URL,
    SCRAPER_CONFIG
} = require("./constants.js");
const BaseScraper = require("./BaseScraper.js");
const { rethrowIfKanBlocked } = require("./kanSession.js");
const { programIdFromUrl } = require("./kanMobileApi.js");
const { programForSeries, podcastVideosFromProgram } = require("./kanMobileCatalog.js");
const {
    ADULT_SUBTYPE,
    normalizePodcastTitle,
    parseKidsShowCards
} = require("./kanKidsPodcasts.js");

const log4js = require("log4js");
var logger = log4js.getLogger("KanPodcastsScraper");

class KanPodcastsScraper extends BaseScraper {

    constructor() {
        // Initialize BaseScraper with the scraper name
        super('KanPodcasts', { exportFilename: "stremio-kanpodcasts", databaseKey: 'kanpodcasts' });

        // Override the logger to use the specific name
        this.logger = logger;

        // Initialize KanPodcasts-specific properties
        this._kanPodcastsJSONObj = {};

        // Kids podcast titles discovered this run, so they stay out of this catalog.
        this._kidsTitles = null;
    }

    /**
     * Origin of a series page, so links on a kankids.org.il page are made
     * absolute against kankids.org.il and not kan.org.il.
     */
    baseUrlFor(pageUrl) {
        try {
            const { origin } = new URL(pageUrl);
            if (origin && origin !== "null") return origin;
        } catch (error) {
            // A relative or empty URL is a kan.org.il page.
        }
        return KAN_BASE_URL;
    }

    /**
     * Subtype published for this series by the previous run, "p" when the
     * catalog predates subtype or has no such series. null: no index.
     */
    publishedSubtype(seriesId) {
        const index = this._seriesIndex;
        if (!index || !index.byId) return null;
        const record = index.byId.get(String(seriesId));
        if (!record || !record.series) return null;
        return record.series.subtype || ADULT_SUBTYPE;
    }

    /**
     * Quick check for incremental mode - fetches only first page to decide if scraping is needed
     */
    async shouldScrapeSeriesQuickCheck(seriesId, title, pageUrl) {
        const state = this.getStateManager()?.getSeriesState(seriesId);
        if (!state) {
            logger.debug(`shouldScrapeSeriesQuickCheck => New series (no state): ${title}`);
            return true; // New series, always scrape
        }

        // Check if past force refresh period
        const config = { forceRefreshDays: 3 }; // KanPodcasts specific
        const daysSinceScrape = (Date.now() - new Date(state.last_scraped_at).getTime()) / (1000 * 60 * 60 * 24);
        if (daysSinceScrape > config.forceRefreshDays) {
            logger.debug(`shouldScrapeSeriesQuickCheck => ${title} past refresh threshold (${daysSinceScrape.toFixed(1)} days), will scrape`);
            return true;
        }

        try {
            // Fetch first page to get latest episode info
            const loaded = await this.fetchCatalogDocument(pageUrl, false);
            if (loaded.timeout) {
                this.noteFailedSeries({ id: seriesId, link: pageUrl, name: title });
                return false;
            }
            const firstPageDoc = loaded.doc;
            if (!firstPageDoc) {
                logger.warn(`shouldScrapeSeriesQuickCheck => Could not fetch page for ${title}, will scrape`);
                return true;
            }

            // Get first episode (latest)
            const firstEpisodeElem = firstPageDoc.querySelector("div.card.card-row");
            if (!firstEpisodeElem) {
                logger.debug(`shouldScrapeSeriesQuickCheck => No episodes found for ${title}, will scrape`);
                return true;
            }

            // Extract episode link for comparison
            const episodeLinkElem = firstEpisodeElem.querySelector("a.card-body");
            const episodeLink = episodeLinkElem?.getAttribute("href") || "";
            const fullEpisodeLink = episodeLink.startsWith("/") ? this.baseUrlFor(pageUrl) + episodeLink : episodeLink;

            // Compare with stored last_episode_id
            if (state.last_episode_id && state.last_episode_id === fullEpisodeLink) {
                logger.debug(`shouldScrapeSeriesQuickCheck => Latest episode unchanged for ${title}, skipping`);
                // Update the skip timestamp in state
                await this.updateSeriesState(seriesId, { name: title }, 'SKIP', 'Latest episode unchanged');
                return false;
            }

            logger.debug(`shouldScrapeSeriesQuickCheck => Latest episode changed for ${title} (was: ${state.last_episode_id}, now: ${fullEpisodeLink})`);
            return true;
        } catch (error) {
            rethrowIfKanBlocked(error);
            logger.warn(`shouldScrapeSeriesQuickCheck => Error checking ${title}: ${error.message}, will scrape`);
            return true;
        }
    }

    /**
     * Main scraping logic - required by BaseScraper
     */
    async crawlContent() {
        // Kids podcasts are a separate scraper. Discover their titles so
        // this catalog does not publish the same shows a second time.
        this._kidsTitles = await this.discoverKidsTitles();
        await this.crawlPodcasts(PODCASTS.KAN_CATEGORIES, ADULT_SUBTYPE, "Podcasts");
    }

    async discoverKidsTitles() {
        try {
            const loaded = await this.fetchCatalogDocument(PODCASTS.KIDS_GET_RECOMMENDED_URL, false, {
                nodeId: PODCASTS.KIDS_LOBBY_NODE_ID,
                currentPageNumber: 0,
                itemsPerPage: 10000,
                componentItemsToSkip: 0,
                componentItemsToTake: 2147483647
            });
            if (!loaded.timeout && loaded.doc) {
                const shows = parseKidsShowCards(loaded.doc, { base: PODCASTS.KIDS_BASE_URL });
                if (shows.length > 0) {
                    logger.info(`discoverKidsTitles => ${shows.length} kids podcast titles will be left to kankidspodcasts`);
                    return new Set(shows.map((show) => normalizePodcastTitle(show.title)).filter(Boolean));
                }
            }
        } catch (error) {
            rethrowIfKanBlocked(error);
            logger.warn(`discoverKidsTitles => ${error.message}`);
        }
        const previous = [];
        if (this._seriesIndex && this._seriesIndex.byId) {
            for (const record of this._seriesIndex.byId.values()) {
                if (record && record.series && record.series.subtype === "h") {
                    previous.push(normalizePodcastTitle(record.series.name));
                }
            }
        }
        if (previous.length > 0) {
            logger.warn("discoverKidsTitles => Kids list unavailable; keeping previously tagged kids titles out of this catalog");
            return new Set(previous.filter(Boolean));
        }
        return null;
    }

    /**
     * Kids shows from the lobby (first 8) plus the "load more" endpoint,
     * page after page until a page adds nothing new.
     * @returns {Promise<Array|null>} shows, or null when the lobby or a
     * page could not be read. null keeps the previously published subtypes.
     */
    async discoverKidsShows() {
        try {
            const lobby = await this.fetchCatalogDocument(PODCASTS.KIDS_LOBBY_URL, false);
            if (lobby.timeout || !lobby.doc) {
                logger.warn("discoverKidsShows => Kids podcasts lobby not available, keeping published kids subtypes");
                return null;
            }
            const lists = [parseKidsShowCards(lobby.doc, { base: PODCASTS.KIDS_BASE_URL })];
            if (lists[0].length === 0) {
                logger.warn("discoverKidsShows => No shows on the kids lobby (page layout changed?), keeping published kids subtypes");
                return null;
            }

            let known = lists[0].length;
            for (let page = 1; page <= PODCASTS.KIDS_MAX_RECOMMENDED_PAGES; page++) {
                const loaded = await this.fetchCatalogDocument(PODCASTS.KIDS_GET_RECOMMENDED_URL, false, {
                    nodeId: PODCASTS.KIDS_LOBBY_NODE_ID,
                    currentPageNumber: page,
                    itemsPerPage: PODCASTS.KIDS_ITEMS_PER_PAGE,
                    componentItemsToSkip: 0,
                    componentItemsToTake: 2147483647
                });
                if (loaded.timeout || !loaded.doc) {
                    logger.warn(`discoverKidsShows => Page ${page} of the kids shows not available, keeping published kids subtypes`);
                    return null;
                }
                lists.push(parseKidsShowCards(loaded.doc, { base: PODCASTS.KIDS_BASE_URL }));
                const total = mergeKidsShows(...lists).length;
                if (total === known) break; // nothing new: the last page was empty
                known = total;
            }

            const shows = mergeKidsShows(...lists);
            logger.info(`discoverKidsShows => Found ${shows.length} kids shows`);
            return shows;
        } catch (error) {
            rethrowIfKanBlocked(error);
            logger.warn(`discoverKidsShows => ${error.message}, keeping published kids subtypes`);
            return null;
        }
    }

    /**
     * Scrape the kids shows that no Kan podcast series matches, from
     * kankids.org.il, as subtype "h".
     */
    async crawlUnmatchedKidsShows(kidsShows, adultSeries) {
        const { matched, unmatched } = matchKidsShows(
            kidsShows,
            adultSeries.map((series) => ({ id: series.id, title: series.title }))
        );
        logger.info(`crawlUnmatchedKidsShows => ${matched.length} kids shows match a Kan podcast, ${unmatched.length} do not`);
        if (unmatched.length === 0) return;

        await this.processBatch(
            unmatched,
            async (show) => this.processKidsOnlyShow(show),
            "podcast-series (kids only)"
        );
    }

    async processKidsOnlyShow(show) {
        const pageUrl = show.url;
        const stremioId = this.seriesIdFor(pageUrl, PODCASTS.SUBPREFIX_KIDS, show.title);
        logger.debug(`processKidsOnlyShow => ${show.title} (StremioID: ${stremioId})`);

        if (this.isIncrementalMode() && this.publishedSubtype(stremioId) === KIDS_SUBTYPE) {
            const shouldScrape = await this.shouldScrapeSeriesQuickCheck(stremioId, show.title, pageUrl);
            if (!shouldScrape) return null;
        }

        return this.scrapeAndStoreSeries({
            stremioId,
            title: show.title,
            description: show.description || "",
            pageUrl,
            programId: show.id,
            posterUrl: show.poster || "",
            subType: KIDS_SUBTYPE,
            type: "Podcasts",
            afterEpisodes: (episodes) => this.addKidsEpisodeDates(episodes)
        });
    }

    /**
     * Kids listing cards have no li.date-local. Read datePublished from the
     * newest episodes' JSON-LD (bounded, one request each) and order by it.
     */
    async addKidsEpisodeDates(episodes) {
        const limit = Math.min(episodes.length, PODCASTS.KIDS_DATE_LOOKUP_LIMIT);
        for (let i = 0; i < limit; i++) {
            const episode = episodes[i];
            if (episode.released || !episode.episodeLink) continue;
            try {
                const loaded = await this.fetchCatalogDocument(episode.episodeLink, false);
                if (loaded.timeout || !loaded.doc) continue;
                episode.released = extractDatePublished(loaded.doc);
            } catch (error) {
                rethrowIfKanBlocked(error);
                logger.debug(`addKidsEpisodeDates => ${episode.episodeLink}: ${error.message}`);
            }
        }
        // Dated episodes first, newest first. The undated tail keeps listing order.
        const time = (episode) => (episode.released ? new Date(episode.released).getTime() : 0);
        return episodes
            .map((episode, order) => ({ episode, order }))
            .sort((a, b) => (time(b.episode) - time(a.episode)) || (a.order - b.order))
            .map((entry) => entry.episode);
    }

    /**
     * Main method:
     * 1. Fetch all podcast series from mobile JSON API (paged).
     * 2. For each series, fetch its episodes (JSON, same API family).
     * 3. Build Stremio‑ready structure in memory.
     *
     * @param {string} categoryId - The category ID to fetch (regular or kids)
     * @param {string} subType - The subtype identifier ("p" for regular, "h" for kids)
     * @param {string} type - The content type (usually "series")
     * @returns {Promise<Array|null>} the series list, null when it could not be read
     */
    async crawlPodcasts(categoryId, subType, type){
        logger.trace(`crawlPodcasts => Entering (category: ${categoryId}, subType: ${subType})`);
        logger.debug(`crawlPodcasts => Fetching podcast series list for category ${categoryId}...`);

        let seriesList;

        try {
            seriesList = await this.getAllSeries(categoryId);
            logger.debug(`crawlPodcasts => Found ${seriesList.length} series.`);
        } catch (error) {
            logger.error(`crawlPodcasts => Error cannot get series list for category ${categoryId}:`, error);
            return null;
        }

        if (!Array.isArray(seriesList) || seriesList.length === 0) {
            logger.warn(`crawlPodcasts => No series returned from mobile API for category ${categoryId}`);
            return null;
        }

        // Filter out invalid series before processing
        const validSeriesList = seriesList.filter(series => {
            const pageUrl = series.link?.href?.replace('?app=true', '') || '';
            return series.id && !pageUrl.includes("kan88");
        });

        logger.info(`crawlPodcasts => Processing ${validSeriesList.length} valid series (filtered ${seriesList.length - validSeriesList.length})`);

        // Process series using batch processor
        await this.processBatch(
            validSeriesList,
            async (series) => {
                return await this.processOneSeries(series, subType, type);
            },
            `podcast-series (${subType})`
        );

        logger.trace(`crawlPodcasts => Exiting (category: ${categoryId})`);
        return validSeriesList;
    }

    /**
     * Process a single podcast series (extracted from crawlPodcasts for batch processing)
     */
    async processOneSeries(series, subType, type) {
        const pageUrl = series.link?.href?.replace('?app=true', '') || '';
        const programId = series.id;
        const title = series.title;
        const description = series.description || "";

        // Reuse the published id when this URL has no numeric id.
        const stremioId = this.seriesIdFor(pageUrl, PODCASTS.SUBPREFIX, title);
        const podcastImageUrl = series.media_group?.[0]?.media_item?.[0]?.src || "";

        if (this._kidsTitles && this._kidsTitles.has(normalizePodcastTitle(title))) {
            logger.info(`processOneSeries => Skipping kids podcast ${title}; it belongs to kankidspodcasts`);
            return null;
        }

        logger.debug(`processOneSeries => Processing: ${title} (OriginalID: ${programId}, StremioID: ${stremioId}, subtype: ${subType})`);

        // In incremental mode, do a quick check first
        if (this.isIncrementalMode()) {
            const shouldScrape = await this.shouldScrapeSeriesQuickCheck(stremioId, title, pageUrl);
            if (!shouldScrape) {
                logger.debug(`processOneSeries => Skipping unchanged series: ${title}`);
                return null;
            }
        }

        return this.scrapeAndStoreSeries({
            stremioId,
            title,
            description,
            pageUrl,
            programId,
            posterUrl: podcastImageUrl,
            subType,
            type
        });
    }

    /**
     * Scrape one series' episode pages and add the series to the catalog.
     * @param {object} info - stremioId, title, description, pageUrl, programId,
     *   posterUrl, subType, type; afterEpisodes(episodes) may return a changed list.
     */
    async scrapeAndStoreSeries(info) {
        const { stremioId, title, description, pageUrl, programId, posterUrl, subType, type } = info;
        try {
            const previousVideos = (this._seriesIndex && this._seriesIndex.byId && this._seriesIndex.byId.get(String(stremioId))
                && this._seriesIndex.byId.get(String(stremioId)).series
                && this._seriesIndex.byId.get(String(stremioId)).series.meta
                && this._seriesIndex.byId.get(String(stremioId)).series.meta.videos) || [];
            const program = await programForSeries(pageUrl, programId || programIdFromUrl(pageUrl), previousVideos, logger);
            if (program) {
                const videosList = podcastVideosFromProgram(program, stremioId, previousVideos);
                if (videosList.length > 0) {
                    this.addToJsonObject(stremioId, title, pageUrl, posterUrl || videosList[0].thumbnail || "", description, [], videosList, subType, type);
                    await this.updateSeriesState(stremioId, {
                        name: title,
                        description,
                        poster: posterUrl,
                        videoCount: videosList.length,
                        latestEpisodeDate: videosList[0] && videosList[0].released,
                        lastEpisodeId: videosList[0] && videosList[0].episodeLink
                    }, "SCRAPE");
                    return { stremioId, title, episodeCount: videosList.length };
                }
            }
            const episodeResult = await this.getEpisodes(programId, pageUrl);
            if (episodeResult && episodeResult.failed) {
                this.noteFailedSeries({ id: stremioId, link: pageUrl, name: title });
                return null;
            }
            let episodes = Array.isArray(episodeResult) ? episodeResult : [];
            if (episodes.length > 0 && typeof info.afterEpisodes === "function") {
                episodes = (await info.afterEpisodes(episodes)) || episodes;
            }
            const podcastImageUrl = posterUrl || episodes.find((ep) => ep.thumbnail)?.thumbnail || "";

            if (episodes.length > 0) {
                logger.debug(`processOneSeries => Found ${episodes.length} episodes for ${title}`);

                // Convert episodes to videos format expected by Stremio
                // Episode numbering: newest episode = highest number
                // Streams are empty - resolved on-demand by the addon
                const videosList = episodes.map((ep, index) => {
                    const episodeNo = episodes.length - index;
                    const episodeId = `${stremioId}:1:${episodeNo}`;

                    // Create unique title: include episode number to avoid duplicates
                    // If original title already includes "Episode X", prepend the number
                    // Otherwise, add "Episode X" prefix
                    let uniqueTitle = ep.title;
                    if (!uniqueTitle.match(/^פרק \d+/)) {
                        uniqueTitle = `פרק ${episodeNo}: ${uniqueTitle}`;
                    }

                    return {
                        id: episodeId,
                        title: uniqueTitle,
                        name: uniqueTitle,
                        season: 1,
                        episode: episodeNo,
                        description: ep.description,
                        thumbnail: ep.thumbnail,
                        released: ep.released,
                        episodeLink: ep.episodeLink,
                        streams: [] // Resolved on-demand by the addon
                    };
                });

                this.addToJsonObject(
                    stremioId,
                    title,
                    pageUrl,
                    podcastImageUrl,
                    description,
                    [],
                    videosList,
                    subType,
                    type
                );

                // Update state after successful processing
                const latestEpisode = episodes[0]; // Sorted newest first
                const stateData = {
                    name: title,
                    description: description,
                    poster: podcastImageUrl,
                    videoCount: episodes.length,
                    latestEpisodeDate: latestEpisode?.released || null,
                    lastEpisodeId: latestEpisode?.episodeLink || null
                };
                await this.updateSeriesState(stremioId, stateData, 'SCRAPE');

                return { stremioId, title, episodeCount: episodes.length };
            } else {
                logger.warn(`processOneSeries => No episodes found for ${title}`);
                return null;
            }
        } catch (error) {
            rethrowIfKanBlocked(error);
            logger.error(`processOneSeries => Error processing ${title}:`, error.message);
            return null;
        }
    }

    /**
    * Replicates GetRadioSeriesList logic: fetches all series entries.
    * Uses chunks of 200 as seen in the Python code.
    */
    async getAllSeries(categoryId) {
        let allEntries = [];
        let from = 1;
        let hasMore = true;
        const chunkSize = 200;

        logger.info(`getAllSeries => Starting fetch for category ${categoryId}`);

        while (hasMore) {
            logger.debug(`getAllSeries => Fetching from=${from}`);

            const loaded = await this.fetchCatalogDocument(
                PODCASTS.BASE_MOB_API,
                true,
                { id: categoryId, from: from },
                { 'User-Agent': PODCASTS.USER_AGENT }
            );
            if (loaded.timeout) {
                this.noteListingIncomplete(PODCASTS.BASE_MOB_API);
                break;
            }
            const response = loaded.doc;

            if (!response) {
                logger.warn("getAllSeries => Null response, stopping pagination");
                break;
            }

            const entries = response.entry || [];

            if (!Array.isArray(entries) || entries.length === 0) {
                logger.debug("getAllSeries => No more entries, stopping");
                hasMore = false;
                break;
            }

            logger.debug(`getAllSeries => Got ${entries.length} entries in this batch`);

            // Filter out duplicates based on ID before adding
            const newEntries = entries.filter(entry =>
                !allEntries.some(existing => existing.id === entry.id)
            );

            logger.debug(`getAllSeries => ${newEntries.length} new unique entries (filtered ${entries.length - newEntries.length} duplicates)`);

            allEntries = allEntries.concat(newEntries);

            // Stop if we got fewer entries than chunk size (last page)
            if (entries.length < chunkSize) {
                logger.debug(`getAllSeries => Last page reached (got ${entries.length} < ${chunkSize})`);
                hasMore = false;
            } else {
                from += chunkSize;
            }
        }

        logger.info(`getAllSeries => Accumulated ${allEntries.length} unique series entries for category ${categoryId}`);
        return allEntries;
    }

    /**
     * getEpisodes: Scrape HTML page with pagination support
     * NOTE: Kan website uses JavaScript for pagination, so raw HTTP requests
     * may return duplicate content. We detect and handle this by tracking unique episodes.
     */
    async getEpisodes(programId, pageUrl = null) {
        logger.trace(`getEpisodes => Entering (programId=${programId}, pageUrl=${pageUrl})`);

        if (!pageUrl) {
            logger.warn(`getEpisodes => No pageUrl provided, cannot fetch episodes`);
            return [];
        }

        logger.debug(`getEpisodes => Scraping episodes from: ${pageUrl}`);

        try {
            const baseUrl = this.baseUrlFor(pageUrl);
            const allEpisodes = [];
            const seenEpisodeLinks = new Set(); // Track unique episodes to detect duplicates

            // STEP 1: Fetch first page and detect total pages
            const firstLoaded = await this.fetchCatalogDocument(pageUrl, false);
            if (firstLoaded.timeout) {
                logger.error(`getEpisodes => Timed out on the first page: ${pageUrl}`);
                return { failed: true };
            }
            const firstPageDoc = firstLoaded.doc;
            if (!firstPageDoc) {
                logger.error(`getEpisodes => Could not fetch first page: ${pageUrl}`);
                return [];
            }

            // Detect total number of pages
            const lastPageElement = firstPageDoc.querySelector('li[class*="pagination-page__item"][title*="Last page"]');
            const totalPages = lastPageElement ? parseInt(lastPageElement.getAttribute('data-num')) : 1;

            logger.debug(`getEpisodes => Detected ${totalPages} pages for podcast`);

            // Safety limit: Kan podcasts rarely have more than 50 actual pages of unique content
            // If pagination claims more, it's likely a JS-rendered pagination bug
            const maxPages = Math.min(totalPages, 100);

            // STEP 2: Parse all pages
            for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
                logger.debug(`getEpisodes => Parsing page ${pageNum}/${maxPages}`);

                let pageDoc = firstPageDoc;

                // Fetch additional pages (skip first page as we already have it)
                if (pageNum > 1) {
                    const pageUrl_withParams = `${pageUrl}?page=${pageNum}`;
                    logger.trace(`getEpisodes => Fetching: ${pageUrl_withParams}`);

                    const pageLoaded = await this.fetchCatalogDocument(pageUrl_withParams, false);
                    if (pageLoaded.timeout) {
                        logger.error(`getEpisodes => Timed out on page ${pageNum}: ${pageUrl_withParams}`);
                        return { failed: true };
                    }
                    pageDoc = pageLoaded.doc;
                    if (!pageDoc) {
                        logger.warn(`getEpisodes => Could not fetch page ${pageNum}, skipping`);
                        continue;
                    }
                }

                // Parse episodes on this page
                const episodeElements = pageDoc.querySelectorAll("div.card.card-row");
                logger.debug(`getEpisodes => Found ${episodeElements.length} episodes on page ${pageNum}`);

                let newEpisodesOnPage = 0;
                let duplicateEpisodesOnPage = 0;

                for (const episodeElem of episodeElements) {
                    try {
                        const episode = await this.parseEpisodeElement(episodeElem, programId, baseUrl);
                        if (episode) {
                            // Check if this episode is already in our list (by episodeLink)
                            if (seenEpisodeLinks.has(episode.episodeLink)) {
                                duplicateEpisodesOnPage++;
                                logger.trace(`getEpisodes => Skipping duplicate episode: ${episode.title}`);
                                continue;
                            }

                            seenEpisodeLinks.add(episode.episodeLink);
                            allEpisodes.push(episode);
                            newEpisodesOnPage++;
                            logger.trace(`Added: ${episode.title}`);
                        }
                    } catch (error) {
                        logger.warn(`getEpisodes => Error parsing episode element:`, error.message);
                    }
                }

                logger.debug(`getEpisodes => Page ${pageNum}: ${newEpisodesOnPage} new, ${duplicateEpisodesOnPage} duplicates`);

                // If this page has NO new episodes (all duplicates), pagination is broken
                // or we've reached the end. Stop pagination.
                if (pageNum > 1 && newEpisodesOnPage === 0 && duplicateEpisodesOnPage > 0) {
                    logger.warn(`getEpisodes => Page ${pageNum} has no new episodes (all duplicates). Stopping pagination early.`);
                    break;
                }

                // If we've seen more than 100 consecutive pages with NO new episodes, something is wrong
                // This handles cases where the pagination element claims many pages but content repeats
                if (pageNum > 10 && newEpisodesOnPage === 0) {
                    logger.warn(`getEpisodes => No new episodes for multiple pages. Stopping pagination.`);
                    break;
                }
            }

            logger.info(`getEpisodes => Successfully parsed ${allEpisodes.length} unique episodes`);

            // Sort episodes by release date (newest first)
            allEpisodes.sort((a, b) => {
                const dateA = a.released ? new Date(a.released).getTime() : 0;
                const dateB = b.released ? new Date(b.released).getTime() : 0;
                return dateB - dateA; // Descending (newest first)
            });

            logger.debug(`getEpisodes => Episodes sorted by release date (newest first)`);
            return allEpisodes;

        } catch (error) {
            rethrowIfKanBlocked(error);
            logger.error(`getEpisodes => Error:`, error.message);
            return [];
        }
    }

    /**
     * Parse a single episode card element
     * NOTE: Stream URLs are NOT fetched during scraping to avoid Cloudflare rate limiting.
     * The episodeLink is stored and streams are resolved on-demand when user plays.
     */
    async parseEpisodeElement(episodeElem, programId, baseUrl = KAN_BASE_URL) {
        logger.trace(`parseEpisodeElement => Parsing episode element`);

        try {
            // Extract episode link
            const episodeLinkElem = episodeElem.querySelector("a.card-body");
            if (!episodeLinkElem) {
                logger.debug(`parseEpisodeElement => No card-body link found`);
                return null;
            }

            let episodeLink = episodeLinkElem.getAttribute("href");
            if (!episodeLink) {
                logger.debug(`parseEpisodeElement => No href found`);
                return null;
            }

            // Make link absolute
            if (episodeLink.startsWith("/")) {
                episodeLink = baseUrl + episodeLink;
            }

            // Extract title - titles are in h3 elements
            const titleElem = episodeElem.querySelector("h3");
            let episodeTitle = "Unknown";
            if (titleElem) {
                try {
                    // h3 contains title followed by description, extract just the title
                    const fullText = titleElem.text.trim();
                    // The title is usually the first line or first few words
                    // Look for common patterns to extract just the title
                    const lines = fullText.split('\n').map(l => l.trim()).filter(l => l);
                    if (lines.length > 0) {
                        // Take the first line as the title
                        episodeTitle = lines[0].replace(/^פרק \d+:\s*/, '').trim() || "Unknown";
                    } else {
                        episodeTitle = fullText.replace(/^פרק \d+:\s*/, '').trim() || "Unknown";
                    }
                } catch {
                    episodeTitle = "Unknown";
                }
            }

            // Extract image
            const imgElem = episodeElem.querySelector("img.img-full");
            const episodeImgUrl = imgElem
                ? utils.getImageFromUrl(imgElem.getAttribute("src"), baseUrl === PODCASTS.KIDS_BASE_URL ? "k" : "p")
                : "";

            // Extract description
            const descElem = episodeElem.querySelector("div.description");
            let episodeDescription = "";
            if (descElem) {
                try {
                    episodeDescription = descElem.text.trim();
                } catch {
                    episodeDescription = "";
                }
            }

            // Extract release date
            let released = "";
            const dateElem = episodeElem.querySelector("li.date-local");
            if (dateElem) {
                const dateUtc = dateElem.getAttribute("data-date-utc");
                if (dateUtc) {
                    const date = new Date(dateUtc);
                    released = isNaN(date.getTime()) ? "" : date.toISOString();
                }
            }

            // Store episodeLink for on-demand stream resolution (no fetch needed here)
            logger.debug(`parseEpisodeElement => ✓ ${episodeTitle} (stream on-demand from: ${episodeLink})`);

            return {
                title: episodeTitle,
                description: episodeDescription,
                thumbnail: episodeImgUrl,
                released: released,
                episodeLink: episodeLink,
                streamUrl: "" // Resolved on-demand by the addon
            };

        } catch (error) {
            logger.error(`parseEpisodeElement => Error:`, error.message);
            return null;
        }
    }
}

/**********************************************************
 * Module Exports
 **********************************************************/
module.exports = KanPodcastsScraper;
