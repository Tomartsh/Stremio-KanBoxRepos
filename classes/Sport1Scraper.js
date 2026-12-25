const axios = require("axios");
const BaseScraper = require("./BaseScraper.js");
const {
    LOG4JS,
    FETCH_METHOD_CONFIG,
    SPORT1
} = require("./constants");
const {
    CATALOG_SUBTYPE,
    CATALOG_TYPE,
    SITE_BASE,
    VOD_LINK,
    leaguesFromNavigation,
    leaguesFromVodHtml,
    mergeLeagues,
    leagueIdFromPageHtml,
    videosFromLeagueHtml,
    seriesLinkFromLeagueHtml,
    wallaMediaIdFromHtml,
    streamFromWallaPayload,
    constructedHlsUrl,
    seriesFromLeague,
    sport1SeriesId
} = require("./sport1Parse.js");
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

const logger = log4js.getLogger("Sport1Scraper");

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function config() {
    return SPORT1 || {};
}

class Sport1Scraper extends BaseScraper {
    constructor() {
        super("Sport1", { exportFilename: "stremio-sport1", databaseKey: "sport1" });
        this.logger = logger;
        this.navigationLoader = null;
        this.vodPageLoader = null;
        this.leaguePageLoader = null;
        this.leagueContentLoader = null;
        this.videoTemplateLoader = null;
        this.wallaLoader = null;
        this.fetchImpl = null;
        this._nextRequestAt = 0;
        this._requestChain = Promise.resolve();
        this._streamCache = new Map();
    }

    async crawlContent() {
        await this.crawlVOD();
    }

    siteBase() {
        return (config().SITE_BASE || SITE_BASE).replace(/\/$/, "");
    }

    requestHeaders(accept) {
        const cfg = config();
        return {
            Accept: accept || "application/json, text/html, */*",
            Origin: cfg.ORIGIN || this.siteBase(),
            Referer: cfg.REFERER || (this.siteBase() + "/vod/"),
            "User-Agent": cfg.USER_AGENT || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"
        };
    }

    navigationUrl() {
        return this.siteBase() + "/wp-json/sport1/v1/navigation";
    }

    vodPageUrl() {
        return this.siteBase() + "/vod/";
    }

    leaguePageUrl(slug) {
        return this.siteBase() + "/vod/" + encodeURIComponent(String(slug)) + "/";
    }

    leagueContentUrl(leagueId, page) {
        const rows = config().ROWS_PER_REQUEST || 800;
        return this.siteBase() + "/wp-json/sport1/v1/league/" + encodeURIComponent(String(leagueId)) +
            "/video/content?is_mobile=false&rows=" + rows + "&page=" + page;
    }

    videoTemplateUrl(videoId) {
        return this.siteBase() + "/wp-json/sport1/v1/content/video/" + encodeURIComponent(String(videoId)) + "/template";
    }

    wallaUrl(mediaId) {
        const base = (config().WALLA_BASE || "https://dal.walla.co.il").replace(/\/$/, "");
        return base + "/media/" + encodeURIComponent(String(mediaId)) + "?origin=www.walla.co.il";
    }

    retryable(error) {
        const status = error && (error.statusCode || (error.response && error.response.status));
        if (status === 429 || status === 403) return true;
        if (status >= 500) return true;
        if (error && /timeout/i.test(error.message || "")) return true;
        if (!status && error && error.code && /ECONNABORTED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED/i.test(error.code)) return true;
        return false;
    }

    async paceRequest() {
        const delay = config().REQUEST_DELAY_MS == null ? 300 : config().REQUEST_DELAY_MS;
        const run = this._requestChain.then(async () => {
            const now = Date.now();
            const wait = Math.max(0, this._nextRequestAt - now);
            if (wait > 0) await sleep(wait);
            this._nextRequestAt = Date.now() + Math.max(0, delay);
        });
        this._requestChain = run.catch(() => {});
        await run;
    }

    async fetchUrl(url, accept) {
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
                    headers: this.requestHeaders(accept),
                    validateStatus: (status) => status < 500 && status !== 429 && status !== 403,
                    maxRedirects: 5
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
                logger.warn("fetchUrl => " + url + " failed (" + error.message + "), retry in " + wait + "ms");
                await sleep(wait);
            }
        }
        throw lastError;
    }

    async loadNavigation() {
        if (typeof this.navigationLoader === "function") {
            return this.navigationLoader();
        }
        return this.fetchUrl(this.navigationUrl(), "application/json, text/plain, */*");
    }

    async loadVodPage() {
        if (typeof this.vodPageLoader === "function") {
            return this.vodPageLoader();
        }
        try {
            return await this.fetchUrl(this.vodPageUrl(), "text/html,application/xhtml+xml");
        } catch (error) {
            logger.warn("crawlVOD => VOD page failed: " + error.message);
            return "";
        }
    }

    async loadLeaguePage(slug) {
        if (typeof this.leaguePageLoader === "function") {
            return this.leaguePageLoader(slug);
        }
        return this.fetchUrl(this.leaguePageUrl(slug), "text/html,application/xhtml+xml");
    }

    async loadLeagueContent(leagueId, page) {
        if (typeof this.leagueContentLoader === "function") {
            return this.leagueContentLoader(leagueId, page);
        }
        return this.fetchUrl(this.leagueContentUrl(leagueId, page), "application/json, text/plain, */*");
    }

    async loadVideoTemplate(videoId) {
        if (typeof this.videoTemplateLoader === "function") {
            return this.videoTemplateLoader(videoId);
        }
        return this.fetchUrl(this.videoTemplateUrl(videoId), "application/json, text/html, */*");
    }

    async loadWallaMedia(mediaId) {
        if (typeof this.wallaLoader === "function") {
            return this.wallaLoader(mediaId);
        }
        return this.fetchUrl(this.wallaUrl(mediaId), "application/json, text/plain, */*");
    }

    async discoverLeagues() {
        let navigation = [];
        try {
            navigation = leaguesFromNavigation(await this.loadNavigation());
        } catch (error) {
            logger.warn("crawlVOD => Navigation failed: " + error.message);
        }
        const vodHtml = await this.loadVodPage();
        const extras = leaguesFromVodHtml(vodHtml);
        const merged = mergeLeagues(navigation, extras);
        for (const league of merged) {
            if (league.id || !league.slug) continue;
            try {
                const html = await this.loadLeaguePage(league.slug);
                league.id = leagueIdFromPageHtml(html);
                if (!league.link || league.link === VOD_LINK) {
                    league.link = this.leaguePageUrl(league.slug);
                }
            } catch (error) {
                logger.warn("crawlVOD => League page failed for " + league.slug + ": " + error.message);
            }
        }
        return mergeLeagues(merged, []).filter((league) => league.id && league.title && !league.isParent);
    }

    async loadLeagueVideos(league) {
        const maxVideos = config().MAX_VIDEOS_PER_LEAGUE || 800;
        const maxPages = config().MAX_PAGES_PER_LEAGUE || 120;
        const videos = [];
        const seen = new Set();
        let seriesLink = league.link || VOD_LINK;
        for (let page = 1; page <= maxPages && videos.length < maxVideos; page++) {
            const payload = await this.loadLeagueContent(league.id, page);
            if (page === 1) {
                seriesLink = seriesLinkFromLeagueHtml(payload, seriesLink);
            }
            const batch = videosFromLeagueHtml(payload);
            logger.info("crawlVOD => " + league.title + " page " + page + " listed " + batch.length + " videos");
            if (batch.length === 0) break;
            let added = 0;
            for (const video of batch) {
                if (seen.has(video.id)) continue;
                seen.add(video.id);
                videos.push(video);
                added += 1;
                if (videos.length >= maxVideos) break;
            }
            if (added === 0) break;
        }
        league.link = seriesLink;
        return videos;
    }

    publishedStreamFor(leagueId, videoId) {
        const episodeId = sport1SeriesId(leagueId) + ":" + videoId;
        const reused = this.reusablePublishedStream(episodeId);
        return reused && reused.url ? reused.url : "";
    }

    async resolveStream(video, leagueId) {
        if (this._streamCache.has(video.id)) return this._streamCache.get(video.id);
        const published = this.publishedStreamFor(leagueId, video.id);
        if (published) {
            this._streamCache.set(video.id, published);
            return published;
        }
        let mediaId = video.wallaId || "";
        if (!mediaId) {
            const template = await this.loadVideoTemplate(video.id);
            mediaId = wallaMediaIdFromHtml(template);
        }
        if (!mediaId) {
            this._streamCache.set(video.id, "");
            return "";
        }
        let streamUrl = "";
        try {
            streamUrl = streamFromWallaPayload(await this.loadWallaMedia(mediaId));
        } catch (error) {
            logger.warn("crawlVOD => Walla media " + mediaId + " failed: " + error.message);
        }
        if (!streamUrl) streamUrl = constructedHlsUrl(mediaId);
        this._streamCache.set(video.id, streamUrl);
        return streamUrl;
    }

    async crawlVOD() {
        logger.trace("crawlVOD() => Entering");
        this._streamCache = new Map();
        const leagues = await this.discoverLeagues();
        if (leagues.length === 0) {
            throw new Error("Sport 1 league list was empty");
        }
        logger.info("crawlVOD => " + leagues.length + " Sport 1 leagues listed");

        const concurrency = Math.max(1, config().SERIES_CONCURRENCY || 2);
        let next = 0;
        let skipped = 0;
        let empty = 0;
        let failed = 0;
        const built = [];

        const worker = async () => {
            while (next < leagues.length) {
                const index = next;
                next += 1;
                const league = leagues[index];
                try {
                    const videos = await this.loadLeagueVideos(league);
                    logger.info("crawlVOD => Resolving " + videos.length + " streams for " + league.title);
                    const streamByVideoId = {};
                    let resolved = 0;
                    for (const video of videos) {
                        try {
                            streamByVideoId[video.id] = await this.resolveStream(video, league.id);
                        } catch (error) {
                            logger.warn("crawlVOD => Stream failed for " + video.id + ": " + error.message);
                            streamByVideoId[video.id] = "";
                        }
                        resolved += 1;
                        if (resolved % 25 === 0 || resolved === videos.length) {
                            logger.info("crawlVOD => " + league.title + " streams " + resolved + "/" + videos.length);
                        }
                    }
                    const result = seriesFromLeague(league, videos, streamByVideoId);
                    skipped += result.skipped || 0;
                    if (result.series) built.push(result.series);
                    else empty += 1;
                } catch (error) {
                    failed += 1;
                    empty += 1;
                    logger.warn("crawlVOD => " + league.title + " failed: " + error.message);
                    this.noteFailedSeries({
                        id: sport1SeriesId(league.id),
                        link: league.link || VOD_LINK,
                        name: league.title
                    });
                }
            }
        };

        await Promise.all(Array.from({ length: Math.min(concurrency, leagues.length) }, () => worker()));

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
            throw new Error("Sport 1 produced no playable series");
        }

        logger.info(
            "crawlVOD => series " + built.length +
            ", empty " + empty +
            ", failed " + failed +
            ", skipped videos " + skipped
        );
        logger.trace("crawlVOD() => Exiting");
    }
}

module.exports = Sport1Scraper;
