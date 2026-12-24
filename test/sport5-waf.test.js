process.env.CATALOG_GATE_OFFLINE = "1";
process.env.WRITE_TO_GITHUB = "false";
process.env.UPDATE_DATABASE = "false";
process.env.SAVE_MODE = "local";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const Sport5Scraper = require("../classes/Sport5Scraper");
const { SPORT5 } = require("../classes/constants");
const { nestedCategoryJobs } = require("../classes/sport5Parse");

const nestedFixtureText = fs.readFileSync(
    path.join(__dirname, "fixtures/sport5/vod-center-nested-sample.json"),
    "utf8"
);
const nestedFixture = JSON.parse(nestedFixtureText);
const subcategoryFixtureText = fs.readFileSync(
    path.join(__dirname, "fixtures/sport5/get-all-categories-sample.json"),
    "utf8"
);
const radioFixtureText = fs.readFileSync(
    path.join(__dirname, "fixtures/sport5/radio-data-sample.json"),
    "utf8"
);

function httpError(status, retryAfterMs) {
    const error = new Error("HTTP " + status + " for GetAllCategories");
    error.statusCode = status;
    if (retryAfterMs != null) error.retryAfterMs = retryAfterMs;
    return error;
}

function jobs(count) {
    return Array.from({ length: count }, (_, index) => ({
        id: String(index),
        name: "cat-" + index,
        topLevelId: "3779"
    }));
}

function preparedScraper(extra) {
    const scraper = new Sport5Scraper();
    scraper.lockEnabled = false;
    scraper.fetchExtras = true;
    scraper.sleepFn = async (ms) => {
        scraper.slept.push(ms);
    };
    scraper.slept = [];
    scraper.subcategoryConcurrency = 1;
    scraper.subcategoryDelayMs = 0;
    scraper.subcategoryRetries = 3;
    scraper.geoBlockConsecutive403 = 3;
    scraper.wafAbortConsecutive403 = 5;
    scraper.wafBackoffMs = [11, 22, 33];
    Object.assign(scraper, extra || {});
    return scraper;
}

test("Sport 5 nested-category defaults stay at the paced WAF-safe rate", () => {
    assert.equal(SPORT5.SUBCATEGORY_CONCURRENCY, 2);
    assert.equal(SPORT5.SUBCATEGORY_DELAY_MS, 250);
    assert.equal(SPORT5.SUBCATEGORY_RETRIES, 3);
    assert.equal(SPORT5.SUBCATEGORY_GEO_BLOCK_CONSECUTIVE_403, 3);
    assert.equal(SPORT5.SUBCATEGORY_WAF_ABORT_CONSECUTIVE_403, 5);
    assert.deepEqual(SPORT5.SUBCATEGORY_WAF_BACKOFF_MS, [15000, 30000, 60000]);
});

test("Set-Cookie headers become a Cookie header for later Sport 5 requests", () => {
    const jar = Sport5Scraper.applySetCookieHeaders(new Map(), {
        "set-cookie": [
            "ASP.NET_SessionId=sess1; path=/; HttpOnly",
            "nlb=nlb1; path=/",
            "TS01f99e04=ts1; Path=/",
            "TS7d15b089027=ts7; Path=/"
        ]
    }, "https://vod.sport5.co.il/HTML/External/VodCentertDS.txt");

    const header = Sport5Scraper.cookieHeaderFromJar(
        jar,
        "https://vod.sport5.co.il/ajax/GetAllCategories.aspx/GettMessage?catID=1"
    );
    assert.match(header, /ASP\.NET_SessionId=sess1/);
    assert.match(header, /nlb=nlb1/);
    assert.match(header, /TS01f99e04=ts1/);
    assert.match(header, /TS7d15b089027=ts7/);
    assert.equal(
        Sport5Scraper.cookieHeaderFromJar(jar, "https://radio.sport5.co.il/data/data.json"),
        ""
    );

    Sport5Scraper.applySetCookieHeaders(jar, {
        "Set-Cookie": "nlb=nlb2; path=/"
    }, "https://vod.sport5.co.il/ajax/GetAllCategories.aspx/GettMessage?catID=1");
    const updated = Sport5Scraper.cookieHeaderFromJar(
        jar,
        "https://vod.sport5.co.il/ajax/GetAllCategories.aspx/GettMessage?catID=2"
    );
    assert.match(updated, /nlb=nlb2/);
    assert.equal(updated.includes("nlb=nlb1"), false);
});

test("Retry-After accepts delay seconds and HTTP dates", () => {
    assert.equal(Sport5Scraper.parseRetryAfterMs({ "retry-after": "15" }), 15000);
    assert.equal(Sport5Scraper.parseRetryAfterMs({ "Retry-After": "0" }), 0);
    const now = Date.parse("Wed, 24 Dec 2026 12:00:00 GMT");
    assert.equal(
        Sport5Scraper.parseRetryAfterMs(
            { "retry-after": "Wed, 24 Dec 2026 12:00:20 GMT" },
            now
        ),
        20000
    );
    assert.equal(Sport5Scraper.parseRetryAfterMs({}), null);
});

test("VodCentertDS cookies are reused on GetAllCategories and updated from later responses", async () => {
    const scraper = preparedScraper();
    scraper.feedLoader = null;
    scraper.radioLoader = null;
    const calls = [];
    scraper.httpGet = async (url, config) => {
        calls.push({
            url,
            cookie: (config.headers && (config.headers.Cookie || config.headers.cookie)) || ""
        });
        if (url.includes("VodCentertDS.txt")) {
            return {
                status: 200,
                data: nestedFixtureText,
                headers: {
                    "set-cookie": [
                        "ASP.NET_SessionId=sess1; path=/; HttpOnly",
                        "nlb=nlb1; path=/",
                        "TS01f99e04=feedts; Path=/"
                    ]
                }
            };
        }
        if (url.includes("GetAllCategories.aspx")) {
            const firstCategory = calls.filter((call) => call.url.includes("GetAllCategories.aspx")).length === 1;
            return {
                status: 200,
                data: subcategoryFixtureText,
                headers: {
                    "set-cookie": firstCategory
                        ? ["TS7d15b089027=ajax1; Path=/", "nlb=nlb2; path=/"]
                        : ["TS7d15b089027=ajax2; Path=/"]
                }
            };
        }
        if (url.includes("radio.sport5.co.il")) {
            return { status: 200, data: radioFixtureText, headers: {} };
        }
        return { status: 404, data: "", headers: {} };
    };

    await scraper.crawlContent();

    const feedCall = calls.find((call) => call.url.includes("VodCentertDS.txt"));
    assert.ok(feedCall);
    assert.equal(feedCall.cookie, "");

    const categoryCalls = calls.filter((call) => call.url.includes("GetAllCategories.aspx"));
    assert.equal(categoryCalls.length, nestedCategoryJobs(nestedFixture).length);
    assert.match(categoryCalls[0].cookie, /ASP\.NET_SessionId=sess1/);
    assert.match(categoryCalls[0].cookie, /nlb=nlb1/);
    assert.match(categoryCalls[0].cookie, /TS01f99e04=feedts/);
    assert.equal(categoryCalls[0].cookie.includes("TS7d15b089027="), false);

    assert.match(categoryCalls[1].cookie, /ASP\.NET_SessionId=sess1/);
    assert.match(categoryCalls[1].cookie, /nlb=nlb2/);
    assert.match(categoryCalls[1].cookie, /TS7d15b089027=ajax1/);

    const last = categoryCalls[categoryCalls.length - 1];
    assert.match(last.cookie, /TS7d15b089027=ajax2/);

    const radioCall = calls.find((call) => call.url.includes("radio.sport5.co.il"));
    assert.ok(radioCall);
    assert.equal(radioCall.cookie, "");
});

test("three consecutive HTTP 403s before any nested success are treated as a geo-block", async () => {
    const scraper = preparedScraper();
    const requested = [];
    scraper.fetchSubcategoryPayload = async (categoryId) => {
        requested.push(String(categoryId));
        throw httpError(403);
    };

    const items = await scraper.loadSubcategoryItems(jobs(8));
    assert.deepEqual(items, {});
    assert.equal(requested.length, 3);
    assert.equal(scraper.slept.some((ms) => ms === 11 || ms === 22 || ms === 33), false);
});

test("a geo-blocked nested crawl still keeps top-level VOD and radio items", async () => {
    const scraper = preparedScraper();
    scraper.feedLoader = async () => nestedFixtureText;
    scraper.radioLoader = async () => radioFixtureText;
    scraper.fetchSubcategoryPayload = async () => {
        throw httpError(403);
    };

    await scraper.crawlContent();
    const json = scraper.getJsonObject();
    assert.equal(json.il_sport5_3779.meta.videos.length, 2);
    assert.equal(json.il_sport5_10079.meta.videos.length, 1);
    const radioIds = Object.keys(json).filter((id) => id.startsWith("il_sport5_radio_"));
    assert.ok(radioIds.length >= 4);
});

test("a mid-run HTTP 403 cools down every worker, retries, and keeps fetching", async () => {
    const scraper = preparedScraper({ subcategoryConcurrency: 2 });
    const attempts = {};
    const requested = [];
    let inFlight = 0;
    let maxInFlight = 0;
    scraper.fetchSubcategoryPayload = async (categoryId) => {
        const id = String(categoryId);
        requested.push(id);
        attempts[id] = (attempts[id] || 0) + 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
            if (id === "2" && attempts[id] === 1) {
                throw httpError(403);
            }
            return subcategoryFixtureText;
        } finally {
            inFlight -= 1;
        }
    };

    const items = await scraper.loadSubcategoryItems(jobs(6));
    assert.equal(Object.keys(items).length, 6);
    assert.equal(attempts["2"], 2);
    assert.equal(requested.includes("5"), true);
    assert.equal(scraper.slept.includes(11), true);
    assert.equal(scraper.slept.includes(22), false);
    assert.ok(maxInFlight <= 2);
});

test("Retry-After is honored when it is longer than the WAF backoff step", async () => {
    const scraper = preparedScraper();
    const attempts = {};
    scraper.fetchSubcategoryPayload = async (categoryId) => {
        const id = String(categoryId);
        attempts[id] = (attempts[id] || 0) + 1;
        if (id === "0") return subcategoryFixtureText;
        if (id === "1" && attempts[id] === 1) throw httpError(403, 40);
        return subcategoryFixtureText;
    };

    const items = await scraper.loadSubcategoryItems(jobs(3));
    assert.equal(Object.keys(items).length, 3);
    assert.equal(scraper.slept.includes(40), true);
    assert.equal(scraper.slept.includes(11), false);
});

test("a single nested category that stays HTTP 403 is skipped and later categories continue", async () => {
    const scraper = preparedScraper();
    const attempts = {};
    scraper.fetchSubcategoryPayload = async (categoryId) => {
        const id = String(categoryId);
        attempts[id] = (attempts[id] || 0) + 1;
        if (id === "2") throw httpError(403);
        return subcategoryFixtureText;
    };

    const items = await scraper.loadSubcategoryItems(jobs(6));
    assert.equal(items["2"], undefined);
    assert.equal(Object.keys(items).sort().join(","), "0,1,3,4,5");
    assert.equal(attempts["2"], 4);
    assert.equal(attempts["5"], 1);
    assert.deepEqual(scraper.slept.filter((ms) => [11, 22, 33].includes(ms)), [11, 22, 33]);
});

test("five consecutive nested categories that stay HTTP 403 after backoff abort the rest", async () => {
    const scraper = preparedScraper();
    const requested = [];
    scraper.fetchSubcategoryPayload = async (categoryId) => {
        const id = String(categoryId);
        requested.push(id);
        if (id === "0" || id === "1") return subcategoryFixtureText;
        throw httpError(403);
    };

    const items = await scraper.loadSubcategoryItems(jobs(12));
    assert.deepEqual(Object.keys(items).sort(), ["0", "1"]);
    const uniqueFailed = [...new Set(requested.filter((id) => id !== "0" && id !== "1"))];
    assert.deepEqual(uniqueFailed, ["2", "3", "4", "5", "6"]);
    assert.equal(requested.includes("7"), false);
    assert.equal(requested.includes("11"), false);
});
