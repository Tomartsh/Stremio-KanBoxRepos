const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const ReshetScraper = require("../classes/ReshetScraper");
const {
    classifyReshetHttp,
    reshetDocumentStatus,
    listingLooksComplete,
    missingConfirmationCap,
    transientOutageLimit,
    seriesIdFromLocation,
    kalturaManifestUrl,
    kalturaIdsFromDocument,
    findProgramBlock,
    manifestVerdict,
    manifestTargetsFromPublished
} = ReshetScraper;
const { streamUrlIsReusable } = require("../classes/publishedStreams");

const fixture = JSON.parse(fs.readFileSync(
    path.join(__dirname, "fixtures/reshet/published-catalog-sample.json"),
    "utf8"
));
const NETALI_URL = fixture.samples.withStreams.meta.videos[0].streams[0].url;

function httpError(status) {
    const error = new Error("HTTP " + status);
    error.statusCode = status;
    return error;
}

function stalePage(episodes) {
    return {
        pageProps: {
            page: {
                Content: {
                    PageGrid: [{
                        grid_type: "VodPlaylist",
                        episodesSeasonsMap: {
                            "1": { name: "עונה 1", episodes: episodes }
                        }
                    }]
                }
            }
        }
    };
}

function episode(id, kalturaId, title) {
    return {
        id: id,
        title: title,
        secondaryTitle: "תיאור",
        air_date: "",
        link: "/all-shows/show/season-1/episode-" + id,
        video: { kalturaId: kalturaId, poster: "" }
    };
}

class Harness extends ReshetScraper {
    constructor() {
        super();
        this.lockEnabled = false;
        this.previousCatalogRemote = false;
        this.config.delayBetweenBatches = 0;
        this.config.batchSize = 30;
        this.tmdbHelper = { searchTMDBSeries: async () => null };
        this.streamCalls = 0;
        this.probes = [];
        this.programs = {};
    }

    writeJSON() {
        this.wrote = true;
    }

    async updateDatabase() {
        this.removedIds = this.rememberConfirmedRemovals();
        this.wroteDb = true;
    }

    async getStream(kalturaId, streamName) {
        this.streamCalls += 1;
        return {
            streams: [{ url: kalturaManifestUrl(kalturaId), name: streamName }],
            genres: ["דרמה"]
        };
    }

    async loadCurrentProgram(slug) {
        if (Object.prototype.hasOwnProperty.call(this.programs, slug)) return this.programs[slug];
        return { status: "unknown", program: null };
    }

    async probeManifest(url) {
        this.probes.push(url);
        if (String(url).includes("1_vdwqo9ka")) return { kind: "live", status: 200 };
        if (String(url).includes("timeout")) return { kind: "unknown", status: 504, reason: "timeout" };
        return { kind: "dead", status: 404 };
    }
}

function seriesRecord(slug, name, videoCount, streamFor) {
    const id = "il_reshet_" + slug.replace(/-/g, "_");
    const link = "https://13tv.co.il/all-shows/" + slug;
    const videos = [];
    for (let index = 1; index <= videoCount; index++) {
        const episodeId = String(1000 + index);
        const streamUrl = streamFor ? streamFor(index) : "";
        videos.push({
            reshetEpisodeId: episodeId,
            id: id + ":1:" + index,
            name: name + " " + index,
            season: "1",
            episode: index,
            description: "תיאור",
            thumbnail: "",
            episodeLink: link + "/season-1/episode-" + episodeId,
            streams: streamUrl ? [{ url: streamUrl, name: name }] : [],
            released: "2024-01-01T00:00:00.000Z"
        });
    }
    return {
        id: id,
        name: name,
        link: link,
        type: "series",
        subtype: "r",
        meta: {
            id: id,
            type: "series",
            name: name,
            link: link,
            poster: "",
            genres: [],
            description: "",
            videos: videos
        }
    };
}

function listJson(shows) {
    return {
        buildId: "Lpvndhsl6ktqusvWzLyOy",
        props: {
            pageProps: {
                page: {
                    Header: {},
                    Content: {
                        PageGrid: [{
                            shows: shows.map((show) => ({
                                url: "/all-shows/" + show.slug + "/",
                                title: show.name,
                                poster: "",
                                id: show.slug
                            }))
                        }]
                    }
                }
            }
        }
    };
}

test("published Reshet playManifest URLs are reusable until they grow an expiry query", () => {
    assert.equal(streamUrlIsReusable(NETALI_URL), true);
    assert.equal(NETALI_URL.includes("playManifest/entryId/"), true);
    assert.equal(NETALI_URL.includes("?"), false);
    assert.equal(streamUrlIsReusable(NETALI_URL + "?token=abc"), false);
    assert.equal(fixture.seriesCount, 269);
    assert.equal(fixture.videoCount, 13503);
    assert.equal(fixture.drops[1].name, "נטעלי ואלמוג");
    assert.equal(fixture.drops[1].videos, 68);
    assert.equal(fixture.drops[1].streamUrls, 68);
});

test("a redirect to /allshows/series/<id>/ is not a removal, and an empty program is not either", () => {
    assert.equal(seriesIdFromLocation("https://13tv.co.il/allshows/series/519/"), "519");
    assert.equal(seriesIdFromLocation("https://13tv.co.il/allshows/series/597"), "597");
    assert.equal(seriesIdFromLocation("https://13tv.co.il/all-shows/13-in-the-afternoon/"), "");
    const empty = findProgramBlock({
        pageProps: { program: { episodes: [], totalCount: 0 } }
    });
    assert.equal(empty.totalCount, 0);
    assert.equal(empty.episodes.length, 0);
    const live = findProgramBlock({
        props: { pageProps: { page: { program: { episodes: [{ kalturaId: "1_live" }], totalCount: 39 } } } }
    });
    assert.equal(live.episodes.length, 1);
    assert.equal(manifestVerdict([{ kind: "dead" }, { kind: "dead" }]), "dead");
    assert.equal(manifestVerdict([{ kind: "dead" }, { kind: "live" }]), "live");
    assert.equal(manifestVerdict([{ kind: "dead" }, { kind: "unknown" }]), "unknown");
    assert.equal(manifestVerdict([{ kind: "live", status: 301 }]), "live");
    assert.equal(listingLooksComplete(245, 269), true);
    assert.equal(listingLooksComplete(100, 269), false);
    assert.equal(missingConfirmationCap(269) >= 22, true);
    assert.equal(transientOutageLimit(269, 245) > 21, true);
});

test("stale episode JSON is not proof a show is alive; Kaltura 404 is", async () => {
    const stale = stalePage([
        episode("2243707", "1_dead_a", "STALE פרק"),
        episode("2243708", "1_dead_b", "STALE פרק 2"),
        episode("2243709", "1_dead_c", "STALE פרק 3"),
        episode("2243710", "1_dead_d", "STALE פרק 4")
    ]);
    assert.equal(reshetDocumentStatus(stale).kind, "ok");
    assert.deepEqual(kalturaIdsFromDocument(stale), ["1_dead_a", "1_dead_b", "1_dead_c", "1_dead_d"]);
    assert.equal(classifyReshetHttp({ doc: stale, timeout: false, error: null }).kind, "ok");
    assert.equal(classifyReshetHttp({ doc: null, timeout: false, error: httpError(504) }).kind, "transient");
    assert.equal(classifyReshetHttp({ doc: null, timeout: false, error: httpError(504) }).reason, "http-504");
    assert.equal(classifyReshetHttp({ doc: null, timeout: true, error: null }).reason, "timeout");

    const password = seriesRecord("password", "פאסוורד", 4, () => "");
    password.id = "il_reshet_password";
    password.meta.id = password.id;
    password.link = fixture.drops[7].link;
    password.meta.link = password.link;
    const netali = JSON.parse(JSON.stringify(fixture.samples.withStreams));
    delete netali.publishedVideoCount;
    const scraper = new Harness();
    scraper._buildId = "Lpvndhsl6ktqusvWzLyOy";
    scraper.previousCatalogOverride = { root: { data: {
        il_reshet_password: password,
        il_reshet_netali_and_almog: netali
    } } };
    await scraper.loadSeriesIdentityIndex();
    scraper.fetchSeriesPage = async () => ({ doc: stale, timeout: false, error: null });

    await scraper.confirmUnlistedSeries(scraper._seriesIndex.byId.get("il_reshet_password"));
    await scraper.confirmUnlistedSeries(scraper._seriesIndex.byId.get("il_reshet_netali_and_almog"));

    const json = scraper.getJsonObject();
    assert.equal(json.il_reshet_password, undefined);
    assert.equal(JSON.stringify(json).includes("STALE"), false);
    assert.equal(json.il_reshet_netali_and_almog.meta.videos.length, 2);
    assert.equal(json.il_reshet_netali_and_almog.meta.videos[0].streams[0].url, NETALI_URL);
    assert.equal(scraper.probes.some((url) => url.includes("1_dead_a")), true);
    assert.equal(scraper.probes.some((url) => url === NETALI_URL), true);
    assert.equal(scraper._confirmedRemovals.map((row) => row.id).join(","), "il_reshet_password");
    assert.equal(scraper.streamCalls, 0);
});

test("a 504 keeps published episodes, and a live show behind that 504 is read from the current series page", async () => {
    const keeper = seriesRecord("keeper", "שומר", 4, () => NETALI_URL.replace("1_vdwqo9ka", "1_keeper"));
    const scraper = new Harness();
    scraper._buildId = "Lpvndhsl6ktqusvWzLyOy";
    scraper.previousCatalogOverride = { root: { data: { [keeper.id]: keeper } } };
    scraper.programs["keeper"] = { status: "unknown", program: null, seasons: [] };
    scraper.programs["yair-lapid"] = {
        status: "ok",
        program: {
            episodes: [episode("51901", "1_yair", "יאיר לפיד פרק")],
            totalCount: 39
        },
        seasons: [{
            seasonId: "1",
            position: 1,
            name: "כל העונות",
            episodes: [episode("51901", "1_yair", "יאיר לפיד פרק")]
        }]
    };
    scraper.programs["shelly_koveshet"] = {
        status: "ok",
        program: { episodes: [], totalCount: 0 },
        seasons: []
    };
    scraper.getJson = async (link) => {
        if (String(link).includes("all-shows-list")) {
            return listJson([
                { slug: "keeper", name: "שומר" },
                { slug: "yair-lapid", name: "יאיר לפיד" },
                { slug: "shelly_koveshet", name: "שלי קובשת" }
            ]);
        }
        const error = new Error("menu page is not a VOD playlist");
        error.reshetKind = "transient";
        throw error;
    };
    scraper.fetchSeriesPage = async (link) => {
        if (String(link).includes("/keeper.json")) {
            return { doc: null, timeout: false, error: httpError(504) };
        }
        if (String(link).includes("yair-lapid") || String(link).includes("shelly_koveshet")) {
            return { doc: null, timeout: false, error: httpError(504) };
        }
        return { doc: null, timeout: false, error: httpError(404) };
    };

    const outcome = await scraper.crawl(false, "full");
    const json = scraper.getJsonObject();
    assert.equal(outcome.published, true);
    assert.equal(json[keeper.id].meta.videos.length, 4);
    assert.equal(json[keeper.id].meta.videos[0].streams[0].url.includes("1_keeper"), true);
    assert.equal(json.il_reshet_yair_lapid.meta.videos.length, 1);
    assert.equal(json.il_reshet_yair_lapid.meta.videos[0].name, "יאיר לפיד פרק");
    assert.equal(json.il_reshet_shelly_koveshet, undefined);
    assert.equal(scraper._confirmedRemovals.length, 0);
});

test("manifest timeouts do not remove a series, and a burst of them keeps the previous catalog", async () => {
    const shows = [];
    const data = {};
    for (let index = 1; index <= 6; index++) {
        const row = seriesRecord("outage" + index, "עומס " + index, 3, () => "https://cdnapisec.kaltura.com/p/2748741/sp/2748741/playManifest/entryId/1_timeout/protocol/https/format/applehttp/a.m3u8");
        shows.push({ slug: "outage" + index, name: row.name });
        data[row.id] = row;
    }
    const scraper = new Harness();
    scraper.previousCatalogOverride = { root: { data: data } };
    scraper.getJson = async (link) => {
        if (String(link).includes("all-shows-list")) return listJson(shows);
        const error = new Error("nope");
        error.reshetKind = "transient";
        throw error;
    };
    scraper.fetchSeriesPage = async () => ({ doc: null, timeout: true, error: httpError(504) });
    const outcome = await scraper.crawl(false, "full");
    assert.equal(outcome.published, true);
    assert.equal(Object.keys(scraper.getJsonObject()).length, 6);
    assert.equal(scraper._confirmedRemovals.length, 0);
    for (const row of Object.values(data)) {
        assert.equal(scraper.getJsonObject()[row.id].meta.videos.length, 3);
    }
});

test("an unlisted dead series is removed and a still-playable unlisted series is kept, within the publish gate", async () => {
    const data = {};
    const listed = [];
    for (let index = 1; index <= 10; index++) {
        const row = seriesRecord(
            "keeper" + index,
            "פעיל " + index,
            4,
            (episodeIndex) => kalturaManifestUrl("1_keep_" + index + "_" + episodeIndex)
        );
        data[row.id] = row;
        listed.push({ slug: "keeper" + index, name: row.name });
    }
    const password = seriesRecord("password", "פאסוורד", 4, () => "");
    password.link = "https://13tv.co.il/all-shows/password";
    password.meta.link = password.link;
    data[password.id] = password;
    const netali = JSON.parse(JSON.stringify(fixture.samples.withStreams));
    delete netali.publishedVideoCount;
    data[netali.id] = netali;

    const scraper = new Harness();
    scraper._buildId = "Lpvndhsl6ktqusvWzLyOy";
    scraper.previousCatalogOverride = { root: { data: data } };
    scraper.getJson = async (link) => {
        if (String(link).includes("all-shows-list")) return listJson(listed);
        const error = new Error("not vod");
        error.reshetKind = "transient";
        throw error;
    };
    scraper.fetchSeriesPage = async (link) => {
        const url = String(link);
        const keeper = url.match(/\/keeper(\d+)\.json/);
        if (keeper) {
            const ids = ["1001", "1002", "1003", "1004"];
            return {
                doc: stalePage(ids.map((id) => episode(id, "1_keep_" + keeper[1] + "_" + id, "FRESH " + id))),
                timeout: false,
                error: null
            };
        }
        if (url.includes("/password.json")) {
            return {
                doc: stalePage([
                    episode("1", "1_dead_a", "STALE 1"),
                    episode("2", "1_dead_b", "STALE 2"),
                    episode("3", "1_dead_c", "STALE 3"),
                    episode("4", "1_dead_d", "STALE 4")
                ]),
                timeout: false,
                error: null
            };
        }
        return { doc: null, timeout: false, error: httpError(504) };
    };

    const outcome = await scraper.crawl(false, "full");
    const json = scraper.getJsonObject();
    assert.equal(outcome.published, true);
    assert.equal(scraper.wrote, true);
    assert.equal(scraper.wroteDb, true);
    assert.deepEqual(scraper.removedIds, ["il_reshet_password"]);
    assert.equal(json.il_reshet_password, undefined);
    assert.equal(JSON.stringify(json).includes("STALE"), false);
    assert.equal(json.il_reshet_netali_and_almog.meta.videos[0].streams[0].url, NETALI_URL);
    assert.equal(json.il_reshet_keeper1.meta.videos.length, 4);
    assert.equal(json.il_reshet_keeper1.meta.videos[0].name, "FRESH 1001");
    assert.equal(json.il_reshet_keeper1.meta.videos[0].streams[0].url, kalturaManifestUrl("1_keep_1_1"));
    assert.equal(scraper.streamCalls, 0);
    assert.equal(manifestTargetsFromPublished(netali).includes(NETALI_URL), true);
});

test("incremental mode reuses a published series whose streams are still safe to keep", async () => {
    const netali = JSON.parse(JSON.stringify(fixture.samples.withStreams));
    delete netali.publishedVideoCount;
    const scraper = new Harness();
    scraper.incrementalMode = true;
    scraper.scrapeMode = "incremental";
    let skipped = null;
    scraper.stateManager = {
        compareAndDecide(data) {
            assert.equal(data.id, "il_reshet_netali_and_almog");
            assert.equal(data.videoCount, 2);
            return "SKIP";
        },
        updateSeriesState: async (id, data, decision) => {
            skipped = { id: id, decision: decision, videoCount: data.videoCount };
        }
    };
    scraper.previousCatalogOverride = { root: { data: { il_reshet_netali_and_almog: netali } } };
    await scraper.loadSeriesIdentityIndex();
    let fetched = 0;
    scraper.fetchSeriesPage = async () => {
        fetched += 1;
        return { doc: null, timeout: false, error: httpError(504) };
    };
    const added = await scraper.processOneReshetSeries({
        url: "/all-shows/netali-and-almog/",
        title: "נטעלי ואלמוג",
        poster: "https://img.example/new.jpg",
        id: 597
    });
    assert.equal(added.reused, true);
    assert.equal(fetched, 0);
    assert.equal(scraper.streamCalls, 0);
    assert.equal(skipped.decision, "SKIP");
    assert.equal(scraper.getJsonObject().il_reshet_netali_and_almog.meta.poster, "https://img.example/new.jpg");
    assert.equal(scraper.getJsonObject().il_reshet_netali_and_almog.meta.videos[0].streams[0].url, NETALI_URL);
});

test("updateDatabase tells the bulk writer about a confirmed removal before insert", async () => {
    const scraper = new Harness();
    scraper.noteConfirmedRemoval({
        id: "il_reshet_password",
        link: "https://13tv.co.il/all-shows/password",
        name: "פאסוורד",
        reason: "kaltura-404"
    });
    scraper._jsonObj = {
        il_reshet_netali_and_almog: { id: "il_reshet_netali_and_almog", meta: { videos: [] } }
    };
    let seen = null;
    scraper.createDatabaseUpdater = () => ({
        updateFromJSON: async (scraperName, json) => {
            seen = {
                scraperName: scraperName,
                ids: Object.keys(json),
                removed: scraper.deltaTracker.removedSeriesIds()
            };
            return { series: 1, videos: 0, streams: 0, duration: 0 };
        },
        updateIncrementally: async () => {
            throw new Error("full mode should bulk-replace");
        }
    });
    await ReshetScraper.prototype.updateDatabase.call(scraper);
    assert.equal(seen.scraperName, "reshet");
    assert.deepEqual(seen.ids, ["il_reshet_netali_and_almog"]);
    assert.deepEqual(seen.removed, ["il_reshet_password"]);
});
