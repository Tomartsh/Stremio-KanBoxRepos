const test = require("node:test");
const assert = require("node:assert/strict");
const DatabaseUpdater = require("../classes/DatabaseUpdater");
const { DeltaTracker } = require("../classes/utilities");
const { catalogRemovalPlan } = require("../classes/catalogRemoval");

function memorySupabase(tables) {
    const ops = [];
    function rows(table) {
        if (!tables[table]) tables[table] = [];
        return tables[table];
    }
    function matched(table, filters) {
        return rows(table).filter((row) => filters.every(([op, col, value]) => {
            if (op === "eq") return row[col] === value;
            if (op === "in") return value.includes(row[col]);
            return false;
        }));
    }
    return {
        ops,
        tables,
        from(table) {
            const query = { filters: [], action: "select" };
            const api = {
                select() {
                    query.action = "select";
                    return api;
                },
                insert(data) {
                    const list = Array.isArray(data) ? data : [data];
                    for (const row of list) rows(table).push(Object.assign({}, row));
                    ops.push({ op: "insert", table, ids: list.map((row) => row.id || row.video_id) });
                    return Promise.resolve({ data: list, error: null });
                },
                upsert(data) {
                    const list = Array.isArray(data) ? data : [data];
                    ops.push({ op: "upsert", table, ids: list.map((row) => row.id) });
                    for (const row of list) {
                        const index = rows(table).findIndex((item) => item.id === row.id);
                        if (index >= 0) rows(table)[index] = Object.assign({}, rows(table)[index], row);
                        else rows(table).push(Object.assign({}, row));
                    }
                    return Promise.resolve({ data: list, error: null });
                },
                update(patch) {
                    query.action = "update";
                    query.patch = patch;
                    return api;
                },
                delete() {
                    query.action = "delete";
                    return api;
                },
                eq(col, value) {
                    query.filters.push(["eq", col, value]);
                    return api;
                },
                in(col, value) {
                    query.filters.push(["in", col, value]);
                    return api;
                },
                then(resolve, reject) {
                    try {
                        const hits = matched(table, query.filters);
                        if (query.action === "delete") {
                            const drop = new Set(hits);
                            tables[table] = rows(table).filter((row) => !drop.has(row));
                            ops.push({ op: "delete", table, ids: hits.map((row) => row.id || row.video_id) });
                            resolve({ data: hits, error: null });
                            return;
                        }
                        if (query.action === "update") {
                            for (const row of hits) Object.assign(row, query.patch);
                            resolve({ data: hits, error: null });
                            return;
                        }
                        resolve({
                            data: hits.map((row) => Object.assign({}, row)),
                            error: null
                        });
                    } catch (error) {
                        reject(error);
                    }
                }
            };
            return api;
        }
    };
}

function seed() {
    return {
        series: [
            { id: "il_reshet_password", scraper: "reshet", name: "פאסוורד" },
            { id: "il_reshet_netali_and_almog", scraper: "reshet", name: "נטעלי ואלמוג" },
            { id: "il_kan_kids_1", scraper: "kankids", name: "בלואי" }
        ],
        videos: [
            { id: "il_reshet_password:1:1", series_id: "il_reshet_password", title: "פאסוורד" },
            { id: "il_reshet_netali_and_almog:1:1", series_id: "il_reshet_netali_and_almog", title: "נטעלי ואלמוג" },
            { id: "il_kan_kids_1:1", series_id: "il_kan_kids_1", title: "בלואי" }
        ],
        streams: [
            { id: "stream-password", video_id: "il_reshet_password:1:1", url: "https://cdn.example/password.m3u8" },
            { id: "stream-netali", video_id: "il_reshet_netali_and_almog:1:1", url: "https://cdn.example/netali.m3u8" },
            { id: "stream-kids", video_id: "il_kan_kids_1:1", url: "https://cdn.example/kids.m3u8" }
        ]
    };
}

function netaliJson() {
    return {
        il_reshet_netali_and_almog: {
            id: "il_reshet_netali_and_almog",
            name: "נטעלי ואלמוג",
            link: "https://13tv.co.il/all-shows/netali-and-almog",
            type: "series",
            subtype: "r",
            meta: {
                name: "נטעלי ואלמוג",
                link: "https://13tv.co.il/all-shows/netali-and-almog",
                poster: "",
                genres: ["תכניות אקטואליה"],
                videos: [{
                    id: "il_reshet_netali_and_almog:1:1",
                    name: "נטעלי ואלמוג 17.01.24 – התכנית המלאה",
                    season: "1",
                    episode: 1,
                    description: "",
                    thumbnail: "",
                    episodeLink: "https://13tv.co.il/all-shows/netali-and-almog/season-1/episode-903897237",
                    released: "2024-01-16T22:00:00.000Z",
                    streams: [{ url: "https://cdn.example/netali.m3u8", name: "נטעלי ואלמוג" }]
                }]
            }
        }
    };
}

test("a series omitted from the catalog is the one the bulk replace deletes", () => {
    const plan = catalogRemovalPlan(
        ["il_reshet_password", "il_reshet_netali_and_almog"],
        netaliJson()
    );
    assert.deepEqual(plan.removed, ["il_reshet_password"]);
    assert.equal(plan.kept.includes("il_reshet_netali_and_almog"), true);
    assert.equal(plan.kept.includes("il_reshet_password"), false);
});

test("bulk updateDatabaseFromJSON's updater deletes a removed Reshet series and leaves other scrapers", async () => {
    const db = memorySupabase(seed());
    const updater = new DatabaseUpdater({ supabase: db });
    const json = netaliJson();
    await updater.updateFromJSON("reshet", json);

    assert.equal(db.tables.series.some((row) => row.id === "il_reshet_password"), false);
    assert.equal(db.tables.videos.some((row) => row.series_id === "il_reshet_password"), false);
    assert.equal(db.tables.streams.some((row) => row.video_id === "il_reshet_password:1:1"), false);
    assert.equal(db.tables.series.some((row) => row.id === "il_reshet_netali_and_almog"), true);
    assert.equal(db.tables.series.some((row) => row.id === "il_kan_kids_1"), true);
    assert.equal(db.tables.videos.some((row) => row.id === "il_kan_kids_1:1"), true);
    assert.equal(db.tables.streams.some((row) => row.id === "stream-kids"), true);
    const insertedSeries = db.ops.filter((op) => op.op === "insert" && op.table === "series");
    assert.equal(insertedSeries.some((op) => op.ids.includes("il_reshet_password")), false);
    assert.equal(insertedSeries.some((op) => op.ids.includes("il_reshet_netali_and_almog")), true);
});

test("incremental update deletes only the confirmed removal and its videos and streams", async () => {
    const db = memorySupabase(seed());
    const updater = new DatabaseUpdater({ supabase: db });
    const tracker = new DeltaTracker();
    tracker.addRemovedSeries("il_reshet_password");
    const result = await updater.updateIncrementally("reshet", netaliJson(), tracker);

    assert.equal(result.series.removed, 1);
    assert.equal(result.videos.removed, 1);
    assert.equal(db.tables.series.some((row) => row.id === "il_reshet_password"), false);
    assert.equal(db.tables.videos.some((row) => row.id === "il_reshet_password:1:1"), false);
    assert.equal(db.tables.streams.some((row) => row.id === "stream-password"), false);
    assert.equal(db.tables.series.some((row) => row.id === "il_reshet_netali_and_almog"), true);
    assert.equal(db.tables.videos.some((row) => row.id === "il_reshet_netali_and_almog:1:1"), true);
    assert.equal(db.tables.streams.some((row) => row.id === "stream-netali"), true);
    assert.equal(db.tables.series.some((row) => row.id === "il_kan_kids_1"), true);
});
