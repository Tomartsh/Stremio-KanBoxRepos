const { test } = require("node:test");
const assert = require("node:assert/strict");
const ReshetScraper = require("../classes/ReshetScraper");
const {
    upgradeKalturaImageUrl,
    upgradeReshetPosterUrl,
    upgradeReshetEpisodeImageUrl,
    seriesPosterFromImages,
    episodeThumbFromImages
} = require("../classes/reshetArtwork");
const {
    episodeNumberFromTitle,
    assignReshetEpisodeNumbers
} = require("../classes/reshetEpisodeNumber");
const {
    collectSeriesFromLeafs,
    collectSeriesFromLeafPages,
    unmatchedLeafSeries,
    fillEmptyShowPosters,
    fillMissingShowIds,
    seriesHpToAllShowsUrl,
    mergeReshetShows,
    showSlugFromUrl
} = require("../classes/reshetDiscovery");
const { kalturaManifestUrl } = ReshetScraper;
const { posterFromCurrentEpisode } = require("../classes/reshetCurrentProgram");

const KALTURA_POSTER = "https://images.frp1.ott.kaltura.com/Service.svc/GetImage/p/5031/entry_id/00596fcd357a43a19f6226137c05ab13/version/9";
const KALTURA_LANDSCAPE = "https://images.frp1.ott.kaltura.com/Service.svc/GetImage/p/5031/entry_id/1ab37e5bcf5f4d818c0a0b9b10a4a7c7/version/13";
const KALTURA_EPISODE = "https://images.frp1.ott.kaltura.com/Service.svc/GetImage/p/5031/entry_id/ab22fa1aa32a4b219fa9245e216c1242/version/42";
const RESHET_POSTER = "https://media.reshet.tv/image/upload/v1711090256/uploads/2024/903987403.jpg";
const RESHET_THUMB = "https://media3.reshet.tv/image/upload/t_vod-player-poster/v1767127655/uploads/2025/904911000.jpg";

function leafSeries(seriesId, name, images) {
    return {
        name: name,
        type: 1259,
        typeDescription: "Series",
        metas: { SeriesID: String(seriesId), MediaType: "Series" },
        images: images || [
            { imageTypeName: "16x9", ratio: "16x9", url: KALTURA_LANDSCAPE },
            { imageTypeName: "2x3", ratio: "2x3", url: KALTURA_POSTER }
        ]
    };
}

function leafMovie(name) {
    return {
        name: name,
        type: 1262,
        typeDescription: "Movie",
        metas: { SeriesID: "0", MediaType: "Movie" },
        images: [{ imageTypeName: "16x9", ratio: "16x9", url: KALTURA_LANDSCAPE }]
    };
}

function homeLeafPage(children, extras) {
    return {
        buildId: "test-build",
        props: {
            pageProps: Object.assign({
                allProgramsID: 1170108,
                leafs: [{ child: children }]
            }, extras || {})
        }
    };
}

test("Kaltura GetImage urls request a high-res size and stay idempotent", () => {
    assert.equal(
        upgradeReshetPosterUrl(KALTURA_POSTER),
        KALTURA_POSTER + "/width/800/height/1200/quality/90"
    );
    assert.equal(
        upgradeReshetEpisodeImageUrl(KALTURA_EPISODE),
        KALTURA_EPISODE + "/width/1280/height/720/quality/90"
    );
    const already = KALTURA_POSTER + "/width/800/height/1200/quality/90";
    assert.equal(upgradeReshetPosterUrl(already), already);
    const smaller = KALTURA_POSTER + "/width/120/height/90/quality/70";
    assert.equal(
        upgradeKalturaImageUrl(smaller, 800, 1200, 90),
        KALTURA_POSTER + "/width/800/height/1200/quality/90"
    );
    assert.equal(upgradeReshetPosterUrl(smaller).includes("/width/120/"), false);
    assert.equal(upgradeReshetPosterUrl(smaller).split("/width/").length, 2);
});

test("non-Kaltura Reshet image urls are left unchanged", () => {
    assert.equal(upgradeReshetPosterUrl(RESHET_POSTER), RESHET_POSTER);
    assert.equal(upgradeReshetEpisodeImageUrl(RESHET_THUMB), RESHET_THUMB);
    assert.equal(upgradeReshetPosterUrl("https://example.com/promised.jpg"), "https://example.com/promised.jpg");
    assert.equal(upgradeReshetPosterUrl(""), "");
    assert.equal(upgradeReshetPosterUrl(null), "");
});

test("series and episode art prefer the matching Kaltura cut", () => {
    const images = [
        { imageTypeName: "16x9", ratio: "16x9", url: KALTURA_LANDSCAPE },
        { imageTypeName: "2x3", ratio: "2x3", url: KALTURA_POSTER },
        { imageTypeName: "Portrait_9_16", ratio: "9x16", url: KALTURA_POSTER + "p" }
    ];
    assert.equal(
        seriesPosterFromImages(images),
        KALTURA_POSTER + "/width/800/height/1200/quality/90"
    );
    assert.equal(
        episodeThumbFromImages(images),
        KALTURA_LANDSCAPE + "/width/1280/height/720/quality/90"
    );
    assert.equal(
        posterFromCurrentEpisode({ images: images }),
        KALTURA_LANDSCAPE + "/width/1280/height/720/quality/90"
    );
    assert.equal(posterFromCurrentEpisode({ video: { poster: RESHET_THUMB } }), RESHET_THUMB);
});

test("homepage leafs keep series cards and skip movies and SeriesID 0", () => {
    const page = homeLeafPage([
        leafMovie("סטפן לגר | בקתת המשחקים של אלינה"),
        leafSeries(613, "ווארט"),
        leafSeries(12, "הישרדות"),
        leafSeries(613, "ווארט again"),
        { name: "כתבה", type: 0, metas: { SeriesID: "99", MediaType: "Episode" } }
    ]);
    const series = collectSeriesFromLeafs(page.props.pageProps.leafs);
    assert.deepEqual(series.map((item) => item.seriesId + ":" + item.title), ["613:ווארט", "12:הישרדות"]);
    assert.equal(series[0].poster, KALTURA_POSTER + "/width/800/height/1200/quality/90");
});

test("leaf discovery deduplicates against listed SeriesIDs and slugs", () => {
    const listed = [
        { id: "12", title: "הישרדות", url: "/all-shows/survivor-902985861/", poster: RESHET_POSTER },
        { id: "737", title: "הארץ המובטחת", url: "/all-shows/the-promised-land/", poster: RESHET_POSTER }
    ];
    const leafs = collectSeriesFromLeafPages(
        homeLeafPage([leafSeries(12, "הישרדות"), leafSeries(613, "ווארט"), leafSeries(737, "הארץ המובטחת")]),
        homeLeafPage([leafSeries(613, "ווארט"), leafSeries(655, "פטריק")])
    );
    const missing = unmatchedLeafSeries(leafs, listed);
    assert.deepEqual(missing.map((item) => item.seriesId), ["613", "655"]);

    const extras = [{ url: "/all-shows/vort/", title: "ווארט", poster: "", id: undefined }];
    const resolved = [
        { id: "613", seriesId: "613", title: "ווארט", url: "/all-shows/vort/", poster: "poster-vort" }
    ];
    assert.deepEqual(unmatchedLeafSeries(resolved, listed.concat(extras)), []);

    const merged = mergeReshetShows(listed, extras, resolved);
    assert.equal(merged.filter((show) => showSlugFromUrl(show.url) === "vort").length, 1);
    assert.equal(merged.find((show) => showSlugFromUrl(show.url) === "survivor-902985861").title, "הישרדות");
    assert.equal(merged.find((show) => String(show.id) === "12").url, "/all-shows/survivor-902985861/");
});

test("empty listed posters can take a leaf poster without replacing a listed slug", () => {
    const shows = [
        { id: "12", title: "הישרדות", url: "/all-shows/survivor-902985861/", poster: RESHET_POSTER },
        { title: "ווארט", url: "/all-shows/vort/", poster: "" }
    ];
    fillEmptyShowPosters(shows, [
        { seriesId: "12", poster: "should-not-clobber" },
        { seriesId: "613", url: "/all-shows/vort/", poster: KALTURA_POSTER + "/width/800/height/1200/quality/90" }
    ]);
    assert.equal(shows[0].poster, RESHET_POSTER);
    assert.equal(shows[1].poster, KALTURA_POSTER + "/width/800/height/1200/quality/90");
    assert.equal(shows[1].url, "/all-shows/vort/");
    fillMissingShowIds(shows, [{ seriesId: "613", title: "ווארט" }]);
    assert.equal(shows[1].id, "613");
    assert.equal(shows[0].id, "12");
});

test("seriesHp maps /shows/{slug}/ onto the catalog slug", () => {
    assert.equal(seriesHpToAllShowsUrl("/shows/vort/"), "/all-shows/vort/");
    assert.equal(seriesHpToAllShowsUrl("/all-shows/the-promised-land/"), "/all-shows/the-promised-land/");
    assert.equal(seriesHpToAllShowsUrl("/entertainment/raid-the-cage/"), "/all-shows/raid-the-cage/");
    assert.equal(seriesHpToAllShowsUrl("/featured-series/teivat-noach/"), "/all-shows/teivat-noach/");
    assert.equal(seriesHpToAllShowsUrl("/mood/survivor/"), "/all-shows/survivor/");
    assert.equal(seriesHpToAllShowsUrl("/all-shows/all-shows-list/"), "");
});

test("leaf discovery resolves missing homepage shows and keeps listed records", async () => {
    const scraper = new ReshetScraper();
    scraper._buildId = "test-build";
    scraper.getJson = async (url) => {
        if (String(url).includes("/allshows/screen/")) {
            return homeLeafPage([leafSeries(12, "הישרדות"), leafSeries(655, "פטריק")]);
        }
        if (String(url).includes("/allshows/")) {
            return homeLeafPage([leafSeries(12, "הישרדות"), leafSeries(613, "ווארט")]);
        }
        throw new Error("unexpected " + url);
    };
    scraper.fetchSeriesPage = async (url) => {
        if (String(url).includes("/allshows/series/613.json")) {
            return {
                doc: { pageProps: { program: { seriesId: 613, seriesName: "ווארט", seriesHp: "/shows/vort/", episodes: [], totalCount: 0 } } },
                timeout: false,
                error: null
            };
        }
        if (String(url).includes("/allshows/series/655.json")) {
            return {
                doc: { pageProps: { program: { seriesId: 655, seriesName: "פטריק", seriesHp: "/shows/patrick/", episodes: [], totalCount: 0 } } },
                timeout: false,
                error: null
            };
        }
        return { doc: null, timeout: false, error: Object.assign(new Error("HTTP 404"), { statusCode: 404 }) };
    };

    const listed = [
        { id: "12", title: "הישרדות", url: "/all-shows/survivor-902985861/", poster: RESHET_POSTER }
    ];
    const extra = await scraper.discoverShowsFromLeafPages(listed);
    assert.deepEqual(extra.map((show) => show.url).sort(), ["/all-shows/patrick/", "/all-shows/vort/"]);
    assert.equal(extra.find((show) => show.url === "/all-shows/vort/").id, "613");
    assert.equal(extra.some((show) => String(show.id) === "12"), false);
    const merged = mergeReshetShows(listed, extra);
    assert.equal(merged.find((show) => String(show.id) === "12").url, "/all-shows/survivor-902985861/");
    assert.equal(merged.length, 3);
});

test("a failed homepage leaf fetch leaves the listing unchanged", async () => {
    const scraper = new ReshetScraper();
    scraper._buildId = "test-build";
    scraper.getJson = async () => {
        throw new Error("homepage down");
    };
    const listed = [{ id: "12", title: "הישרדות", url: "/all-shows/survivor-902985861/", poster: RESHET_POSTER }];
    const extra = await scraper.discoverShowsFromLeafPages(listed);
    assert.deepEqual(extra, []);
    assert.equal(scraper._listingIncomplete, false);
});

test("פרק N is read from Reshet titles, including מספר variants", () => {
    assert.equal(episodeNumberFromTitle("ווארט, עונה 3, פרק 13: השידוך המפתיע"), 13);
    assert.equal(episodeNumberFromTitle("פרק 8: ענת אלימלך"), 8);
    assert.equal(episodeNumberFromTitle("התוכנית פרק מספר 4"), 4);
    assert.equal(episodeNumberFromTitle("התוכנית פרק מס' 6"), 6);
    assert.equal(episodeNumberFromTitle("360, עונה 1, פרק 14: כחלון"), 14);
    assert.equal(episodeNumberFromTitle("נטעלי ואלמוג 17.01.24 – התכנית המלאה"), null);
    assert.equal(episodeNumberFromTitle("פרק הבכורה"), null);
    assert.equal(episodeNumberFromTitle(""), null);
});

test("title numbers fill gaps for new episodes and published entryId matches keep their numbers", () => {
    const published = {
        "1_keep": { id: "il_reshet_show:1:7", episode: 7, season: "1", name: "360, עונה 1, פרק 8: ענת אלימלך" }
    };
    const videos = [
        { name: "360, עונה 1, פרק 8: ענת אלימלך", kaltura: "1_keep" },
        { name: "360, עונה 1, פרק 9: הסוד השחור", kaltura: "1_new" },
        { name: "בונוס בלי מספר", kaltura: "1_bonus" }
    ];
    assignReshetEpisodeNumbers(videos, {
        seriesId: "il_reshet_show",
        seasonId: "1",
        publishedFor: (video) => published[video.kaltura] || null
    });
    assert.equal(videos[0].episode, 7);
    assert.equal(videos[0].id, "il_reshet_show:1:7");
    assert.equal(videos[1].episode, 9);
    assert.equal(videos[1].id, "il_reshet_show:1:9");
    assert.equal(videos[2].episode, 1);
    assert.equal(videos[2].id, "il_reshet_show:1:1");
});

test("old-route numbering keeps published numbers when titles disagree", async () => {
    const seriesId = "il_reshet_show360";
    const published = {
        id: seriesId,
        name: "360",
        link: "https://13tv.co.il/all-shows/show360",
        meta: {
            id: seriesId,
            name: "360",
            videos: [{
                reshetEpisodeId: "1008",
                id: seriesId + ":1:7",
                name: "360, עונה 1, פרק 8: ענת אלימלך",
                season: "1",
                episode: 7,
                thumbnail: RESHET_THUMB,
                episodeLink: "https://13tv.co.il/all-shows/show360/season-1/episode-1008",
                streams: [{ url: kalturaManifestUrl("1_keep"), name: "360, עונה 1, פרק 8: ענת אלימלך" }]
            }]
        }
    };
    const scraper = new ReshetScraper();
    scraper._buildId = "test-build";
    scraper.previousCatalogOverride = { root: { data: { [seriesId]: published } } };
    await scraper.loadSeriesIdentityIndex();
    scraper.getStream = async (kalturaId, streamName) => ({
        streams: [{ url: kalturaManifestUrl(kalturaId), name: streamName }],
        genres: []
    });
    scraper.fetchSeriesPage = async () => ({
        doc: {
            pageProps: {
                page: {
                    Content: {
                        PageGrid: [{
                            grid_type: "VodPlaylist",
                            episodesSeasonsMap: {
                                "1": {
                                    name: "עונה 1",
                                    episodes: [
                                        {
                                            id: "1009",
                                            title: "360, עונה 1, פרק 9: הסוד השחור",
                                            secondaryTitle: "",
                                            air_date: "02/01/2024",
                                            link: "/all-shows/show360/season-1/episode-1009",
                                            video: { kalturaId: "1_new", poster: KALTURA_EPISODE }
                                        },
                                        {
                                            id: "1008",
                                            title: "360, עונה 1, פרק 8: ענת אלימלך",
                                            secondaryTitle: "",
                                            air_date: "01/01/2024",
                                            link: "/all-shows/show360/season-1/episode-1008",
                                            video: { kalturaId: "1_keep", poster: RESHET_THUMB }
                                        }
                                    ]
                                }
                            }
                        }]
                    }
                }
            }
        },
        timeout: false,
        error: null
    });

    const loaded = await scraper.getEpisodes("show360", seriesId, "https://13tv.co.il/all-shows/show360");
    assert.equal(loaded.status, "ok");
    const byName = Object.fromEntries(loaded.videos.map((video) => [video.name, video]));
    assert.equal(byName["360, עונה 1, פרק 8: ענת אלימלך"].episode, 7);
    assert.equal(byName["360, עונה 1, פרק 8: ענת אלימלך"].id, seriesId + ":1:7");
    assert.equal(byName["360, עונה 1, פרק 9: הסוד השחור"].episode, 9);
    assert.equal(
        byName["360, עונה 1, פרק 9: הסוד השחור"].thumbnail,
        KALTURA_EPISODE + "/width/1280/height/720/quality/90"
    );
    assert.equal(byName["360, עונה 1, פרק 8: ענת אלימלך"].thumbnail, RESHET_THUMB);
});

test("current-layout fallback keeps published numbers and uses פרק N for a new episode", async () => {
    const seriesId = "il_reshet_avudim_902985882";
    const published = {
        id: seriesId,
        name: "אבודים",
        link: "https://13tv.co.il/all-shows/avudim-902985882",
        meta: {
            id: seriesId,
            name: "אבודים",
            videos: [{
                reshetEpisodeId: "5499",
                id: seriesId + ":2:4",
                name: "אבודים, עונה 2, פרק 1: מחפשת תשובה",
                season: "2",
                episode: 4,
                thumbnail: "",
                episodeLink: "https://13tv.co.il/episode/5499",
                streams: [{ url: kalturaManifestUrl("1_s2e1"), name: "אבודים, עונה 2, פרק 1: מחפשת תשובה" }],
                released: "2012-09-10T21:00:00.000Z"
            }]
        }
    };
    const scraper = new ReshetScraper();
    scraper.previousCatalogOverride = { root: { data: { [seriesId]: published } } };
    await scraper.loadSeriesIdentityIndex();
    scraper.getStream = async (kalturaId, streamName) => ({
        streams: [{ url: kalturaManifestUrl(kalturaId), name: streamName }],
        genres: []
    });
    const collected = await scraper.collectCurrentProgramVideos([{
        seasonId: "2",
        episodes: [
            {
                id: 2026298,
                name: "אבודים, עונה 2, פרק 2: תעלומה בגרמניה",
                entryId: "1_s2e2",
                images: [{ imageTypeName: "16x9", ratio: "16x9", url: KALTURA_EPISODE }]
            },
            {
                id: 2026297,
                name: "אבודים, עונה 2, פרק 1: מחפשת תשובה",
                entryId: "1_s2e1",
                images: [{ imageTypeName: "16x9", ratio: "16x9", url: KALTURA_EPISODE }]
            }
        ]
    }], seriesId, published.link);
    const byKaltura = Object.fromEntries(collected.videos.map((video) => [
        video.streams[0].url.includes("1_s2e1") ? "1_s2e1" : "1_s2e2",
        video
    ]));
    assert.equal(byKaltura["1_s2e1"].episode, 4);
    assert.equal(byKaltura["1_s2e1"].id, seriesId + ":2:4");
    assert.equal(byKaltura["1_s2e2"].episode, 2);
    assert.equal(
        byKaltura["1_s2e2"].thumbnail,
        KALTURA_EPISODE + "/width/1280/height/720/quality/90"
    );
});
