/**
 * Series that are in Supabase for a scraper but absent from the catalog
 * about to be published. The bulk replace deletes every row for that
 * scraper and inserts the catalog, so an omitted series is removed there.
 * Incremental updates never rewrite the other rows, so they must delete
 * these ids themselves.
 */

function catalogRoot(jsonData) {
    if (!jsonData || typeof jsonData !== "object" || Array.isArray(jsonData)) return {};
    if (jsonData.data && typeof jsonData.data === "object" && !Array.isArray(jsonData.data)) {
        return jsonData.data;
    }
    return jsonData;
}

function catalogSeriesIds(jsonData) {
    const ids = new Set();
    for (const [key, series] of Object.entries(catalogRoot(jsonData))) {
        if (!series || typeof series !== "object" || Array.isArray(series)) continue;
        if (!series.meta && series.id == null && series.name == null) continue;
        ids.add(String(series.id || key));
    }
    return ids;
}

function catalogRemovalPlan(existingSeriesIds, jsonData) {
    const next = catalogSeriesIds(jsonData);
    const removed = [];
    const seen = new Set();
    for (const id of existingSeriesIds || []) {
        const key = String(id || "");
        if (!key || seen.has(key)) continue;
        seen.add(key);
        if (!next.has(key)) removed.push(key);
    }
    return {
        kept: Array.from(next),
        removed
    };
}

function info(logger, message) {
    if (logger && typeof logger.info === "function") logger.info(message);
}

/**
 * Delete a series and the videos and streams that belong to it.
 * Streams go first so a video row is not removed while a stream still
 * points at it. Ids are chunked the same way as the bulk replace.
 */
async function deleteSeriesTree(supabase, seriesIds, logger) {
    const ids = [];
    const seen = new Set();
    for (const id of seriesIds || []) {
        const key = String(id || "");
        if (!key || seen.has(key)) continue;
        seen.add(key);
        ids.push(key);
    }
    const removed = { series: 0, videos: 0, streams: 0 };
    if (ids.length === 0) return removed;

    info(logger, `catalogRemoval => Deleting ${ids.length} series and their videos and streams`);
    for (let i = 0; i < ids.length; i += 100) {
        const batch = ids.slice(i, i + 100);
        const selected = await supabase.from("videos").select("id").in("series_id", batch);
        if (selected.error) throw selected.error;
        const videoIds = (selected.data || []).map((row) => row && row.id).filter(Boolean);
        for (let j = 0; j < videoIds.length; j += 1000) {
            const slice = videoIds.slice(j, j + 1000);
            const deletedStreams = await supabase.from("streams").delete().in("video_id", slice);
            if (deletedStreams.error) throw deletedStreams.error;
            removed.streams += slice.length;
        }
        const deletedVideos = await supabase.from("videos").delete().in("series_id", batch);
        if (deletedVideos.error) throw deletedVideos.error;
        removed.videos += videoIds.length;
        const deletedSeries = await supabase.from("series").delete().in("id", batch);
        if (deletedSeries.error) throw deletedSeries.error;
        removed.series += batch.length;
    }
    return removed;
}

module.exports = {
    catalogSeriesIds,
    catalogRemovalPlan,
    deleteSeriesTree
};
