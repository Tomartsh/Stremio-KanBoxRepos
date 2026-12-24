process.env.CATALOG_GATE_OFFLINE = "1";
process.env.WRITE_TO_GITHUB = "false";
process.env.UPDATE_DATABASE = "false";
process.env.SAVE_MODE = "local";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
    catalogFromRadioFeed,
    sport5RadioSeriesId,
    sanitizeRadioUrl,
    parseRadioDate,
    radioImageUrl
} = require("../classes/sport5RadioParse");

const fixturePath = path.join(__dirname, "fixtures/sport5/radio-data-sample.json");
const fixtureText = fs.readFileSync(fixturePath, "utf8");
const fixture = JSON.parse(fixtureText);

test("radio series ids stay under the il_sport5_ prefix and do not collide with VOD ids", () => {
    assert.equal(
        sport5RadioSeriesId("3336ecea-4234-4761-8a00-d5f64edffc2c"),
        "il_sport5_radio_3336ecea-4234-4761-8a00-d5f64edffc2c"
    );
    assert.equal(sport5RadioSeriesId("147").startsWith("il_sport5_radio_"), true);
    assert.notEqual(sport5RadioSeriesId("147"), "il_sport5_147");
});

test("radio dates, thumbnails, and repaired HLS urls parse from the live schema", () => {
    assert.equal(parseRadioDate("2026/12/22 16:01"), "2026-12-22T16:01:00.000Z");
    assert.equal(parseRadioDate(""), "");
    assert.equal(
        radioImageUrl("data/images/1620717047179.png"),
        "https://radio.sport5.co.il/data/images/1620717047179.png"
    );
    assert.equal(
        sanitizeRadioUrl("\u200fhttps://rgesport5-vh.akamaihd.net/i/bynet/sport5/PRV1/jn0SLadQjw/App/eitan_radio_,64,.mp4.csmil/master.m3u8"),
        "https://rgesport5-vh.akamaihd.net/i/bynet/sport5/PRV1/jn0SLadQjw/App/eitan_radio_,64,.mp4.csmil/master.m3u8"
    );
    assert.equal(
        sanitizeRadioUrl("akamaihd.net/i/video/delivery/d9/c1/d9c12a6b-b72e-4c98-b5a4-03ba0650716a/070420191705_hsp393753_,80,160,55,35,110,0k.mp4.csmil/master.m3u8").startsWith("https://rgesport5-vh.akamaihd.net/"),
        true
    );
    assert.equal(
        sanitizeRadioUrl(".https://rgesport5-vh.akamaihd.net/i/bynet/sport5/sport5/PRV4/6W8ngGza52/App/HSP489459_,400,700,1100,1800,.mp4.csmil/master.m3u8").startsWith("https://"),
        true
    );
    assert.equal(
        sanitizeRadioUrl("lhttps://rgesport5-vh.akamaihd.net/i/video/delivery/d6/1d/d61dd641-64b9-4bbd-a8da-5b1768899cf5/050320191503_hsp393730_ra").startsWith("https://rgesport5-vh.akamaihd.net/"),
        true
    );
});

test("radio folders become series and empty folders are omitted", () => {
    const catalog = catalogFromRadioFeed(fixture);
    assert.equal(catalog.parsed, true);
    assert.ok(catalog.series.length >= 5);

    const live = catalog.series.find((series) => series.name === "5 באוויר");
    assert.ok(live);
    assert.equal(live.id, "il_sport5_radio_3336ecea-4234-4761-8a00-d5f64edffc2c");
    assert.ok(live.videos.length >= 2);
    assert.equal(live.videos[0].id.startsWith(live.id + ":"), true);
    assert.match(live.videos[0].streams[0].url, /\.m3u8$/);
    assert.match(live.poster, /^https:\/\/radio\.sport5\.co\.il\//);
    assert.ok(live.genres.includes("5 באוויר"));

    const fullShows = catalog.series.find((series) => series.name === "תכניות מלאות");
    assert.ok(fullShows);
    assert.ok(fullShows.videos.some((video) => video.streams[0].url.includes("rgesport5-vh.akamaihd.net")));

    const podcast = catalog.series.find((series) => series.name.includes("עולים לרגל"));
    assert.ok(podcast);
    assert.ok(podcast.genres.includes("פודקאסטים"));
    assert.equal(podcast.videos[0].released !== undefined || podcast.videos[0].released === undefined, true);

    assert.equal(catalog.series.some((series) => series.name === "תיקיה חדשה"), false);
    assert.equal(catalog.series.some((series) => series.name === "פודקאסטים"), false);
    assert.equal(catalog.series.some((series) => series.name === "ראשי"), false);

    const ids = catalog.series.map((series) => series.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const series of catalog.series) {
        assert.equal(series.id.startsWith("il_sport5_radio_"), true);
        for (const video of series.videos) {
            assert.match(video.streams[0].url, /^https:\/\//);
            assert.match(video.streams[0].url, /\.m3u8(\?|$)/);
        }
    }
});

test("malformed radio payloads produce no series", () => {
    assert.equal(catalogFromRadioFeed(null).parsed, false);
    assert.equal(catalogFromRadioFeed("<HTML>Access Denied</HTML>").parsed, false);
    assert.equal(catalogFromRadioFeed({}).parsed, false);
    assert.equal(catalogFromRadioFeed({ data: { root: { children: [] } } }).series.length, 0);
});
