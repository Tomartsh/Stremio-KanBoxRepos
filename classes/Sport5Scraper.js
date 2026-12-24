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

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function sport5Setting(name, fallback) {
    if (SPORT5 && SPORT5[name] != null) return SPORT5[name];
    return fallback;
}

function readHeader(headers, name) {
    if (!headers) return undefined;
    if (typeof headers.get === "function") {
        const value = headers.get(name);
        if (value != null) return value;
    }
    const wanted = String(name).toLowerCase();
    const key = Object.keys(headers).find((entry) => entry.toLowerCase() === wanted);
    return key ? headers[key] : undefined;
}

function hostFromUrl(url) {
    try {
        return new URL(url).hostname.toLowerCase();
    } catch (error) {
        return "";
    }
}

function cookieDomainMatches(requestHost, cookieDomain) {
    const host = String(requestHost || "").toLowerCase();
    const domain = String(cookieDomain || "").toLowerCase().replace(/^\./, "");
    if (!host || !domain) return false;
    return host === domain || host.endsWith("." + domain);
}

function parseSetCookieEntry(entry, defaultHost) {
    const text = String(entry || "").trim();
    if (!text) return null;
    const parts = text.split(";");
    const pair = parts[0];
    const eq = pair.indexOf("=");
    if (eq <= 0) return null;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name) return null;

    let domain = String(defaultHost || "").toLowerCase();
    let maxAge = null;
    let expired = false;
    for (let i = 1; i < parts.length; i++) {
        const attribute = parts[i].trim();
        if (!attribute) continue;
        const sep = attribute.indexOf("=");
        const key = (sep === -1 ? attribute : attribute.slice(0, sep)).trim().toLowerCase();
        const attrValue = sep === -1 ? "" : attribute.slice(sep + 1).trim();
        if (key === "domain" && attrValue) {
            domain = attrValue.toLowerCase().replace(/^\./, "");
        } else if (key === "max-age") {
            maxAge = Number(attrValue);
            if (Number.isFinite(maxAge) && maxAge <= 0) expired = true;
        } else if (key === "expires" && attrValue) {
            const expiresAt = Date.parse(attrValue);
            if (!Number.isNaN(expiresAt) && expiresAt <= Date.now()) expired = true;
        }
    }

    return { name, value, domain, expired };
}

function applySetCookieHeaders(jar, headers, url) {
    const store = jar instanceof Map ? jar : new Map();
    const raw = readHeader(headers, "set-cookie");
    const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    const defaultHost = hostFromUrl(url);
    for (const entry of list) {
        const parsed = parseSetCookieEntry(entry, defaultHost);
        if (!parsed) continue;
        const key = parsed.domain + "\n" + parsed.name;
        if (parsed.expired) {
            store.delete(key);
            continue;
        }
        store.set(key, {
            name: parsed.name,
            value: parsed.value,
            domain: parsed.domain
        });
    }
    return store;
}

function cookieHeaderFromJar(jar, url) {
    if (!(jar instanceof Map) || jar.size === 0) return "";
    const host = hostFromUrl(url);
    const pairs = [];
    const seen = new Set();
    for (const cookie of jar.values()) {
        if (!cookieDomainMatches(host, cookie.domain)) continue;
        if (seen.has(cookie.name)) {
            const index = pairs.findIndex((pair) => pair.startsWith(cookie.name + "="));
            if (index !== -1) pairs.splice(index, 1);
        }
        seen.add(cookie.name);
        pairs.push(cookie.name + "=" + cookie.value);
    }
    return pairs.join("; ");
}

function parseRetryAfterMs(headers, nowMs) {
    const raw = readHeader(headers, "retry-after");
    if (raw == null || raw === "") return null;
    const text = String(raw).trim();
    const seconds = Number(text);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const dateMs = Date.parse(text);
    if (Number.isNaN(dateMs)) return null;
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    return Math.max(0, dateMs - now);
}

class Sport5Scraper extends BaseScraper {
    constructor() {
        super("Sport5", { exportFilename: "stremio-sport5", databaseKey: "sport5" });
        this.logger = logger;
        this.feedLoader = null;
        this.subcategoryLoader = null;
        this.radioLoader = null;
        this.fetchExtras = null;
        this.httpGet = null;
        this.sleepFn = null;
        this.sessionCookies = new Map();
        this.subcategoryConcurrency = null;
        this.subcategoryDelayMs = null;
        this.subcategoryTimeoutMs = null;
        this.subcategoryRetries = null;
        this.geoBlockConsecutive403 = null;
        this.wafAbortConsecutive403 = null;
        this.wafBackoffMs = null;
    }

    nestedSettings() {
        const backoff = this.wafBackoffMs || sport5Setting("SUBCATEGORY_WAF_BACKOFF_MS", [15000, 30000, 60000]);
        return {
            concurrency: this.subcategoryConcurrency || sport5Setting("SUBCATEGORY_CONCURRENCY", 2),
            delayMs: this.subcategoryDelayMs != null ? this.subcategoryDelayMs : sport5Setting("SUBCATEGORY_DELAY_MS", 250),
            timeoutMs: this.subcategoryTimeoutMs || sport5Setting("SUBCATEGORY_TIMEOUT_MS", 15000),
            retries: this.subcategoryRetries != null ? this.subcategoryRetries : sport5Setting("SUBCATEGORY_RETRIES", 3),
            geoBlockConsecutive403: this.geoBlockConsecutive403 || sport5Setting("SUBCATEGORY_GEO_BLOCK_CONSECUTIVE_403", 3),
            wafAbortConsecutive403: this.wafAbortConsecutive403 || sport5Setting("SUBCATEGORY_WAF_ABORT_CONSECUTIVE_403", 5),
            wafBackoffMs: Array.isArray(backoff) && backoff.length ? backoff : [15000, 30000, 60000]
        };
    }

    async waitMs(ms) {
        const duration = Number(ms);
        if (!Number.isFinite(duration) || duration <= 0) return;
        const sleeper = typeof this.sleepFn === "function" ? this.sleepFn : sleep;
        await sleeper(duration);
    }

    resetSessionCookies() {
        this.sessionCookies = new Map();
    }

    absorbResponseCookies(url, response) {
        if (!response) return;
        applySetCookieHeaders(this.sessionCookies, response.headers, url);
    }

    cookieHeaderForUrl(url) {
        return cookieHeaderFromJar(this.sessionCookies, url);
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

    requestHeaders(accept, url) {
        const headers = Object.assign({}, HEADERS, {
            Accept: accept || "application/json, text/plain, */*"
        });
        const cookie = url ? this.cookieHeaderForUrl(url) : "";
        if (cookie) headers.Cookie = cookie;
        return headers;
    }

    async requestGet(url, config) {
        if (typeof this.httpGet === "function") {
            return this.httpGet(url, config);
        }
        return axios.get(url, config);
    }

    async fetchFeedText(url, options = {}) {
        const response = await this.requestGet(url, {
            timeout: options.timeout || FETCH_METHOD_CONFIG.REQUEST_TIMEOUT,
            headers: this.requestHeaders(options.accept, url),
            responseType: "text",
            transformResponse: [(data) => data],
            validateStatus: (status) => status < 500
        });
        this.absorbResponseCookies(url, response);
        if (response.status >= 400) {
            const error = new Error("HTTP " + response.status + " for " + url);
            error.statusCode = response.status;
            error.retryAfterMs = parseRetryAfterMs(response.headers);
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
        const settings = this.nestedSettings();
        let lastError = null;
        for (let attempt = 0; attempt <= settings.retries; attempt++) {
            try {
                const raw = await this.fetchFeedText(url, {
                    timeout: settings.timeoutMs,
                    accept: "application/json, text/plain, */*"
                });
                return raw;
            } catch (error) {
                lastError = error;
                if (error.statusCode === 403 || error.statusCode === 404) {
                    throw error;
                }
                if (attempt < settings.retries) {
                    await this.waitMs(settings.delayMs * (attempt + 2));
                }
            }
        }
        throw lastError;
    }

    wafBackoffDelayMs(level, retryAfterMs) {
        const steps = this.nestedSettings().wafBackoffMs;
        const index = Math.max(0, Math.min(level, steps.length - 1));
        const base = Number(steps[index]) || 0;
        if (retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs > base) {
            return retryAfterMs;
        }
        return base;
    }

    async loadSubcategoryItems(jobs) {
        if (typeof this.subcategoryLoader === "function") {
            return this.subcategoryLoader(jobs);
        }
        if (!this.extrasEnabled() || !jobs.length) return {};

        const settings = this.nestedSettings();
        const itemsById = {};
        let geoBlocked = false;
        let wafAborted = false;
        let loggedStop = false;
        let fetched = 0;
        let failed = 0;
        let next = 0;
        let consecutive403 = 0;
        let consecutivePostBackoff403 = 0;
        let wafBackoffLevel = 0;
        let activeCooldown = null;

        const stopNested = () => geoBlocked || wafAborted;

        const waitForCooldown = async () => {
            while (activeCooldown && !stopNested()) {
                await activeCooldown;
            }
        };

        const enterWafCooldown = async (retryAfterMs) => {
            if (activeCooldown) {
                await activeCooldown;
                return;
            }
            const wait = this.wafBackoffDelayMs(wafBackoffLevel, retryAfterMs);
            wafBackoffLevel += 1;
            logger.warn(
                "crawlVOD => Nested category HTTP 403 after " + fetched +
                " successes; cooling down " + wait + "ms for WAF throttling"
            );
            activeCooldown = this.waitMs(wait).finally(() => {
                activeCooldown = null;
            });
            await activeCooldown;
        };

        const fetchJob = async (job) => {
            const maxAttempts = 1 + settings.retries;
            let lastError = null;
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
                await waitForCooldown();
                if (stopNested()) {
                    const stopped = lastError || new Error("nested category fetch stopped");
                    throw stopped;
                }
                try {
                    return await this.fetchSubcategoryPayload(job.id);
                } catch (error) {
                    lastError = error;
                    if (error.statusCode !== 403) throw error;

                    if (fetched === 0) {
                        consecutive403 += 1;
                        if (consecutive403 >= settings.geoBlockConsecutive403) {
                            geoBlocked = true;
                            throw error;
                        }
                        if (attempt < maxAttempts - 1) {
                            await this.waitMs(settings.delayMs);
                            continue;
                        }
                        throw error;
                    }

                    if (attempt < maxAttempts - 1) {
                        await enterWafCooldown(error.retryAfterMs);
                        continue;
                    }

                    consecutivePostBackoff403 += 1;
                    if (consecutivePostBackoff403 >= settings.wafAbortConsecutive403) {
                        wafAborted = true;
                    }
                    throw error;
                }
            }
            throw lastError;
        };

        const worker = async () => {
            while (!stopNested()) {
                await waitForCooldown();
                if (stopNested() || next >= jobs.length) return;
                const index = next;
                next += 1;
                const job = jobs[index];
                try {
                    const raw = await fetchJob(job);
                    const items = itemsFromSubcategoryPayload(raw);
                    itemsById[job.id] = items;
                    fetched += 1;
                    consecutive403 = 0;
                    consecutivePostBackoff403 = 0;
                    wafBackoffLevel = 0;
                } catch (error) {
                    failed += 1;
                    if (error.statusCode === 403 && geoBlocked) {
                        if (!loggedStop) {
                            loggedStop = true;
                            logger.warn(
                                "crawlVOD => GetAllCategories.aspx is geo-blocked (HTTP 403). " +
                                "Keeping top-level Sport 5 items and skipping remaining nested categories."
                            );
                        }
                        return;
                    }
                    if (error.statusCode === 403 && wafAborted) {
                        if (!loggedStop) {
                            loggedStop = true;
                            logger.warn(
                                "crawlVOD => Nested categories kept returning HTTP 403 after WAF backoff. " +
                                "Keeping fetched nested items and skipping the rest."
                            );
                        }
                        return;
                    }
                    logger.warn(
                        "crawlVOD => Nested category " + job.id +
                        " (" + (job.name || job.topLevelId) + ") failed: " + error.message
                    );
                }
                if (settings.delayMs > 0) await this.waitMs(settings.delayMs);
            }
        };

        const pool = Math.max(1, Math.min(settings.concurrency, jobs.length));
        logger.info(
            "crawlVOD => Fetching " + jobs.length +
            " nested Sport 5 categories with concurrency " + pool
        );
        await Promise.all(Array.from({ length: pool }, () => worker()));
        logger.info(
            "crawlVOD => Nested categories fetched " + fetched +
            ", failed " + failed +
            (geoBlocked ? ", geo-blocked" : "") +
            (wafAborted ? ", waf-aborted" : "")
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
        this.resetSessionCookies();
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

Sport5Scraper.applySetCookieHeaders = applySetCookieHeaders;
Sport5Scraper.cookieHeaderFromJar = cookieHeaderFromJar;
Sport5Scraper.parseRetryAfterMs = parseRetryAfterMs;
Sport5Scraper.parseSetCookieEntry = parseSetCookieEntry;

module.exports = Sport5Scraper;
