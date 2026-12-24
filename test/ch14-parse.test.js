process.env.CATALOG_GATE_OFFLINE = "1";
process.env.WRITE_TO_GITHUB = "false";
process.env.UPDATE_DATABASE = "false";
process.env.SAVE_MODE = "local";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
    ch14SeriesId,
    ch14EpisodeId,
    showsFromProgramsPage,
    showsFromCmsList,
    mergeShows,
    streamFromEpisode,
    releasedFromTimestamp,
    seriesFromShow,
    catalogFromShows,
    stripHtml
} = require("../classes/ch14Parse");
const Ch14Scraper = require("../classes/Ch14Scraper");

const listing = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/ch14/all-programs-page.json"), "utf8"));
const patriots = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/ch14/series-patriots.json"), "utf8"));
const emptySeries = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/ch14/series-empty-seasons.json"), "utf8"));
const cmsPrograms = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/ch14/cms-programs-sample.json"), "utf8"));
const riklinVods = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/ch14/cms-vods-riklin.json"), "utf8"));

test("series and episode ids stay stable and prefixed", () => {
    assert.equal(ch14SeriesId("63cd2cf4ca5a380012e20fe0"), "il_ch14_63cd2cf4ca5a380012e20fe0");
    assert.equal(
        ch14EpisodeId("il_ch14_63cd2cf4ca5a380012e20fe0", "6afb691cd1d87ae95a204c1c"),
        "il_ch14_63cd2cf4ca5a380012e20fe0:6afb691cd1d87ae95a204c1c"
    );
});

test("the all-programs page lists Channel 14 shows with posters and descriptions", () => {
    const shows = showsFromProgramsPage(listing);
    assert.equal(shows.length, 4);
    assert.equal(shows[0].id, "63cd2cf4ca5a380012e20fe0");
    assert.equal(shows[0].title, "הפטריוטים");
    assert.match(shows[0].poster, /^https:\/\/channel14\.vod\.immergo\.tv\//);
    assert.match(shows[0].description, /סאטירה/);
    assert.equal(showsFromProgramsPage(null).length, 0);
    assert.equal(showsFromProgramsPage({ sections: [{ items: [{ title: "חסר מזהה" }] }] }).length, 0);
});

test("CMS program lists keep Channel 14 rows and drop other tenants", () => {
    const mixed = cmsPrograms.concat([{
        _id: "other-tenant",
        title: "Houseguest",
        accountId: "63c5ae42fe3f2834f8a261c5"
    }]);
    const shows = showsFromCmsList(mixed);
    assert.equal(shows.some((show) => show.id === "other-tenant"), false);
    assert.equal(shows[0].id, "63a2e7124343c600125cdbb4");
    assert.match(shows[0].poster, /channel14\.vod\.immergo\.tv/);
});

test("merged show lists dedupe by id and fill missing posters", () => {
    const merged = mergeShows(
        [{ id: "a", title: "א", poster: "", description: "" }],
        [{ id: "a", title: "א", poster: "https://example.test/a.png", description: "תיאור" }, { id: "b", title: "ב" }]
    );
    assert.equal(merged.length, 2);
    assert.equal(merged[0].poster, "https://example.test/a.png");
    assert.equal(merged[0].description, "תיאור");
});

test("episode streams prefer HLS and fall back to MP4", () => {
    const pageEpisode = patriots.seasons[0].episodes[0];
    assert.equal(
        streamFromEpisode(pageEpisode),
        "https://channel14.vod.immergo.tv/channel14/transcoded/1a371621-bc29-4700-ab27-d2bc642312b7/hls/master.m3u8"
    );

    const vod = riklinVods[0];
    assert.equal(
        streamFromEpisode(vod),
        "https://channel14.vod.immergo.tv/channel14/transcoded/d1102cba-4907-49a7-a106-15410d6dded8/hls/master.m3u8"
    );

    assert.equal(streamFromEpisode({ videoUrl: "https://cdn.example.test/clip.mp4" }), "https://cdn.example.test/clip.mp4");
    assert.equal(streamFromEpisode({ videoUrl: null, content: [{ downloadUrl: "https://cdn.example.test/poster.jpg" }] }), "");
    assert.equal(streamFromEpisode({ videoUrl: "not-a-url" }), "");
});

test("release dates come from millisecond timestamps", () => {
    assert.equal(releasedFromTimestamp(1794861340394), new Date(1794861340394).toISOString());
    assert.equal(releasedFromTimestamp(""), "");
    assert.equal(releasedFromTimestamp("nope"), "");
    assert.equal(stripHtml("<p>שלום</p>"), "שלום");
});

test("a series page becomes numbered seasons and skips duplicates and empty streams", () => {
    const show = showsFromProgramsPage(listing)[0];
    const built = seriesFromShow(show, patriots, []);
    assert.equal(built.series.id, "il_ch14_63cd2cf4ca5a380012e20fe0");
    assert.equal(built.series.link, "https://vod.c14.co.il/serie/63cd2cf4ca5a380012e20fe0");
    assert.match(built.series.poster, /b614291a-fbcd-45f0-bd47-aaddc10daee0/);
    assert.equal(built.series.videos.length, 4);
    assert.equal(built.skipped, 1);
    const ids = built.series.videos.map((video) => video.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(built.series.videos[0].season, 1);
    assert.equal(built.series.videos[0].episode, 1);
    assert.ok(built.series.videos[0].released);
    assert.match(built.series.videos[0].streams[0].url, /\.m3u8$/);
    assert.equal(built.series.videos[0].episodeLink.startsWith("https://vod.c14.co.il/vod/"), true);
    const seasons = new Set(built.series.videos.map((video) => video.season));
    assert.equal(seasons.size, 2);
});

test("empty series seasons fall back to CMS vods and skip items with no stream", () => {
    const show = showsFromCmsList(cmsPrograms)[0];
    const built = seriesFromShow(show, emptySeries, riklinVods);
    assert.equal(built.series.id, "il_ch14_63a2e7124343c600125cdbb4");
    assert.equal(built.series.videos.length, 3);
    assert.equal(built.skipped, 1);
    assert.equal(built.series.videos.every((video) => video.season === 1), true);
    assert.match(built.series.videos[0].streams[0].url, /\.m3u8$/);
    assert.ok(built.series.videos[0].thumbnail.startsWith("https://"));
});

test("catalogFromShows drops programs with no playable episode", () => {
    const shows = mergeShows(showsFromCmsList(cmsPrograms), showsFromProgramsPage(listing));
    const catalog = catalogFromShows(
        shows,
        {
            "63cd2cf4ca5a380012e20fe0": patriots,
            "64ef201a491e2d0012a4ee14": emptySeries
        },
        {
            "63a2e7124343c600125cdbb4": riklinVods
        }
    );
    assert.equal(catalog.series.some((series) => series.id === "il_ch14_63cd2cf4ca5a380012e20fe0"), true);
    assert.equal(catalog.series.some((series) => series.id === "il_ch14_63a2e7124343c600125cdbb4"), true);
    assert.equal(catalog.series.some((series) => series.id === "il_ch14_64ef201a491e2d0012a4ee14"), false);
    assert.ok(catalog.empty >= 1);
    assert.ok(catalog.skipped >= 1);
});

test("the scraper publishes mocked Channel 14 shows and keeps going after one failed show", async () => {
    const scraper = new Ch14Scraper();
    scraper.lockEnabled = false;
    scraper.seriesLoader = async () => mergeShows(showsFromCmsList(cmsPrograms), showsFromProgramsPage(listing));
    scraper.seriesPageLoader = async (id) => {
        if (id === "63cd2cf4ca5a380012e20fe0") return patriots;
        if (id === "63cd2c217a76370011b61859") throw new Error("timeout");
        if (id === "63a2e7124343c600125cdbb4") return { id, title: "ריקלין ושות'", seasons: [] };
        return { id, title: "ריק", seasons: [] };
    };
    scraper.vodLoader = async (id) => {
        if (id === "63a2e7124343c600125cdbb4") return riklinVods;
        if (id === "63cd2c217a76370011b61859") throw new Error("vod timeout");
        return [];
    };

    await scraper.crawlContent();
    const json = scraper.getJsonObject();
    assert.equal(json.il_ch14_63cd2cf4ca5a380012e20fe0.subtype, "c");
    assert.equal(json.il_ch14_63cd2cf4ca5a380012e20fe0.meta.videos.length, 4);
    assert.equal(json.il_ch14_63a2e7124343c600125cdbb4.meta.videos.length, 3);
    assert.equal(json.il_ch14_63cd2c217a76370011b61859, undefined);
    assert.ok(scraper._failedSeries.some((row) => row.id === "il_ch14_63cd2c217a76370011b61859"));
});

test("an empty Channel 14 crawl is not published", async () => {
    const scraper = new Ch14Scraper();
    scraper.lockEnabled = false;
    scraper.published = false;
    scraper.writeJSON = () => {
        scraper.published = true;
    };
    scraper.updateDatabase = async () => {
        scraper.published = true;
    };
    scraper.seriesLoader = async () => [];
    const outcome = await scraper.crawl(true, "full");
    assert.equal(scraper.published, false);
    assert.equal(outcome.published, false);
});
