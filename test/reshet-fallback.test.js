const test = require("node:test");
const assert = require("node:assert/strict");
const ReshetScraper = require("../classes/ReshetScraper");
const {
    assignCurrentSeasonIds,
    numberedSeasonFromLabel,
    kalturaIdFromStreamUrl
} = require("../classes/reshetCurrentProgram");
const { kalturaManifestUrl } = ReshetScraper;

const BUILD_ID = "rkVl5kVsISJBaBQqZzh-B";

function httpError(status) {
    const error = new Error("HTTP " + status);
    error.statusCode = status;
    return error;
}

function currentEpisode(id, entryId, name, description) {
    return {
        id: id,
        name: name,
        description: description || "תיאור",
        entryId: entryId,
        images: [{ url: "https://img.example/" + entryId + ".jpg" }],
        metas: {
            SeasonNumber: 1,
            EpisodeNumber: 1,
            LongSummary: description || "תיאור"
        }
    };
}

function currentProgram(seriesId, seriesName, landing, seasonsList, episodes) {
    return {
        pageProps: {
            program: {
                seriesId: seriesId,
                seriesName: seriesName,
                season: landing,
                seasonsList: seasonsList,
                episodes: episodes,
                totalCount: episodes.length
            }
        }
    };
}

function oldSeriesPage(episodes) {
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

function oldEpisode(id, kalturaId, title) {
    return {
        id: id,
        title: title,
        secondaryTitle: "תיאור",
        air_date: "01/01/2024",
        link: "/all-shows/show/season-1/episode-" + id,
        video: { kalturaId: kalturaId, poster: "" }
    };
}

function publishedVideo(seriesId, season, episode, kalturaId, extras) {
    const extra = extras || {};
    return {
        reshetEpisodeId: extra.reshetEpisodeId || String(1000 + episode),
        id: seriesId + ":" + season + ":" + episode,
        name: extra.name || ("פרק " + episode),
        season: String(season),
        episode: episode,
        description: extra.description || "תיאור ישן",
        thumbnail: extra.thumbnail || "",
        episodeLink: extra.episodeLink || ("https://13tv.co.il/all-shows/avudim-902985882/season-" + season + "/episode-" + (extra.reshetEpisodeId || (1000 + episode))),
        streams: [{
            url: kalturaManifestUrl(kalturaId),
            name: extra.name || ("פרק " + episode)
        }],
        released: extra.released || "2023-04-02T21:00:00.000Z"
    };
}

class Harness extends ReshetScraper {
    constructor() {
        super();
        this.lockEnabled = false;
        this.previousCatalogRemote = false;
        this.config.delayBetweenBatches = 0;
        this.config.batchSize = 30;
        this.config.parallelFetching = false;
        this.tmdbHelper = { searchTMDBSeries: async () => null };
        this.streamCalls = [];
        this.fetched = [];
        this.showPages = {};
        this.pages = {};
        this._buildId = BUILD_ID;
    }

    async getStream(kalturaId, streamName) {
        this.streamCalls.push(kalturaId);
        return {
            streams: [{ url: kalturaManifestUrl(kalturaId), name: streamName }],
            genres: ["דוקו"]
        };
    }

    async fetchCurrentShowPage(slug) {
        this.fetched.push("show:" + slug);
        if (Object.prototype.hasOwnProperty.call(this.showPages, slug)) return this.showPages[slug];
        return { status: 404, finalUrl: "", location: "", data: "" };
    }

    async fetchSeriesPage(link) {
        const url = String(link);
        this.fetched.push(url);
        if (Object.prototype.hasOwnProperty.call(this.pages, url)) return this.pages[url];
        for (const [pattern, result] of Object.entries(this.pages)) {
            if (url.includes(pattern)) return result;
        }
        return { doc: null, timeout: false, error: httpError(404) };
    }
}

function ok(doc) {
    return { doc: doc, timeout: false, error: null };
}

function fail(status) {
    return { doc: null, timeout: status === 504, error: httpError(status) };
}

const AVUDIM_SEASONS = [
    { id: 2026704, type: 1268, name: "עונה 2", position: 2 },
    { id: 2025590, type: 1268, name: "עונה 3", position: 3 },
    { id: 4062565, type: 1268, name: "עונה 18", position: 18 }
];

const HAMAKOR_SEASONS = [
    { id: 4757996, type: 1268, name: "עונה 25", position: 1 },
    { id: 4211004, type: 1268, name: "עונה 24", position: 2 },
    { id: 2026876, type: 1268, name: "עונות קודמות", position: 11 }
];

const BIG_BROTHER_SEASONS = [
    { id: 4480642, type: 1268, name: "עונה 8", position: 1 },
    { id: 2027656, type: 1268, name: "עונה 6", position: 4 },
    { id: 2027074, type: 1268, name: "העונה החמה • קיץ 2021", position: 6 },
    { id: 2025270, type: 1268, name: "VIP עונה 1", position: 9 },
    { id: 3177483, type: 1268, name: "עונה 1", position: 10 }
];

test("season labels keep עונה N and give unnumbered buckets a documented id", () => {
    assert.equal(numberedSeasonFromLabel("עונה 25"), "25");
    assert.equal(numberedSeasonFromLabel("עונה 2"), "2");
    assert.equal(numberedSeasonFromLabel("VIP עונה 1"), "");
    assert.equal(numberedSeasonFromLabel("כל העונות"), "");
    assert.equal(numberedSeasonFromLabel("עונות קודמות"), "");

    const hamakor = assignCurrentSeasonIds(HAMAKOR_SEASONS);
    assert.deepEqual(hamakor.map((row) => [row.name, row.seasonId, row.position]), [
        ["עונה 25", "25", 1],
        ["עונה 24", "24", 2],
        ["עונות קודמות", "11", 11]
    ]);

    const lapid = assignCurrentSeasonIds([
        { id: 2269320, type: 1268, name: "כל העונות", position: 1 }
    ]);
    assert.equal(lapid[0].seasonId, "1");

    const brother = assignCurrentSeasonIds(BIG_BROTHER_SEASONS);
    const byName = Object.fromEntries(brother.map((row) => [row.name, row.seasonId]));
    assert.equal(byName["עונה 8"], "8");
    assert.equal(byName["עונה 6"], "6");
    assert.equal(byName["עונה 1"], "1");
    assert.equal(byName["VIP עונה 1"], "9");
    assert.equal(byName["העונה החמה • קיץ 2021"] === "6", false);
    assert.equal(kalturaIdFromStreamUrl(kalturaManifestUrl("1_b4xizxmi")), "1_b4xizxmi");
});

test("the primary all-shows JSON route succeeding does not call the current-layout fallback", async () => {
    const scraper = new Harness();
    scraper.pages["/all-shows/vort.json"] = ok(oldSeriesPage([
        oldEpisode("904909708", "1_vort_a", "ווארט פרק 1"),
        oldEpisode("904906214", "1_vort_b", "ווארט פרק 2")
    ]));
    let fallbackCalls = 0;
    scraper.loadCurrentProgram = async () => {
        fallbackCalls += 1;
        throw new Error("fallback should not run");
    };

    const added = await scraper.processOneReshetSeries({
        url: "/all-shows/vort/",
        title: "ווארט",
        poster: "",
        id: 1
    });
    assert.equal(added.id, "il_reshet_vort");
    assert.equal(fallbackCalls, 0);
    assert.equal(scraper.fetched.some((url) => String(url).includes("/allshows/series/")), false);
    assert.equal(scraper.getJsonObject().il_reshet_vort.meta.videos.length, 2);
    assert.equal(scraper.streamCalls.length, 2);
});

test("a 504 on the old route walks every current-layout season and keeps published catalog fields", async () => {
    const seriesId = "il_reshet_avudim_902985882";
    const published = {
        id: seriesId,
        name: "אבודים",
        link: "https://13tv.co.il/all-shows/avudim-902985882",
        meta: {
            id: seriesId,
            name: "אבודים",
            link: "https://13tv.co.il/all-shows/avudim-902985882",
            videos: [
                publishedVideo(seriesId, 2, 1, "1_s2e1", {
                    reshetEpisodeId: "5499",
                    name: "אבודים, עונה 2, פרק 1: מחפשת תשובה",
                    released: "2012-09-10T21:00:00.000Z"
                }),
                publishedVideo(seriesId, 2, 2, "1_s2e2", {
                    reshetEpisodeId: "5500",
                    name: "אבודים, עונה 2, פרק 2: תעלומה בגרמניה",
                    released: "2012-09-10T21:00:00.000Z"
                }),
                publishedVideo(seriesId, 3, 1, "1_s3e1", {
                    reshetEpisodeId: "5601",
                    name: "אבודים, עונה 3, פרק 1",
                    released: "2013-01-01T22:00:00.000Z"
                }),
                publishedVideo(seriesId, 18, 1, "1_s18e1", {
                    reshetEpisodeId: "8801",
                    name: "אבודים, עונה 18, פרק 1",
                    released: "2026-01-01T22:00:00.000Z"
                })
            ]
        }
    };

    const landing = { position: 2, type: 1268, name: "עונה 2", description: "" };
    const season2 = [
        currentEpisode(2026298, "1_s2e2", "אבודים, עונה 2, פרק 2: תעלומה בגרמניה"),
        currentEpisode(2026297, "1_s2e1", "אבודים, עונה 2, פרק 1: מחפשת תשובה")
    ];
    const season3 = [
        currentEpisode(2025601, "1_s3e1", "אבודים, עונה 3, פרק 1")
    ];
    const season18 = [
        currentEpisode(4062999, "1_s18e2", "אבודים, עונה 18, פרק 2: פרק חדש"),
        currentEpisode(4062566, "1_s18e1", "אבודים, עונה 18, פרק 1")
    ];

    const scraper = new Harness();
    scraper.previousCatalogOverride = { root: { data: { [seriesId]: published } } };
    await scraper.loadSeriesIdentityIndex();
    scraper.showPages["avudim-902985882"] = {
        status: 200,
        finalUrl: "https://13tv.co.il/allshows/series/36/",
        location: "https://13tv.co.il/allshows/series/36/",
        data: ""
    };
    scraper.pages["/all-shows/avudim-902985882.json"] = fail(504);
    scraper.pages["/allshows/series/36.json"] = ok(currentProgram(36, "אבודים", landing, AVUDIM_SEASONS, season2));
    scraper.pages["/allshows/series/36/season/3.json"] = ok(currentProgram(
        36, "אבודים", { position: 3, type: 1268, name: "עונה 3", description: "" }, AVUDIM_SEASONS, season3
    ));
    scraper.pages["/allshows/series/36/season/18.json"] = ok(currentProgram(
        36, "אבודים", { position: 18, type: 1268, name: "עונה 18", description: "" }, AVUDIM_SEASONS, season18
    ));

    const added = await scraper.processOneReshetSeries({
        url: "/all-shows/avudim-902985882/",
        title: "אבודים",
        poster: "",
        id: 36
    });
    assert.equal(added.id, seriesId);
    const videos = scraper.getJsonObject()[seriesId].meta.videos;
    assert.equal(videos.length, 5);
    assert.equal(scraper.fetched.some((url) => String(url).includes("/season/2.json")), false);
    assert.equal(scraper.fetched.some((url) => String(url).includes("/season/3.json")), true);
    assert.equal(scraper.fetched.some((url) => String(url).includes("/season/18.json")), true);

    const byKaltura = Object.fromEntries(videos.map((video) => [
        kalturaIdFromStreamUrl(video.streams[0].url),
        video
    ]));
    assert.equal(byKaltura["1_s2e1"].season, "2");
    assert.equal(byKaltura["1_s2e1"].episode, 1);
    assert.equal(byKaltura["1_s2e1"].reshetEpisodeId, "5499");
    assert.equal(byKaltura["1_s2e1"].released, "2012-09-10T21:00:00.000Z");
    assert.equal(byKaltura["1_s2e1"].id, seriesId + ":2:1");
    assert.equal(byKaltura["1_s2e2"].episode, 2);
    assert.equal(byKaltura["1_s3e1"].season, "3");
    assert.equal(byKaltura["1_s3e1"].released, "2013-01-01T22:00:00.000Z");
    assert.equal(byKaltura["1_s18e1"].season, "18");
    assert.equal(byKaltura["1_s18e1"].episode, 1);
    assert.equal(byKaltura["1_s18e2"].season, "18");
    assert.equal(byKaltura["1_s18e2"].episode, 2);
    assert.equal(byKaltura["1_s18e2"].name, "אבודים, עונה 18, פרק 2: פרק חדש");
    assert.deepEqual(scraper.streamCalls, ["1_s18e2"]);
    assert.equal(videos.filter((video) => String(video.season) === "2").length, 2);
    assert.equal(videos.some((video) => String(video.season) === "1"), false);
});

test("a 504 plus a failed current-layout fallback is a retrieval failure, not a partial season list", async () => {
    const seriesId = "il_reshet_avudim_902985882";
    const published = {
        id: seriesId,
        name: "אבודים",
        link: "https://13tv.co.il/all-shows/avudim-902985882",
        meta: {
            id: seriesId,
            name: "אבודים",
            videos: [
                publishedVideo(seriesId, 2, 1, "1_s2e1"),
                publishedVideo(seriesId, 3, 1, "1_s3e1"),
                publishedVideo(seriesId, 18, 1, "1_s18e1")
            ]
        }
    };

    const landing = { position: 2, type: 1268, name: "עונה 2", description: "" };
    const season2 = [currentEpisode(2026297, "1_s2e1", "אבודים, עונה 2, פרק 1: מחפשת תשובה")];

    async function run(setup) {
        const scraper = new Harness();
        scraper.previousCatalogOverride = { root: { data: { [seriesId]: published } } };
        await scraper.loadSeriesIdentityIndex();
        scraper.pages["/all-shows/avudim-902985882.json"] = fail(504);
        setup(scraper);
        const added = await scraper.processOneReshetSeries({
            url: "/all-shows/avudim-902985882/",
            title: "אבודים",
            poster: "",
            id: 36
        });
        return { scraper: scraper, added: added };
    }

    const missingSeries = await run((scraper) => {
        scraper.showPages["avudim-902985882"] = {
            status: 404,
            finalUrl: "https://13tv.co.il/allshows/series/36/",
            location: "",
            data: ""
        };
    });
    assert.equal(missingSeries.added, null);
    assert.equal(missingSeries.scraper.getJsonObject()[seriesId], undefined);
    assert.equal(missingSeries.scraper._failedSeries.some((row) => row.id === seriesId), true);

    const missingJson = await run((scraper) => {
        scraper.showPages["avudim-902985882"] = {
            status: 200,
            finalUrl: "https://13tv.co.il/allshows/series/36/",
            location: "",
            data: ""
        };
        scraper.pages["/allshows/series/36.json"] = fail(404);
    });
    assert.equal(missingJson.added, null);
    assert.equal(missingJson.scraper.getJsonObject()[seriesId], undefined);

    const midSeason = await run((scraper) => {
        scraper.showPages["avudim-902985882"] = {
            status: 200,
            finalUrl: "https://13tv.co.il/allshows/series/36/",
            location: "",
            data: ""
        };
        scraper.pages["/allshows/series/36.json"] = ok(currentProgram(36, "אבודים", landing, AVUDIM_SEASONS, season2));
        scraper.pages["/allshows/series/36/season/3.json"] = fail(504);
        scraper.pages["/allshows/series/36/season/18.json"] = ok(currentProgram(
            36, "אבודים", { position: 18, type: 1268, name: "עונה 18", description: "" }, AVUDIM_SEASONS,
            [currentEpisode(4062566, "1_s18e1", "אבודים, עונה 18, פרק 1")]
        ));
    });
    assert.equal(midSeason.added, null);
    assert.equal(midSeason.scraper.getJsonObject()[seriesId], undefined);
    assert.equal(JSON.stringify(midSeason.scraper.getJsonObject()).includes("מחפשת תשובה"), false);
    assert.equal(midSeason.scraper._failedSeries.some((row) => row.id === seriesId), true);
});

test("loadCurrentProgram maps המקור position 1 to עונה 25 and does not treat a mid-run season error as success", async () => {
    const scraper = new Harness();
    scraper.showPages["hamakor-902985957"] = {
        status: 200,
        finalUrl: "https://13tv.co.il/allshows/series/27/",
        location: "",
        data: ""
    };
    const landing = { position: 1, type: 1268, name: "עונה 25", description: "" };
    scraper.pages["/allshows/series/27.json"] = ok(currentProgram(
        27,
        "המקור",
        landing,
        HAMAKOR_SEASONS,
        [currentEpisode(4758001, "1_ih64u3vd", "המקור, עונה 25, פרק 1: אחד מול צה\"ל")]
    ));
    scraper.pages["/allshows/series/27/season/2.json"] = ok(currentProgram(
        27,
        "המקור",
        { position: 2, type: 1268, name: "עונה 24", description: "" },
        HAMAKOR_SEASONS,
        [currentEpisode(4211005, "1_s24e1", "המקור, עונה 24, פרק 1")]
    ));
    scraper.pages["/allshows/series/27/season/11.json"] = fail(504);

    const failed = await scraper.loadCurrentProgram("hamakor-902985957");
    assert.equal(failed.status, "unknown");
    assert.deepEqual(failed.seasons, []);

    scraper.pages["/allshows/series/27/season/11.json"] = ok(currentProgram(
        27,
        "המקור",
        { position: 11, type: 1268, name: "עונות קודמות", description: "" },
        HAMAKOR_SEASONS,
        [currentEpisode(2026877, "1_pq6fis8y", "המקור: תיק ניסים חדאד")]
    ));
    const loaded = await scraper.loadCurrentProgram("hamakor-902985957");
    assert.equal(loaded.status, "ok");
    assert.deepEqual(loaded.seasons.map((season) => [season.name, season.seasonId, season.episodes.length]), [
        ["עונה 25", "25", 1],
        ["עונה 24", "24", 1],
        ["עונות קודמות", "11", 1]
    ]);
    assert.equal(scraper.fetched.filter((url) => String(url).includes("/season/1.json")).length, 0);
});
