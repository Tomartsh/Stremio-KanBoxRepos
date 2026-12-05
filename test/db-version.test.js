const test = require("node:test");
const assert = require("node:assert/strict");
const {
    TABLE,
    ROW_ID,
    RPC,
    bumpDbVersion,
    readDbVersion,
    incrementalHasChanges,
    normalize
} = require("../classes/DbVersion");
const DatabaseUpdater = require("../classes/DatabaseUpdater");

function fakeClient(handlers) {
    return {
        rpc: async (name, args) => {
            if (handlers.rpc) return handlers.rpc(name, args);
            return { data: null, error: new Error("unexpected rpc") };
        },
        from: (table) => {
            if (handlers.from) return handlers.from(table);
            throw new Error("unexpected from " + table);
        }
    };
}

test("normalize accepts a row or a one-row array", () => {
    assert.deepEqual(normalize({ version: 7, updated_at: "2026-12-03T14:36:00.000Z", source: "kanpodcasts" }), {
        version: "7",
        updatedAt: "2026-12-03T14:36:00.000Z",
        source: "kanpodcasts"
    });
    assert.deepEqual(normalize([{ version: 1, updated_at: null, source: null }]), {
        version: "1",
        updatedAt: null,
        source: null
    });
    assert.equal(normalize(null), null);
    assert.equal(normalize([]), null);
});

test("incrementalHasChanges is false when every count is zero", () => {
    assert.equal(incrementalHasChanges({
        series: { inserted: 0, updated: 0, skipped: 4 },
        videos: { inserted: 0, updated: 0 },
        streams: { inserted: 0 }
    }), false);
    assert.equal(incrementalHasChanges({
        series: { inserted: 1, updated: 0 },
        videos: { inserted: 0, updated: 0 },
        streams: { inserted: 0 }
    }), true);
    assert.equal(incrementalHasChanges({
        series: { inserted: 0, updated: 2 },
        videos: { inserted: 0, updated: 0 },
        streams: { inserted: 0 }
    }), true);
    assert.equal(incrementalHasChanges(undefined), false);
});

test("bumpDbVersion calls the single RPC and returns the new marker", async () => {
    const calls = [];
    const supabase = fakeClient({
        rpc: async (name, args) => {
            calls.push({ name, args });
            return {
                data: [{ version: 4, updated_at: "2026-12-05T10:00:00.000Z", source: "mako" }],
                error: null
            };
        }
    });
    const marker = await bumpDbVersion(supabase, "mako");
    assert.deepEqual(calls, [{ name: RPC, args: { p_source: "mako" } }]);
    assert.deepEqual(marker, {
        version: "4",
        updatedAt: "2026-12-05T10:00:00.000Z",
        source: "mako"
    });
});

test("bumpDbVersion throws when the RPC errors", async () => {
    const supabase = fakeClient({
        rpc: async () => ({ data: null, error: { message: "function does not exist" } })
    });
    await assert.rejects(() => bumpDbVersion(supabase, "mako"), /function does not exist/);
});

test("readDbVersion selects the catalog row and returns null when missing", async () => {
    const queries = [];
    const supabase = fakeClient({
        from: (table) => {
            queries.push(table);
            return {
                select: (cols) => {
                    queries.push(cols);
                    return {
                        eq: (col, value) => {
                            queries.push([col, value]);
                            return {
                                maybeSingle: async () => ({ data: null, error: null })
                            };
                        }
                    };
                }
            };
        }
    });
    const marker = await readDbVersion(supabase);
    assert.equal(marker, null);
    assert.deepEqual(queries, [TABLE, "version, updated_at, source", ["id", ROW_ID]]);
});

test("updateFromJSON bumps the marker once after a successful publish", async () => {
    const bumps = [];
    const rows = [];
    const supabase = {
        from: (table) => ({
            select: () => ({
                eq: async () => ({ data: [], error: null })
            }),
            insert: async (batch) => {
                rows.push({ table, batch });
                return { error: null };
            },
            upsert: async (batch) => {
                rows.push({ table, batch, upsert: true });
                return { error: null };
            },
            delete: () => ({
                eq: async () => ({ error: null }),
                in: async () => ({ error: null })
            })
        })
    };
    const updater = new DatabaseUpdater({
        supabase,
        bumpDbVersion: async (client, source) => {
            bumps.push({ client, source });
            return { version: "2", updatedAt: "2026-12-05T10:00:00.000Z", source };
        }
    });
    const jsonData = {
        il_mako_1: {
            name: "Example",
            type: "series",
            subtype: "m",
            link: "https://example.test/show",
            meta: { name: "Example", videos: [] }
        }
    };
    const result = await updater.updateFromJSON("mako", jsonData);
    assert.equal(result.success, true);
    assert.equal(result.series, 1);
    assert.deepEqual(bumps, [{ client: supabase, source: "mako" }]);
});

test("updateFromJSON does not bump the marker when the publish throws", async () => {
    const bumps = [];
    const supabase = {
        from: () => ({
            select: () => ({
                eq: async () => ({ data: [], error: null })
            }),
            insert: async () => ({ error: { message: "insert failed" } })
        })
    };
    const updater = new DatabaseUpdater({
        supabase,
        bumpDbVersion: async () => {
            bumps.push("bumped");
            return { version: "3" };
        }
    });
    await assert.rejects(
        () => updater.updateFromJSON("mako", {
            il_mako_1: { meta: { name: "Example", videos: [] } }
        }),
        (error) => error && error.message === "insert failed"
    );
    assert.deepEqual(bumps, []);
});

test("updateIncrementally bumps only when something changed", async () => {
    const bumps = [];
let nextResult = {
        series: { inserted: 0, updated: 0, skipped: 3 },
        videos: { inserted: 0, updated: 0 },
        streams: { inserted: 0 }
    };
    const updater = new DatabaseUpdater({
        supabase: {},
        bumpDbVersion: async (_client, source) => {
            bumps.push(source);
            return { version: "5", source };
        },
        createDeltaUpdater: () => ({
            updateIncrementally: async () => nextResult
        })
    });

    await updater.updateIncrementally("kanteens", {}, {});
    assert.deepEqual(bumps, []);

    nextResult = {
        series: { inserted: 0, updated: 1, skipped: 0 },
        videos: { inserted: 2, updated: 0 },
        streams: { inserted: 0 }
    };
    await updater.updateIncrementally("kanteens", {}, {});
    assert.deepEqual(bumps, ["kanteens"]);
});
