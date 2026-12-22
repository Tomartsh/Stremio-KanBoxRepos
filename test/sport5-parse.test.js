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
    sport5SeriesId
} = require("../classes/sport5Parse");
const Sport5Scraper = require("../classes/Sport5Scraper");

const fixturePath = path.join(__dirname, "fixtures/sport5/vod-center-sample.json");
const fixtureText = fs.readFileSync(fixturePath, "utf8");
const fixture = JSON.parse(fixtureText);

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
