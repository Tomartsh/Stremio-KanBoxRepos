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
    catalogFromFeed
} = require("./sport5Parse.js");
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

class Sport5Scraper extends BaseScraper {
    constructor() {
        super("Sport5", { exportFilename: "stremio-sport5", databaseKey: "sport5" });
        this.logger = logger;
        this.feedLoader = null;
    }

    async crawlContent() {
        await this.crawlVOD();
    }

    feedUrls() {
        const urls = [];
        const primary = URL_SPORT5_VOD;
        const fallback = SPORT5 && SPORT5.URL_VOD_FALLBACK;
        if (primary) urls.push(primary);
        if (fallback && fallback !== primary) urls.push(fallback);
        return urls;
    }

    async fetchFeedText(url) {
        const response = await axios.get(url, {
            timeout: FETCH_METHOD_CONFIG.REQUEST_TIMEOUT,
            headers: HEADERS,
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

    async crawlVOD() {
        logger.trace("crawlVOD() => Entering");
        const raw = await this.loadFeed();
        const catalog = catalogFromFeed(raw);

        if (!catalog.parsed) {
            throw new Error("Sport 5 VOD feed was empty or malformed");
        }
        if (catalog.series.length === 0) {
            throw new Error("Sport 5 VOD feed produced no playable series");
        }

        logger.info(
            "crawlVOD => " + catalog.categories + " categories, " +
            catalog.series.length + " series, skipped " + catalog.skipped +
            " items with no valid stream"
        );

        for (const series of catalog.series) {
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

        logger.trace("crawlVOD() => Exiting");
    }
}

module.exports = Sport5Scraper;
