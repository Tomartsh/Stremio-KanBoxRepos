const axios = require("axios");
const BaseScraper = require("./BaseScraper.js");
const {
    LOG4JS,
    FETCH_METHOD_CONFIG,
    CH9
} = require("./constants");
const {
    CATALOG_SUBTYPE,
    CATALOG_TYPE,
    ACCOUNT_ID,
    showsFromHomePage,
    showsFromSection,
    showsFromCmsList,
    mergeShows,
    clipSectionsFromHomePage,
    seriesFromShow,
    seriesFromClipSection,
    seriesPageLooksIncomplete,
    pageHasEpisodes
} = require("./ch9Parse.js");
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

const logger = log4js.getLogger("Ch9Scraper");

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function config() {
    return CH9 || {};
}

class Ch9Scraper extends BaseScraper {
    constructor() {
        super("Ch9", { exportFilename: "stremio-ch9", databaseKey: "ch9" });
        this.logger = logger;
        this.seriesLoader = null;
        this.homePageLoader = null;
        this.sectionLoader = null;
        this.seriesPageLoader = null;
        this.vodLoader = null;
        this.fetchImpl = null;
        this._nextRequestAt = 0;
        this._requestChain = Promise.resolve();
    }

    async crawlContent() {
        await this.crawlVOD();
    }

    requestHeaders() {
        const cfg = config();
        return Object.assign({
            Accept: "application/json, text/plain, */*",
            Origin: cfg.ORIGIN || "https://stream.9tv.co.il",
            Referer: cfg.REFERER || "https://stream.9tv.co.il/",
            "User-Agent": cfg.USER_AGENT || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
            platform: "web",
            "x-device-type": "web",
            "x-tenant-id": cfg.TENANT_ID || "channel9"
        }, cfg.HEADERS || {});
    }

    apiBase() {
        return (config().API_BASE || "https://insight-api-shared.univtec.com").replace(/\/$/, "");
    }

    homePageUrl() {
        const pageId = config().HOME_PAGE_ID || "686d1a07d9a706e5318b5e45";
        return this.apiBase() + "/interface/pages/" + pageId;
    }

    sectionUrl(sectionId, page, limit) {
        return this.apiBase() + "/interface/pages/section/" + encodeURIComponent(String(sectionId)) + "?page=" + page + "&limit=" + limit;
    }

    seriesPageUrl(seriesId) {
        return this.apiBase() + "/interface/pages/series/" + encodeURIComponent(String(seriesId));
    }

    cmsSeriesUrl(page, limit) {
        const accountId = config().ACCOUNT_ID || ACCOUNT_ID;
        const filter = encodeURIComponent("accountId||$eq||" + accountId);
        return this.apiBase() + "/cms/interface/series/findOnlyPublish?limit=" + limit + "&page=" + page + "&filter=" + filter;
    }

    cmsVodsUrl(seriesId, page, limit, field) {
        const filter = encodeURIComponent(field + "||$eq||" + seriesId);
        return this.apiBase() + "/cms/interface/vods/findOnlyPublish?limit=" + limit + "&page=" + page + "&filter=" + filter;
    }

    retryable(error) {
        const status = error && (error.statusCode || (error.response && error.response.status));
        if (status === 429 || status === 403) return true;
        if (status >= 500) return true;
        if (!status && error && error.code && /ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNRESET/i.test(error.code)) return true;
        return false;
    }

    async paceRequest() {
        const delay = config().REQUEST_DELAY_MS == null ? 280 : config().REQUEST_DELAY_MS;
        const run = this._requestChain.then(async () => {
            const now = Date.now();
            const wait = Math.max(0, this._nextRequestAt - now);
            if (wait > 0) await sleep(wait);
            this._nextRequestAt = Date.now() + Math.max(0, delay);
        });
        this._requestChain = run.catch(() => {});
        await run;
    }

    async fetchJson(url) {
        if (typeof this.fetchImpl === "function") {
            return this.fetchImpl(url);
        }
        const retries = config().RETRIES == null ? 3 : config().RETRIES;
        const timeout = config().TIMEOUT_MS || FETCH_METHOD_CONFIG.REQUEST_TIMEOUT;
        let lastError = null;
        for (let attempt = 0; attempt <= retries; attempt++) {
            await this.paceRequest();
            try {
                const response = await axios.get(url, {
                    timeout,
                    headers: this.requestHeaders(),
                    validateStatus: (status) => status < 500 && status !== 429 && status !== 403
                });
                if (response.status === 429 || response.status === 403 || response.status >= 500) {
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
                const wait = (config().RETRY_DELAY_MS || 500) * Math.pow(2, attempt);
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
        }
        return showsFromCmsList(shows);
    }

    async loadHomePage() {
        if (typeof this.homePageLoader === "function") {
            return this.homePageLoader();
        }
        try {
            return await this.fetchJson(this.homePageUrl());
        } catch (error) {
            logger.warn("crawlVOD => Home page failed: " + error.message);
            return { sections: [] };
        }
    }

    async loadSectionItems(sectionId) {
        if (typeof this.sectionLoader === "function") {
            return this.sectionLoader(sectionId);
        }
        const limit = config().SECTION_PAGE_SIZE || 100;
        const items = [];
        let page = 1;
        let total = null;
        while (page < 40) {
            const payload = await this.fetchJson(this.sectionUrl(sectionId, page, limit));
            const batch = Array.isArray(payload && payload.items) ? payload.items : [];
            if (batch.length === 0) break;
            items.push.apply(items, batch);
            if (total == null && payload.count != null) total = Number(payload.count);
            if (total != null && items.length >= total) break;
            if (batch.length < limit) break;
            page += 1;
        }
        return items;
    }

    async loadSeriesPage(seriesId) {
        if (typeof this.seriesPageLoader === "function") {
            return this.seriesPageLoader(seriesId);
        }
        return this.fetchJson(this.seriesPageUrl(seriesId));
    }

    async paginateCmsVods(seriesId, field) {
        const limit = config().CMS_PAGE_SIZE || 100;
        const vods = [];
        let page = 1;
        let total = null;
        while (page < 80) {
            const payload = await this.fetchJson(this.cmsVodsUrl(seriesId, page, limit, field));
            const batch = Array.isArray(payload) ? payload : [];
            if (batch.length === 0) break;
            vods.push.apply(vods, batch);
            if (total == null && batch[0] && batch[0].__total != null) total = Number(batch[0].__total);
            if (total != null && vods.length >= total) break;
            if (batch.length < limit) break;
            page += 1;
        }
        return vods;
    }

    async loadVods(seriesId) {
        if (typeof this.vodLoader === "function") {
            return this.vodLoader(seriesId);
        }
        const byProgram = await this.paginateCmsVods(seriesId, "fields.mainProgram");
        if (byProgram.length > 0) return byProgram;
        return this.paginateCmsVods(seriesId, "fields.serie");
    }

    async scrapeOneShow(show) {
        let page = null;
        let vods = [];
        try {
            page = await this.loadSeriesPage(show.id);
        } catch (error) {
            logger.warn("crawlVOD => Series page failed for " + show.title + " (" + show.id + "): " + error.message);
        }

        if (!pageHasEpisodes(page) || seriesPageLooksIncomplete(page, show)) {
            try {
                vods = await this.loadVods(show.id);
            } catch (error) {
                logger.warn("crawlVOD => VOD fallback failed for " + show.title + " (" + show.id + "): " + error.message);
                if (!page) {
                    this.noteFailedSeries({
                        id: "il_ch9_" + show.id,
                        link: "https://stream.9tv.co.il/serie/" + show.id,
                        name: show.title
                    });
                    return { series: null, skipped: 0, failed: true };
                }
            }
        }

        return Object.assign(seriesFromShow(show, page, vods), { failed: false });
    }

    async scrapeClipSection(section) {
        let items = [];
        try {
            items = await this.loadSectionItems(section.id);
        } catch (error) {
            logger.warn("crawlVOD => Clip section " + section.title + " failed: " + error.message);
            this.noteFailedSeries({
                id: "il_ch9_" + section.id,
                link: "https://stream.9tv.co.il/",
                name: section.title
            });
            return { series: null, skipped: 0, failed: true };
        }
        return Object.assign(seriesFromClipSection(section, items), { failed: false });
    }

    async crawlVOD() {
        logger.trace("crawlVOD() => Entering");
        const cmsShows = await this.loadCmsPrograms();
        const home = await this.loadHomePage();
        const homeShows = showsFromHomePage(home);
        let sectionShows = [];
        const programsSectionId = config().PROGRAMS_SECTION_ID || "68850f7745dda4180ff2f84c";
        try {
            sectionShows = showsFromSection({ items: await this.loadSectionItems(programsSectionId) });
        } catch (error) {
            logger.warn("crawlVOD => All-programs section failed: " + error.message);
        }
        const shows = mergeShows(cmsShows.concat(homeShows), sectionShows);
        const clipSections = clipSectionsFromHomePage(home);
        if (shows.length === 0 && clipSections.length === 0) {
            throw new Error("Channel 9 program list was empty");
        }

        logger.info("crawlVOD => " + shows.length + " Channel 9 programs listed, " + clipSections.length + " clip sections");

        const concurrency = Math.max(1, config().SERIES_CONCURRENCY || 2);
        let next = 0;
        let skipped = 0;
        let empty = 0;
        let failed = 0;
        const built = [];
        const jobs = shows.map((show) => ({ type: "show", show })).concat(
            clipSections.map((section) => ({ type: "clips", section }))
        );

        const worker = async () => {
            while (next < jobs.length) {
                const index = next;
                next += 1;
                const job = jobs[index];
                try {
                    const result = job.type === "clips"
                        ? await this.scrapeClipSection(job.section)
                        : await this.scrapeOneShow(job.show);
                    skipped += result.skipped || 0;
                    if (result.failed) failed += 1;
                    if (result.series) built.push(result.series);
                    else empty += 1;
                } catch (error) {
                    failed += 1;
                    empty += 1;
                    const label = job.type === "clips" ? job.section.title : job.show.title;
                    const id = job.type === "clips" ? job.section.id : job.show.id;
                    logger.warn("crawlVOD => " + label + " failed: " + error.message);
                    this.noteFailedSeries({
                        id: "il_ch9_" + id,
                        link: "https://stream.9tv.co.il/serie/" + id,
                        name: label
                    });
                }
            }
        };

        await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));

        built.sort((a, b) => a.name.localeCompare(b.name, "ru"));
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
            throw new Error("Channel 9 produced no playable series");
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

module.exports = Ch9Scraper;
