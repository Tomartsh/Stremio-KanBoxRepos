const test = require("node:test");
const assert = require("node:assert/strict");
const { HEADERS, MAKO } = require("../classes/constants");
const {
    MAKO_CHROME_VERSION,
    MAKO_USER_AGENT,
    MAKO_BLOCK_RETRY_MS,
    makoPageHeaders,
    makoJsonHeaders,
    resolveMakoRequestHeaders,
    isMakoRadwareBlock,
    isMakoHost
} = require("../classes/makoHeaders");

const utilities = require("../classes/utilities.js");
const fetchCalls = [];
let fetchImpl = async () => ({ items: [] });
utilities.fetchData = async (url, asJson, params, headers) => {
    fetchCalls.push({ url, asJson, params, headers });
    return fetchImpl(url, asJson, params, headers);
};
utilities.fetchDataResult = async (url, asJson, params, headers) => {
    try {
        return { doc: await utilities.fetchData(url, asJson, params, headers), timeout: false, error: null };
    } catch (error) {
        return { doc: null, timeout: false, error };
    }
};
utilities.sleeperTimer = async () => {};
const MakoScraper = require("../classes/MakoScraper");

const CATALOG_URL = MAKO.URL_VOD;
const SERIES_URL = "https://www.mako.co.il/mako-vod-keshet/friday_with_galit_and_yoav?platform=responsive";
const AJAX_URL = MAKO.URL_EPISODE("vcm-1", "channel-1");
const ENTITLEMENT_URL = MAKO.URL_ENTITLEMENT_SERVICES + "?et=gt&lp=/clip.m3u8&rv=AKAMAI";
const HTML_URL = "https://www.mako.co.il/mako-vod";

function chromeHintAssertions(headers) {
    assert.equal(headers["User-Agent"], MAKO_USER_AGENT);
    assert.match(headers["User-Agent"], new RegExp("Chrome/" + MAKO_CHROME_VERSION + "\\.0\\.0\\.0"));
    assert.equal(
        headers["Sec-Ch-Ua"],
        '"Google Chrome";v="' + MAKO_CHROME_VERSION + '", "Chromium";v="' + MAKO_CHROME_VERSION + '", "Not(A:Brand";v="24"'
    );
    assert.equal(headers["Sec-Ch-Ua-Mobile"], "?0");
    assert.equal(headers["Sec-Ch-Ua-Platform"], '"Windows"');
    assert.equal(headers["Accept-Language"], "he-IL,he;q=0.9,en-US;q=0.8,en;q=0.7");
    assert.equal(headers["Accept-Encoding"], "gzip, deflate, br");
}

test("default shared headers are still the Firefox navigation set", () => {
    assert.match(HEADERS["User-Agent"], /Firefox\/143/);
    assert.equal(HEADERS["Sec-Fetch-Dest"], "document");
    assert.equal(HEADERS["sec-ch-ua"], undefined);
});

test("HTML navigation headers match a Chrome document request", () => {
    const headers = makoPageHeaders();
    chromeHintAssertions(headers);
    assert.equal(
        headers.Accept,
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7"
    );
    assert.equal(headers["Sec-Fetch-Dest"], "document");
    assert.equal(headers["Sec-Fetch-Mode"], "navigate");
    assert.equal(headers["Sec-Fetch-Site"], "none");
    assert.equal(headers["Sec-Fetch-User"], "?1");
    assert.equal(headers["Upgrade-Insecure-Requests"], "1");
    assert.equal(headers.Priority, "u=0, i");
    assert.equal(headers.Referer, undefined);
    assert.equal(headers.Origin, undefined);
});

test("same-origin HTML navigation sends Referer and Sec-Fetch-Site same-origin", () => {
    const headers = makoPageHeaders({ referer: "https://www.mako.co.il/" });
    chromeHintAssertions(headers);
    assert.equal(headers.Referer, "https://www.mako.co.il/");
    assert.equal(headers["Sec-Fetch-Dest"], "document");
    assert.equal(headers["Sec-Fetch-Mode"], "navigate");
    assert.equal(headers["Sec-Fetch-Site"], "same-origin");
    assert.equal(headers["Sec-Fetch-User"], "?1");
});

test("catalog and series JSON headers are Chrome XHR, not HTML navigation", () => {
    for (const url of [CATALOG_URL, SERIES_URL]) {
        const headers = makoJsonHeaders(url);
        chromeHintAssertions(headers);
        assert.equal(headers.Accept, "application/json, text/plain, */*");
        assert.equal(headers.Referer, "https://www.mako.co.il/");
        assert.equal(headers["Sec-Fetch-Dest"], "empty");
        assert.equal(headers["Sec-Fetch-Mode"], "cors");
        assert.equal(headers["Sec-Fetch-Site"], "same-origin");
        assert.equal(headers.Origin, undefined);
        assert.equal(headers["Sec-Fetch-User"], undefined);
        assert.equal(headers["Upgrade-Insecure-Requests"], undefined);
    }
});

test("AjaxPage playlist headers add Origin and stay same-origin XHR", () => {
    const headers = makoJsonHeaders(AJAX_URL);
    chromeHintAssertions(headers);
    assert.equal(headers.Accept, "application/json, text/plain, */*");
    assert.equal(headers.Referer, "https://www.mako.co.il/");
    assert.equal(headers.Origin, "https://www.mako.co.il");
    assert.equal(headers["Sec-Fetch-Dest"], "empty");
    assert.equal(headers["Sec-Fetch-Mode"], "cors");
    assert.equal(headers["Sec-Fetch-Site"], "same-origin");
});

test("entitlement headers use the Chrome set with Sec-Fetch-Site same-site", () => {
    const headers = makoJsonHeaders(ENTITLEMENT_URL);
    chromeHintAssertions(headers);
    assert.equal(headers.Origin, "https://www.mako.co.il");
    assert.equal(headers.Referer, "https://www.mako.co.il/");
    assert.equal(headers["Sec-Fetch-Dest"], "empty");
    assert.equal(headers["Sec-Fetch-Mode"], "cors");
    assert.equal(headers["Sec-Fetch-Site"], "same-site");
});

test("resolveMakoRequestHeaders replaces the shared Firefox defaults and keeps cookies", () => {
    assert.equal(isMakoHost(CATALOG_URL), true);
    assert.equal(isMakoHost("https://www.kan.org.il/"), false);
    assert.equal(resolveMakoRequestHeaders("https://www.kan.org.il/", true, HEADERS), null);

    const jsonHeaders = resolveMakoRequestHeaders(CATALOG_URL, true, Object.assign({}, HEADERS, {
        Cookie: "rbzid=keep-me"
    }));
    assert.equal(jsonHeaders["User-Agent"], MAKO_USER_AGENT);
    assert.equal(jsonHeaders["Sec-Fetch-Mode"], "cors");
    assert.equal(jsonHeaders.Cookie, "rbzid=keep-me");
    assert.equal(jsonHeaders["User-Agent"].includes("Firefox"), false);

    const htmlHeaders = resolveMakoRequestHeaders(HTML_URL, false, HEADERS);
    assert.equal(htmlHeaders["Sec-Fetch-Dest"], "document");
    assert.equal(htmlHeaders["Sec-Fetch-Mode"], "navigate");
    assert.equal(htmlHeaders["User-Agent"], MAKO_USER_AGENT);
});

test("Radware block detection flags 403, HTML JSON answers, and challenge pages", () => {
    assert.equal(isMakoRadwareBlock({ status: 403, body: "", asJson: true }), true);
    assert.equal(isMakoRadwareBlock({ status: 429, body: "{}", asJson: true }), true);
    assert.equal(
        isMakoRadwareBlock({
            status: 200,
            asJson: true,
            body: "<!DOCTYPE html><html><body>challenge</body></html>"
        }),
        true
    );
    assert.equal(
        isMakoRadwareBlock({
            status: 200,
            asJson: false,
            body: "<html><script src=\"https://www.mako.co.il/stormcaster.js\"></script></html>"
        }),
        true
    );
    assert.equal(
        isMakoRadwareBlock({
            status: 200,
            asJson: true,
            body: { items: [{ title: "show", note: "blocked:1" }] }
        }),
        false
    );
    assert.equal(
        isMakoRadwareBlock({
            status: 200,
            asJson: false,
            body: "<!DOCTYPE html><html><head><script src=\"/stormcaster.js\"></script></head><body>mako-vod webpack</body></html>"
        }),
        false
    );
});

test("MakoScraper JSON fetches send the hardened catalog, series, and AjaxPage headers", async () => {
    fetchCalls.length = 0;
    fetchImpl = async (url) => {
        if (url === CATALOG_URL) return { items: [] };
        if (String(url).includes("/AjaxPage")) return { media: [] };
        return { seasons: [], channelId: "c" };
    };

    const scraper = new MakoScraper();
    await scraper.fetchMakoJson(CATALOG_URL);
    await scraper.fetchMakoJson(SERIES_URL);
    await scraper.fetchMakoJson(AJAX_URL);

    assert.equal(fetchCalls.length, 3);
    assert.deepEqual(fetchCalls[0].headers, makoJsonHeaders(CATALOG_URL));
    assert.deepEqual(fetchCalls[1].headers, makoJsonHeaders(SERIES_URL));
    assert.deepEqual(fetchCalls[2].headers, makoJsonHeaders(AJAX_URL));
    assert.equal(fetchCalls[2].headers.Origin, "https://www.mako.co.il");
    assert.equal(fetchCalls.every((call) => call.asJson === true), true);
});

test("a successful Mako JSON fetch is not retried", async () => {
    fetchCalls.length = 0;
    fetchImpl = async () => ({ items: [{ title: "ok" }] });
    const scraper = new MakoScraper();
    const data = await scraper.fetchMakoJson(CATALOG_URL);
    assert.equal(data.items[0].title, "ok");
    assert.equal(fetchCalls.length, 1);
});

test("an ordinary 404 is a missing page, not a challenge or retry", async () => {
    fetchCalls.length = 0;
    fetchImpl = async () => {
        const error = new Error("HTTP 404");
        error.statusCode = 404;
        error.response = { status: 404, data: "<html><body>Page not found</body></html>" };
        throw error;
    };
    const scraper = new MakoScraper();
    assert.equal(await scraper.fetchMakoJson(SERIES_URL), null);
    assert.equal(fetchCalls.length, 1);
});

test("a 404 with explicit access denial retains the conservative challenge path", async () => {
    fetchCalls.length = 0;
    let attempts = 0;
    fetchImpl = async () => {
        if (++attempts === 1) {
            const error = new Error("HTTP 404");
            error.response = { status: 404, data: "<html><body>Access denied</body></html>" };
            throw error;
        }
        return { items: [] };
    };
    const scraper = new MakoScraper();
    assert.deepEqual(await scraper.fetchMakoJson(SERIES_URL), { items: [] });
    assert.equal(fetchCalls.length, 2);
});

test("an HTML Radware answer is retried once with the same Chrome JSON headers", async () => {
    fetchCalls.length = 0;
    let attempts = 0;
    fetchImpl = async () => {
        attempts += 1;
        if (attempts === 1) return "<!DOCTYPE html><html><body>radware block</body></html>";
        return { items: [{ title: "recovered" }] };
    };

    const scraper = new MakoScraper();
    const data = await scraper.fetchMakoJson(CATALOG_URL);
    assert.equal(attempts, 2);
    assert.equal(fetchCalls.length, 2);
    assert.equal(data.items[0].title, "recovered");
    assert.deepEqual(fetchCalls[0].headers, fetchCalls[1].headers);
    assert.equal(fetchCalls[1].headers["Sec-Ch-Ua-Platform"], '"Windows"');
    assert.equal(MAKO_BLOCK_RETRY_MS, 2000);
});

test("HTML episode fetches send Chrome navigation headers and retry a challenge page once", async () => {
    const htmlCalls = [];
    const originalFetch = global.fetch;
    let attempts = 0;
    global.fetch = async (url, config) => {
        htmlCalls.push({ url, headers: config && config.headers });
        attempts += 1;
        if (attempts === 1) {
            return {
                ok: true,
                status: 200,
                text: async () => "<html><script src=\"/stormcaster.js\"></script></html>"
            };
        }
        return {
            ok: true,
            status: 200,
            text: async () => "<!DOCTYPE html><html><body>mako-vod webpack 01.01.2026</body></html>"
        };
    };

    try {
        const scraper = new MakoScraper();
        const result = await scraper.fetchMakoHtml(HTML_URL, "https://www.mako.co.il/");
        assert.equal(attempts, 2);
        assert.equal(result.ok, true);
        assert.match(result.html, /01\.01\.2026/);
        assert.deepEqual(htmlCalls[0].headers, makoPageHeaders({ referer: "https://www.mako.co.il/" }));
        assert.equal(htmlCalls[0].headers["Sec-Fetch-Mode"], "navigate");
        assert.equal(htmlCalls[0].headers["Sec-Ch-Ua-Mobile"], "?0");
    } finally {
        global.fetch = originalFetch;
    }
});
