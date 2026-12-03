/**
 * Kan Kids podcasts (https://www.kankids.org.il/lobby-kids/podcasts-kids/).
 *
 * The lobby page lists the first 8 shows. The rest come from the
 * RecommendedPodcast "load more" endpoint. Almost every kids show also
 * exists in the adult podcast list (mobile API category 4451) under a
 * different id, so a kids show is matched to the adult series by title and
 * that series is published as subtype "h" instead of "p". A kids show with
 * no adult counterpart is scraped from the kids site.
 *
 * Everything here is pure (no network) so the parsing can be tested on
 * captured pages.
 */

const { parse } = require("node-html-parser");

const KIDS_SUBTYPE = "h";
const ADULT_SUBTYPE = "p";

const SHOW_HREF = /^\/content\/kids\/kids-podcasts\/p-(\d+)\/?$/;

// Kan writes the same word two ways in different catalogs.
const WORD_ALIASES = new Map([
    ["הפודקאסט", "הסכת"],
    ["ההסכת", "הסכת"],
    ["פודקאסט", "הסכת"]
]);

/**
 * One comparable form for a podcast title. Case, niqqud, every kind of
 * apostrophe and quote, separators, and the הפודקאסט / ההסכת spelling are
 * ignored. Exact equality of this form is the only match rule, so
 * "המעבדה" and "המעבדה לילדות וילדים" stay different shows.
 */
function normalizePodcastTitle(title) {
    let text = String(title == null ? "" : title).normalize("NFKC");
    text = text.replace(/[\u0591-\u05C7]/g, "");
    text = text.replace(/[\u05F3\u05F4'"`\u00B4\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u02BC]/g, "");
    text = text.replace(/[|\-\u2010-\u2015:;,.!?()\[\]\/\\]+/g, " ");
    text = text.replace(/\s+/g, " ").trim().toLowerCase();
    if (!text) return "";
    return text
        .split(" ")
        .map((word) => WORD_ALIASES.get(word) || word)
        .join(" ");
}

function absoluteKidsUrl(href, base) {
    const value = String(href || "").trim();
    if (!value) return "";
    if (/^https?:\/\//i.test(value)) return value;
    if (value.startsWith("//")) return "https:" + value;
    const prefix = String(base || "").replace(/\/+$/, "");
    return value.startsWith("/") ? prefix + value : prefix + "/" + value;
}

function asRoot(htmlOrRoot) {
    if (htmlOrRoot == null) return null;
    if (typeof htmlOrRoot === "string") return parse(htmlOrRoot);
    return htmlOrRoot;
}

/**
 * Show cards from the lobby page or from one GetRecommended fragment.
 * A card is a .card-list-item that links to /content/kids/kids-podcasts/p-ID/
 * (no episode id) and has a title. The featured-episode cards on the lobby
 * link to an episode, so they are not shows and are left out.
 * Returns [{ id, title, description, href, poster }] without duplicates.
 */
function parseKidsShowCards(htmlOrRoot, options = {}) {
    const root = asRoot(htmlOrRoot);
    if (!root) return [];
    const base = options.base || "https://www.kankids.org.il";
    const shows = [];
    const seen = new Set();
    for (const item of root.querySelectorAll(".card-list-item")) {
        let id = "";
        let href = "";
        for (const link of item.querySelectorAll("a")) {
            const target = String(link.getAttribute("href") || "").split("?")[0];
            const match = SHOW_HREF.exec(target);
            if (match) {
                id = match[1];
                href = `/content/kids/kids-podcasts/p-${id}/`;
                break;
            }
        }
        if (!id || seen.has(id)) continue;
        const titleElem = item.querySelector("h3");
        const title = titleElem ? titleElem.text.replace(/\s+/g, " ").trim() : "";
        if (!title) continue;
        const descElem = item.querySelector(".description");
        const imgElem = item.querySelector("img");
        const src = imgElem ? String(imgElem.getAttribute("src") || "").split("?")[0] : "";
        seen.add(id);
        shows.push({
            id,
            title,
            description: descElem ? descElem.text.replace(/\s+/g, " ").trim() : "",
            href,
            url: absoluteKidsUrl(href, base),
            poster: src ? absoluteKidsUrl(src, base) : ""
        });
    }
    return shows;
}

/**
 * Join show lists from the lobby and each GetRecommended page. The first
 * list that has a show wins; order is kept.
 */
function mergeKidsShows(...lists) {
    const merged = [];
    const seen = new Set();
    for (const list of lists) {
        for (const show of list || []) {
            if (!show || !show.id || seen.has(show.id)) continue;
            seen.add(show.id);
            merged.push(show);
        }
    }
    return merged;
}

/**
 * Split the kids shows by title against the adult podcast series.
 * `adultSeries` is [{ id, title }]. A kids show is matched when any adult
 * series has the same normalized title; every such adult id is returned,
 * because a duplicate adult listing is still the same show.
 *  - matched: [{ show, adultIds }]
 *  - unmatched: kids shows with no adult series
 *  - kidsTitles: Set of normalized kids titles (for tagging adult series)
 */
function matchKidsShows(kidsShows, adultSeries) {
    const adultByTitle = new Map();
    for (const series of adultSeries || []) {
        const key = normalizePodcastTitle(series && series.title);
        if (!key) continue;
        if (!adultByTitle.has(key)) adultByTitle.set(key, []);
        adultByTitle.get(key).push(String(series.id));
    }
    const matched = [];
    const unmatched = [];
    const kidsTitles = new Set();
    for (const show of kidsShows || []) {
        const key = normalizePodcastTitle(show.title);
        if (!key) continue;
        kidsTitles.add(key);
        const adultIds = adultByTitle.get(key);
        if (adultIds && adultIds.length > 0) matched.push({ show, adultIds });
        else unmatched.push(show);
    }
    return { matched, unmatched, kidsTitles };
}

/**
 * Subtype for one adult podcast series. Kids shows are "h". When the kids
 * lobby could not be read this run (`kidsTitles` is null), a series already
 * published as "h" stays "h" instead of falling back into the adult list.
 */
function subtypeForAdultSeries(title, kidsTitles, publishedSubtype) {
    if (!kidsTitles) return publishedSubtype === KIDS_SUBTYPE ? KIDS_SUBTYPE : ADULT_SUBTYPE;
    return kidsTitles.has(normalizePodcastTitle(title)) ? KIDS_SUBTYPE : ADULT_SUBTYPE;
}

/**
 * datePublished from an episode page's JSON-LD, as an ISO string. The kids
 * site has no li.date-local on listing cards, only this on the episode page.
 */
function extractDatePublished(htmlOrRoot) {
    const root = asRoot(htmlOrRoot);
    if (!root) return "";
    const toIso = (value) => {
        const date = new Date(value);
        return isNaN(date.getTime()) ? "" : date.toISOString();
    };
    const visit = (node) => {
        if (!node || typeof node !== "object") return "";
        if (Array.isArray(node)) {
            for (const item of node) {
                const found = visit(item);
                if (found) return found;
            }
            return "";
        }
        if (typeof node.datePublished === "string") {
            const iso = toIso(node.datePublished);
            if (iso) return iso;
        }
        for (const value of Object.values(node)) {
            if (value && typeof value === "object") {
                const found = visit(value);
                if (found) return found;
            }
        }
        return "";
    };
    for (const script of root.querySelectorAll('script[type="application/ld+json"]')) {
        const text = script.textContent || script.text || "";
        let json = null;
        try {
            json = JSON.parse(text);
        } catch (error) {
            const match = /"datePublished"\s*:\s*"([^"]+)"/.exec(text);
            if (match) {
                const iso = toIso(match[1]);
                if (iso) return iso;
            }
            continue;
        }
        const found = visit(json);
        if (found) return found;
    }
    return "";
}

module.exports = {
    KIDS_SUBTYPE,
    ADULT_SUBTYPE,
    normalizePodcastTitle,
    absoluteKidsUrl,
    parseKidsShowCards,
    mergeKidsShows,
    matchKidsShows,
    subtypeForAdultSeries,
    extractDatePublished
};
