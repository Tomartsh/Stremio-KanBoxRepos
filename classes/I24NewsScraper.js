const axios = require("axios");
const BaseScraper = require("./BaseScraper.js");
const {
    LOG4JS,
    FETCH_METHOD_CONFIG,
    I24NEWS
} = require("./constants");
const {
    CATALOG_SUBTYPE,
    CATALOG_TYPE,
    LANGUAGE_ORDER,
    languageConfig,
    showsFromHomePage,
    showsFromItems,
    mergeShows,
    seriesFromShow,
    seasonsFromSeriesPage,
    showsFromWiztiviCatalog,
    parseWiztiviContentsUrl,
    seriesFromWiztiviShow
} = require("./i24newsParse.js");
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

const logger = log4js.getLogger("I24NewsScraper");

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function config() {
    return I24NEWS || {};
}

class I24NewsScraper extends BaseScraper {
    constructor() {
        super("I24News", { exportFilename: "stremio-i24news", databaseKey: "i24news" });
        this.logger = logger;
        this.homePageLoader = null;
        this.sectionLoader = null;
        this.seriesPageLoader = null;
        this.vodLoader = null;
        this.wiztiviCatalogLoader = null;
        this.wiztiviContentsLoader = null;
        this.wiztiviStreamLoader = null;
        this.wiztiviToken = "";
        this.languageStats = {};
    }

    async crawlContent() {
        await this.crawlVOD();
    }

    univtecHeaders(region) {
        const cfg = config();
        return Object.assign({
            Accept: "application/json, text/plain, */*",
            Origin: cfg.ORIGIN || "https://video.i24news.tv",
            Referer: cfg.REFERER || "https://video.i24news.tv/",
            "User-Agent": cfg.USER_AGENT || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
            platform: "web",
            "x-device-type": "web",
            "x-tenant-id": cfg.TENANT_ID || "i24israel",
            regioncode: region
        }, cfg.HEADERS || {});
    }

    wiztiviHeaders(withAuth) {
        const headers = {
            Accept: "application/json",
            "User-Agent": config().USER_AGENT || "Mozilla/5.0"
        };
        if (withAuth && this.wiztiviToken) {
            headers.Authorization = "Bearer " + this.wiztiviToken;
        }
        return headers;
    }

    apiBase() {
        return (config().API_BASE || "https://insight-api-shared.univtec.com").replace(/\/$/, "");
    }

    wiztiviBase() {
        return (config().WIZTIVI_BASE || "https://api.i24news.wiztivi.io").replace(/\/$/, "");
    }

    retryable(error) {
        const status = error && (error.statusCode || (error.response && error.response.status));
        if (status === 429) return true;
        if (status >= 500) return true;
        if (!status && error && error.code && /ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNRESET/i.test(error.code)) return true;
        return false;
    }

    async fetchJson(url, headers) {
        const retries = config().RETRIES == null ? 3 : config().RETRIES;
        const timeout = config().TIMEOUT_MS || FETCH_METHOD_CONFIG.REQUEST_TIMEOUT;
        let lastError = null;
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                const response = await axios.get(url, {
                    timeout,
                    headers,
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

    async loadHomePage(language) {
        if (typeof this.homePageLoader === "function") {
            return this.homePageLoader(language);
        }
        const lang = languageConfig(language);
        return this.fetchJson(this.apiBase() + "/interface/pages/" + lang.pageId, this.univtecHeaders(lang.region));
    }

    async loadSectionItems(sectionId, language) {
        if (typeof this.sectionLoader === "function") {
            return this.sectionLoader(sectionId, language);
        }
        const lang = languageConfig(language);
        const limit = config().SECTION_PAGE_SIZE || 100;
        const items = [];
        let page = 1;
        let total = null;
        while (page < 40) {
            const payload = await this.fetchJson(
                this.apiBase() + "/interface/pages/section/" + encodeURIComponent(sectionId) + "?page=" + page + "&limit=" + limit,
                this.univtecHeaders(lang.region)
            );
            const batch = Array.isArray(payload && payload.items) ? payload.items : [];
            if (batch.length === 0) break;
            items.push.apply(items, batch);
            if (total == null && payload.count != null) total = Number(payload.count);
            if (total != null && items.length >= total) break;
            if (batch.length < limit) break;
            page += 1;
            const delay = config().REQUEST_DELAY_MS || 80;
            if (delay > 0) await sleep(delay);
        }
        return items;
    }

    async loadSeriesPage(seriesId, language) {
        if (typeof this.seriesPageLoader === "function") {
            return this.seriesPageLoader(seriesId, language);
        }
        const lang = languageConfig(language);
        return this.fetchJson(
            this.apiBase() + "/interface/pages/series/" + encodeURIComponent(String(seriesId)),
            this.univtecHeaders(lang.region)
        );
    }

    async loadVods(seriesId, language) {
        if (typeof this.vodLoader === "function") {
            return this.vodLoader(seriesId, language);
        }
        const lang = languageConfig(language);
        const limit = config().CMS_PAGE_SIZE || 100;
        const vods = [];
        let page = 1;
        let total = null;
        const filter = encodeURIComponent("fields.mainProgram||$eq||" + seriesId);
        while (page < 80) {
            const payload = await this.fetchJson(
                this.apiBase() + "/cms/interface/vods/findOnlyPublish?limit=" + limit + "&page=" + page + "&filter=" + filter,
                this.univtecHeaders(lang.region)
            );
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

    async discoverUnivtecShows(language) {
        const page = await this.loadHomePage(language);
        let shows = showsFromHomePage(page, language);
        const sections = Array.isArray(page && page.sections) ? page.sections : [];
        for (const section of sections) {
            const sectionId = section && (section.sectionId || section._id);
            const listed = Array.isArray(section && section.items) ? section.items.length : 0;
            const count = Number(section && section.count) || listed;
            if (!sectionId || count <= listed) continue;
            if (section.title === "Live") continue;
            try {
                const items = await this.loadSectionItems(sectionId, language);
                shows = mergeShows(shows, showsFromItems(items, language));
            } catch (error) {
                logger.warn("discoverUnivtecShows => Section " + sectionId + " (" + language + ") failed: " + error.message);
            }
        }
        return shows;
    }

    async scrapeOneUnivtecShow(show) {
        let page = null;
        let vods = [];
        try {
            page = await this.loadSeriesPage(show.id, show.language);
        } catch (error) {
            logger.warn("crawlVOD => Series page failed for " + show.title + " (" + show.id + "): " + error.message);
        }

        if (!this.pageHasEpisodes(page)) {
            try {
                vods = await this.loadVods(show.id, show.language);
            } catch (error) {
                logger.warn("crawlVOD => VOD fallback failed for " + show.title + " (" + show.id + "): " + error.message);
                if (!page) {
                    this.noteFailedSeries({
                        id: "il_i24news_" + show.language + "_" + show.id,
                        link: "https://video.i24news.tv/serie/" + show.id,
                        name: show.title
                    });
                    return { series: null, skipped: 0, failed: true };
                }
            }
        }

        return Object.assign(seriesFromShow(show, page, vods), { failed: false });
    }

    async ensureWiztiviToken() {
        if (this.wiztiviToken) return this.wiztiviToken;
        if (typeof this.wiztiviCatalogLoader === "function") {
            this.wiztiviToken = "test-token";
            return this.wiztiviToken;
        }
        const hardwareId = new Date().toISOString().replace(/\.\d{3}Z$/, ".000");
        const url = this.wiztiviBase() + "/authenticate?userName=I24News&hardwareId=" + encodeURIComponent(hardwareId) + "&hardwareIdType=browser";
        const payload = await this.fetchJson(url, this.wiztiviHeaders(false));
        const token = payload && payload.accessToken;
        if (!token) throw new Error("Wiztivi authentication returned no access token");
        this.wiztiviToken = token;
        return token;
    }

    async loadWiztiviCatalog(language) {
        if (typeof this.wiztiviCatalogLoader === "function") {
            return this.wiztiviCatalogLoader(language);
        }
        const lang = languageConfig(language);
        if (!lang || !lang.wiztiviCatalogId) return { categories: [] };
        await this.ensureWiztiviToken();
        const url = this.wiztiviBase() + "/catalogs/" + lang.wiztiviCatalogId + "/cms/categories/tvshows?depth=2";
        return this.fetchJson(url, this.wiztiviHeaders(true));
    }

    async loadWiztiviContents(show) {
        if (typeof this.wiztiviContentsLoader === "function") {
            return this.wiztiviContentsLoader(show);
        }
        await this.ensureWiztiviToken();
        const params = parseWiztiviContentsUrl(show.contentsUrl, show.language);
        const pageSize = config().WIZTIVI_PAGE_SIZE || 50;
        const contents = [];
        let start = 0;
        while (start < 5000) {
            const query = new URLSearchParams({
                type: params.type,
                value: params.value,
                provider: params.provider,
                key: params.key,
                value2: params.value2,
                start: String(start),
                number: String(pageSize)
            });
            const payload = await this.fetchJson(this.wiztiviBase() + "/contents?" + query.toString(), this.wiztiviHeaders(true));
            const batch = Array.isArray(payload) ? payload : [];
            if (batch.length === 0) break;
            contents.push.apply(contents, batch);
            if (batch.length < pageSize) break;
            start += pageSize;
            const delay = config().REQUEST_DELAY_MS || 80;
            if (delay > 0) await sleep(delay);
        }
        return contents;
    }

    async loadWiztiviStream(videoId) {
        if (typeof this.wiztiviStreamLoader === "function") {
            return this.wiztiviStreamLoader(videoId);
        }
        await this.ensureWiztiviToken();
        const url = this.wiztiviBase() + "/contents/brightcove/" + encodeURIComponent(videoId) + "/medias/" + encodeURIComponent(videoId) + "_hls";
        return this.fetchJson(url, this.wiztiviHeaders(true));
    }

    async scrapeWiztiviLanguage(language) {
        const catalog = await this.loadWiztiviCatalog(language);
        const shows = showsFromWiztiviCatalog(catalog, language);
        const built = [];
        let skipped = 0;
        let failed = 0;
        for (const show of shows) {
            try {
                const contents = await this.loadWiztiviContents(show);
                const streams = {};
                for (const episode of contents) {
                    const videoId = episode && episode.id;
                    if (!videoId) continue;
                    try {
                        streams[videoId] = await this.loadWiztiviStream(videoId);
                    } catch (error) {
                        logger.warn("crawlVOD => Wiztivi stream failed for " + videoId + ": " + error.message);
                    }
                }
                const result = seriesFromWiztiviShow(show, contents, streams);
                skipped += result.skipped || 0;
                if (result.series) built.push(result.series);
            } catch (error) {
                failed += 1;
                logger.warn("crawlVOD => Wiztivi show " + show.title + " failed: " + error.message);
            }
        }
        return { series: built, skipped, failed, shows: shows.length, source: "wiztivi" };
    }

    async scrapeUnivtecLanguage(language) {
        const shows = await this.discoverUnivtecShows(language);
        const built = [];
        let skipped = 0;
        let empty = 0;
        let failed = 0;
        const concurrency = Math.max(1, config().SERIES_CONCURRENCY || 4);
        const delay = config().REQUEST_DELAY_MS || 80;
        let next = 0;

        const worker = async () => {
            while (next < shows.length) {
                const index = next;
                next += 1;
                const show = shows[index];
                try {
                    const result = await this.scrapeOneUnivtecShow(show);
                    skipped += result.skipped || 0;
                    if (result.failed) failed += 1;
                    if (result.series) built.push(result.series);
                    else empty += 1;
                } catch (error) {
                    failed += 1;
                    empty += 1;
                    logger.warn("crawlVOD => Show " + show.title + " failed: " + error.message);
                    this.noteFailedSeries({
                        id: "il_i24news_" + show.language + "_" + show.id,
                        link: "https://video.i24news.tv/serie/" + show.id,
                        name: show.title
                    });
                }
                if (delay > 0) await sleep(delay);
            }
        };

        if (shows.length > 0) {
            await Promise.all(Array.from({ length: Math.min(concurrency, shows.length) }, () => worker()));
        }
        return { series: built, skipped, empty, failed, shows: shows.length, source: "univtec" };
    }

    async scrapeLanguage(language) {
        try {
            const univtec = await this.scrapeUnivtecLanguage(language);
            if (univtec.series.length > 0) return univtec;
            logger.warn("crawlVOD => Univtec produced no " + language + " series, trying Wiztivi fallback");
        } catch (error) {
            logger.warn("crawlVOD => Univtec " + language + " catalog failed: " + error.message);
        }

        try {
            return await this.scrapeWiztiviLanguage(language);
        } catch (error) {
            logger.warn("crawlVOD => Wiztivi " + language + " fallback failed: " + error.message);
            return { series: [], skipped: 0, empty: 0, failed: 1, shows: 0, source: "none" };
        }
    }

    async crawlVOD() {
        logger.trace("crawlVOD() => Entering");
        const built = [];
        this.languageStats = {};

        for (const language of LANGUAGE_ORDER) {
            const result = await this.scrapeLanguage(language);
            this.languageStats[language] = {
                source: result.source,
                shows: result.shows || 0,
                series: (result.series || []).length,
                videos: (result.series || []).reduce((sum, series) => sum + series.videos.length, 0),
                skipped: result.skipped || 0,
                failed: result.failed || 0
            };
            logger.info(
                "crawlVOD => " + language +
                " source=" + result.source +
                " shows=" + (result.shows || 0) +
                " series=" + (result.series || []).length +
                " videos=" + this.languageStats[language].videos
            );
            built.push.apply(built, result.series || []);
        }

        built.sort((a, b) => {
            if (a.language !== b.language) return LANGUAGE_ORDER.indexOf(a.language) - LANGUAGE_ORDER.indexOf(b.language);
            return a.name.localeCompare(b.name, "en");
        });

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
                CATALOG_TYPE,
                { language: series.language }
            );
        }

        if (built.length === 0) {
            throw new Error("i24NEWS produced no playable series");
        }

        logger.info("crawlVOD => series " + built.length + " stats " + JSON.stringify(this.languageStats));
        logger.trace("crawlVOD() => Exiting");
    }
}

module.exports = I24NewsScraper;
