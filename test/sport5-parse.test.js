process.env.CATALOG_GATE_OFFLINE = "1";
process.env.WRITE_TO_GITHUB = "false";
process.env.UPDATE_DATABASE = "false";
process.env.SAVE_MODE = "local";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
    parseSport5Feed,
    pickWatchUrl,
    extractPlayableUrl,
    resolveItemStream,
    parseSport5Date,
    catalogFromFeed,
    sport5SeriesId,
    nestedCategoryJobs,
    itemsFromSubcategoryPayload,
    clipIdToHlsUrl,
    seasonFromPath
} = require("../classes/sport5Parse");
const { catalogFromRadioFeed, sport5RadioSeriesId } = require("../classes/sport5RadioParse");
const Sport5Scraper = require("../classes/Sport5Scraper");

const fixturePath = path.join(__dirname, "fixtures/sport5/vod-center-sample.json");
const fixtureText = fs.readFileSync(fixturePath, "utf8");
const fixture = JSON.parse(fixtureText);
const nestedFixturePath = path.join(__dirname, "fixtures/sport5/vod-center-nested-sample.json");
const nestedFixtureText = fs.readFileSync(nestedFixturePath, "utf8");
const nestedFixture = JSON.parse(nestedFixtureText);
const subcategoryFixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/sport5/get-all-categories-sample.json"), "utf8"));
const bobaSubcategoryFixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/sport5/get-all-categories-boba-sample.json"), "utf8"));
const radioFixtureText = fs.readFileSync(path.join(__dirname, "fixtures/sport5/radio-data-sample.json"), "utf8");

function firstItem(categoryIndex, itemIndex) {
    return fixture.Category.Category[categoryIndex].Items.Item[itemIndex];
}

test("about:blank and about:blank; fall back to stream_url_bak", () => {
    const blankItem = firstItem(0, 1);
    assert.equal(blankItem.stream_url, "about:blank;");
    assert.match(blankItem.stream_url_bak, /^https:\/\/watch\.sport5\.co\.il/);
    assert.equal(pickWatchUrl(blankItem), blankItem.stream_url_bak);
    assert.equal(
        resolveItemStream(blankItem),
        "https://sport5api.akamaized.net/Redirector/sport5/manifest/NM_MHAIFA_MTA_211226/HLS/playlist.m3u8"
    );

    const noSemicolon = {
        stream_url: "about:blank",
        stream_url_bak: blankItem.stream_url_bak
    };
    assert.equal(pickWatchUrl(noSemicolon), blankItem.stream_url_bak);

    const missing = { stream_url: "", stream_url_bak: blankItem.stream_url_bak };
    assert.equal(pickWatchUrl(missing), blankItem.stream_url_bak);

    const primary = firstItem(0, 0);
    assert.match(primary.stream_url, /^https:\/\//);
    assert.equal(pickWatchUrl(primary), primary.stream_url);
});

test("watch URLs unwrap to the inner HLS playlist", () => {
    const playable = extractPlayableUrl(firstItem(0, 0).stream_url);
    assert.equal(
        playable,
        "https://sport5api.akamaized.net/Redirector/sport5/manifest/deni_playes_nets_2212/HLS/playlist.m3u8"
    );
    assert.equal(
        extractPlayableUrl(firstItem(1, 4).stream_url_bak),
        ""
    );
});

test("feed dates parse to ISO and category ids stay stable", () => {
    assert.equal(parseSport5Date("23:22 - 21.12.26"), "2026-12-21T23:22:00.000Z");
    assert.equal(parseSport5Date("09:46 - 10.09.15"), "2015-09-10T09:46:00.000Z");
    assert.equal(parseSport5Date("not a date"), "");
    assert.equal(sport5SeriesId("147"), "il_sport5_147");
    assert.equal(sport5SeriesId("10079"), "il_sport5_10079");
});

test("categories map to series and episodes, keeping feed order and skipping empty streams", () => {
    const catalog = catalogFromFeed(fixture);
    assert.equal(catalog.parsed, true);
    assert.equal(catalog.categories, 3);
    assert.equal(catalog.series.length, 3);
    assert.equal(catalog.skipped, 1);

    const shelf = catalog.series[0];
    assert.equal(shelf.id, "il_sport5_147");
    assert.equal(shelf.name, "חדש על המדף");
    assert.equal(shelf.link, "https://vod.sport5.co.il/?Vc=147");
    assert.equal(shelf.videos.length, 4);
    assert.equal(shelf.videos[0].id, "il_sport5_147:574279");
    assert.equal(shelf.videos[0].name, "צפו במהלכיו: 12 נק' לאבדיה, פורטלנד הובסה בברוקלין");
    assert.equal(shelf.videos[0].episode, 1);
    assert.equal(shelf.videos[1].episode, 2);
    assert.equal(shelf.videos[0].released, "2026-12-21T23:22:00.000Z");
    assert.match(shelf.videos[0].thumbnail, /1824779\.jpg$/);
    assert.equal(shelf.videos[0].episodeLink, "https://vod.sport5.co.il/?Vc=147&Vi=574279");
    assert.equal(
        shelf.videos[1].streams[0].url,
        "https://sport5api.akamaized.net/Redirector/sport5/manifest/NM_MHAIFA_MTA_211226/HLS/playlist.m3u8"
    );
    assert.ok(shelf.genres.includes("NBA"));
    assert.equal(shelf.poster, shelf.videos[0].thumbnail);

    const league = catalog.series[1];
    assert.equal(league.id, "il_sport5_3783");
    assert.equal(league.name, "ליגת העל");
    assert.equal(league.videos.length, 4);
    assert.equal(league.videos.some((video) => video.id === "il_sport5_3783:571972"), false);

    const show = catalog.series[2];
    assert.equal(show.id, "il_sport5_10079");
    assert.equal(show.name, "בובה של לילה");
    assert.equal(show.videos.length, 4);
    assert.equal(show.videos[0].streams[0].url.includes("BOBA_FULL_040626"), true);
});

test("a UTF-8 BOM and a JSON string both parse", () => {
    const withBom = "\uFEFF" + fixtureText;
    const catalog = catalogFromFeed(withBom);
    assert.equal(catalog.parsed, true);
    assert.equal(catalog.series.length, 3);
    assert.equal(parseSport5Feed("<HTML>Access Denied</HTML>"), null);
});

test("empty or malformed feeds produce no series", () => {
    assert.deepEqual(catalogFromFeed(null), { series: [], skipped: 0, categories: 0, parsed: false });
    assert.equal(catalogFromFeed("").parsed, false);
    assert.equal(catalogFromFeed("{not json").parsed, false);
    assert.equal(catalogFromFeed({ Category: { Category: [] } }).series.length, 0);
    assert.equal(catalogFromFeed({ Category: { Category: [{ ID: "1", Name: "ריק", Items: { Item: [] } }] } }).series.length, 0);
});

test("Sport5Scraper writes catalog records from the fixture and refuses empty feeds", async () => {
    const scraper = new Sport5Scraper();
    scraper.lockEnabled = false;
    scraper.feedLoader = async () => fixtureText;
    await scraper.crawlContent();
    const json = scraper.getJsonObject();
    assert.equal(Object.keys(json).length, 3);
    assert.equal(json.il_sport5_147.subtype, "s");
    assert.equal(json.il_sport5_147.type, "series");
    assert.equal(json.il_sport5_147.meta.videos.length, 4);
    assert.equal(json.il_sport5_3783.meta.videos.length, 4);

    const empty = new Sport5Scraper();
    empty.lockEnabled = false;
    empty.feedLoader = async () => "{";
    await assert.rejects(() => empty.crawlContent(), /empty or malformed|no playable series/);

    const blank = new Sport5Scraper();
    blank.lockEnabled = false;
    blank.feedLoader = async () => JSON.stringify({ Category: { Category: [] } });
    await assert.rejects(() => blank.crawlContent(), /no playable series/);
});

test("videoUrl and clipId watch wrappers unwrap to HLS playlists", () => {
    const videoUrl = "https://playern.sport5.co.il/vidclean/sportsvid/player.html?videoUrl=https://rgesport5-vh.akamaihd.net/i/bynet/sport5/sport5/PRV5/HSDioIMoGN/App/NM_VTR_TAK_MIDTJYLLAND_VS_LIVERPOOL_091220_,400,700,1100,1800,.mp4.csmil/master.m3u8&Type=vod";
    assert.equal(
        extractPlayableUrl(videoUrl),
        "https://rgesport5-vh.akamaihd.net/i/bynet/sport5/sport5/PRV5/HSDioIMoGN/App/NM_VTR_TAK_MIDTJYLLAND_VS_LIVERPOOL_091220_,400,700,1100,1800,.mp4.csmil/master.m3u8"
    );

    const encoded = "https://playern.sport5.co.il/player.html?videoUrl=" +
        encodeURIComponent("https://sport5api.akamaized.net/Redirector/sport5/manifest/HSP1/HLS/playlist.m3u8") +
        "&Type=vod";
    assert.equal(
        extractPlayableUrl(encoded),
        "https://sport5api.akamaized.net/Redirector/sport5/manifest/HSP1/HLS/playlist.m3u8"
    );

    assert.equal(
        extractPlayableUrl("https://www.sport5.co.il/articles.aspx?docID=1&clipId=s5-Y59xx1-GUh2&foo=1"),
        "https://sport5-vh.akamaihd.net/i/videos5-Y59xx1-GUh2.csmil/master.m3u8"
    );
    assert.equal(
        extractPlayableUrl("https://vod.sport5.co.il/?Vc=1&clipId=UCLCLIP&ref=/UCL2017/game"),
        "https://sport5-vh.akamaihd.net/i/UEFA/videoUCLCLIP.csmil/master.m3u8"
    );
    assert.equal(
        clipIdToHlsUrl("abc-123", "https://vod.sport5.co.il/?clipId=abc-123"),
        "https://sport5-vh.akamaihd.net/i/videoabc-123.csmil/master.m3u8"
    );
    assert.equal(
        extractPlayableUrl("https://sport5api.akamaized.net/Redirector/sport5/manifest/DIRECT/HLS/playlist.m3u8"),
        "https://sport5api.akamaized.net/Redirector/sport5/manifest/DIRECT/HLS/playlist.m3u8"
    );
    assert.equal(
        extractPlayableUrl("https://cdn.example/video.mp4"),
        "https://cdn.example/video.mp4"
    );
});

test("nested VodCentertDS categories list seasons without inline items", () => {
    const jobs = nestedCategoryJobs(nestedFixture);
    assert.equal(jobs.length, 7);
    assert.deepEqual(jobs.map((job) => job.id), ["12360", "12363", "12361", "12081", "12177", "12165", "11712"]);
    assert.equal(jobs[1].topLevelId, "3779");
    assert.deepEqual(jobs[1].path, ["2026/27", "שלב הליגה"]);
    assert.equal(jobs[1].season, 2026);
    assert.equal(jobs[4].season, 2025);
    assert.equal(seasonFromPath(["עונה חדשה של בובה - 2026"]), 2026);
    assert.equal(seasonFromPath(["שלב הליגה"]), 1);

    const items = itemsFromSubcategoryPayload(subcategoryFixture);
    assert.equal(items.length, 3);
    assert.equal(items[0].doc_id, "560099");
    assert.equal(itemsFromSubcategoryPayload("<HTML>Access Denied</HTML>").length, 0);
    assert.equal(itemsFromSubcategoryPayload({ Category: { Category: { Items: { Item: items[0] } } } }).length, 1);
});

test("nested subcategory items merge into the top-level series and dedupe by doc_id", () => {
    const withoutNested = catalogFromFeed(nestedFixture);
    assert.equal(withoutNested.series.length, 2);
    assert.equal(withoutNested.series[0].id, "il_sport5_3779");
    assert.equal(withoutNested.series[0].videos.length, 2);
    assert.equal(withoutNested.series[0].videos[0].id, "il_sport5_3779:560077");
    assert.equal(withoutNested.nestedCategories, 7);

    const catalog = catalogFromFeed(nestedFixture, {
        "12363": itemsFromSubcategoryPayload(subcategoryFixture),
        "11712": itemsFromSubcategoryPayload(bobaSubcategoryFixture)
    });
    const league = catalog.series[0];
    assert.equal(league.id, "il_sport5_3779");
    assert.equal(league.videos.some((video) => video.id === "il_sport5_3779:560077"), true);
    assert.equal(league.videos.filter((video) => video.id === "il_sport5_3779:560077").length, 1);
    const nestedVideo = league.videos.find((video) => video.id === "il_sport5_3779:560099");
    assert.ok(nestedVideo);
    assert.equal(nestedVideo.season, 2026);
    assert.equal(nestedVideo.episode, 1);
    assert.equal(nestedVideo.description, "2026/27 · שלב הליגה");
    assert.equal(league.videos.some((video) => video.id === "il_sport5_3779:560100"), false);
    assert.equal(league.videos[0].season, 1);
    assert.equal(league.videos[0].episode, 1);
    assert.equal(league.videos[1].episode, 2);

    const show = catalog.series[1];
    assert.equal(show.id, "il_sport5_10079");
    assert.equal(show.videos[0].id, "il_sport5_10079:546718");
    const older = show.videos.find((video) => video.id === "il_sport5_10079:530001");
    assert.ok(older);
    assert.equal(older.season, 2024);
    assert.equal(catalog.skipped, 1);
});

test("Sport5Scraper merges nested seasons and radio shows from injected loaders", async () => {
    const scraper = new Sport5Scraper();
    scraper.lockEnabled = false;
    scraper.feedLoader = async () => nestedFixtureText;
    scraper.subcategoryLoader = async () => ({
        "12363": itemsFromSubcategoryPayload(subcategoryFixture),
        "11712": itemsFromSubcategoryPayload(bobaSubcategoryFixture)
    });
    scraper.radioLoader = async () => radioFixtureText;
    await scraper.crawlContent();
    const json = scraper.getJsonObject();
    assert.equal(json.il_sport5_3779.meta.videos.some((video) => video.id === "il_sport5_3779:560099"), true);
    assert.equal(json.il_sport5_10079.meta.videos.some((video) => video.id === "il_sport5_10079:530001"), true);
    const radioIds = Object.keys(json).filter((id) => id.startsWith("il_sport5_radio_"));
    assert.ok(radioIds.length >= 4);
    assert.equal(json[radioIds[0]].type, "series");
    assert.equal(sport5RadioSeriesId("x").startsWith("il_sport5_radio_"), true);
    assert.equal(catalogFromRadioFeed(radioFixtureText).parsed, true);
});

test("a geo-blocked nested category fetch keeps the top-level Sport 5 catalog", async () => {
    const scraper = new Sport5Scraper();
    scraper.lockEnabled = false;
    scraper.fetchExtras = true;
    scraper.feedLoader = async () => nestedFixtureText;
    scraper.radioLoader = async () => {
        throw new Error("radio unavailable");
    };
    scraper.sleepFn = async () => {};
    scraper.fetchSubcategoryPayload = async () => {
        const error = new Error("HTTP 403 for GetAllCategories");
        error.statusCode = 403;
        throw error;
    };
    await scraper.crawlContent();
    const json = scraper.getJsonObject();
    assert.equal(Object.keys(json).length, 2);
    assert.equal(json.il_sport5_3779.meta.videos.length, 2);
    assert.equal(json.il_sport5_10079.meta.videos.length, 1);
});

test("a malformed Sport 5 crawl is not published", async () => {
    const scraper = new Sport5Scraper();
    scraper.lockEnabled = false;
    scraper.published = false;
    scraper.writeJSON = () => {
        scraper.published = true;
    };
    scraper.updateDatabase = async () => {
        scraper.published = true;
    };
    scraper.feedLoader = async () => "<HTML>Access Denied</HTML>";
    const outcome = await scraper.crawl(true, "full");
    assert.equal(scraper.published, false);
    assert.equal(outcome.published, false);
    assert.equal(Object.keys(scraper.getJsonObject()).length, 0);
});
