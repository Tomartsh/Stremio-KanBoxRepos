process.env.CATALOG_GATE_OFFLINE = "1";
process.env.WRITE_TO_GITHUB = "false";
process.env.UPDATE_DATABASE = "false";
process.env.SAVE_MODE = "local";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
    i24SeriesId,
    i24EpisodeId,
    showsFromHomePage,
    mergeShows,
    streamFromEpisode,
    imageFromItem,
    releasedFromTimestamp,
    seriesFromShow,
    catalogFromShows,
    showsFromWiztiviCatalog,
    parseWiztiviContentsUrl,
    wiztiviStreamUrl,
    seriesFromWiztiviShow,
    stripHtml
} = require("../classes/i24newsParse");
const I24NewsScraper = require("../classes/I24NewsScraper");

function fixture(name) {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/i24news", name), "utf8"));
}

const hebrewHome = fixture("hebrew-home-page.json");
const englishHome = fixture("english-home-page.json");
const frenchHome = fixture("french-home-page.json");
const arabicHome = fixture("arabic-home-page.json");
const hebrewSeries = fixture("series-hebrew-sample.json");
const englishSeries = fixture("series-english-sample.json");
const arabicSeries = fixture("series-arabic-sample.json");
const hebrewVods = fixture("cms-vods-hebrew-sample.json");
const wiztiviCatalog = fixture("wiztivi-en-catalog.json");
const wiztiviContents = fixture("wiztivi-en-contents.json");
const wiztiviMedia = fixture("wiztivi-media.json");

test("series and episode ids stay stable, prefixed, and language-scoped", () => {
    assert.equal(i24SeriesId("he", "69dd53d808729d93535c6f57"), "il_i24news_he_69dd53d808729d93535c6f57");
    assert.equal(
        i24EpisodeId("il_i24news_he_69dd53d808729d93535c6f57", "6b2d740542a657913691ef61"),
        "il_i24news_he_69dd53d808729d93535c6f57:6b2d740542a657913691ef61"
    );
    assert.notEqual(i24SeriesId("en", "abc"), i24SeriesId("fr", "abc"));
});

test("Hebrew and English home pages list series and skip live channels", () => {
    const hebrew = showsFromHomePage(hebrewHome, "he");
    assert.equal(hebrew.length, 11);
    assert.equal(hebrew[0].id, "69dd53d808729d93535c6f57");
    assert.equal(hebrew[0].title, "המהדורה המרכזית");
    assert.equal(hebrew[0].language, "he");
    assert.ok(hebrew[0].genres.includes("i24NEWS"));
    assert.ok(hebrew[0].genres.includes("Hebrew"));
    assert.match(hebrew[0].poster, /^https:\/\//);
    assert.equal(hebrew.some((show) => show.title === "i24NEWS Hebrew"), false);

    const english = showsFromHomePage(englishHome, "en");
    assert.equal(english.some((show) => show.id === "69dd53ce08729d93535c6f12"), true);
    assert.equal(english.find((show) => show.id === "69dd53ce08729d93535c6f12").title, "THE RUNDOWN");
    assert.ok(english[0].genres.includes("English"));
    assert.equal(showsFromHomePage(null, "he").length, 0);
});

test("Arabic home page builds series from clip mainProgramId values", () => {
    const arabic = showsFromHomePage(arabicHome, "ar");
    assert.equal(arabic.length, 4);
    assert.deepEqual(arabic.map((show) => show.id).sort(), [
        "69dd53d508729d93535c6f42",
        "69dd53d508729d93535c6f43",
        "6a3123cba179c800d419d233",
        "6a312425c653a7d9ffce0336"
    ].sort());
    assert.equal(arabic[0].language, "ar");
    assert.ok(arabic[0].genres.includes("Arabic"));
    assert.equal(arabic.some((show) => show.title === "I24NEWS Arabic"), false);
});

test("French home page lists programs with French language metadata", () => {
    const french = showsFromHomePage(frenchHome, "fr");
    assert.ok(french.length >= 1);
    assert.equal(french[0].language, "fr");
    assert.ok(french[0].genres.includes("French"));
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

test("artwork ignores Univtec resize URLs that wrap a null asset", () => {
    assert.equal(
        imageFromItem({
            poster: null,
            optimizedPoster: "https://insight-images-do.immergo.tv/resize?url=null",
            image: "https://i24israel.vod.immergo.tv/i24israel/uploaded/c81b3a0f-ef17-49b2-8024-159e312850ea.png"
        }),
        "https://i24israel.vod.immergo.tv/i24israel/uploaded/c81b3a0f-ef17-49b2-8024-159e312850ea.png"
    );
    assert.match(imageFromItem(hebrewSeries), /c81b3a0f-ef17-49b2-8024-159e312850ea/);
});

test("episode streams prefer HLS and fall back to MP4 or CMS content", () => {
    const pageEpisode = hebrewSeries.seasons[0].episodes[0];
    assert.equal(
        streamFromEpisode(pageEpisode),
        "https://i24israel.vod.immergo.tv/i24israel/transcoded/d899d2d0-e8c9-4cc4-afeb-92312d58ea52/hls/master.m3u8"
    );
    assert.equal(
        streamFromEpisode(hebrewVods[0]),
        "https://i24israel.vod.immergo.tv/i24israel/transcoded/8ea4dec7-5d1d-49f9-9a61-d38bcb6b65d2/hls/master.m3u8"
    );
    assert.equal(streamFromEpisode({ videoUrl: "https://cdn.example.test/clip.mp4" }), "https://cdn.example.test/clip.mp4");
    assert.equal(streamFromEpisode({ videoUrl: null, content: [{ downloadUrl: "https://cdn.example.test/poster.jpg" }] }), "");
    assert.equal(streamFromEpisode({ videoUrl: "not-a-url" }), "");
});

test("release dates accept millisecond timestamps and ISO strings", () => {
    assert.equal(releasedFromTimestamp(1798140933661), new Date(1798140933661).toISOString());
    assert.equal(releasedFromTimestamp("2026-12-24T18:00:00Z"), new Date("2026-12-24T18:00:00Z").toISOString());
    assert.equal(releasedFromTimestamp(""), "");
    assert.equal(releasedFromTimestamp("nope"), "");
    assert.equal(stripHtml("<p>שלום</p>"), "שלום");
});

test("a series page becomes numbered seasons and skips duplicates and empty streams", () => {
    const show = showsFromHomePage(hebrewHome, "he")[0];
    const built = seriesFromShow(show, hebrewSeries, []);
    assert.equal(built.series.id, "il_i24news_he_69dd53d808729d93535c6f57");
    assert.equal(built.series.link, "https://video.i24news.tv/serie/69dd53d808729d93535c6f57");
    assert.equal(built.series.language, "he");
    assert.match(built.series.poster, /c81b3a0f-ef17-49b2-8024-159e312850ea/);
    assert.equal(built.series.videos.length, 6);
    assert.equal(built.skipped, 1);
    const ids = built.series.videos.map((video) => video.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(built.series.videos[0].season, 1);
    assert.equal(built.series.videos[0].episode, 1);
    assert.ok(built.series.videos[0].released);
    assert.match(built.series.videos[0].streams[0].url, /\.m3u8$/);
    const seasons = new Set(built.series.videos.map((video) => video.season));
    assert.equal(seasons.size, 2);
});

test("empty series seasons fall back to CMS vods and skip items with no stream", () => {
    const show = showsFromHomePage(hebrewHome, "he")[0];
    const built = seriesFromShow(show, { id: show.id, title: show.title, seasons: [] }, hebrewVods);
    assert.equal(built.series.videos.length, 3);
    assert.equal(built.skipped, 1);
    assert.equal(built.series.videos.every((video) => video.season === 1), true);
    assert.match(built.series.videos[0].streams[0].url, /\.m3u8$/);
});

test("English and Arabic series pages keep language-specific ids", () => {
    const englishShow = showsFromHomePage(englishHome, "en").find((show) => show.id === "69dd53ce08729d93535c6f12");
    const english = seriesFromShow(englishShow, englishSeries, []);
    assert.equal(english.series.id, "il_i24news_en_69dd53ce08729d93535c6f12");
    assert.ok(english.series.videos.length >= 1);
    assert.match(english.series.videos[0].streams[0].url, /i24israel\.vod\.immergo\.tv/);

    const arabicShow = showsFromHomePage(arabicHome, "ar")[0];
    const arabic = seriesFromShow(arabicShow, arabicSeries, []);
    assert.equal(arabic.series.id.startsWith("il_i24news_ar_"), true);
    assert.ok(arabic.series.videos.length >= 1);
});

test("catalogFromShows drops programs with no playable episode", () => {
    const shows = showsFromHomePage(hebrewHome, "he").slice(0, 2);
    const catalog = catalogFromShows(
        shows,
        { [shows[0].id]: hebrewSeries, [shows[1].id]: { id: shows[1].id, title: shows[1].title, seasons: [] } },
        {}
    );
    assert.equal(catalog.series.length, 1);
    assert.equal(catalog.empty, 1);
});

test("Wiztivi catalog parsing, contents URLs, and stream payloads", () => {
    const shows = showsFromWiztiviCatalog(wiztiviCatalog, "en");
    assert.equal(shows.length, 1);
    assert.equal(shows[0].title, "The Rundown");
    assert.equal(shows[0].source, "wiztivi");
    const params = parseWiztiviContentsUrl(shows[0].contentsUrl, "en");
    assert.equal(params.key, "search_en");
    assert.equal(params.provider, "brightcove");
    assert.equal(wiztiviStreamUrl(wiztiviMedia), wiztiviMedia.url);
    assert.equal(wiztiviStreamUrl({ url: "not-a-stream" }), "");

    const built = seriesFromWiztiviShow(shows[0], wiztiviContents, {
        "vid-100": wiztiviMedia,
        "vid-101": { url: "" }
    });
    assert.equal(built.series.id, "il_i24news_en_wiztivi_show-en-1");
    assert.equal(built.series.videos[0].id, "il_i24news_en_wiztivi_show-en-1:vid-100");
    assert.equal(built.series.videos.length, 1);
    assert.equal(built.skipped, 2);
    assert.equal(built.series.videos[0].streams[0].url, wiztiviMedia.url);
    assert.ok(built.series.genres.includes("English"));
});

test("the scraper publishes mocked language catalogs and keeps going after one failed show", async () => {
    const scraper = new I24NewsScraper();
    scraper.lockEnabled = false;
    scraper.homePageLoader = async (language) => {
        if (language === "he") return hebrewHome;
        if (language === "en") return englishHome;
        if (language === "fr") return frenchHome;
        if (language === "ar") return arabicHome;
        return { sections: [] };
    };
    scraper.sectionLoader = async () => [];
    scraper.seriesPageLoader = async (id, language) => {
        if (id === "69dd53d808729d93535c6f57") return hebrewSeries;
        if (id === "69dd53ce08729d93535c6f12") return englishSeries;
        if (id === "69dd53d508729d93535c6f42") return arabicSeries;
        if (language === "he") throw new Error("timeout");
        return { id, title: "Empty", seasons: [] };
    };
    scraper.vodLoader = async (id, language) => {
        if (language === "he" && id !== "69dd53d808729d93535c6f57") throw new Error("vod timeout");
        return [];
    };
    scraper.wiztiviCatalogLoader = async () => ({ categories: [] });

    await scraper.crawlContent();
    const json = scraper.getJsonObject();
    assert.equal(json.il_i24news_he_69dd53d808729d93535c6f57.subtype, "i");
    assert.equal(json.il_i24news_he_69dd53d808729d93535c6f57.language, "he");
    assert.equal(json.il_i24news_he_69dd53d808729d93535c6f57.meta.videos.length, 6);
    assert.equal(json.il_i24news_en_69dd53ce08729d93535c6f12.meta.videos.length > 0, true);
    assert.equal(json.il_i24news_ar_69dd53d508729d93535c6f42.meta.videos.length > 0, true);
    assert.equal(Object.keys(json).some((id) => id.startsWith("il_i24news_fr_")), false);
    assert.ok(scraper._failedSeries.some((row) => String(row.id).startsWith("il_i24news_he_")));
});

test("Wiztivi is used when a Univtec language catalog is empty", async () => {
    const scraper = new I24NewsScraper();
    scraper.lockEnabled = false;
    scraper.homePageLoader = async (language) => {
        if (language === "en") return { sections: [] };
        if (language === "he") return hebrewHome;
        return { sections: [] };
    };
    scraper.sectionLoader = async () => [];
    scraper.seriesPageLoader = async (id) => {
        if (id === "69dd53d808729d93535c6f57") return hebrewSeries;
        return { id, seasons: [] };
    };
    scraper.vodLoader = async () => [];
    scraper.wiztiviCatalogLoader = async (language) => (language === "en" ? wiztiviCatalog : { categories: [] });
    scraper.wiztiviContentsLoader = async () => wiztiviContents;
    scraper.wiztiviStreamLoader = async (videoId) => (videoId === "vid-100" ? wiztiviMedia : { url: "" });

    await scraper.crawlContent();
    const json = scraper.getJsonObject();
    assert.equal(json["il_i24news_en_wiztivi_show-en-1"].meta.videos.length, 1);
    assert.equal(scraper.languageStats.en.source, "wiztivi");
    assert.equal(scraper.languageStats.he.source, "univtec");
});

test("an empty i24NEWS crawl is not published", async () => {
    const scraper = new I24NewsScraper();
    scraper.lockEnabled = false;
    scraper.published = false;
    scraper.writeJSON = () => {
        scraper.published = true;
    };
    scraper.updateDatabase = async () => {
        scraper.published = true;
    };
    scraper.homePageLoader = async () => ({ sections: [] });
    scraper.wiztiviCatalogLoader = async () => ({ categories: [] });
    const outcome = await scraper.crawl(true, "full");
    assert.equal(scraper.published, false);
    assert.equal(outcome.published, false);
});
