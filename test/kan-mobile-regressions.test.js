const test = require("node:test");
const assert = require("node:assert/strict");
const kanMobileApi = require("../classes/kanMobileApi");
const { episodeFromEntry } = kanMobileApi;
const kanMobileCatalog = require("../classes/kanMobileCatalog");
const { educationalEpisodesFromProgram } = kanMobileCatalog;
const KanKidsScraper = require("../classes/KanKidsScraper");
const KanTeensScraper = require("../classes/KanTeensScraper");
const { mergeMobileEducationalSeries: mergeKidsSeries } = KanKidsScraper;
const { mergeMobileEducationalSeries: mergeTeensSeries } = KanTeensScraper;

const STABLE = "https://r.il.cdn-redge.media/webcache/gorigin/hls/oil/kancdn/vod/2244765/LIBCODER_SMOOTH_1080_KAN/Manifest.ism/playlist.m3u8?fmp4";

function quietLogger() {
    return { warn() {}, info() {}, debug() {}, error() {} };
}

function withStub(target, name, replacement, run) {
    const original = target[name];
    target[name] = replacement;
    return Promise.resolve()
        .then(run)
        .finally(() => {
            target[name] = original;
        });
}

function kidsMobileRow(overrides = {}) {
    return Object.assign({
        url: "https://www.kankids.org.il/content/kids/ktantanim-main/parpar_nehmad/",
        title: "פרפר נחמד",
        description: "תיאור מהמובייל",
        poster: "https://mobapi.kan.org.il/media/parpar.jpg",
        programId: "11023"
    }, overrides);
}

test("kids and teens merge keep Mobile API description and poster on HTML matches", async () => {
    const sitemapKids = {
        Url: "https://www.kankids.org.il/content/kids/ktantanim-main/parpar_nehmad/",
        Name: "פרפר נחמד",
        Image: "",
        Genres: []
    };
    const lobbyKids = {
        Url: "https://www.kankids.org.il/content/kids/ktantanim-main/bluey/",
        Name: "בלואי",
        Image: "/media/bluey.jpg",
        Genres: []
    };
    await withStub(kanMobileApi, "listCategory", async () => ([
        kidsMobileRow(),
        kidsMobileRow({
            url: "https://www.kankids.org.il/content/kids/ktantanim-main/bluey/",
            title: "בלואי",
            description: "בלואי והמשפחה",
            poster: "https://mobapi.kan.org.il/media/bluey.jpg",
            programId: "11700"
        })
    ]), async () => {
        const merged = await mergeKidsSeries([sitemapKids, lobbyKids], "4462", quietLogger());
        assert.equal(merged[0].programId, "11023");
        assert.equal(merged[0].Description, "תיאור מהמובייל");
        assert.equal(merged[0].Image, "https://mobapi.kan.org.il/media/parpar.jpg");
        assert.equal(merged[1].programId, "11700");
        assert.equal(merged[1].Description, "בלואי והמשפחה");
        assert.equal(merged[1].Image, "https://mobapi.kan.org.il/media/bluey.jpg");
    });

    const sitemapTeens = {
        Url: "https://www.kankids.org.il/content/kids/hinuchit-main/p-11917/",
        Name: "גלילאו",
        Image: "",
        Genres: []
    };
    const lobbyTeens = {
        Url: "https://www.kankids.org.il/content/kids/hinuchit-main/the_serials/",
        Name: "הסדרתיים",
        Image: "/media/the-serials.jpg",
        Genres: []
    };
    await withStub(kanMobileApi, "listCategory", async () => ([
        {
            url: "https://www.kankids.org.il/content/kids/hinuchit-main/p-11917/",
            title: "גלילאו",
            description: "מדע לנוער",
            poster: "https://mobapi.kan.org.il/media/galileo.jpg",
            programId: "11917"
        },
        {
            url: "https://www.kankids.org.il/content/kids/hinuchit-main/the_serials/",
            title: "הסדרתיים",
            description: "רון וגאיה",
            poster: "https://mobapi.kan.org.il/media/serials.jpg",
            programId: "822823"
        }
    ]), async () => {
        const merged = await mergeTeensSeries([sitemapTeens, lobbyTeens], "4453", quietLogger());
        assert.equal(merged[0].Description, "מדע לנוער");
        assert.equal(merged[0].Image, "https://mobapi.kan.org.il/media/galileo.jpg");
        assert.equal(merged[1].Description, "רון וגאיה");
        assert.equal(merged[1].Image, "https://mobapi.kan.org.il/media/serials.jpg");
    });
});

test("kids and teens Mobile API fast path writes absolute poster URLs", async () => {
    const program = {
        title: "בלואי",
        episodes: [{
            id: "1",
            title: "פרק 1",
            url: "https://www.kankids.org.il/content/kids/ktantanim-main/bluey/1/",
            image: "",
            description: "",
            episodeNo: 1,
            released: "",
            stream: { kind: "stream", url: "https://cdn.example/bluey.m3u8" }
        }]
    };
    await withStub(kanMobileCatalog, "programForSeries", async () => program, async () => {
        const kids = new KanKidsScraper();
        kids.resolveEpisodeStreams = async () => ({ url: "https://cdn.example/bluey.m3u8", released: "" });
        const kidsResult = await kids.processOneKidsSeries({
            Url: "https://www.kankids.org.il/content/kids/ktantanim-main/bluey/",
            Name: "בלואי",
            Image: "/media/bluey.jpg",
            Description: "בלואי והמשפחה",
            programId: "11700"
        }, "k");
        const kidsMeta = kids.getJsonObject()[kidsResult.id].meta;
        assert.equal(kidsMeta.poster, "https://www.kankids.org.il/media/bluey.jpg");
        assert.equal(kidsMeta.background, "https://www.kankids.org.il/media/bluey.jpg");
        assert.equal(kidsMeta.logo, "https://www.kankids.org.il/media/bluey.jpg");
        assert.equal(kidsMeta.description, "בלואי והמשפחה");
        assert.equal(String(kidsMeta.poster).startsWith("/media/"), false);

        const teens = new KanTeensScraper();
        teens.resolveEpisodeStreams = async () => ({ url: "https://cdn.example/serials.m3u8", released: "" });
        const teensResult = await teens.processOneTeensSeries({
            Url: "https://www.kankids.org.il/content/kids/hinuchit-main/the_serials/",
            Name: "הסדרתיים",
            Image: "/media/the-serials.jpg",
            Description: "רון וגאיה",
            programId: "822823"
        }, "n");
        const teensMeta = teens.getJsonObject()[teensResult.id].meta;
        assert.equal(teensMeta.poster, "https://www.kankids.org.il/media/the-serials.jpg");
        assert.equal(teensMeta.background, "https://www.kankids.org.il/media/the-serials.jpg");
        assert.equal(teensMeta.logo, "https://www.kankids.org.il/media/the-serials.jpg");
        assert.equal(String(teensMeta.poster).startsWith("/media/"), false);
    });
});

test("educational episodes omit stream when Mobile API HLS is missing or unusable", () => {
    const emptySrc = episodeFromEntry({
        id: 1068452,
        title: "פרק 11",
        description: "",
        link: { href: "https://www.kankids.org.il/content/kids/ktantanim-main/p-390426/עונה-3/1068452/" },
        content: { type: "video/hls", src: "" }
    });
    const brokenEntry = episodeFromEntry({
        id: 1075651,
        title: "פרק 1",
        description: "",
        link: { href: "https://www.kankids.org.il/content/kids/ktantanim-main/p-1010382/עונה-2/1075651/" },
        content: {
            type: "video/hls",
            src: "https://cdnapisec.kaltura.com/p/2717431/sp/271743100/playManifest/entryId//format/applehttp/protocol/https/desiredFileName.m3u8"
        }
    });
    const youtube = episodeFromEntry({
        id: 9,
        title: "פרק 9",
        description: "",
        link: { href: "https://www.kankids.org.il/content/kids/ktantanim-main/p-1/s1/9/" },
        content: { type: "youtube-id", src: "abc123xyz" }
    });
    assert.equal(emptySrc.stream, null);
    assert.equal(brokenEntry.stream, null);
    assert.equal(youtube.stream.kind, "youtube");

    const mapped = educationalEpisodesFromProgram({
        episodes: [emptySrc, brokenEntry, youtube]
    });
    assert.equal(mapped.length, 3);
    for (const episode of mapped) {
        assert.equal(Object.prototype.hasOwnProperty.call(episode, "stream"), false);
    }
});

test("resolveEpisodeStreams falls back when episode.stream is missing, undefined, or empty", async () => {
    const scraper = new KanKidsScraper();
    const episodeId = "il_kan_kids_390426:3:11";
    scraper._publishedStreams = new Map([[episodeId, [{ url: STABLE, type: "series", name: "פרק" }]]]);

    let fetchCalls = 0;
    const fetchStream = async () => {
        fetchCalls += 1;
        return { url: "https://cdn.example/from-page.m3u8", type: "series", name: "פרק" };
    };

    const reusedUndefined = await scraper.resolveEpisodeStreams(episodeId, { stream: undefined }, fetchStream);
    assert.equal(reusedUndefined.url, STABLE);
    assert.equal(fetchCalls, 0);

    const reusedEmpty = await scraper.resolveEpisodeStreams(episodeId, { stream: "" }, fetchStream);
    assert.equal(reusedEmpty.url, STABLE);
    assert.equal(fetchCalls, 0);

    const reusedOmitted = await scraper.resolveEpisodeStreams(episodeId, { title: "פרק 11" }, fetchStream);
    assert.equal(reusedOmitted.url, STABLE);
    assert.equal(fetchCalls, 0);

    scraper._publishedStreams = new Map();
    const fetchedUndefined = await scraper.resolveEpisodeStreams(episodeId, { stream: undefined }, fetchStream);
    assert.equal(fetchedUndefined.url, "https://cdn.example/from-page.m3u8");
    assert.equal(fetchCalls, 1);

    const fetchedEmpty = await scraper.resolveEpisodeStreams(episodeId, { stream: "" }, fetchStream);
    assert.equal(fetchedEmpty.url, "https://cdn.example/from-page.m3u8");
    assert.equal(fetchCalls, 2);

    const kept = await scraper.resolveEpisodeStreams(episodeId, {
        stream: { url: "https://cdn.example/from-mobile.m3u8", type: "series", name: "פרק" }
    }, fetchStream);
    assert.equal(kept.url, "https://cdn.example/from-mobile.m3u8");
    assert.equal(fetchCalls, 2);
});
