const fs = require("fs");
const path = require("path");
const { seriesPosterFromImages } = require("./reshetArtwork.js");

const EXTRA_SHOWS_PATH = path.join(__dirname, "..", "config", "reshet-extra-shows.json");

const LISTING_SLUGS = new Set([
    "",
    "allshows",
    "all-shows",
    "all-shows-list"
]);

// Site sections that are not a VOD show page. /shows/{slug} and
// /all-shows/{slug} still go through the VodPlaylist check.
const SKIP_SECTION = /^\/(news|daytime|entertainment|mood|specials|contact-us|tv-guide|item|general)(\/|$)/i;

function loadReshetExtraShows(filePath) {
    const source = filePath || EXTRA_SHOWS_PATH;
    try {
        const parsed = JSON.parse(fs.readFileSync(source, "utf8"));
        return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
        return [];
    }
}

function normalizePath(raw) {
    if (raw == null) return "";
    let value = String(raw).trim();
    if (!value) return "";
    try {
        if (/^https?:\/\//i.test(value)) {
            value = new URL(value).pathname;
        }
    } catch (error) {
        // Keep the raw path when it is not a valid absolute URL.
    }
    value = value.split("#")[0].split("?")[0].trim();
    if (!value.startsWith("/")) value = "/" + value;
    if (value.length > 1) value = value.replace(/\/+$/, "") + "/";
    return value;
}

function showSlugFromUrl(raw) {
    const pathname = normalizePath(raw);
    if (!pathname) return "";
    const parts = pathname.replace(/\/+$/, "").split("/").filter(Boolean);
    if (!parts.length) return "";
    let slug = parts[parts.length - 1];
    try {
        slug = decodeURIComponent(slug);
    } catch (error) {
        // Keep the raw segment when it is not valid percent-encoding.
    }
    return String(slug).trim();
}

function allShowsUrlForSlug(slug) {
    return "/all-shows/" + slug + "/";
}

/**
 * Pull title + path from the 13tv header, mobile, and VOD sub menus.
 * Items use `url` in the main menu and `link` in the sub menu.
 */
function collectMenuLinks(listJson) {
    const header = listJson
        && listJson.props
        && listJson.props.pageProps
        && listJson.props.pageProps.page
        && listJson.props.pageProps.page.Header;
    if (!header || typeof header !== "object") return [];

    const links = [];
    const seen = new Set();

    function walk(items) {
        if (!Array.isArray(items)) return;
        for (const item of items) {
            if (!item || typeof item !== "object") continue;
            const raw = item.url || item.link || "";
            const title = item.title || item.name || "";
            const pathname = normalizePath(raw);
            if (pathname) {
                const key = pathname.toLowerCase();
                if (!seen.has(key)) {
                    seen.add(key);
                    links.push({ title: String(title || ""), url: pathname });
                }
            }
            walk(item.children);
        }
    }

    walk(header.mainMenu);
    walk(header.mainMenuMobile);
    walk(header.subMenu);
    return links;
}

/**
 * Map a menu path to an /all-shows/{slug}/ candidate, or null when the
 * path is a listing page or a non-VOD section (news, daytime, and similar).
 */
function menuUrlToAllShows(raw) {
    const pathname = normalizePath(raw);
    if (!pathname) return null;
    if (SKIP_SECTION.test(pathname)) return null;

    const showsMatch = pathname.match(/^\/shows\/([^/]+)\/$/i);
    const allShowsMatch = pathname.match(/^\/all-shows\/([^/]+)\/$/i);
    const slugRaw = showsMatch ? showsMatch[1] : (allShowsMatch ? allShowsMatch[1] : null);
    if (!slugRaw) return null;

    let slug = slugRaw;
    try {
        slug = decodeURIComponent(slugRaw);
    } catch (error) {
        // Keep the raw slug when it is not valid percent-encoding.
    }
    if (LISTING_SLUGS.has(String(slug).toLowerCase())) return null;

    return {
        slug: slug,
        url: allShowsUrlForSlug(slug)
    };
}

function listedShowsFromListJson(listJson) {
    try {
        const shows = listJson.props.pageProps.page.Content.PageGrid[0].shows;
        return Array.isArray(shows) ? shows : [];
    } catch (error) {
        return [];
    }
}

function asShowRecord(show, fallbackTitle) {
    if (!show || typeof show !== "object") return null;
    const rawUrl = show.url || show.link || "";
    const mapped = menuUrlToAllShows(rawUrl) || (showSlugFromUrl(rawUrl) ? {
        slug: showSlugFromUrl(rawUrl),
        url: allShowsUrlForSlug(showSlugFromUrl(rawUrl))
    } : null);
    // Listed items are already /all-shows/{slug}/; keep that url when present.
    const currentSeries = rawUrl && /^\/allshows\/series\/\d+\/?$/i.test(normalizePath(rawUrl));
    const url = (rawUrl && /^\/all-shows\/[^/]+\/?$/i.test(normalizePath(rawUrl)))
        ? normalizePath(rawUrl)
        : (currentSeries ? normalizePath(rawUrl) : (mapped ? mapped.url : ""));
    if (!url || url.startsWith("/?")) return null;
    const slug = showSlugFromUrl(url);
    if (!slug || LISTING_SLUGS.has(slug.toLowerCase())) return null;
    return {
        url: url,
        title: show.title || show.name || fallbackTitle || slug,
        poster: show.poster || "",
        id: show.id
    };
}

/**
 * First show for each slug wins. Listed shows stay ahead of extras and
 * menu finds, so a page already on all-shows-list keeps its original record.
 */
function mergeReshetShows(...lists) {
    const bySlug = new Map();
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const show of list) {
            const record = asShowRecord(show);
            if (!record) continue;
            const key = showSlugFromUrl(record.url).toLowerCase();
            if (!key || bySlug.has(key)) continue;
            bySlug.set(key, record);
        }
    }
    return Array.from(bySlug.values());
}

function pageContent(json) {
    if (!json || typeof json !== "object") return null;
    if (json.props && json.props.pageProps && json.props.pageProps.page) {
        return json.props.pageProps.page.Content || null;
    }
    if (json.pageProps && json.pageProps.page) {
        return json.pageProps.page.Content || null;
    }
    return null;
}

function pageHasVodPlaylist(json) {
    const content = pageContent(json);
    const grids = content && content.PageGrid;
    if (!Array.isArray(grids)) return false;
    return grids.some((grid) => grid && grid.grid_type === "VodPlaylist");
}

function nextPageProps(json) {
    if (!json || typeof json !== "object") return null;
    if (json.props && json.props.pageProps) return json.props.pageProps;
    if (json.pageProps) return json.pageProps;
    return null;
}

function leafsFromNextData(json) {
    const pageProps = nextPageProps(json);
    return pageProps && Array.isArray(pageProps.leafs) ? pageProps.leafs : [];
}

function isLeafSeries(serie) {
    if (!serie || typeof serie !== "object") return false;
    const metas = serie.metas && typeof serie.metas === "object" ? serie.metas : {};
    const mediaType = metas.MediaType || serie.typeDescription || "";
    return mediaType === "Series" || serie.type === 1259;
}

function leafSeriesId(serie) {
    const metas = serie && serie.metas && typeof serie.metas === "object" ? serie.metas : {};
    const raw = metas.SeriesID != null ? metas.SeriesID : serie && serie.seriesId;
    const text = String(raw == null ? "" : raw).trim();
    if (!text || text === "0" || !/^\d+$/.test(text)) return "";
    return text;
}

/**
 * Series cards from 13tv homepage / VOD leaf rails. Movies, episodes, and
 * SeriesID 0 are skipped. The first card for a SeriesID wins.
 */
function collectSeriesFromLeafs(leafs) {
    const series = [];
    const seen = new Set();
    for (const leaf of leafs || []) {
        const children = leaf && Array.isArray(leaf.child) ? leaf.child : [];
        for (const serie of children) {
            if (!isLeafSeries(serie)) continue;
            const seriesId = leafSeriesId(serie);
            if (!seriesId || seen.has(seriesId)) continue;
            seen.add(seriesId);
            series.push({
                seriesId: seriesId,
                id: seriesId,
                title: String(serie.name || "").trim(),
                poster: seriesPosterFromImages(serie.images),
                images: Array.isArray(serie.images) ? serie.images : [],
                createDate: serie.createDate || 0
            });
        }
    }
    return series;
}

function collectSeriesFromLeafPages(...pages) {
    const series = [];
    const seen = new Set();
    for (const page of pages) {
        const leafs = Array.isArray(page) ? page : leafsFromNextData(page);
        for (const item of collectSeriesFromLeafs(leafs)) {
            if (seen.has(item.seriesId)) continue;
            seen.add(item.seriesId);
            series.push(item);
        }
    }
    return series;
}

/**
 * Map a current-layout seriesHp path to /all-shows/{slug}/ when the slug is
 * a real show. /shows/vort/ becomes /all-shows/vort/. Listing pages stay out.
 */
function seriesHpToAllShowsUrl(seriesHp) {
    const mapped = menuUrlToAllShows(seriesHp);
    if (mapped) return mapped.url;
    const pathname = normalizePath(seriesHp);
    if (!pathname) return "";
    if (/^\/allshows\/series\/\d+\/$/i.test(pathname)) return pathname;
    const slug = showSlugFromUrl(pathname);
    if (!slug || LISTING_SLUGS.has(slug.toLowerCase())) return "";
    // Listed shows are already matched by SeriesID, so an unlisted
    // /entertainment/{slug}/ or /featured-series/{slug}/ card can use the
    // same slug under /all-shows/.
    return allShowsUrlForSlug(slug);
}

function listedSeriesIds(shows) {
    const ids = new Set();
    for (const show of shows || []) {
        const id = show && show.id != null ? String(show.id).trim() : "";
        if (id && /^\d+$/.test(id)) ids.add(id);
    }
    return ids;
}

function listedSlugs(shows) {
    const slugs = new Set();
    for (const show of shows || []) {
        const slug = showSlugFromUrl(show && show.url).toLowerCase();
        if (slug) slugs.add(slug);
    }
    return slugs;
}

/**
 * Leaf series that are not already on the listing, extras, or menu.
 * Matching is by SeriesID first, then by slug, so a listed show keeps its
 * original url and id.
 */
function leafRecordId(item) {
    if (!item || typeof item !== "object") return "";
    const raw = item.seriesId != null ? item.seriesId : item.id;
    const text = String(raw == null ? "" : raw).trim();
    return /^\d+$/.test(text) ? text : "";
}

function unmatchedLeafSeries(leafSeries, knownShows) {
    const ids = listedSeriesIds(knownShows);
    const slugs = listedSlugs(knownShows);
    const extra = [];
    for (const item of leafSeries || []) {
        const seriesId = leafRecordId(item);
        if (!seriesId) continue;
        if (ids.has(seriesId)) continue;
        const slug = item.url ? showSlugFromUrl(item.url).toLowerCase() : "";
        if (slug && slugs.has(slug)) continue;
        extra.push(item);
    }
    return extra;
}

function normalizeShowTitle(title) {
    return String(title || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function uniqueTitleMap(leafSeries, valueFor) {
    const counts = new Map();
    const values = new Map();
    for (const item of leafSeries || []) {
        const title = normalizeShowTitle(item && item.title);
        const value = valueFor(item);
        if (!title || value == null || value === "") continue;
        counts.set(title, (counts.get(title) || 0) + 1);
        values.set(title, value);
    }
    const unique = new Map();
    for (const [title, value] of values) {
        if (counts.get(title) === 1) unique.set(title, value);
    }
    return unique;
}

function fillEmptyShowPosters(shows, leafSeries) {
    const byId = new Map();
    const bySlug = new Map();
    for (const item of leafSeries || []) {
        if (!item || !item.poster) continue;
        const seriesId = leafRecordId(item);
        if (seriesId) byId.set(seriesId, item.poster);
        const slug = item.url ? showSlugFromUrl(item.url).toLowerCase() : "";
        if (slug) bySlug.set(slug, item.poster);
    }
    const byTitle = uniqueTitleMap(leafSeries, (item) => item && item.poster);
    for (const show of shows || []) {
        if (!show || show.poster) continue;
        const idPoster = show.id != null ? byId.get(String(show.id)) : "";
        const slugPoster = bySlug.get(showSlugFromUrl(show.url).toLowerCase());
        const titlePoster = byTitle.get(normalizeShowTitle(show.title));
        const poster = idPoster || slugPoster || titlePoster || "";
        if (poster) show.poster = poster;
    }
    return shows;
}

function fillMissingShowIds(shows, leafSeries) {
    const bySlug = new Map();
    for (const item of leafSeries || []) {
        const seriesId = leafRecordId(item);
        const slug = item && item.url ? showSlugFromUrl(item.url).toLowerCase() : "";
        if (seriesId && slug) bySlug.set(slug, seriesId);
    }
    const byTitle = uniqueTitleMap(leafSeries, (item) => leafRecordId(item));
    for (const show of shows || []) {
        if (!show) continue;
        const current = show.id == null ? "" : String(show.id).trim();
        if (/^\d+$/.test(current)) continue;
        const slugId = bySlug.get(showSlugFromUrl(show.url).toLowerCase());
        const titleId = byTitle.get(normalizeShowTitle(show.title));
        const seriesId = slugId || titleId || "";
        if (seriesId) show.id = seriesId;
    }
    return shows;
}

/**
 * Unique show list to scrape: all-shows-list, then the extras seed, then
 * header/mobile menu candidates that resolve to a VodPlaylist page.
 */
async function discoverReshetShows(listJson, options) {
    const opts = options || {};
    const extras = Array.isArray(opts.extras) ? opts.extras : loadReshetExtraShows();
    const isVodPlaylist = typeof opts.isVodPlaylist === "function"
        ? opts.isVodPlaylist
        : async () => false;

    const listed = listedShowsFromListJson(listJson);
    const extraShows = extras.map((item) => asShowRecord(item)).filter(Boolean);
    const known = new Set(mergeReshetShows(listed, extraShows).map((show) => {
        return showSlugFromUrl(show.url).toLowerCase();
    }));

    const fromMenu = [];
    const probed = new Set();
    for (const link of collectMenuLinks(listJson)) {
        const candidate = menuUrlToAllShows(link.url);
        if (!candidate) continue;
        const key = candidate.slug.toLowerCase();
        if (known.has(key) || probed.has(key)) continue;
        probed.add(key);
        const show = {
            url: candidate.url,
            title: link.title || candidate.slug,
            poster: "",
            slug: candidate.slug
        };
        let ok = false;
        try {
            ok = await isVodPlaylist(show);
        } catch (error) {
            ok = false;
        }
        if (!ok) continue;
        fromMenu.push(show);
        known.add(key);
    }

    const shows = mergeReshetShows(listed, extraShows, fromMenu);
    const listedSlugs = new Set(mergeReshetShows(listed).map((show) => {
        return showSlugFromUrl(show.url).toLowerCase();
    }));
    const fromExtras = extraShows.filter((show) => {
        return !listedSlugs.has(showSlugFromUrl(show.url).toLowerCase());
    });

    return {
        shows: shows,
        listedCount: mergeReshetShows(listed).length,
        fromExtras: fromExtras,
        fromMenu: fromMenu
    };
}

module.exports = {
    EXTRA_SHOWS_PATH,
    loadReshetExtraShows,
    showSlugFromUrl,
    collectMenuLinks,
    menuUrlToAllShows,
    mergeReshetShows,
    pageHasVodPlaylist,
    discoverReshetShows,
    listedShowsFromListJson,
    leafsFromNextData,
    collectSeriesFromLeafs,
    collectSeriesFromLeafPages,
    seriesHpToAllShowsUrl,
    unmatchedLeafSeries,
    fillEmptyShowPosters,
    fillMissingShowIds,
    listedSeriesIds
};
