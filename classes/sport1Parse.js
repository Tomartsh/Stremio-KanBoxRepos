/**
 * Pure helpers for Sport 1 (sport1.maariv.co.il) VOD.
 *
 * League discovery uses the WordPress navigation JSON, then extra shows
 * listed on /vod/ that are missing from that menu. Each league page is
 * identified by pageGlobals.post.id. Video lists come from
 * /wp-json/sport1/v1/league/{id}/video/content, which currently ignores
 * rows=800 and returns about nine cards per page. The scraper pages until
 * the plugin's 800-video cap or an empty page.
 *
 * Playable streams are resolved through Walla dal.walla.co.il/media/{id}.
 * Live responses currently put the HLS URL on data.video.url. Older
 * payloads used stream_urls. Thumbnails are rewritten to 1280x720
 * Cloudinary crops on sport1images.maariv.co.il.
 */

const { PREFIX } = require("./constants");

const CATALOG_SUBTYPE = "1";
const CATALOG_TYPE = "series";
const SITE_BASE = "https://sport1.maariv.co.il";
const VOD_LINK = SITE_BASE + "/vod/";
const DEFAULT_GENRE = "ספורט 1";
const HD_WIDTH = 1280;
const HD_HEIGHT = 720;
const WALLA_HLS_BASE = "https://armageddon-media-proxy.walla.cloud/walla/destination/";

function asList(value) {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
}

function text(value) {
    return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
}

function stripHtml(value) {
    return text(String(value == null ? "" : value).replace(/<[^>]+>/g, " "));
}

function decodeHtml(value) {
    return String(value == null ? "" : value)
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&quot;/gi, "\"")
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">");
}

function cleanTitle(value) {
    return stripHtml(decodeHtml(value));
}

function sport1SeriesId(sourceId) {
    return PREFIX + "sport1_" + String(sourceId);
}

function sport1EpisodeId(seriesId, episodeSourceId) {
    return seriesId + ":" + String(episodeSourceId);
}

function isHttpUrl(url) {
    return /^https?:\/\//i.test(text(url));
}

function isPlayableMediaUrl(url) {
    const value = text(url);
    if (!isHttpUrl(value)) return false;
    return /\.m3u8(\?|$)/i.test(value) || /\.mp4(\?|$)/i.test(value);
}

function isHlsUrl(url) {
    return /\.m3u8(\?|$)/i.test(text(url));
}

function absolutize(url) {
    const value = text(decodeHtml(url));
    if (!value) return "";
    if (isHttpUrl(value)) return value;
    if (value.startsWith("//")) return "https:" + value;
    if (value.startsWith("/")) return SITE_BASE + value;
    return SITE_BASE + "/" + value.replace(/^\.\//, "");
}

function parseJsonPayload(raw) {
    if (raw == null) return null;
    if (typeof raw === "object") return raw;
    const value = String(raw).trim();
    if (!value) return null;
    try {
        return JSON.parse(value);
    } catch (error) {
        return value;
    }
}

function htmlFromPayload(raw) {
    const parsed = parseJsonPayload(raw);
    if (typeof parsed === "string") return parsed;
    if (parsed && typeof parsed === "object") {
        if (typeof parsed.html === "string") return parsed.html;
        if (typeof parsed.content === "string") return parsed.content;
        if (typeof parsed.data === "string") return parsed.data;
    }
    return typeof raw === "string" ? raw : "";
}

function leagueIdFromPageHtml(html) {
    const source = String(html || "");
    const globals = source.match(/pageGlobals\s*=\s*(\{[\s\S]*?\});/);
    if (globals) {
        try {
            const parsed = JSON.parse(globals[1]);
            const id = parsed && (parsed.object_id || (parsed.post && (parsed.post.id || parsed.post.category)));
            if (id != null && String(id).trim()) return String(id).trim();
        } catch (error) {
            // Fall through to the looser id match used by the reference plugin.
        }
    }
    const loose = source.match(/pageGlobals.*?"id"\s*:\s*"?(\d+)/);
    return loose ? loose[1] : "";
}

function walkNavigation(categories, parentTitle, out, seen) {
    for (const category of asList(categories)) {
        if (!category || typeof category !== "object") continue;
        const id = text(category.id);
        const title = cleanTitle(category.title);
        const children = asList(category.children).filter((child) => child && typeof child === "object");
        if (id && title && !seen.has(id)) {
            seen.add(id);
            out.push({
                id,
                title,
                parentTitle: parentTitle || "",
                slug: "",
                link: VOD_LINK,
                poster: "",
                isParent: children.length > 0
            });
        }
        if (children.length) walkNavigation(children, title || parentTitle, out, seen);
    }
}

function leaguesFromNavigation(payload) {
    const parsed = parseJsonPayload(payload);
    const categories = parsed && typeof parsed === "object" ? parsed.categories : [];
    const leagues = [];
    walkNavigation(categories, "", leagues, new Set());
    return leagues;
}

function slugFromHref(href) {
    const value = text(decodeHtml(href)).replace(/^https?:\/\/sport1\.maariv\.co\.il/i, "");
    if (!value || value.startsWith("#") || /javascript:/i.test(value)) return "";
    if (/\/video\/\d+/i.test(value)) return "";
    const cleaned = value.replace(/^\/vod\/?/i, "").replace(/^\/+|\/+$/g, "");
    if (!cleaned || cleaned.includes("/")) return "";
    return cleaned;
}

function posterFromHtmlChunk(chunk) {
    const lazy = [...String(chunk || "").matchAll(/data-lazy=["']([^"']+)["']/gi)].map((match) => match[1]);
    const src = [...String(chunk || "").matchAll(/<img[^>]+src=["']([^"']+)["']/gi)].map((match) => match[1]);
    for (const candidate of lazy.concat(src)) {
        const url = absolutize(candidate);
        if (!isHttpUrl(url)) continue;
        if (/\/themes\//i.test(url) || /play\.svg/i.test(url)) continue;
        if (/sport1images/i.test(url) || /\/image\/upload\//i.test(url)) return upgradeCloudinaryUrl(url);
    }
    for (const candidate of lazy.concat(src)) {
        const url = absolutize(candidate);
        if (!isHttpUrl(url) || /\/themes\//i.test(url) || /play\.svg/i.test(url)) continue;
        return upgradeCloudinaryUrl(url);
    }
    return "";
}

function leaguesFromVodHtml(html) {
    const source = String(html || "");
    const parts = source.split(/<div class="vod-slider">/i).slice(1);
    const leagues = [];
    const seen = new Set();
    for (const part of parts) {
        const heading = part.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
        const title = cleanTitle(heading ? heading[1] : "");
        const hrefs = [...part.matchAll(/<a[^>]+href=["']([^"']+)["']/gi)].map((match) => match[1]);
        let slug = "";
        for (const href of hrefs) {
            slug = slugFromHref(href);
            if (slug) break;
        }
        if (!title || !slug || seen.has(slug)) continue;
        seen.add(slug);
        leagues.push({
            id: "",
            title,
            parentTitle: "",
            slug,
            link: VOD_LINK + slug + "/",
            poster: posterFromHtmlChunk(part)
        });
    }
    return leagues;
}

function leagueTitleKey(title) {
    return cleanTitle(title).toLowerCase();
}

function mergeLeagues(primary, extra) {
    const merged = [];
    const byId = new Map();
    const bySlug = new Map();
    const byTitle = new Map();
    const remember = (league) => {
        if (league.id) byId.set(league.id, league);
        if (league.slug) bySlug.set(league.slug, league);
        const titleKey = leagueTitleKey(league.title);
        if (titleKey) byTitle.set(titleKey, league);
    };
    const add = (league) => {
        if (!league || (!league.id && !league.slug) || !league.title) return;
        const titleHit = byTitle.get(leagueTitleKey(league.title));
        const titleMatch = titleHit && (!league.id || !titleHit.id || league.id === titleHit.id) ? titleHit : null;
        const existing = (league.id && byId.get(league.id)) ||
            (league.slug && bySlug.get(league.slug)) ||
            titleMatch;
        if (existing) {
            if (!existing.id && league.id) existing.id = league.id;
            if (!existing.slug && league.slug) existing.slug = league.slug;
            if (!existing.poster && league.poster) existing.poster = league.poster;
            if ((!existing.link || existing.link === VOD_LINK) && league.link) existing.link = league.link;
            remember(existing);
            return;
        }
        const copy = Object.assign({}, league);
        merged.push(copy);
        remember(copy);
    };
    for (const league of asList(primary)) add(league);
    for (const league of asList(extra)) add(league);
    return merged;
}

function upgradeCloudinaryUrl(url) {
    const value = text(url);
    if (!value) return "";
    if (!/\/image\/upload\//i.test(value)) return value;
    let next = value.replace(/w_\d+/gi, "w_" + HD_WIDTH).replace(/h_\d+/gi, "h_" + HD_HEIGHT);
    if (!/w_\d+/i.test(next) || !/h_\d+/i.test(next)) {
        next = next.replace(/\/image\/upload\//i, "/image/upload/w_" + HD_WIDTH + ",h_" + HD_HEIGHT + ",c_fill/");
    }
    return next;
}

function firstHref(chunk) {
    const matches = [...String(chunk || "").matchAll(/href=["']([^"']+)["']/gi)].map((match) => match[1]);
    for (const href of matches) {
        const url = absolutize(href);
        if (/\/video\/\d+/i.test(url)) return url;
    }
    return matches.length ? absolutize(matches[0]) : "";
}

function videoIdFromChunk(chunk, link) {
    const dataId = String(chunk || "").match(/data-id=["'](\d+)["']/i);
    if (dataId) return dataId[1];
    const fromLink = String(link || "").match(/\/video\/(\d+)/i);
    return fromLink ? fromLink[1] : "";
}

function releasedFromSport1Date(value) {
    const raw = text(decodeHtml(value));
    const dotted = raw.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
    if (dotted) {
        const iso = dotted[3] + "-" + dotted[2].padStart(2, "0") + "-" + dotted[1].padStart(2, "0") + "T00:00:00.000Z";
        const date = new Date(iso);
        return Number.isNaN(date.getTime()) ? "" : date.toISOString();
    }
    const parsed = Date.parse(raw);
    return Number.isNaN(parsed) ? "" : new Date(parsed).toISOString();
}

function videosFromLeagueHtml(html) {
    const source = htmlFromPayload(html);
    const cards = source.split(/<div class="video-card/i).slice(1);
    const videos = [];
    const seen = new Set();
    for (const card of cards) {
        const link = firstHref(card);
        const id = videoIdFromChunk(card, link);
        const titleMatch = card.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
        const title = cleanTitle(titleMatch ? titleMatch[1] : "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const dateMatch = card.match(/class="[^"]*time-video[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
        videos.push({
            id,
            title: title || id,
            link: link || (SITE_BASE + "/video/" + id + "/"),
            poster: posterFromHtmlChunk(card),
            released: releasedFromSport1Date(dateMatch ? dateMatch[1] : ""),
            wallaId: ""
        });
    }
    return videos;
}

function seriesLinkFromLeagueHtml(html, fallback) {
    const source = htmlFromPayload(html);
    const match = source.match(/<div class="all-videos">[\s\S]*?href=["']([^"']+)["']/i);
    if (match) return absolutize(match[1]);
    return fallback || VOD_LINK;
}

function wallaMediaIdFromHtml(html) {
    const source = htmlFromPayload(html);
    const patterns = [
        /media=(\d+)/i,
        /data-video-id=["'](\d+)["']/i,
        /walla-iframe-video[\s\S]{0,400}?media=(\d+)/i
    ];
    for (const pattern of patterns) {
        const match = source.match(pattern);
        if (match) return match[1];
    }
    return "";
}

function constructedHlsUrl(mediaId) {
    const id = text(mediaId);
    if (!/^\d+$/.test(id)) return "";
    return WALLA_HLS_BASE + id + "/hls/1280x720/index.m3u8";
}

function streamFromWallaPayload(payload) {
    const parsed = parseJsonPayload(payload);
    if (!parsed || typeof parsed !== "object") return "";
    if (parsed.result && parsed.result !== "success") return "";
    const video = parsed.data && parsed.data.video ? parsed.data.video : parsed.video || parsed;
    const streams = asList(video && video.stream_urls).filter((item) => item && typeof item === "object");
    for (let i = streams.length - 1; i >= 0; i--) {
        const url = text(streams[i].stream_url || streams[i].url);
        if (isHlsUrl(url) && isPlayableMediaUrl(url)) return url;
    }
    for (let i = streams.length - 1; i >= 0; i--) {
        const url = text(streams[i].stream_url || streams[i].url);
        if (isPlayableMediaUrl(url)) return url;
    }
    const direct = text(video && (video.url || video.stream_url || video.hls_url));
    if (isPlayableMediaUrl(direct)) return direct;
    return "";
}

function genresForLeague(league) {
    const genres = [DEFAULT_GENRE];
    const parent = cleanTitle(league && league.parentTitle);
    const title = cleanTitle(league && league.title);
    if (parent && parent !== DEFAULT_GENRE) genres.push(parent);
    if (title && !genres.includes(title)) genres.push(title);
    return genres;
}

function videoFromResolved(item, seriesId, episodeNumber, streamUrl) {
    if (!item || !item.id || !isPlayableMediaUrl(streamUrl)) return null;
    const video = {
        id: sport1EpisodeId(seriesId, item.id),
        name: item.title || item.id,
        season: 1,
        episode: episodeNumber,
        description: "",
        thumbnail: item.poster || "",
        episodeLink: item.link || "",
        streams: [{ url: streamUrl, name: item.title || item.id }]
    };
    if (item.released) video.released = item.released;
    return video;
}

function seriesFromLeague(league, videos, streamByVideoId) {
    if (!league || !league.id) return { series: null, skipped: 0 };
    const seriesId = sport1SeriesId(league.id);
    const built = [];
    let skipped = 0;
    const streams = streamByVideoId && typeof streamByVideoId === "object" ? streamByVideoId : {};
    for (const item of asList(videos)) {
        const streamUrl = streams[item.id] || item.streamUrl || "";
        const video = videoFromResolved(item, seriesId, built.length + 1, streamUrl);
        if (!video) {
            skipped += 1;
            continue;
        }
        built.push(video);
    }
    if (built.length === 0) return { series: null, skipped };
    const poster = upgradeCloudinaryUrl(league.poster) ||
        (built.find((video) => video.thumbnail) || {}).thumbnail ||
        "";
    return {
        series: {
            id: seriesId,
            name: league.title,
            link: league.link || VOD_LINK,
            poster,
            description: "",
            genres: genresForLeague(league),
            videos: built
        },
        skipped
    };
}

module.exports = {
    CATALOG_SUBTYPE,
    CATALOG_TYPE,
    SITE_BASE,
    VOD_LINK,
    DEFAULT_GENRE,
    asList,
    text,
    cleanTitle,
    sport1SeriesId,
    sport1EpisodeId,
    isPlayableMediaUrl,
    parseJsonPayload,
    htmlFromPayload,
    leagueIdFromPageHtml,
    leaguesFromNavigation,
    leaguesFromVodHtml,
    mergeLeagues,
    upgradeCloudinaryUrl,
    videosFromLeagueHtml,
    seriesLinkFromLeagueHtml,
    wallaMediaIdFromHtml,
    constructedHlsUrl,
    streamFromWallaPayload,
    releasedFromSport1Date,
    seriesFromLeague
};
