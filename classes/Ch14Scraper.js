const axios = require("axios");
const BaseScraper = require("./BaseScraper.js");
const {
    LOG4JS,
    FETCH_METHOD_CONFIG,
    CH14
} = require("./constants");
const {
    CATALOG_SUBTYPE,
    CATALOG_TYPE,
    ACCOUNT_ID,
    showsFromProgramsPage,
    showsFromCmsList,
    mergeShows,
    seriesFromShow,
    seasonsFromSeriesPage
} = require("./ch14Parse.js");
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

const logger = log4js.getLogger("Ch14Scraper");

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function config() {
    return CH14 || {};
}

class Ch14Scraper extends BaseScraper {
    constructor() {
        super("Ch14", { exportFilename: "stremio-ch14", databaseKey: "ch14" });
        this.logger = logger;
        this.seriesLoader = null;
        this.seriesPageLoader = null;
        this.vodLoader = null;
    }

    async crawlContent() {
        await this.crawlVOD();
    }

    requestHeaders() {
        const cfg = config();
        return Object.assign({
            Accept: "application/json, text/plain, */*",
            Origin: cfg.ORIGIN || "https://vod.c14.co.il",
            Referer: cfg.REFERER || "https://vod.c14.co.il/",
            "User-Agent": cfg.USER_AGENT || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
            platform: "web",
            "x-device-type": "web",
            "x-tenant-id": cfg.TENANT_ID || "channel14"
        }, cfg.HEADERS || {});
    }

    apiBase() {
        return (config().API_BASE || "https://insight-api-shared.univtec.com").replace(/\/$/, "");
    }

    programsPageUrl() {
        const pageId = config().PROGRAMS_PAGE_ID || "66d85aaa6e9a9c00237dec06";
        return this.apiBase() + "/interface/pages/" + pageId;
    }

    seriesPageUrl(seriesId) {
        return this.apiBase() + "/interface/pages/series/" + encodeURIComponent(String(seriesId));
    }

    cmsSeriesUrl(page, limit) {
        const accountId = config().ACCOUNT_ID || ACCOUNT_ID;
        const filter = encodeURIComponent("accountId||$eq||" + accountId);
        return this.apiBase() + "/cms/interface/series/findOnlyPublish?limit=" + limit + "&page=" + page + "&filter=" + filter;
    }

    cmsVodsUrl(seriesId, page, limit) {
        const filter = encodeURIComponent("fields.mainProgram||$eq||" + seriesId);
        return this.apiBase() + "/cms/interface/vods/findOnlyPublish?limit=" + limit + "&page=" + page + "&filter=" + filter;
    }

    retryable(error) {
        const status = error && (error.statusCode || (error.response && error.response.status));
        if (status === 429) return true;
        if (status >= 500) return true;
        if (!status && error && error.code && /ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/i.test(error.code)) return true;
        return false;
    }

    async fetchJson(url) {
        const retries = config().RETRIES == null ? 3 : config().RETRIES;
        const timeout = config().TIMEOUT_MS || FETCH_METHOD_CONFIG.REQUEST_TIMEOUT;
        let lastError = null;
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                const response = await axios.get(url, {
                    timeout,
                    headers: this.requestHeaders(),
                    validateStatus: (status) => status < 500 && status !== 429
                });
                if (response.status === 429 || response.status >= 500) {
                    const error = new Error("HTTP " + response.status + " for " + url);
                    error.statusCode = response.status;
                    throw error;
                }
                if (response.status >= 400) {
                    const error = new Error("HTTP " + response.status + " for " + url);
                    error.statusCode = response.status;
                    throw error;
                }
                return response.data;
            } catch (error) {
                lastError = error;
                if (!this.retryable(error) || attempt === retries) break;
                const wait = (config().RETRY_DELAY_MS || 400) * Math.pow(2, attempt);
                logger.warn("fetchJson => " + url + " failed (" + error.message + "), retry in " + wait + "ms");
                await sleep(wait);
            }
        }
        throw lastError;
    }

    async loadCmsPrograms() {
        if (typeof this.seriesLoader === "function") {
            return this.seriesLoader();
        }
        const limit = config().CMS_PAGE_SIZE || 100;
        const shows = [];
        let page = 1;
        let total = null;
        while (page < 50) {
            const payload = await this.fetchJson(this.cmsSeriesUrl(page, limit));
            const batch = Array.isArray(payload) ? payload : [];
            if (batch.length === 0) break;
            shows.push.apply(shows, batch);
            if (total == null && batch[0] && batch[0].__total != null) total = Number(batch[0].__total);
            if (total != null && shows.length >= total) break;
            if (batch.length < limit) break;
            page += 1;
            const delay = config().REQUEST_DELAY_MS || 80;
            if (delay > 0) await sleep(delay);
        }
        return showsFromCmsList(shows);
    }

    async loadProgramsPage() {
        if (typeof this.seriesLoader === "function") {
            return [];
        }
        try {
            const page = await this.fetchJson(this.programsPageUrl());
            return showsFromProgramsPage(page);
        } catch (error) {
            logger.warn("crawlVOD => All-programs page failed: " + error.message);
            return [];
        }
    }

    async loadSeriesPage(seriesId) {
        if (typeof this.seriesPageLoader === "function") {
            return this.seriesPageLoader(seriesId);
        }
        return this.fetchJson(this.seriesPageUrl(seriesId));
    }

    async loadVods(seriesId) {
        if (typeof this.vodLoader === "function") {
            return this.vodLoader(seriesId);
        }
        const limit = config().CMS_PAGE_SIZE || 100;
        const vods = [];
        let page = 1;
        let total = null;
        while (page < 80) {
            const payload = await this.fetchJson(this.cmsVodsUrl(seriesId, page, limit));
            const batch = Array.isArray(payload) ? payload : [];
            if (batch.length === 0) break;
            vods.push.apply(vods, batch);
            if (total == null && batch[0] && batch[0].__total != null) total = Number(batch[0].__total);
            if (total != null && vods.length >= total) break;
            if (batch.length < limit) break;
            page += 1;
            const delay = config().REQUEST_DELAY_MS || 80;
            if (delay > 0) await sleep(delay);
        }
        return vods;
    }

    pageHasEpisodes(page) {
        const seasons = seasonsFromSeriesPage(page);
        return seasons.some((season) => Array.isArray(season.episodes) && season.episodes.length > 0);
    }

    async scrapeOneShow(show) {
        let page = null;
        let vods = [];
        try {
            page = await this.loadSeriesPage(show.id);
        } catch (error) {
            logger.warn("crawlVOD => Series page failed for " + show.title + " (" + show.id + "): " + error.message);
        }

        if (!this.pageHasEpisodes(page)) {
            try {
                vods = await this.loadVods(show.id);
            } catch (error) {
                logger.warn("crawlVOD => VOD fallback failed for " + show.title + " (" + show.id + "): " + error.message);
                if (!page) {
                    this.noteFailedSeries({
                        id: "il_ch14_" + show.id,
                        link: "https://vod.c14.co.il/serie/" + show.id,
                        name: show.title
                    });
                    return { series: null, skipped: 0, failed: true };
                }
            }
        }

        return Object.assign(seriesFromShow(show, page, vods), { failed: false });
    }

    async crawlVOD() {
        logger.trace("crawlVOD() => Entering");
        const cmsShows = await this.loadCmsPrograms();
        const pageShows = await this.loadProgramsPage();
        const shows = mergeShows(cmsShows.concat(pageShows), []);
        if (shows.length === 0) {
            throw new Error("Channel 14 program list was empty");
        }

        logger.info("crawlVOD => " + shows.length + " Channel 14 programs listed");

        const concurrency = Math.max(1, config().SERIES_CONCURRENCY || 4);
        const delay = config().REQUEST_DELAY_MS || 80;
        let next = 0;
        let skipped = 0;
        let empty = 0;
        let failed = 0;
        const built = [];

        const worker = async () => {
            while (next < shows.length) {
                const index = next;
                next += 1;
                const show = shows[index];
                try {
                    const result = await this.scrapeOneShow(show);
                    skipped += result.skipped || 0;
                    if (result.failed) failed += 1;
                    if (result.series) built.push(result.series);
                    else empty += 1;
                } catch (error) {
                    failed += 1;
                    empty += 1;
                    logger.warn("crawlVOD => Show " + show.title + " failed: " + error.message);
                    this.noteFailedSeries({
                        id: "il_ch14_" + show.id,
                        link: "https://vod.c14.co.il/serie/" + show.id,
                        name: show.title
                    });
                }
                if (delay > 0) await sleep(delay);
            }
        };

        await Promise.all(Array.from({ length: Math.min(concurrency, shows.length) }, () => worker()));

        built.sort((a, b) => a.name.localeCompare(b.name, "he"));
        for (const series of built) {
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

        if (built.length === 0) {
            throw new Error("Channel 14 produced no playable series");
        }

        logger.info(
            "crawlVOD => series " + built.length +
            ", empty " + empty +
            ", failed " + failed +
            ", skipped episodes " + skipped
        );
        logger.trace("crawlVOD() => Exiting");
    }
}

module.exports = Ch14Scraper;
