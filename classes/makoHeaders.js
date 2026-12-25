/**
 * Chrome Client-Hints and matching browser headers for mako.co.il.
 *
 * Mako sits behind Radware Bot Manager. A request that carries only some of
 * the headers a real Chrome sends, or that mixes a Firefox User-Agent with
 * Chrome fetch metadata, is what that filter blocks. These sets follow a
 * current Windows Chrome request: Client Hints, User-Agent, Accept,
 * Accept-Language, Referer, and sec-fetch-* values that match the request
 * type (HTML navigation vs JSON/XHR).
 */

const MAKO_CHROME_VERSION = "155";
const MAKO_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + MAKO_CHROME_VERSION + ".0.0.0 Safari/537.36";
const MAKO_ORIGIN = "https://www.mako.co.il";
const MAKO_REFERER = "https://www.mako.co.il/";
const MAKO_BLOCK_RETRY_MS = 2000;

const MAKO_CHROME_HINTS = Object.freeze({
    "Sec-Ch-Ua": '"Google Chrome";v="' + MAKO_CHROME_VERSION + '", "Chromium";v="' + MAKO_CHROME_VERSION + '", "Not(A:Brand";v="24"',
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": '"Windows"',
    "User-Agent": MAKO_USER_AGENT,
    "Accept-Language": "he-IL,he;q=0.9,en-US;q=0.8,en;q=0.7",
    "Accept-Encoding": "gzip, deflate, br",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    DNT: "1"
});

function hostnameOf(url) {
    try {
        return new URL(url).hostname.toLowerCase();
    } catch (error) {
        return "";
    }
}

function isMakoHost(url) {
    const hostname = hostnameOf(url);
    return hostname === "mako.co.il" || hostname.endsWith(".mako.co.il");
}

function isMakoEntitlementUrl(url) {
    const hostname = hostnameOf(url);
    return hostname === "mass.mako.co.il" || String(url || "").includes("entitlementsServices");
}

function isMakoAjaxUrl(url) {
    try {
        const parsed = new URL(url);
        return parsed.pathname === "/AjaxPage" || parsed.searchParams.get("jspName") === "playlist.jsp";
    } catch (error) {
        return String(url || "").includes("/AjaxPage");
    }
}

function cookieFrom(headers) {
    if (!headers || typeof headers !== "object") return "";
    return headers.Cookie || headers.cookie || "";
}

function withCookie(headers, sourceHeaders) {
    const cookie = cookieFrom(sourceHeaders);
    if (!cookie) return headers;
    return Object.assign({}, headers, { Cookie: cookie });
}

function makoChromeHints() {
    return Object.assign({}, MAKO_CHROME_HINTS);
}

/**
 * HTML navigation headers, matching a Chrome document request.
 * @param {object} [options]
 * @param {string} [options.referer]
 * @param {string} [options.cookie]
 */
function makoPageHeaders(options) {
    const opts = options || {};
    const headers = Object.assign(makoChromeHints(), {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
        Priority: "u=0, i",
        "Upgrade-Insecure-Requests": "1",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": opts.referer ? "same-origin" : "none",
        "Sec-Fetch-User": "?1"
    });
    if (opts.referer) headers.Referer = opts.referer;
    if (opts.cookie) headers.Cookie = opts.cookie;
    return headers;
}

/**
 * JSON / XHR headers for catalog, series, season, and AjaxPage playlist calls.
 * AjaxPage also sends Origin, matching the site player's own playlist request.
 * Entitlement calls go to mass.mako.co.il, so Sec-Fetch-Site is same-site.
 * @param {string} url
 * @param {object} [options]
 * @param {string} [options.cookie]
 */
function makoJsonHeaders(url, options) {
    const opts = options || {};
    const headers = Object.assign(makoChromeHints(), {
        Accept: "application/json, text/plain, */*",
        Referer: MAKO_REFERER,
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-origin"
    });

    if (isMakoEntitlementUrl(url)) {
        headers.Origin = MAKO_ORIGIN;
        headers["Sec-Fetch-Site"] = "same-site";
    } else if (isMakoAjaxUrl(url)) {
        headers.Origin = MAKO_ORIGIN;
    }

    if (opts.cookie) headers.Cookie = opts.cookie;
    return headers;
}

/**
 * Pick HTML or JSON headers for a Mako URL. Non-Mako URLs return null.
 * Caller cookies are preserved.
 */
function resolveMakoRequestHeaders(url, asJson, headers) {
    if (!isMakoHost(url)) return null;
    const resolved = asJson ? makoJsonHeaders(url) : makoPageHeaders();
    return withCookie(resolved, headers);
}

function bodyText(body) {
    if (body == null) return "";
    if (typeof body === "string") return body;
    if (Buffer.isBuffer(body)) return body.toString("utf8");
    if (typeof body === "object") {
        try {
            return JSON.stringify(body);
        } catch (error) {
            return "";
        }
    }
    return String(body);
}

function looksLikeJson(text) {
    const trimmed = String(text || "").trim();
    return trimmed.startsWith("{") || trimmed.startsWith("[");
}

function looksLikeHtml(text) {
    const trimmed = String(text || "").trim().toLowerCase();
    return trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html");
}

/**
 * Radware Bot Manager interstitial / block page.
 * Real Mako HTML pages also load stormcaster.js, so a normal document with
 * Mako app markup is not treated as a block.
 */
function isMakoRadwareBlock(input) {
    const status = input && (input.status || input.statusCode);
    const asJson = !!(input && input.asJson);
    const text = bodyText(input && (input.body != null ? input.body : input.data));
    const lower = text.toLowerCase();

    if (status === 403 || status === 429) return true;

    if (asJson) {
        if (!text) return false;
        if (looksLikeJson(text)) return false;
        if (looksLikeHtml(text)) return true;
        if (lower.includes("stormcaster") || lower.includes("perfdrive") || lower.includes("radware")) return true;
        return false;
    }

    if (!text) return false;
    if (lower.includes("access denied") || lower.includes("bot manager")) return true;
    const challenge = lower.includes("stormcaster") || lower.includes("perfdrive") || lower.includes("radware");
    const makoApp = lower.includes("__next_data__") || lower.includes("webpack") || lower.includes("mako-vod");
    if (challenge && !makoApp && text.length < 30000) return true;
    return false;
}

function isMakoBlockedFetchResult(result, asJson) {
    if (!result) return true;
    const error = result.error;
    const status = error && (error.statusCode || (error.response && error.response.status));
    const message = (error && error.message) || "";
    if (status === 403 || status === 429) return true;
    if (/HTML page instead of JSON/i.test(message)) return true;
    if (result.doc != null) {
        return isMakoRadwareBlock({ status: status || 200, body: result.doc, asJson: asJson });
    }
    return false;
}

module.exports = {
    MAKO_CHROME_VERSION,
    MAKO_USER_AGENT,
    MAKO_ORIGIN,
    MAKO_REFERER,
    MAKO_BLOCK_RETRY_MS,
    MAKO_CHROME_HINTS,
    isMakoHost,
    isMakoEntitlementUrl,
    isMakoAjaxUrl,
    makoChromeHints,
    makoPageHeaders,
    makoJsonHeaders,
    resolveMakoRequestHeaders,
    isMakoRadwareBlock,
    isMakoBlockedFetchResult
};
