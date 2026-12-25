const test = require("node:test");
const assert = require("node:assert/strict");
const {
    streamFromEntry,
    seriesFromEntry,
    episodeFromEntry,
    seasonFromEpisodeUrl,
    episodeContentId,
    programIdFromUrl,
    preservePublishedVideoIds,
    coverageKeepsPrevious,
    listCategory,
    getProgram,
    resetMobileApiForTests,
    PAGE_SIZE
} = require("../classes/kanMobileApi");
const {
    digitalVideosFromProgram,
    podcastVideosFromProgram,
    educationalEpisodesFromProgram
} = require("../classes/kanMobileCatalog");

function jsonClient(pages) {
    const calls = [];
    return {
        calls,
        async get(url) {
            calls.push(url);
            const next = pages.shift();
            if (!next) return { status: 200, data: { title: "", entry: [] }, headers: {} };
            if (next.status) return next;
            return { status: 200, data: next, headers: {} };
        }
    };
}

test("series and episode parsers keep ids, strip app=true, and read artwork", () => {
    const series = seriesFromEntry({
        id: 992049,
        title: "ההמצאות של המחר",
        description: "תיאור",
        link: { href: "https://www.kan.org.il/content/kan/kan-11/p-992049/?app=true" },
        media_group: [{ media_item: [{ src: "https://mobapi.kan.org.il/media/a.jpg?width=480" }] }]
    });
    assert.equal(series.id, "992049");
    assert.equal(series.url, "https://www.kan.org.il/content/kan/kan-11/p-992049/");
    assert.equal(series.poster, "https://mobapi.kan.org.il/media/a.jpg");
    assert.equal(programIdFromUrl(series.url), "992049");

    const episode = episodeFromEntry({
        id: 1035261,
        title: "פרק 13 - משאבת פחמן",
        description: "עלילה",
        link: { href: "https://www.kan.org.il/content/kan/kan-11/p-992049/s2/1035261/?app=true" },
        content: { type: "video/hls", src: "" },
        extensions: { analyticsCustomProperties: { season: 2, episode_number: 13, content_customDimension_7: "24-08-2026" } },
        media_group: [{ media_item: [{ src: "https://mobapi.kan.org.il/media/ep.jpg?width=480" }] }]
    });
    assert.equal(episode.season, 2);
    assert.equal(episode.episodeNo, 13);
    assert.equal(episodeContentId(episode.url), "1035261");
    assert.equal(episode.released, "2026-08-24T00:00:00.000Z");
});

test("broken Kaltura urls with an empty entry id are not treated as streams", () => {
    assert.equal(streamFromEntry({ content: { type: "video/hls", src: "https://cdnapisec.kaltura.com/p/2717431/sp/271743100/playManifest/entryId//format/applehttp/protocol/https/desiredFileName.m3u8" } }), null);
    assert.equal(streamFromEntry({ content: { type: "audio", src: "https://traffic.omny.fm/d/clips/a.mp3" } }).url, "https://traffic.omny.fm/d/clips/a.mp3");
});

test("season comes from the episode URL, including Hebrew folders, not the feed year", () => {
    assert.equal(seasonFromEpisodeUrl("https://www.kankids.org.il/content/kids/ktantanim-main/parpar_nehmad/s2/539852/"), 2);
    assert.equal(seasonFromEpisodeUrl("https://www.kankids.org.il/content/kids/ktantanim-main/p-1010382/עונה-2/1075651/"), 2);
    assert.equal(seasonFromEpisodeUrl("https://www.kan.org.il/content/kan/podcasts/p-8522/1127831/"), 1);
});

test("published video ids stay when the same episode content id returns", () => {
    const previous = [{
        id: "il_kan_kids_1021:2:30",
        season: 2,
        episode: 30,
        episodeLink: "https://www.kankids.org.il/content/kids/ktantanim-main/parpar_nehmad/s2/539852/"
    }];
    const next = preservePublishedVideoIds([{
        id: "il_kan_kids_1021:2023:31",
        season: 2023,
        episode: 31,
        episodeLink: "https://www.kankids.org.il/content/kids/ktantanim-main/parpar_nehmad/s2/539852/"
    }], previous, "il_kan_kids_1021");
    assert.equal(next[0].id, "il_kan_kids_1021:2:30");
    assert.equal(next[0].season, 2);
    assert.equal(next[0].episode, 30);
});

test("coverage fails when a published episode is missing from the feed", () => {
    const previous = [{ episodeLink: "https://www.kan.org.il/x/1/" }, { episodeLink: "https://www.kan.org.il/x/2/" }];
    assert.equal(coverageKeepsPrevious([{ id: "1" }], previous), false);
    assert.equal(coverageKeepsPrevious([{ id: "1" }, { id: "2" }], previous), true);
});

test("category and program feeds page until a short page and join by id", async () => {
    resetMobileApiForTests();
    const first = { title: "כאן 11", entry: Array.from({ length: PAGE_SIZE }, (_, i) => ({
        id: i + 1,
        title: "S" + (i + 1),
        link: { href: "https://www.kan.org.il/content/kan/kan-11/p-" + (i + 1) + "/?app=true" }
    })) };
    const second = { title: "כאן 11", entry: [{
        id: PAGE_SIZE,
        title: "dup",
        link: { href: "https://www.kan.org.il/content/kan/kan-11/p-" + PAGE_SIZE + "/?app=true" }
    }, {
        id: PAGE_SIZE + 1,
        title: "last",
        link: { href: "https://www.kan.org.il/content/kan/kan-11/p-" + (PAGE_SIZE + 1) + "/?app=true" }
    }] };
    const client = jsonClient([first, second]);
    const previous = process.env.KAN_MOBILE_API;
    process.env.KAN_MOBILE_API = "1";
    try {
        const series = await listCategory("4444", { client });
        assert.equal(series.length, PAGE_SIZE + 1);
        assert.equal(client.calls.length, 2);
        assert.match(client.calls[1], /from=/);
    } finally {
        process.env.KAN_MOBILE_API = previous;
        resetMobileApiForTests();
    }
});

test("HTTP 429 is retried with backoff and then succeeds", async () => {
    resetMobileApiForTests();
    const client = jsonClient([
        { status: 429, data: "slow down", headers: { "retry-after": "0" } },
        { title: "prog", entry: [{
            id: 9,
            title: "פרק 1",
            link: { href: "https://www.kan.org.il/content/kan/podcasts/p-1/9/?app=true" },
            content: { type: "audio", src: "https://cdn.example/a.mp3" }
        }] }
    ]);
    const previous = process.env.KAN_MOBILE_API;
    process.env.KAN_MOBILE_API = "1";
    try {
        const program = await getProgram("1", { client });
        assert.equal(program.episodes.length, 1);
        assert.equal(program.episodes[0].stream.url, "https://cdn.example/a.mp3");
        assert.equal(client.calls.length, 2);
    } finally {
        process.env.KAN_MOBILE_API = previous;
        resetMobileApiForTests();
    }
});

test("digital, podcast, and educational catalog rows keep published numbering", () => {
    const program = {
        title: "Show",
        episodes: [{
            id: "1035261",
            title: "פרק 13 - משאבת פחמן",
            description: "",
            url: "https://www.kan.org.il/content/kan/kan-11/p-992049/s2/1035261/",
            image: "",
            season: 2,
            episodeNo: 13,
            released: "2026-08-24T00:00:00.000Z",
            stream: null
        }]
    };
    const previous = [{
        id: "il_kan_digital_992049:2:13",
        season: 2,
        episode: 13,
        episodeLink: "https://www.kan.org.il/content/kan/kan-11/p-992049/s2/1035261/"
    }];
    const digital = digitalVideosFromProgram(program, "il_kan_digital_992049", previous);
    assert.equal(digital[0].id, "il_kan_digital_992049:2:13");

    const podcast = podcastVideosFromProgram({
        episodes: [{
            id: "1127831",
            title: "השראה לחיים",
            description: "",
            url: "https://www.kan.org.il/content/kan/podcasts/p-8522/1127831/",
            image: "",
            released: "2026-12-12T00:00:00.000Z",
            stream: { kind: "audio", url: "https://cdn.example/ep.mp3" }
        }]
    }, "il_kan_podcasts_8522", [{
        id: "il_kan_podcasts_8522:1:45",
        season: 1,
        episode: 45,
        episodeLink: "https://www.kan.org.il/content/kan/podcasts/p-8522/1127831/"
    }]);
    assert.equal(podcast[0].id, "il_kan_podcasts_8522:1:45");
    assert.equal(podcast[0].streams[0].url, "https://cdn.example/ep.mp3");

    const educational = educationalEpisodesFromProgram({
        episodes: [{
            id: "539852",
            title: "פרק 60 - החורף הגיע",
            url: "https://www.kankids.org.il/content/kids/ktantanim-main/parpar_nehmad/s2/539852/",
            image: "",
            description: "",
            episodeNo: 60,
            released: "",
            stream: { kind: "stream", url: "https://cdn.example/v.m3u8" }
        }]
    });
    assert.equal(educational[0].season, 2);
    assert.equal(educational[0].stream.url, "https://cdn.example/v.m3u8");
});
