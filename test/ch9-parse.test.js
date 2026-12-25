process.env.CATALOG_GATE_OFFLINE = "1";
process.env.WRITE_TO_GITHUB = "false";
process.env.UPDATE_DATABASE = "false";
process.env.SAVE_MODE = "local";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const axios = require("axios");
const {
    ch9SeriesId,
    ch9EpisodeId,
    showsFromHomePage,
    showsFromCmsList,
    mergeShows,
    clipSectionsFromHomePage,
    streamFromEpisode,
    imageFromItem,
    releasedFromTimestamp,
    seriesFromShow,
    seriesFromClipSection,
    catalogFromShows,
    seriesPageLooksIncomplete,
    usefulDescription
} = require("../classes/ch9Parse");
const Ch9Scraper = require("../classes/Ch9Scraper");
const { CH9 } = require("../classes/constants");
const { resolvePacing } = require("../classes/pacing");

function fixture(name) {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/ch9", name), "utf8"));
}

const home = fixture("home-page.json");
const programs = fixture("all-programs-section.json");
const cmsSeries = fixture("cms-series-sample.json");
const newsSeries = fixture("series-news.json");
const sledSeries = fixture("series-sled.json");
const emptyRing = fixture("series-empty-ring.json");
const newsVods = fixture("cms-vods-news.json");
const ringVods = fixture("cms-vods-ring.json");
const interviews = fixture("interviews-section.json");

test("series and episode ids stay stable and prefixed", () => {
    assert.equal(ch9SeriesId("68827256b3453106722732ad"), "il_ch9_68827256b3453106722732ad");
    assert.equal(
        ch9EpisodeId("il_ch9_68827256b3453106722732ad", "6aee3b8f4afa889cfe87a629"),
        "il_ch9_68827256b3453106722732ad:6aee3b8f4afa889cfe87a629"
    );
});

test("home page lists series, recovers clip parents, and skips live channels", () => {
    const shows = showsFromHomePage(home);
    assert.equal(shows.some((show) => show.id === "68827256b3453106722732ad"), true);
    assert.equal(shows.find((show) => show.id === "68827256b3453106722732ad").title, "Главный выпуск новостей");
    assert.equal(shows.some((show) => show.title === "Прямой эфир"), false);
    assert.ok(shows[0].genres.includes("9 канал"));
    assert.equal(showsFromHomePage(null).length, 0);
});

test("CMS series stay on the Channel 9 account and keep poster artwork", () => {
    const shows = showsFromCmsList(cmsSeries);
    assert.equal(shows.some((show) => show.id === "foreign-account-series"), false);
    assert.equal(shows.some((show) => show.id === "68827256b3453106722732ad"), true);
    const news = shows.find((show) => show.id === "68827256b3453106722732ad");
    assert.match(news.poster, /^https:\/\/channel9\.vod\.immergo\.tv\//);
    assert.equal(news.description, "Все ключевые события в Израиле и в мире.");
});

test("merged show lists dedupe by id and fill missing posters", () => {
    const merged = mergeShows(
        [{ id: "a", title: "A", poster: "", description: "" }],
        [{ id: "a", title: "A", poster: "https://example.test/a.png", description: "Plot" }, { id: "b", title: "B" }]
    );
    assert.equal(merged.length, 2);
    assert.equal(merged[0].poster, "https://example.test/a.png");
    assert.equal(merged[0].description, "Plot");
});

test("orphan clip rails become section series and skip live or personal rows", () => {
    const sections = clipSectionsFromHomePage(home);
    assert.equal(sections.some((section) => section.title === "Интервью"), true);
    assert.equal(sections.some((section) => section.title === "Коротко о главном"), true);
    assert.equal(sections.some((section) => section.title === "Прямой эфир"), false);
    assert.equal(sections.some((section) => section.title === "Главный выпуск новостей"), false);
});

test("artwork prefers a real poster and ignores a null Univtec resize URL", () => {
    assert.equal(
        imageFromItem({
            poster: null,
            optimizedPoster: "https://insight-images-do.immergo.tv/resize?url=null",
            image: "https://channel9.vod.immergo.tv/channel9/uploaded/2f205ba6-e551-4980-b7f1-a42952eaaa89.jpg"
        }),
        "https://channel9.vod.immergo.tv/channel9/uploaded/2f205ba6-e551-4980-b7f1-a42952eaaa89.jpg"
    );
    assert.match(imageFromItem(newsSeries), /5ba55d3d-bbb0-48cf-a8bb-83e11e1160dd/);
    assert.equal(usefulDescription("."), "");
});

test("episode streams prefer HLS and fall back to MP4 or CMS content", () => {
    const pageEpisode = newsSeries.seasons[0].episodes[0];
    assert.equal(
        streamFromEpisode(pageEpisode),
        "https://channel9.vod.immergo.tv/channel9/transcoded/de4cc422-3094-432c-95ab-ce6f2e5387b0/hls/master.m3u8"
    );
    assert.match(streamFromEpisode(newsVods[0]), /\.m3u8$/);
    assert.match(streamFromEpisode(ringVods[0]), /\.m3u8$/);
    assert.equal(streamFromEpisode({ videoUrl: "https://cdn.example.test/clip.mp4" }), "https://cdn.example.test/clip.mp4");
    assert.equal(streamFromEpisode({ videoUrl: null, content: [{ downloadUrl: "https://cdn.example.test/poster.jpg" }] }), "");
    assert.equal(streamFromEpisode({ videoUrl: "not-a-url" }), "");
});

test("release dates accept millisecond timestamps", () => {
    assert.equal(releasedFromTimestamp(1793901600000), new Date(1793901600000).toISOString());
    assert.equal(releasedFromTimestamp(""), "");
    assert.equal(releasedFromTimestamp("nope"), "");
});

test("a series page becomes numbered episodes and skips duplicates and empty streams", () => {
    const show = showsFromCmsList(cmsSeries).find((item) => item.id === "68827256b3453106722732ad");
    const built = seriesFromShow(show, newsSeries, []);
    assert.equal(built.series.id, "il_ch9_68827256b3453106722732ad");
    assert.equal(built.series.link, "https://stream.9tv.co.il/serie/68827256b3453106722732ad");
    assert.match(built.series.poster, /5ba55d3d-bbb0-48cf-a8bb-83e11e1160dd/);
    assert.equal(built.series.videos.length, 4);
    assert.equal(built.skipped, 1);
    const ids = built.series.videos.map((video) => video.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(built.series.videos[0].season, 1);
    assert.equal(built.series.videos[0].episode, 1);
    assert.ok(built.series.videos[0].released);
    assert.match(built.series.videos[0].streams[0].url, /\.m3u8$/);
});

test("incomplete series pages merge CMS vods and empty pages fall back to CMS", () => {
    assert.equal(seriesPageLooksIncomplete(sledSeries, { amountOfEpisodes: 28 }), true);
    const sledShow = { id: "6a763cf82760d1118e6172a7", title: "След", poster: sledSeries.poster, description: sledSeries.description };
    const merged = seriesFromShow(sledShow, sledSeries, ringVods);
    assert.ok(merged.series.videos.length > sledSeries.seasons[0].episodes.length);

    const ringShow = showsFromCmsList(cmsSeries).find((item) => item.id === "6a763d172760d1118e6172b9");
    const ring = seriesFromShow(ringShow, emptyRing, ringVods);
    assert.equal(ring.series.videos.length, 3);
    assert.equal(ring.skipped, 1);
    assert.match(ring.series.videos[0].streams[0].url, /\.m3u8$/);
});

test("clip sections keep playable interviews and skip items with no stream", () => {
    const section = clipSectionsFromHomePage(home).find((item) => item.title === "Интервью");
    const built = seriesFromClipSection(section, interviews.items);
    assert.equal(built.series.id, "il_ch9_" + section.id);
    assert.equal(built.series.videos.length, 4);
    assert.equal(built.skipped, 1);
    assert.match(built.series.videos[0].streams[0].url, /\.m3u8$/);
});

test("catalogFromShows drops programs with no playable episode", () => {
    const shows = showsFromCmsList(cmsSeries).slice(0, 2);
    const catalog = catalogFromShows(
        shows,
        { [shows[0].id]: newsSeries, [shows[1].id]: { id: shows[1].id, title: shows[1].title, seasons: [] } },
        {}
    );
    assert.equal(catalog.series.length, 1);
    assert.equal(catalog.empty, 1);
});

test("Channel 9 pacing stays gentle for the upstream API and the scraper box", () => {
    assert.equal(CH9.SERIES_CONCURRENCY, 2);
    assert.ok(CH9.REQUEST_DELAY_MS >= 250 && CH9.REQUEST_DELAY_MS <= 300);
    const pacing = resolvePacing("ch9", {}, {});
    assert.equal(pacing.governHttp, true);
    assert.ok(pacing.minIntervalMs >= 250);
    assert.ok(pacing.requestDelayMinMs >= 250);
    assert.ok(pacing.requestDelayMaxMs <= 300);
});

test("the scraper publishes mocked Channel 9 shows and keeps going after one failed show", async () => {
    const scraper = new Ch9Scraper();
    scraper.lockEnabled = false;
    scraper.seriesLoader = async () => mergeShows(showsFromCmsList(cmsSeries), showsFromHomePage(home));
    scraper.homePageLoader = async () => home;
    scraper.sectionLoader = async (sectionId) => {
        if (sectionId === "68850f7745dda4180ff2f84c") return programs.items;
        if (sectionId === interviews.sectionId) return interviews.items;
        return [];
    };
    scraper.seriesPageLoader = async (id) => {
        if (id === "68827256b3453106722732ad") return newsSeries;
        if (id === "6a763cf82760d1118e6172a7") return sledSeries;
        if (id === "6a763d172760d1118e6172b9") return emptyRing;
        if (id === "6882adab303509760d7f91b6") throw new Error("timeout");
        return { id, title: "Empty", seasons: [] };
    };
    scraper.vodLoader = async (id) => {
        if (id === "6a763d172760d1118e6172b9") return ringVods;
        if (id === "6a763cf82760d1118e6172a7") return ringVods;
        if (id === "6882adab303509760d7f91b6") throw new Error("vod timeout");
        return [];
    };

    await scraper.crawlContent();
    const json = scraper.getJsonObject();
    assert.equal(json.il_ch9_68827256b3453106722732ad.subtype, "9");
    assert.equal(json.il_ch9_68827256b3453106722732ad.meta.videos.length, 4);
    assert.equal(json.il_ch9_6a763d172760d1118e6172b9.meta.videos.length, 3);
    assert.equal(json["il_ch9_" + interviews.sectionId].meta.videos.length, 4);
    assert.equal(json.il_ch9_6882adab303509760d7f91b6, undefined);
    assert.ok(scraper._failedSeries.some((row) => row.id === "il_ch9_6882adab303509760d7f91b6"));
});

test("fetchJson retries 429, 403, and 5xx with exponential backoff", async () => {
    const scraper = new Ch9Scraper();
    const originalGet = axios.get;
    const originalDelay = CH9.REQUEST_DELAY_MS;
    const originalRetry = CH9.RETRY_DELAY_MS;
    const originalRetries = CH9.RETRIES;
    CH9.REQUEST_DELAY_MS = 0;
    CH9.RETRY_DELAY_MS = 5;
    CH9.RETRIES = 3;
    const waits = [];
    const started = Date.now();
    try {
        for (const status of [429, 403, 503]) {
            let calls = 0;
            axios.get = async () => {
                calls += 1;
                if (calls === 1) {
                    const error = new Error("HTTP " + status);
                    error.statusCode = status;
                    error.response = { status };
                    throw error;
                }
                return { status: 200, data: { ok: status } };
            };
            const payload = await scraper.fetchJson("https://example.test/" + status);
            assert.equal(payload.ok, status);
            assert.equal(calls, 2);
            waits.push(Date.now() - started);
        }

        let hardCalls = 0;
        axios.get = async () => {
            hardCalls += 1;
            return { status: 404, data: {} };
        };
        await assert.rejects(() => scraper.fetchJson("https://example.test/missing"), /HTTP 404/);
        assert.equal(hardCalls, 1);
    } finally {
        axios.get = originalGet;
        CH9.REQUEST_DELAY_MS = originalDelay;
        CH9.RETRY_DELAY_MS = originalRetry;
        CH9.RETRIES = originalRetries;
    }
    assert.ok(waits[0] >= 5);
});

test("an empty Channel 9 crawl is not published", async () => {
    const scraper = new Ch9Scraper();
    scraper.lockEnabled = false;
    scraper.published = false;
    scraper.writeJSON = () => {
        scraper.published = true;
    };
    scraper.updateDatabase = async () => {
        scraper.published = true;
    };
    scraper.seriesLoader = async () => [];
    scraper.homePageLoader = async () => ({ sections: [] });
    scraper.sectionLoader = async () => [];
    const outcome = await scraper.crawl(true, "full");
    assert.equal(scraper.published, false);
    assert.equal(outcome.published, false);
});
