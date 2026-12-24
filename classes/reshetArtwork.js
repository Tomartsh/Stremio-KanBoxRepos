/**
 * Reshet image URLs.
 *
 * Current-layout series and episode art comes from Kaltura GetImage links.
 * Those default to a small thumbnail unless the URL asks for a size.
 * Cloudinary-style media.reshet.tv links are already full resolution and
 * are left unchanged.
 */

const KALTURA_GET_IMAGE = /\/GetImage\//i;
const SIZE_SUFFIX = /\/width\/\d+\/height\/\d+(?:\/quality\/\d+)?\/?$/i;

const POSTER_SIZE = { width: 800, height: 1200, quality: 90 };
const BACKGROUND_SIZE = { width: 1920, height: 1080, quality: 90 };
const EPISODE_SIZE = { width: 1280, height: 720, quality: 90 };

function isKalturaImageUrl(url) {
    return KALTURA_GET_IMAGE.test(String(url || ""));
}

/**
 * Ask Kaltura for an explicit size. Non-Kaltura URLs, including
 * media.reshet.tv and already-hosted files, are returned as-is.
 * An existing /width/... suffix is replaced so the URL is not stacked.
 */
function upgradeKalturaImageUrl(url, width, height, quality) {
    const raw = String(url == null ? "" : url).trim();
    if (!raw || !isKalturaImageUrl(raw)) return raw;
    const sizeWidth = Number(width);
    const sizeHeight = Number(height);
    const sizeQuality = Number(quality);
    if (!Number.isFinite(sizeWidth) || sizeWidth <= 0) return raw;
    if (!Number.isFinite(sizeHeight) || sizeHeight <= 0) return raw;
    const q = Number.isFinite(sizeQuality) && sizeQuality > 0 ? sizeQuality : 90;
    const base = raw.split("/width/")[0].replace(SIZE_SUFFIX, "").replace(/\/+$/, "");
    return base + "/width/" + sizeWidth + "/height/" + sizeHeight + "/quality/" + q;
}

function upgradeReshetPosterUrl(url) {
    return upgradeKalturaImageUrl(url, POSTER_SIZE.width, POSTER_SIZE.height, POSTER_SIZE.quality);
}

function upgradeReshetBackgroundUrl(url) {
    return upgradeKalturaImageUrl(url, BACKGROUND_SIZE.width, BACKGROUND_SIZE.height, BACKGROUND_SIZE.quality);
}

function upgradeReshetEpisodeImageUrl(url) {
    return upgradeKalturaImageUrl(url, EPISODE_SIZE.width, EPISODE_SIZE.height, EPISODE_SIZE.quality);
}

function imageLabel(image) {
    if (!image || typeof image !== "object") return "";
    return String(image.imageTypeName || image.ratio || "").trim();
}

function findImageUrl(images, preferredNames) {
    const list = Array.isArray(images) ? images : [];
    for (const name of preferredNames || []) {
        for (const image of list) {
            if (image && image.url && imageLabel(image) === name) return String(image.url);
        }
    }
    for (const image of list) {
        if (image && image.url) return String(image.url);
    }
    return "";
}

/**
 * Vertical poster for a series card. Prefer 2x3, then the other portrait
 * cuts, then a landscape fallback.
 */
function seriesPosterFromImages(images) {
    const url = findImageUrl(images, ["2x3", "Portrait_9_16", "9x16", "16x9", "Landscape"]);
    return upgradeReshetPosterUrl(url);
}

function seriesBackgroundFromImages(images) {
    const url = findImageUrl(images, ["16x9", "Landscape", "2x3", "Portrait_9_16", "9x16"]);
    return upgradeReshetBackgroundUrl(url);
}

function episodeThumbFromImages(images) {
    const url = findImageUrl(images, ["16x9", "Landscape"]);
    return upgradeReshetEpisodeImageUrl(url);
}

function upgradePublishedArtwork(series) {
    if (!series || typeof series !== "object") return series;
    if (!series.meta) series.meta = {};
    if (series.meta.poster) series.meta.poster = upgradeReshetPosterUrl(series.meta.poster);
    if (series.poster) series.poster = upgradeReshetPosterUrl(series.poster);
    if (series.meta.logo) series.meta.logo = upgradeReshetPosterUrl(series.meta.logo);
    if (series.meta.background) {
        series.meta.background = isKalturaImageUrl(series.meta.background)
            ? upgradeReshetBackgroundUrl(series.meta.background)
            : series.meta.background;
    }
    const videos = series.meta.videos;
    if (Array.isArray(videos)) {
        for (const video of videos) {
            if (video && video.thumbnail) {
                video.thumbnail = upgradeReshetEpisodeImageUrl(video.thumbnail);
            }
        }
    }
    return series;
}

module.exports = {
    POSTER_SIZE,
    BACKGROUND_SIZE,
    EPISODE_SIZE,
    isKalturaImageUrl,
    upgradeKalturaImageUrl,
    upgradeReshetPosterUrl,
    upgradeReshetBackgroundUrl,
    upgradeReshetEpisodeImageUrl,
    findImageUrl,
    seriesPosterFromImages,
    seriesBackgroundFromImages,
    episodeThumbFromImages,
    upgradePublishedArtwork
};
