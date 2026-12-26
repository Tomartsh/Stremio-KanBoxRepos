const {
    LOG4JS,
    SCRAPER_CONFIG,
    WRITE_TO_GITHUB,
    UPDATE_DATABASE,
    INCREMENTAL_SCRAPING
} = require("./constants.js");
const { DeltaTracker, updateDatabaseFromJSON } = require("./utilities.js");
const { CircuitBreaker, RateLimiter } = require("./ScraperHelpers.js");
const { bindKanRun, getKanRunState, assertKanOpen, rethrowIfKanBlocked, KanBudgetError } = require("./kanSession.js");
const { pacingKeyFor, resolvePacing, formatPacing, PACING_SCRAPERS } = require("./pacing.js");
const { acquireScraperLock, releaseScraperLock, formatSkipLine } = require("./scraperLock.js");
const {
    catalogIsComplete,
    measureCatalog,
    formatCatalogComparison,
    decidePublish,
    loadPreviousCatalog,
    loadPreviousCatalogCounts,
    recoverCatalogAfterBudget,
    shouldRecoverAfterBudget,
    restoreFailedFetches
} = require("./catalogGate.js");
const { buildSeriesIdentityIndex } = require("./seriesIdentity.js");
const {
    fullCatalogRefresh,
    streamUrlIsReusable,
    indexPublishedStreams,
    indexPublishedEpisodeDates
} = require("./publishedStreams.js");
const {
    tagEducationalStream,
    missingReleasedReport
} = require("./educationalRelease.js");
const StateManager = require("./StateManager.js");
const log4js = require("log4js");

// Configure log4js once globally (instead of per scraper)
log4js.configure({
    appenders: {
        out: { type: "stdout" },
        Stremio: {
            type: LOG4JS.TYPE,
            filename: LOG4JS.FILENAME,
            maxLogSize: LOG4JS.MAX_SIZE,
            backups: LOG4JS.BACKUP_FILES,
        }
    },
    categories: { default: { appenders: ['Stremio', 'out'], level: LOG4JS.LEVEL } },
});

/**
 * A sitemap or Mobile API episode may carry `stream`. Only a non-empty
 * playable value should skip published-stream reuse and the page fetch.
 * An omitted key, `undefined`, `""`, or an object without a URL must fall
 * through so kids and teens can recover HLS from the published catalog
 * or the episode page.
 */
function episodeHasPlayableStream(episode) {
    if (!episode || !Object.prototype.hasOwnProperty.call(episode, "stream")) return false;
    const stream = episode.stream;
    if (typeof stream === "string") return stream.trim() !== "";
    if (stream && typeof stream === "object") {
        return typeof stream.url === "string" && stream.url.trim() !== "";
    }
    return false;
}

/**
 * BaseScraper - Abstract base class for all scrapers
 *
 * Provides common functionality:
 * - Batch processing with configurable parallel/sequential modes
 * - Configuration handling from SCRAPER_CONFIG
 * - Database update and JSON file writing
 * - Delta tracking for changes
 * - Standardized crawl() template
 *
 * Subclasses must implement:
 * - crawlContent() - Main scraping logic (abstract)
 * - getExportFilename() - Return filename for JSON output
 * - getDatabaseKey() - Return database key for updates
 */
class BaseScraper {
    constructor(scraperName, options = {}) {
        if (!scraperName) {
            throw new Error('scraperName is required');
        }

        this.scraperName = scraperName;
        this._jsonObj = {};
        this.isRunning = false;
        this.deltaTracker = new DeltaTracker();

        // Incremental scraping support
        this.stateManager = null;
        this.incrementalMode = false;
        this.scrapeMode = 'auto'; // 'auto', 'full', 'incremental', 'skip'

        // Load scraper-specific config or use defaults
        const config = SCRAPER_CONFIG[scraperName + 'Scraper'] || {};

        // Initialize circuit breaker and rate limiter for safer scraping
        this.circuitBreaker = new CircuitBreaker(
            config.circuitBreakerThreshold || 5,
            config.circuitBreakerTimeout || 60000
        );
        this.rateLimiter = new RateLimiter(
            config.requestsPerSecond || 2
        );
        this.config = {
            parallelFetching: config.parallelFetching ?? SCRAPER_CONFIG.DEFAULT_PARALLEL_FETCHING,
            batchSize: config.batchSize ?? SCRAPER_CONFIG.DEFAULT_BATCH_SIZE,
            delayBetweenBatches: config.delayBetweenBatches ?? SCRAPER_CONFIG.DEFAULT_DELAY_BETWEEN_BATCHES
        };

        // Initialize logger with scraper name
        this.logger = log4js.getLogger(scraperName);

        // Set export filename and database key from options if provided
        // Export filename - must be set by subclass (via options or setExportFilename)
        this._exportFilename = null;
        this._databaseKey = null;
        if (options.exportFilename) {
            this.setExportFilename(options.exportFilename);
        }
        if (options.databaseKey) {
            this.setDatabaseKey(options.databaseKey);
        }

        this._failedSeries = [];
        this._confirmedRemovals = [];
        this._listingIncomplete = false;
        this._seriesIndex = null;
        this._publishedStreams = null;
        this._publishedEpisodeDates = null;
        this._previousCatalogResolved = false;

        this.logger.info(`${scraperName} initialized - Parallel: ${this.config.parallelFetching}, Batch size: ${this.config.batchSize}`);
    }

    /**
     * Template method for the main crawl operation
     * Subclasses should override crawlContent() for specific logic
     * @param {boolean} isDoWriteFile - Whether to write JSON file
     * @param {string} mode - Scraping mode: 'auto', 'full', 'incremental', 'skip'
     */
    async crawl(isDoWriteFile = false, mode = 'auto') {
        const pacingKey = pacingKeyFor(this.scraperName);
        const pacing = resolvePacing(pacingKey, this.pacingOverrides || {});
        this.pacing = pacing;
        this.logger.info(`${this.scraperName} pacing: ${formatPacing(pacing)}`);

        let lock = null;
        if (this.lockEnabled !== false && PACING_SCRAPERS.includes(pacingKey)) {
            lock = acquireScraperLock(pacingKey, {
                budgetMs: pacing.budgetMs,
                lockDir: this.lockDir
            });
            if (!lock.acquired) {
                const decision = {
                    published: false,
                    skipped: true,
                    blocked: false,
                    status: "SKIPPED",
                    reason: `lock held by pid ${lock.holder && lock.holder.pid}`,
                    line: formatSkipLine(this.scraperName, lock),
                    series: 0,
                    videos: 0
                };
                this.logger.warn(decision.line);
                this.lastResult = decision;
                return decision;
            }
            this.logger.info(`${this.scraperName} lock acquired: ${lock.file}`);
        }

        this.scrapeMode = mode;
        this.incrementalMode = this.determineScrapeMode(mode);

        this.logger.info(`Started Crawling (Mode: ${this.incrementalMode ? 'INCREMENTAL' : 'FULL'})`);
        this.isRunning = true;
        this.deltaTracker.clear();
        this.catalogIsComplete = catalogIsComplete(this.scraperName, this.incrementalMode);

        try {
            return await bindKanRun(() => this._crawlAndMaybePublish(isDoWriteFile), pacing);
        } finally {
            if (lock) releaseScraperLock(lock);
        }
    }

    /**
     * Scrape, then publish only when the catalog is safe to replace the
     * previous ZIP and Supabase rows.
     */
    async _crawlAndMaybePublish(isDoWriteFile) {
        // Initialize state manager if incremental mode
        if (this.incrementalMode) {
            await this.initializeStateManager();
        }
        await this.loadSeriesIdentityIndex();

        let scrapeError = null;
        try {
            await this.crawlContent();
        } catch (error) {
            scrapeError = error;
            this.logger.error(`${this.scraperName} scraping failed: ${error.message}`);
            if (error.stack) this.logger.error(error.stack);
        }

        this.logger.info("Done Crawling");
        this.logger.info("Delta Summary:", JSON.stringify(this.deltaTracker.getSummary()));

        const runState = getKanRunState() || {};
        const allowEmpty = process.env.ALLOW_EMPTY_PUBLISH === "true";
        const blocked = !!(runState.blocked || runState.http403 > 0);
        if (!scrapeError && runState.budgetExhausted) {
            scrapeError = new KanBudgetError(runState.reason || "time budget exhausted");
        }
        if (shouldRecoverAfterBudget({ scrapeError, blocked, http403: runState.http403 || 0 })) {
            const recovered = await this.mergeWithPreviousAfterBudget();
            if (recovered) {
                this._jsonObj = recovered.data;
                this.logger.warn(
                    `${this.scraperName} => Time budget exhausted. Merged this run with the previous catalog ` +
                    `(${recovered.counts.series} series, ${recovered.counts.videos} videos). The video-count gate still applies.`
                );
                scrapeError = null;
            }
        } else if (!scrapeError && !blocked && this._needsFailedFetchRestore()) {
            const restored = await this.restoreEpisodesAfterFailedFetches();
            if (restored) {
                this._jsonObj = restored.data;
                this.logger.warn(
                    `${this.scraperName} => Kept ${restored.restored} series from the previous catalog after a page timeout. ` +
                    `A series that loads with fewer episodes, or that is missing from a listing that did load, is not filled back in.`
                );
            }
        }
        if (this._listingIncomplete) this._confirmedRemovals = [];
        let counts = measureCatalog(this._jsonObj);
        let previous = null;
        if (!scrapeError && !blocked && counts.series > 0) {
            previous = await this.loadPreviousCounts();
        }
        this.logger.info(formatCatalogComparison(this.scraperName, counts, previous));

        // updateFromJSON deletes every existing row for this scraper, then
        // inserts whatever this run produced. A blocked run, an empty run,
        // or a catalog whose video count fell below 85% of the previous
        // publish must leave the ZIP and the rows unchanged.
        const decision = decidePublish({
            scraperName: this.scraperName,
            exportFilename: this.getExportFilename(),
            scrapeError,
            counts,
            previous,
            blocked,
            http403: runState.http403 || 0,
            allowEmpty,
            catalogComplete: this.catalogIsComplete,
            confirmedRemovals: this._confirmedRemovals || []
        });
        decision.series = counts.series;
        decision.videos = counts.videos;

        if (decision.seriesDrops && decision.seriesDrops.length > 0) {
            const listed = decision.seriesDrops.slice(0, 15).map((drop) => {
                return `${drop.name} ${drop.previous}->${drop.current}`;
            }).join(", ");
            this.logger.warn(
                `${this.scraperName} => ${decision.seriesDrops.length} series have fewer videos than the published catalog: ${listed}`
            );
        }

        if (!decision.published) {
            this.logger.error(decision.line);
            this.isRunning = false;
            this.lastResult = decision;
            return decision;
        }

        if (decision.waivedRemovals && decision.waivedRemovals.length > 0) {
            const listed = decision.waivedRemovals.slice(0, 15).map((drop) => {
                return `${drop.name} ${drop.previous}->${drop.current}`;
            }).join(", ");
            this.logger.info(
                `${this.scraperName} => Publishing without ${decision.waivedRemovals.length} confirmed removals: ${listed}`
            );
        }

        this.logMissingReleased();

        // Handle output
        if (WRITE_TO_GITHUB || UPDATE_DATABASE) {
            if (WRITE_TO_GITHUB) {
                this.logger.info("crawl => writing JSON file to GitHub");
                this.writeJSON();
            }

            if (UPDATE_DATABASE) {
                this.logger.info("crawl => updating database in bulk");
                await this.updateDatabase();
            }
        } else if (isDoWriteFile) {
            this.logger.info("crawl => writing JSON file");
            this.writeJSON();
        }

        this.isRunning = false;
        this.logger.info("crawl => Exiting");
        this.lastResult = decision;
        return decision;
    }

    /**
     * Abstract method - subclasses must implement
     * This contains the main scraping logic for each scraper
     */
    async crawlContent() {
        throw new Error(`${this.scraperName}: crawlContent() must be implemented by subclass`);
    }

    /**
     * Abstract method - subclasses must implement
     * Returns the filename for JSON output (without extension)
     */
    getExportFilename() {
        if (!this._exportFilename) {
            throw new Error(`${this.scraperName}: getExportFilename() must be implemented by subclass`);
        }
        return this._exportFilename;
    }

    /**
     * Set the export filename (called by subclass)
     */
    setExportFilename(filename) {
        this._exportFilename = filename;
    }

    /**
     * Abstract method - subclasses must implement
     * Returns the database key for updates
     */
    getDatabaseKey() {
        if (!this._databaseKey) {
            throw new Error(`${this.scraperName}: getDatabaseKey() must be implemented by subclass`);
        }
        return this._databaseKey;
    }

    /**
     * Set the database key (called by subclass)
     */
    setDatabaseKey(key) {
        this._databaseKey = key;
    }

    /**
     * Helper method to process items in batches with detailed logging
     * @param {Array} items - Array of items to process
     * @param {Function} processor - Async function to process each item
     * @param {String} itemType - Description of item type for logging (e.g., "series", "episodes")
     * @returns {Promise<Array>} - Results from all processed items
     */
    async processBatch(items, processor, itemType = "items") {
        if (!this.config.parallelFetching) {
            // Sequential processing (original behavior)
            this.logger.info(`[${itemType}] Processing ${items.length} ${itemType} sequentially`);
            const results = [];
            for (let i = 0; i < items.length; i++) {
                const startTime = Date.now();
                this.logger.debug(`[${itemType}] Processing ${i + 1}/${items.length}`);
                try {
                    assertKanOpen();
                    const result = await processor(items[i], i);
                    const duration = Date.now() - startTime;
                    this.logger.debug(`[${itemType}] Completed ${i + 1}/${items.length} in ${duration}ms`);
                    results.push(result);
                } catch (error) {
                    this.logger.error(`[${itemType}] Failed ${i + 1}/${items.length}: ${error.message}`);
                    rethrowIfKanBlocked(error);
                    results.push(null);
                }
            }
            return results;
        }

        // Parallel batch processing
        const { batchSize, delayBetweenBatches } = this.config;
        const totalBatches = Math.ceil(items.length / batchSize);
        this.logger.info(`[${itemType}] Processing ${items.length} ${itemType} in ${totalBatches} batches (${batchSize} per batch)`);

        const allResults = [];

        for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
            const batchStart = batchIndex * batchSize;
            const batchEnd = Math.min(batchStart + batchSize, items.length);
            const batch = items.slice(batchStart, batchEnd);

            const batchNum = batchIndex + 1;
            const batchStartTime = Date.now();
            this.logger.info(`[${itemType}] Starting batch ${batchNum}/${totalBatches} (${itemType} ${batchStart + 1}-${batchEnd} of ${items.length})`);

            // Process batch in parallel
            const batchPromises = batch.map(async (item, indexInBatch) => {
                const globalIndex = batchStart + indexInBatch;
                const itemStartTime = Date.now();
                try {
                    assertKanOpen();
                    const result = await processor(item, globalIndex);
                    const itemDuration = Date.now() - itemStartTime;
                    this.logger.debug(`[${itemType}] ✓ Item ${globalIndex + 1}/${items.length} completed in ${itemDuration}ms`);
                    return { success: true, result, index: globalIndex };
                } catch (error) {
                    const itemDuration = Date.now() - itemStartTime;
                    this.logger.error(`[${itemType}] ✗ Item ${globalIndex + 1}/${items.length} failed after ${itemDuration}ms: ${error.message}`);
                    rethrowIfKanBlocked(error);
                    return { success: false, error, index: globalIndex };
                }
            });

            const batchResults = await Promise.all(batchPromises);
            const batchDuration = Date.now() - batchStartTime;
            const successCount = batchResults.filter(r => r.success).length;
            const failCount = batchResults.length - successCount;

            this.logger.info(`[${itemType}] Batch ${batchNum}/${totalBatches} completed: ${successCount}/${batch.length} successful, ${failCount} failed in ${batchDuration}ms`);

            allResults.push(...batchResults.map(r => r.result));

            // Delay between batches to avoid rate limiting (except after last batch)
            if (batchIndex < totalBatches - 1 && delayBetweenBatches > 0) {
                this.logger.debug(`[${itemType}] Waiting ${delayBetweenBatches}ms before next batch...`);
                await new Promise(resolve => setTimeout(resolve, delayBetweenBatches));
            }
        }

        const successfulResults = allResults.filter(r => r !== null && r !== undefined);
        this.logger.info(`[${itemType}] All batches completed: ${successfulResults.length}/${items.length} total successful`);

        return allResults;
    }

    /**
     * Add a series to the JSON object
     *
     * @param {string} id - Series ID
     * @param {string} seriesTitle - Series title
     * @param {string} seriesPage - URL to series page
     * @param {string} imgUrl - Poster/background image URL
     * @param {string} seriesDescription - Series description
     * @param {Array} genres - Array of genre strings
     * @param {Array} videosList - Array of video objects
     * @param {string} subType - Subtype identifier
     * @param {string} type - Content type (e.g., "series")
     * @param {Object} extraFields - Optional extra fields to add to the series object
     */
    addToJsonObject(id, seriesTitle, seriesPage, imgUrl, seriesDescription, genres, videosList, subType, type, extraFields = {}) {
        const seriesObj = {
            id: id,
            name: seriesTitle,
            link: seriesPage,
            type: type,
            subtype: subType,
            meta: {
                id: id,
                type: type,
                name: seriesTitle,
                link: seriesPage,
                background: imgUrl,
                poster: imgUrl,
                posterShape: "poster",
                logo: imgUrl,
                description: seriesDescription,
                genres: genres,
                videos: videosList
            }
        };

        // Merge any extra fields
        Object.assign(seriesObj, extraFields);
        if (Object.keys(extraFields).length > 0) {
            Object.assign(seriesObj.meta, extraFields);
        }

        this._jsonObj[id] = seriesObj;

        this.logger.info(`addToJsonObject => Added series, ID: ${id} Name: ${seriesTitle} Link: ${seriesPage} subtype: ${subType}`);
    }

    /**
     * Add a video to an existing series in the JSON object
     *
     * @param {string} key - Series ID
     * @param {string} episodeId - Episode ID
     * @param {string} name - Episode name
     * @param {number|string} seasonNo - Season number
     * @param {number|string} episodeNo - Episode number
     * @param {string} desc - Episode description
     * @param {string} thumb - Thumbnail URL
     * @param {string} episodeLink - URL to episode page
     * @param {string} released - Release date (ISO format)
     * @param {Array} streams - Array of stream objects
     */
    addVideoToMeta(key, episodeId, name, seasonNo, episodeNo, desc, thumb, episodeLink, released, streams) {
        const video = {
            id: episodeId,
            name: name,
            season: seasonNo,
            episode: episodeNo,
            description: desc,
            thumbnail: thumb,
            episodeLink: episodeLink,
            streams: streams
        };

        if (released && released !== "") {
            video.released = released;
        }

        if (this._jsonObj[key] && this._jsonObj[key].meta) {
            this._jsonObj[key].meta.videos.push(video);
            this.logger.info(`Added: S${seasonNo} E${episodeNo} - ${name}`);
        } else {
            this.logger.warn(`addVideoToMeta => Series ${key} not found, cannot add video`);
        }
    }

    /**
     * Update the database with the scraped data
     * Uses incremental or bulk update based on mode
     */
    createDatabaseUpdater() {
        const DatabaseUpdater = require("./DatabaseUpdater.js");
        return new DatabaseUpdater();
    }

    /**
     * Series confirmed gone and omitted from this catalog. Incremental
     * updates delete these ids. The bulk replace deletes them because they
     * are not in the JSON it inserts after clearing the scraper.
     */
    rememberConfirmedRemovals() {
        if (!this.deltaTracker || typeof this.deltaTracker.addRemovedSeries !== "function") return [];
        const ids = [];
        for (const removal of this._confirmedRemovals || []) {
            if (!removal || !removal.id) continue;
            const id = String(removal.id);
            if (this._jsonObj && Object.prototype.hasOwnProperty.call(this._jsonObj, id)) continue;
            this.deltaTracker.addRemovedSeries(id);
            ids.push(id);
        }
        return ids;
    }

    async markRemovedSeriesInactive() {
        if (!this.stateManager || typeof this.stateManager.markInactive !== "function") return;
        if (!this.deltaTracker || typeof this.deltaTracker.removedSeriesIds !== "function") return;
        for (const id of this.deltaTracker.removedSeriesIds()) {
            try {
                await this.stateManager.markInactive(id);
            } catch (error) {
                this.logger.warn(`${this.scraperName} => Could not mark ${id} inactive: ${error.message}`);
            }
        }
    }

    async updateDatabase() {
        this.logger.trace("updateDatabase => Entered");
        this.rememberConfirmedRemovals();
        await this.markRemovedSeriesInactive();

        try {
            const dbKey = this.getDatabaseKey();
            const dbUpdater = this.createDatabaseUpdater();

            if (this.incrementalMode && this.deltaTracker) {
                // Incremental update - only new/changed items, plus confirmed removals
                this.logger.debug("updateDatabase => Starting incremental database update");
                const result = await dbUpdater.updateIncrementally(dbKey, this._jsonObj, this.deltaTracker);
                const removed = result.series && result.series.removed ? result.series.removed : 0;
                this.logger.info(`updateDatabase => ✅ Incremental update: ${result.series.inserted} new, ${result.series.updated} updated, ${removed} removed series in ${result.duration}s`);
            } else {
                // Full bulk update. updateFromJSON deletes this scraper's rows,
                // then inserts the catalog, so a series left out of _jsonObj is
                // removed from Supabase as well as from the ZIP.
                this.logger.debug("updateDatabase => Starting bulk database update");
                const result = await updateDatabaseFromJSON(dbKey, this._jsonObj, this.logger, dbUpdater);
                this.logger.info(`updateDatabase => ✅ Updated ${result.series} series, ${result.videos} videos, ${result.streams} streams in ${result.duration}s`);
            }
        } catch (error) {
            this.logger.error(`updateDatabase => ❌ Failed to update database: ${error.message}`);
            throw error;
        }

        this.logger.trace("updateDatabase => Leaving");
    }

    /**
     * Write the JSON object to a file
     */
    writeJSON() {
        this.logger.trace("writeJSON => Entered");
        this.logger.debug("writeJSON => All tasks completed - writing file");

        const utils = require("./utilities.js");
        utils.writeJSONToFile(this._jsonObj, this.getExportFilename());

        this.logger.trace("writeJSON => Leaving");
    }

    /**
     * Counts from the catalog this run would replace.
     * Tests set previousCountsOverride to skip the network.
     */
    async loadPreviousCounts() {
        if (this.previousCountsOverride !== undefined) return this.previousCountsOverride;
        try {
            const catalog = await this._previousCatalog();
            const root = catalog && (catalog.root || catalog);
            if (root) {
                const measured = measureCatalog(root);
                if (measured.series > 0) return measured;
            }
        } catch (error) {
            this.logger.warn(`${this.scraperName} => Could not measure the previous catalog: ${error.message}`);
        }
        return loadPreviousCatalogCounts(this.getExportFilename(), {
            databaseKey: this.getDatabaseKey(),
            logger: this.logger,
            remote: this.previousCatalogRemote
        });
    }

    async _previousCatalog() {
        if (this.previousCatalogOverride !== undefined) return this.previousCatalogOverride;
        if (this._previousCatalogResolved) return this.previousCatalogCache || null;
        this._previousCatalogResolved = true;
        try {
            const catalog = await loadPreviousCatalog(this.getExportFilename(), {
                logger: this.logger,
                remote: this.previousCatalogRemote
            });
            this.previousCatalogCache = catalog;
            return catalog;
        } catch (error) {
            this.logger.warn(`${this.scraperName} => Could not read the previous catalog: ${error.message}`);
            this.previousCatalogCache = null;
            return null;
        }
    }

    /**
     * Published series ids, indexed by link and name, so a slug URL keeps
     * the id Stremio already stored.
     */
    async loadSeriesIdentityIndex() {
        this._seriesIndex = null;
        this._publishedStreams = null;
        this._publishedEpisodeDates = null;
        try {
            const catalog = await this._previousCatalog();
            if (!catalog) {
                this.logger.warn(
                    `${this.scraperName} => No previous catalog. A series URL with no numeric id will get a new deterministic id.`
                );
                return;
            }
            const root = catalog.root || catalog;
            this._seriesIndex = buildSeriesIdentityIndex(root);
            this._publishedStreams = indexPublishedStreams(root);
            this._publishedEpisodeDates = indexPublishedEpisodeDates(root);
        } catch (error) {
            this.logger.warn(`${this.scraperName} => Could not index the previous catalog for stable series ids: ${error.message}`);
        }
    }

    /**
     * Kids and teens episode fetches share the Kan session. A batch size
     * above 1 lets that many HTTP requests run at once. The browser page
     * stays one at a time.
     */
    allowParallelKanHttp() {
        const n = Number(this.config.batchSize);
        if (!Number.isInteger(n) || n <= 1) return;
        const state = getKanRunState();
        if (state) state.httpConcurrency = n;
    }

    /**
     * A stream already published for this episode id. Signed or expiring
     * URLs are left for a fresh fetch. KAN_FULL_REFRESH=1 skips the reuse.
     */
    reusablePublishedStream(episodeId) {
        if (fullCatalogRefresh()) return null;
        if (!this._publishedStreams || episodeId == null) return null;
        const streams = this._publishedStreams.get(String(episodeId));
        if (!streams || streams.length === 0) return null;
        if (streams.some((item) => !streamUrlIsReusable(item.url))) {
            this.logger.debug(`reusablePublishedStream => ${episodeId} has a signed or expiring URL; refetching`);
            return null;
        }
        this.logger.debug(`reusablePublishedStream => reusing published stream for ${episodeId}`);
        return Object.assign({}, streams[0]);
    }

    /**
     * Released and first-seen values already stored for this episode id.
     */
    publishedEpisodeDates(episodeId) {
        const empty = { released: "", firstSeen: "" };
        if (!this._publishedEpisodeDates || episodeId == null) return empty;
        return this._publishedEpisodeDates.get(String(episodeId)) || empty;
    }

    /**
     * Warn when a kids or teens catalog still has a video with no released
     * date. The count does not block publish. Other scrapers are unchanged.
     */
    logMissingReleased() {
        let key = "";
        try {
            key = this.getDatabaseKey();
        } catch (error) {
            return;
        }
        if (key !== "kankids" && key !== "kanteens") return;
        const report = missingReleasedReport(this.scraperName, this._jsonObj);
        if (report.warn) this.logger.warn(report.line);
        else this.logger.info(report.line);
    }

    /**
     * Sitemap episodes already carry the stream from the page just fetched.
     * Otherwise reuse a published stream, then fetch. The tag tells the
     * kids and teens date fallback whether this object came from the page.
     */
    async resolveEpisodeStreams(episodeId, episode, fetchStream) {
        if (episodeHasPlayableStream(episode)) {
            const pageStream = typeof episode.stream === "string"
                ? { url: episode.stream.trim() }
                : episode.stream;
            return tagEducationalStream(pageStream, true);
        }
        const reused = this.reusablePublishedStream(episodeId);
        if (reused) return tagEducationalStream(reused, false);
        return tagEducationalStream(await fetchStream(), true);
    }

    /**
     * Parallel series fetches insert catalog keys in completion order.
     * Put these ids back in list order and leave every other key where it was.
     */
    orderJsonByIds(ids) {
        const wanted = [];
        const seen = new Set();
        for (const id of ids || []) {
            if (!id || seen.has(id) || !this._jsonObj[id]) continue;
            seen.add(id);
            wanted.push(id);
        }
        if (wanted.length === 0) return;
        const ordered = {};
        for (const key of Object.keys(this._jsonObj)) {
            if (!seen.has(key)) ordered[key] = this._jsonObj[key];
        }
        for (const id of wanted) ordered[id] = this._jsonObj[id];
        this._jsonObj = ordered;
    }

    seriesIdFor(link, subPrefix, name) {
        const { generateSeriesId } = require("./utilities.js");
        return generateSeriesId(link, subPrefix, "0", {
            name: name || "",
            previousIndex: this._seriesIndex
        });
    }

    async fetchCatalogDocument(url, asJson = false, params = {}, headers) {
        const { fetchDataResult } = require("./utilities.js");
        if (headers === undefined) return fetchDataResult(url, asJson, params);
        return fetchDataResult(url, asJson, params, headers);
    }

    noteFailedSeries(identity) {
        if (!identity) return;
        this._failedSeries.push({
            id: identity.id || "",
            link: identity.link || "",
            name: identity.name || ""
        });
        this.logger.warn(
            `${this.scraperName} => Page timed out for ${identity.link || identity.id || identity.name}. ` +
            "Previous episodes will be kept if this series was already published."
        );
    }

    /**
     * A series the source confirmed is gone (HTTP 404/410 or an empty VOD
     * page), not a timeout. The publish gate may omit it when the catalog
     * limits still hold. An outage clears this list before that decision.
     */
    noteConfirmedRemoval(identity) {
        if (!identity) return;
        if (!this._confirmedRemovals) this._confirmedRemovals = [];
        const row = {
            id: identity.id || "",
            link: identity.link || "",
            name: identity.name || "",
            reason: identity.reason || ""
        };
        const key = row.id || row.link;
        if (!key) return;
        const duplicate = this._confirmedRemovals.some((item) => {
            return (row.id && item.id === row.id) || (row.link && item.link === row.link);
        });
        if (duplicate) return;
        this._confirmedRemovals.push(row);
        this.logger.info(
            `${this.scraperName} => ${row.name || row.id} is confirmed removed` +
            `${row.reason ? ` (${row.reason})` : ""}. It will be left out of this catalog if the publish gate accepts the run.`
        );
    }

    noteListingIncomplete(url) {
        this._listingIncomplete = true;
        this.logger.warn(
            `${this.scraperName} => Listing page timed out (${url}). Series this run did not finish keep their previous episodes.`
        );
    }

    _needsFailedFetchRestore() {
        return this._listingIncomplete || (this._failedSeries && this._failedSeries.length > 0);
    }

    async restoreEpisodesAfterFailedFetches() {
        if (!this._needsFailedFetchRestore()) return null;
        try {
            const catalog = await this._previousCatalog();
            if (!catalog) return null;
            const root = catalog.root || catalog;
            return restoreFailedFetches(root, this._jsonObj, {
                listingIncomplete: this._listingIncomplete,
                failedSeries: this._failedSeries
            });
        } catch (error) {
            this.logger.warn(`${this.scraperName} => Could not keep previous episodes after a timeout: ${error.message}`);
            return null;
        }
    }

    /**
     * A budget stop used to throw away every series collected in the run.
     * Merge the finished series into the previous ZIP instead, then let the
     * existing video-count gate accept or refuse that catalog. A blocked run
     * never gets here. No Supabase read.
     */
    async mergeWithPreviousAfterBudget() {
        try {
            const catalog = await this._previousCatalog();
            if (!catalog) return null;
            const root = catalog.root || catalog;
            return recoverCatalogAfterBudget(root, this._jsonObj);
        } catch (error) {
            this.logger.warn(`${this.scraperName} => Could not merge the previous catalog after the time budget: ${error.message}`);
            return null;
        }
    }

    /**
     * Get the JSON object (useful for testing or direct access)
     */
    getJsonObject() {
        return this._jsonObj;
    }

    /**
     * Set the JSON object (useful for loading existing data)
     */
    setJsonObject(obj) {
        this._jsonObj = obj;
    }

    /**
     * Get circuit breaker state for monitoring
     */
    getCircuitBreakerState() {
        return this.circuitBreaker.getState();
    }

    /**
     * Get rate limiter stats for monitoring
     */
    getRateLimiterStats() {
        return this.rateLimiter.getStats();
    }

    /**
     * Reset circuit breaker (useful after manual intervention)
     */
    resetCircuitBreaker() {
        this.circuitBreaker = new CircuitBreaker(
            this.config.circuitBreakerThreshold || 5,
            this.config.circuitBreakerTimeout || 60000
        );
        this.logger.info("Circuit breaker has been reset");
    }

    /**
     * Determine scraping mode based on configuration and override
     * @param {string} mode - Requested mode: 'auto', 'full', 'incremental', 'skip'
     * @returns {boolean} - True if incremental mode should be used
     */
    determineScrapeMode(mode) {
        // Explicit overrides take precedence
        if (mode === 'full') return false;
        if (mode === 'incremental') return true;
        if (mode === 'skip') return true; // Skip is a form of incremental

        // Auto mode: check configuration
        const scraperConfig = INCREMENTAL_SCRAPING[this.scraperName + 'Scraper'];
        if (scraperConfig && scraperConfig.enabled) {
            return true;
        }

        // Master switch (default false)
        return INCREMENTAL_SCRAPING.enabled === true;
    }

    /**
     * Initialize the state manager for incremental scraping
     */
    async initializeStateManager() {
        try {
            this.stateManager = new StateManager(this.scraperName, this.logger);
            await this.stateManager.loadState();
            const stats = this.stateManager.getStats();
            this.logger.info(`StateManager initialized: ${stats.total} series tracked, ${stats.active} active`);
        } catch (error) {
            this.logger.warn(`Failed to initialize StateManager: ${error.message}`);
            this.logger.warn('Falling back to full scraping mode');
            this.incrementalMode = false;
            this.stateManager = null;
        }
    }

    /**
     * Check if a series should be scraped based on incremental mode
     * Subclasses can call this to decide whether to fetch series data
     * @param {Object} seriesData - Series data object
     * @returns {boolean} - True if series should be scraped
     */
    shouldScrapeSeries(seriesData) {
        // Skip mode: don't scrape anything
        if (this.scrapeMode === 'skip') {
            this.logger.debug(`Skip mode: skipping ${seriesData.name || seriesData.id}`);
            return false;
        }

        // Full mode or no state manager: scrape everything
        if (!this.incrementalMode || !this.stateManager) {
            return true;
        }

        // Incremental mode: check state
        const decision = this.stateManager.compareAndDecide(
            seriesData,
            INCREMENTAL_SCRAPING[this.scraperName + 'Scraper'] || {}
        );

        if (decision === 'SKIP') {
            this.logger.debug(`Skipping unchanged series: ${seriesData.name || seriesData.id}`);
            return false;
        }

        if (decision === 'NEW') {
            this.logger.debug(`New series detected: ${seriesData.name || seriesData.id}`);
        } else {
            this.logger.debug(`Changed series detected: ${seriesData.name || seriesData.id}`);
        }

        return true;
    }

    /**
     * Update state for a series after scraping
     * @param {string} seriesId - Series ID
     * @param {Object} seriesData - Series data
     * @param {string} decision - Decision result
     */
    async updateSeriesState(seriesId, seriesData, decision = 'SCRAPE') {
        if (this.stateManager && this.incrementalMode) {
            const skipReason = decision === 'SKIP' ? 'No changes detected' : null;
            await this.stateManager.updateSeriesState(seriesId, seriesData, decision, skipReason);
        }
    }

    /**
     * Get the state manager (for subclasses that need direct access)
     */
    getStateManager() {
        return this.stateManager;
    }

    /**
     * Check if currently running in incremental mode
     */
    isIncrementalMode() {
        return this.incrementalMode;
    }
}

module.exports = BaseScraper;
