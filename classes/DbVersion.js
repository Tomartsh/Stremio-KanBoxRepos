/**
 * Dedicated catalog version marker.
 *
 * After a successful publish or upsert, scrapers call bumpDbVersion through
 * this one helper. The addon reads the same row once a day at 12:00
 * Asia/Jerusalem and reloads only when the version has changed.
 */

const TABLE = "db_version";
const ROW_ID = "catalog";
const RPC = "bump_db_version";

function normalize(data) {
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return null;
    return {
        version: row.version == null ? null : String(row.version),
        updatedAt: row.updated_at || null,
        source: row.source || null
    };
}

/**
 * Atomically increment the catalog marker.
 * @param {object} supabase - Supabase client with service-role access
 * @param {string} [source] - Scraper or path that published (for example "kanpodcasts")
 * @returns {Promise<{version: string, updatedAt: string|null, source: string|null}>}
 */
async function bumpDbVersion(supabase, source) {
    if (!supabase || typeof supabase.rpc !== "function") {
        throw new Error("bumpDbVersion requires a supabase client");
    }
    const { data, error } = await supabase.rpc(RPC, {
        p_source: source || null
    });
    if (error) {
        throw new Error(error.message || String(error));
    }
    const marker = normalize(data);
    if (!marker || marker.version == null) {
        throw new Error("bumpDbVersion returned no catalog row");
    }
    return marker;
}

/**
 * Read the current catalog marker. Returns null when the row is missing.
 * @param {object} supabase - Supabase client
 * @returns {Promise<{version: string, updatedAt: string|null, source: string|null}|null>}
 */
async function readDbVersion(supabase) {
    if (!supabase || typeof supabase.from !== "function") {
        throw new Error("readDbVersion requires a supabase client");
    }
    const { data, error } = await supabase
        .from(TABLE)
        .select("version, updated_at, source")
        .eq("id", ROW_ID)
        .maybeSingle();
    if (error) {
        throw new Error(error.message || String(error));
    }
    return normalize(data);
}

/**
 * True when an incremental update wrote at least one series, video, or stream.
 * @param {object} [result]
 * @returns {boolean}
 */
function incrementalHasChanges(result) {
    const series = (result && result.series) || {};
    const videos = (result && result.videos) || {};
    const streams = (result && result.streams) || {};
    return (
        Number(series.inserted || 0) +
        Number(series.updated || 0) +
        Number(videos.inserted || 0) +
        Number(videos.updated || 0) +
        Number(streams.inserted || 0)
    ) > 0;
}

module.exports = {
    TABLE,
    ROW_ID,
    RPC,
    bumpDbVersion,
    readDbVersion,
    incrementalHasChanges,
    normalize
};
