const axios = require("axios");
const BaseScraper = require("./BaseScraper.js");
const {
    LOG4JS,
    HEADERS,
    FETCH_METHOD_CONFIG,
    URL_SPORT5_VOD,
    SPORT5
} = require("./constants");
const {
    CATALOG_SUBTYPE,
    CATALOG_TYPE,
    catalogFromFeed,
    nestedCategoryJobs,
    parseSport5Feed,
    itemsFromSubcategoryPayload
} = require("./sport5Parse.js");
const { catalogFromRadioFeed } = require("./sport5RadioParse.js");
const log4js = require("log4js");

log4js.configure({
    appenders: {
        out: { type: "stdout" },
        Stremio: {
            type: LOG4JS.TYPE,
            filename: LOG4JS.FILENAME,
            maxLogSize: LOG4JS.MAX_SIZE,
            backups: LOG4JS.BACKUP_FILES
        }
    },
    categories: { default: { appenders: ["Stremio", "out"], level: LOG4JS.LEVEL } }
});

const logger = log4js.getLogger("Sport5Scraper");

const SUBCATEGORY_CONCURRENCY = (SPORT5 && SPORT5.SUBCATEGORY_CONCURRENCY) || 5;
const SUBCATEGORY_DELAY_MS = (SPORT5 && SPORT5.SUBCATEGORY_DELAY_MS) || 80;
const SUBCATEGORY_TIMEOUT_MS = (SPORT5 && SPORT5.SUBCATEGORY_TIMEOUT_MS) || 15000;
const SUBCATEGORY_RETRIES = (SPORT5 && SPORT5.SUBCATEGORY_RETRIES) || 2;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

class Sport5Scraper extends BaseScraper {
    constructor() {
        super("Sport5", { exportFilename: "stremio-sport5", databaseKey: "sport5" });
        this.logger = logger;
        this.feedLoader = null;
        this.subcategoryLoader = null;
        this.radioLoader = null;
        this.fetchExtras = null;
    }

    async crawlContent() {
        await this.crawlVOD();
    }

    extrasEnabled() {
        if (this.fetchExtras === false) return false;
        if (this.fetchExtras === true) return true;
        return typeof this.feedLoader !== "function";
    }

    feedUrls() {
        const urls = [];
        const primary = URL_SPORT5_VOD;
        const fallback = SPORT5 && SPORT5.URL_VOD_FALLBACK;
        if (primary) urls.push(primary);
        if (fallback && fallback !== primary) urls.push(fallback);
        return urls;
    }

    subcategoryUrl(categoryId) {
        const base = (SPORT5 && SPORT5.URL_GET_CATEGORIES) ||
            "https://vod.sport5.co.il/ajax/GetAllCategories.aspx/GettMessage";
        return base + "?catID=" + encodeURIComponent(String(categoryId));
    }

    radioUrl() {
        const base = (SPORT5 && SPORT5.URL_RADIO) || "https://radio.sport5.co.il/data/data.json";
        return base + "?v=" + Date.now();
    }

    requestHeaders(accept) {
        return Object.assign({}, HEADERS, {
            Accept: accept || "application/json, text/plain, */*"
        });
    }

    async fetchFeedText(url, options = {}) {
        const response = await axios.get(url, {
            timeout: options.timeout || FETCH_METHOD_CONFIG.REQUEST_TIMEOUT,
            headers: this.requestHeaders(options.accept),
            responseType: "text",
            transformResponse: [(data) => data],
            validateStatus: (status) => status < 500
        });
        if (response.status >= 400) {
            const error = new Error("HTTP " + response.status + " for " + url);
            error.statusCode = response.status;
            throw error;
        }
        return response.data;
    }

    async loadFeed() {
        if (typeof this.feedLoader === "function") {
            return this.feedLoader();
        }

        const errors = [];
        for (const url of this.feedUrls()) {
            try {
                logger.info("crawlVOD => Fetching Sport 5 feed " + url);
                const raw = await this.fetchFeedText(url);
                const catalog = catalogFromFeed(raw);
                if (!catalog.parsed) {
                    errors.push(url + " did not return Sport 5 JSON");
                    logger.warn("crawlVOD => " + url + " did not return Sport 5 JSON");
                    continue;
                }
                return raw;
            } catch (error) {
                errors.push(url + ": " + error.message);
                logger.warn("crawlVOD => Failed to fetch " + url + ": " + error.message);
            }
        }

        throw new Error(
            "Sport 5 VOD feed did not load (" + errors.join("; ") + ")"
        );
    }

    async fetchSubcategoryPayload(categoryId) {
        const url = this.subcategoryUrl(categoryId);
        let lastError = null;
        for (let attempt = 0; attempt <= SUBCATEGORY_RETRIES; attempt++) {
            try {
                const raw = await this.fetchFeedText(url, {
                    timeout: SUBCATEGORY_TIMEOUT_MS,
                    accept: "application/json, text/plain, */*"
                });
                return raw;
            } catch (error) {
                lastError = error;
                if (error.statusCode === 403 || error.statusCode === 404) {
                    throw error;
                }
                if (attempt < SUBCATEGORY_RETRIES) {
                    await sleep(SUBCATEGORY_DELAY_MS * (attempt + 2));
                }
            }
        }
        throw lastError;
    }

    async loadSubcategoryItems(jobs) {
        if (typeof this.subcategoryLoader === "function") {
            return this.subcategoryLoader(jobs);
        }
        if (!this.extrasEnabled() || !jobs.length) return {};

        const itemsById = {};
        let geoBlocked = false;
        let loggedGeoBlock = false;
        let fetched = 0;
        let failed = 0;
        let next = 0;

        const worker = async () => {
            while (next < jobs.length && !geoBlocked) {
                const index = next;
                next += 1;
                const job = jobs[index];
                try {
                    const raw = await this.fetchSubcategoryPayload(job.id);
                    const items = itemsFromSubcategoryPayload(raw);
                    itemsById[job.id] = items;
                    fetched += 1;
                } catch (error) {
                    failed += 1;
                    if (error.statusCode === 403) {
                        geoBlocked = true;
                        if (!loggedGeoBlock) {
                            loggedGeoBlock = true;
                            logger.warn(
                                "crawlVOD => GetAllCategories.aspx is geo-blocked (HTTP 403). " +
                                "Keeping top-level Sport 5 items and skipping remaining nested categories."
                            );
                        }
                        return;
                    }
                    logger.warn(
                        "crawlVOD => Nested category " + job.id +
                        " (" + (job.name || job.topLevelId) + ") failed: " + error.message
                    );
                }
                if (SUBCATEGORY_DELAY_MS > 0) await sleep(SUBCATEGORY_DELAY_MS);
            }
        };

        const pool = Math.max(1, Math.min(SUBCATEGORY_CONCURRENCY, jobs.length));
        logger.info(
            "crawlVOD => Fetching " + jobs.length +
            " nested Sport 5 categories with concurrency " + pool
        );
        await Promise.all(Array.from({ length: pool }, () => worker()));
        logger.info(
            "crawlVOD => Nested categories fetched " + fetched +
            ", failed " + failed + (geoBlocked ? ", geo-blocked" : "")
        );
        return itemsById;
    }

    async loadRadioFeed() {
        if (typeof this.radioLoader === "function") {
            return this.radioLoader();
        }
        if (!this.extrasEnabled()) return null;
        const url = this.radioUrl();
        logger.info("crawlVOD => Fetching Sport 5 radio feed " + url);
        return this.fetchFeedText(url, { accept: "application/json, text/plain, */*" });
    }

    addSeriesList(seriesList) {
        for (const series of seriesList) {
            this.addToJsonObject(
                series.id,
                series.name,
                series.link,
                series.poster,
                series.description,
                series.genres,
                series.videos,
                CATALOG_SUBTYPE,
                CATALOG_TYPE
            );
        }
    }

    async crawlVOD() {
        logger.trace("crawlVOD() => Entering");
        const raw = await this.loadFeed();
        const feed = parseSport5Feed(raw);
        const jobs = nestedCategoryJobs(feed);
        const subcategoryItems = await this.loadSubcategoryItems(jobs);
        const catalog = catalogFromFeed(raw, subcategoryItems);

        if (!catalog.parsed) {
            throw new Error("Sport 5 VOD feed was empty or malformed");
        }

        let radioSeries = [];
        let radioSkipped = 0;
        try {
            const radioRaw = await this.loadRadioFeed();
            if (radioRaw != null) {
                const radioCatalog = catalogFromRadioFeed(radioRaw);
                if (!radioCatalog.parsed) {
                    logger.warn("crawlVOD => Sport 5 radio feed was empty or malformed");
                } else {
                    radioSeries = radioCatalog.series;
                    radioSkipped = radioCatalog.skipped;
                    logger.info(
                        "crawlVOD => Radio shows " + radioCatalog.shows +
                        ", series " + radioSeries.length +
                        ", skipped " + radioSkipped + " items with no valid stream"
                    );
                }
            }
        } catch (error) {
            logger.warn("crawlVOD => Sport 5 radio feed failed: " + error.message);
        }

        const series = catalog.series.concat(radioSeries);
        if (series.length === 0) {
            throw new Error("Sport 5 VOD feed produced no playable series");
        }

        logger.info(
            "crawlVOD => " + catalog.categories + " categories, " +
            (catalog.nestedCategories || 0) + " nested categories, " +
            catalog.series.length + " VOD series, " +
            radioSeries.length + " radio series, skipped " + catalog.skipped +
            " VOD items with no valid stream"
        );

        this.addSeriesList(series);

        logger.trace("crawlVOD() => Exiting");
    }
}

module.exports = Sport5Scraper;
