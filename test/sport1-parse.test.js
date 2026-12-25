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
    sport1SeriesId,
    sport1EpisodeId,
    leaguesFromNavigation,
    leaguesFromVodHtml,
    mergeLeagues,
    leagueIdFromPageHtml,
    videosFromLeagueHtml,
    seriesLinkFromLeagueHtml,
    wallaMediaIdFromHtml,
    streamFromWallaPayload,
    constructedHlsUrl,
    upgradeCloudinaryUrl,
    seriesFromLeague,
    releasedFromSport1Date
} = require("../classes/sport1Parse");
const Sport1Scraper = require("../classes/Sport1Scraper");
const { SPORT1 } = require("../classes/constants");
const { resolvePacing } = require("../classes/pacing");

function fixture(name) {
    const file = path.join(__dirname, "fixtures/sport1", name);
    const raw = fs.readFileSync(file, "utf8");
    return name.endsWith(".json") ? JSON.parse(raw) : raw;
}

const navigation = fixture("navigation.json");
const vodPage = fixture("vod-page.html");
const leaguePage = fixture("league-1155-page1.json");
const emptyPage = fixture("league-empty-page.json");
const leagueHtml = fixture("league-page.html");
const extraLeagueHtml = fixture("extra-league-page.html");
const videoTemplate = fixture("video-template.json");
const wallaMedia = fixture("walla-media.json");
const wallaMp4 = fixture("walla-media-mp4-fallback.json");

test("series and episode ids stay stable and prefixed", () => {
    assert.equal(sport1SeriesId("1197"), "il_sport1_1197");
    assert.equal(sport1EpisodeId("il_sport1_1197", "2031111"), "il_sport1_1197:2031111");
});

test("navigation JSON lists parent and child leagues", () => {
    const leagues = leaguesFromNavigation(navigation);
    assert.equal(leagues.some((league) => league.id === "1190" && league.title === "ליגת העל"), true);
    assert.equal(leagues.some((league) => league.id === "1197"), true);
    assert.equal(leagues.some((league) => league.id === "1209" && league.title === "טניס"), true);
    assert.equal(leaguesFromNavigation(null).length, 0);
});

test("VOD HTML discovers extra shows and skips the hot-videos rail", () => {
    const leagues = leaguesFromVodHtml(vodPage);
    assert.equal(leagues.some((league) => league.slug === "ligat-haal"), true);
    assert.equal(leagues.some((league) => league.slug === "world-cup-2022"), true);
    assert.equal(leagues.some((league) => league.title === "סרטונים חמים"), false);
    assert.match(leagues.find((league) => league.slug === "ligat-haal").poster, /w_1280/);
});

test("merged league lists keep unique ids and fill missing slugs from the VOD page", () => {
    const merged = mergeLeagues(leaguesFromNavigation(navigation), leaguesFromVodHtml(vodPage));
    const ligat = merged.find((league) => league.id === "1190");
    assert.equal(ligat.slug, "ligat-haal");
    assert.equal(merged.some((league) => league.slug === "world-cup-2022" && !league.id), true);
    const soccerNational = merged.find((league) => league.id === "1191");
    const hoopsNational = { id: "50163", title: "ליגה לאומית", slug: "", link: "", poster: "", parentTitle: "" };
    const kept = mergeLeagues([soccerNational], [hoopsNational]);
    assert.equal(kept.length, 2);
});

test("league pages expose the WordPress category id", () => {
    assert.equal(leagueIdFromPageHtml(leagueHtml), "1190");
    assert.equal(leagueIdFromPageHtml(extraLeagueHtml), "1160");
    assert.equal(leagueIdFromPageHtml(""), "");
});

test("WordPress league JSON becomes video cards with HD Cloudinary thumbs", () => {
    const videos = videosFromLeagueHtml(leaguePage);
    assert.equal(videos.length, 3);
    assert.equal(videos[0].id, "2031111");
    assert.equal(videos[0].title, "כריסטיאנו רונאלדו במדי אל נאסר");
    assert.equal(videos[0].released, "2026-12-25T00:00:00.000Z");
    assert.equal(videos[0].poster, "");
    assert.equal(
        videos[1].poster,
        "https://sport1images.maariv.co.il/image/upload/f_auto,fl_lossy,c_thumb,g_north,w_1280,h_720/1298062"
    );
    assert.equal(seriesLinkFromLeagueHtml(leaguePage), "https://sport1.maariv.co.il/vod/world-soccer/");
    assert.equal(videosFromLeagueHtml(emptyPage).length, 0);
});

test("Cloudinary thumbs rewrite to 1280x720 and leave unrelated URLs alone", () => {
    assert.equal(
        upgradeCloudinaryUrl("https://sport1images.maariv.co.il/image/upload/f_auto,fl_lossy,c_thumb,g_north,w_260,h_160/1298062"),
        "https://sport1images.maariv.co.il/image/upload/f_auto,fl_lossy,c_thumb,g_north,w_1280,h_720/1298062"
    );
    assert.match(
        upgradeCloudinaryUrl("https://sport1images.maariv.co.il/image/upload/1298062"),
        /w_1280,h_720/
    );
    assert.equal(upgradeCloudinaryUrl("https://example.test/poster.jpg"), "https://example.test/poster.jpg");
});

test("Walla payloads prefer HLS stream_urls, then the direct url, then MP4", () => {
    assert.equal(
        streamFromWallaPayload(wallaMedia),
        "https://armageddon-media-proxy.walla.cloud/walla/destination/4128603/hls/1280x720/index.m3u8"
    );
    assert.equal(
        streamFromWallaPayload({
            result: "success",
            data: { video: { stream_urls: [{ stream_url: "https://cdn.example.test/low.mp4" }, { stream_url: "https://cdn.example.test/high.m3u8" }] } }
        }),
        "https://cdn.example.test/high.m3u8"
    );
    assert.equal(streamFromWallaPayload(wallaMp4), "https://cdn.example.test/clip.mp4");
    assert.equal(streamFromWallaPayload({ result: "error" }), "");
    assert.equal(constructedHlsUrl("4128603"), "https://armageddon-media-proxy.walla.cloud/walla/destination/4128603/hls/1280x720/index.m3u8");
    assert.equal(wallaMediaIdFromHtml(videoTemplate), "4128603");
    assert.equal(releasedFromSport1Date("25.12.2026"), "2026-12-25T00:00:00.000Z");
});

test("a league becomes numbered episodes and skips videos with no stream", () => {
    const league = { id: "1155", title: "כדורגל עולמי", poster: "", link: "https://sport1.maariv.co.il/vod/world-soccer/" };
    const videos = videosFromLeagueHtml(leaguePage);
    const built = seriesFromLeague(league, videos, {
        "2031111": "https://armageddon-media-proxy.walla.cloud/walla/destination/4128603/hls/1280x720/index.m3u8",
        "2029711": "https://cdn.example.test/clip.mp4"
    });
    assert.equal(built.series.id, "il_sport1_1155");
    assert.equal(built.series.videos.length, 2);
    assert.equal(built.skipped, 1);
    assert.equal(built.series.videos[0].id, "il_sport1_1155:2031111");
    assert.match(built.series.videos[0].streams[0].url, /\.m3u8$/);
    assert.match(built.series.poster, /w_1280/);
    assert.equal(built.series.videos[0].thumbnail, "");
    assert.match(built.series.videos[1].thumbnail, /w_1280/);
});

test("Sport 1 pacing stays gentle for Sport 1, Walla, and the scraper box", () => {
    assert.equal(SPORT1.SERIES_CONCURRENCY, 2);
    assert.ok(SPORT1.REQUEST_DELAY_MS >= 250 && SPORT1.REQUEST_DELAY_MS <= 350);
    const pacing = resolvePacing("sport1", {}, {});
    assert.equal(pacing.governHttp, true);
    assert.ok(pacing.minIntervalMs >= 250);
    assert.ok(pacing.requestDelayMinMs >= 250);
    assert.ok(pacing.requestDelayMaxMs <= 350);
});

test("the scraper publishes mocked Sport 1 leagues and keeps going after one failed league", async () => {
    const scraper = new Sport1Scraper();
    scraper.lockEnabled = false;
    scraper.navigationLoader = async () => navigation;
    scraper.vodPageLoader = async () => vodPage;
    scraper.leaguePageLoader = async (slug) => (slug === "world-cup-2022" ? extraLeagueHtml : leagueHtml);
    scraper.leagueContentLoader = async (leagueId, page) => {
        if (String(leagueId) === "1194") throw new Error("timeout");
        if (page > 1) return emptyPage;
        if (String(leagueId) === "1197" || String(leagueId) === "1160") return leaguePage;
        return emptyPage;
    };
    scraper.videoTemplateLoader = async (videoId) => {
        if (videoId === "2029005") throw new Error("template timeout");
        return videoTemplate;
    };
    scraper.wallaLoader = async () => wallaMedia;

    await scraper.crawlContent();
    const json = scraper.getJsonObject();
    assert.equal(json.il_sport1_1155, undefined);
    assert.equal(json.il_sport1_1197.subtype, "1");
    assert.equal(json.il_sport1_1197.meta.videos.length, 2);
    assert.equal(json.il_sport1_1160.meta.videos.length, 2);
    assert.equal(json.il_sport1_1194, undefined);
    assert.ok(scraper._failedSeries.some((row) => row.id === "il_sport1_1194"));
});

test("fetchUrl retries 429, 403, and 5xx with exponential backoff", async () => {
    const scraper = new Sport1Scraper();
    const originalGet = axios.get;
    const originalDelay = SPORT1.REQUEST_DELAY_MS;
    const originalRetry = SPORT1.RETRY_DELAY_MS;
    const originalRetries = SPORT1.RETRIES;
    SPORT1.REQUEST_DELAY_MS = 0;
    SPORT1.RETRY_DELAY_MS = 5;
    SPORT1.RETRIES = 3;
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
            const payload = await scraper.fetchUrl("https://example.test/" + status);
            assert.equal(payload.ok, status);
            assert.equal(calls, 2);
            waits.push(Date.now() - started);
        }

        let hardCalls = 0;
        axios.get = async () => {
            hardCalls += 1;
            return { status: 404, data: {} };
        };
        await assert.rejects(() => scraper.fetchUrl("https://example.test/missing"), /HTTP 404/);
        assert.equal(hardCalls, 1);
    } finally {
        axios.get = originalGet;
        SPORT1.REQUEST_DELAY_MS = originalDelay;
        SPORT1.RETRY_DELAY_MS = originalRetry;
        SPORT1.RETRIES = originalRetries;
    }
    assert.ok(waits[0] >= 5);
});

test("an empty Sport 1 crawl is not published", async () => {
    const scraper = new Sport1Scraper();
    scraper.lockEnabled = false;
    scraper.published = false;
    scraper.writeJSON = () => {
        scraper.published = true;
    };
    scraper.updateDatabase = async () => {
        scraper.published = true;
    };
    scraper.navigationLoader = async () => ({ categories: [] });
    scraper.vodPageLoader = async () => "";
    const outcome = await scraper.crawl(true, "full");
    assert.equal(scraper.published, false);
    assert.equal(outcome.published, false);
});
